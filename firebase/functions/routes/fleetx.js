const { HttpsError, onCall, onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { getApps, initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");

const FLEETX_USERNAME = defineSecret("FLEETX_USERNAME");
const FLEETX_PASSWORD = defineSecret("FLEETX_PASSWORD");
const FLEETX_LOGIN_URL = "https://api.fleetx.io/api/v1/login";
const FLEETX_LIVE_URL = "https://api.fleetx.io/api/v1/analytics/live";
const FLEETX_FUEL_SUMMARY_URL = "https://api.fleetx.io/api/v1/alarms/fuel-level-summary";
const FLEETX_DAY_AGGREGATION_URL = "https://api.fleetx.io/api/v1/analytics/day-wise-aggregation";

function adminApp() {
  return getApps()[0] || initializeApp();
}

function numberValue(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const parsed = Number.parseFloat(value.replace(/[^\d.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function timestampValue(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value !== "string" || !value.trim()) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function stringValue(value, fallback = "") {
  return typeof value === "string" || typeof value === "number" ? String(value) : fallback;
}

function attributesValue(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    typeof item === "string" || typeof item === "number" || typeof item === "boolean" || item === null ? item : String(item),
  ]));
}

function normalizeVehicle(value, index) {
  const vehicle = value && typeof value === "object" ? value : {};
  const attributes = attributesValue(vehicle.otherAttributes);
  const driver = vehicle.driver && typeof vehicle.driver === "object" ? vehicle.driver : {};
  const gpsTimestampMillis = timestampValue(
    vehicle.gpsTimestamp ?? vehicle.gpsTime ?? vehicle.timeStamp ?? vehicle.timestamp
      ?? vehicle.lastUpdated ?? vehicle.updatedAt ?? attributes.gpsTimestamp ?? attributes.gpsTime
      ?? attributes.timeStamp ?? attributes.timestamp ?? attributes.lastUpdated,
  );
  const accuracyMeters = numberValue(
    vehicle.accuracyMeters ?? vehicle.gpsAccuracy ?? vehicle.accuracy
      ?? attributes.accuracyMeters ?? attributes.gpsAccuracy ?? attributes.accuracy,
  );
  return {
    vehicleId: stringValue(vehicle.vehicleId ?? vehicle.id, `vehicle-${index}`),
    vehicleNumber: stringValue(vehicle.vehicleNumber ?? vehicle.vehicleNo ?? vehicle.name, "Unknown vehicle"),
    speed: numberValue(vehicle.speed) ?? 0,
    latitude: numberValue(vehicle.latitude),
    longitude: numberValue(vehicle.longitude),
    gpsTimestampMillis,
    accuracyMeters,
    status: stringValue(vehicle.currentStatus ?? vehicle.status, "Unknown"),
    totalOdometer: numberValue(vehicle.totalOdometer) ?? stringValue(vehicle.totalOdometer, ""),
    driverName: stringValue(vehicle.driverName ?? driver.name ?? driver.fullName, "Unassigned"),
    otherAttributes: attributes,
  };
}

function normalizeLiveData(value) {
  const payload = value && typeof value === "object" ? value : {};
  const data = payload.data && typeof payload.data === "object" ? payload.data : payload;
  const vehicles = Array.isArray(data.vehicles) ? data.vehicles.map(normalizeVehicle) : [];
  return {
    totalVehicles: numberValue(data.totalVehicles) ?? vehicles.length,
    runningVehicles: numberValue(data.runningVehicles) ?? vehicles.filter((vehicle) => vehicle.status.toLowerCase().includes("running")).length,
    parkedVehicles: numberValue(data.parkedVehicles) ?? vehicles.filter((vehicle) => vehicle.status.toLowerCase().includes("park")).length,
    batteryDischargedVehicles: numberValue(data.batteryDischargedVehicles) ?? vehicles.filter((vehicle) => vehicle.status.toLowerCase().includes("battery")).length,
    vehicles,
    fetchedAt: new Date().toISOString(),
  };
}

async function hasFeatureAccess(request, feature) {
  const authorization = request.get("authorization") || "";
  if (!authorization.startsWith("Bearer ")) return false;
  try {
    const decoded = await getAuth(adminApp()).verifyIdToken(authorization.slice(7).trim());
    const profile = await getFirestore(adminApp()).doc(`users/${decoded.uid}`).get();
    const data = profile.data() || {};
    return data.isAdmin === true || data.role === "admin" || (feature && data.menuAccess?.[feature] === true);
  } catch {
    return false;
  }
}

async function getFleetXAccessToken() {
  const response = await fetch(FLEETX_LOGIN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ username: FLEETX_USERNAME.value(), password: FLEETX_PASSWORD.value(), grant_type: "password" }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("FleetX authentication failed");
  const payload = await response.json();
  if (typeof payload.access_token !== "string" || !payload.access_token) throw new Error("FleetX token missing");
  return payload.access_token;
}

async function getFleetXLiveData() {
  const accessToken = await getFleetXAccessToken();
  const fleetXResponse = await fetch(FLEETX_LIVE_URL, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json, text/plain, */*", clientId: "fleetxweb" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!fleetXResponse.ok) throw new Error("FleetX live data is unavailable.");
  return normalizeLiveData(await fleetXResponse.json());
}

async function getFleetXFuelAnalytics({ from, to }) {
  const accessToken = await getFleetXAccessToken();
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json, text/plain, */*", clientId: "fleetxweb" };
  const summaryUrl = new URL(FLEETX_FUEL_SUMMARY_URL);
  summaryUrl.search = new URLSearchParams({ from: String(from), to: String(to), showDeleted: "false" });
  const aggregationUrl = new URL(FLEETX_DAY_AGGREGATION_URL);
  aggregationUrl.search = new URLSearchParams({ from: String(from), to: String(to), isFuelVehicles: "true", vehicleWiseAggregation: "true" });
  const [summaryResponse, aggregationResponse] = await Promise.all([
    fetch(summaryUrl, { headers, signal: AbortSignal.timeout(30_000) }),
    fetch(aggregationUrl, { headers, signal: AbortSignal.timeout(30_000) }),
  ]);
  if (!summaryResponse.ok || !aggregationResponse.ok) throw new Error("FleetX fuel analytics is unavailable.");
  const [summaryPayload, aggregationPayload] = await Promise.all([summaryResponse.json(), aggregationResponse.json()]);
  const summary = summaryPayload?.data && typeof summaryPayload.data === "object" ? summaryPayload.data : summaryPayload;
  const aggregations = Array.isArray(aggregationPayload) ? aggregationPayload : Array.isArray(aggregationPayload?.data) ? aggregationPayload.data : [];
  const summaryFields = ["fillCount", "fillVolume", "theftCount", "theftVolume", "pilferageCount", "pilferageVolume", "inflowCount", "inflowVolume", "outflowCount", "outflowVolume"];
  const vehicleFields = ["totalOdometer", "totalFuelConsumption", "mileage", "wasteFuel", "idleDuration", "durationEngineOn", "durationConstructionMachineryOn", "loadedDistance", "unloadedDistance", "loadedFuelConsumption", "unloadedFuelConsumption", "loadedMileage", "unloadedMileage", "instantFuelConsumption", "instantFuelMileage"];
  return {
    summary: Object.fromEntries(summaryFields.map((field) => [field, numberValue(summary?.[field]) ?? 0])),
    vehicles: aggregations.map((entry) => Object.fromEntries([
      ["vehicleId", stringValue(entry?.vehicleId)],
      ...vehicleFields.map((field) => [field, numberValue(entry?.[field]) ?? 0]),
    ])),
  };
}

exports.FLEETX_SECRETS = [FLEETX_USERNAME, FLEETX_PASSWORD];
exports.getFleetXLiveData = getFleetXLiveData;
exports.getFleetXFuelAnalytics = getFleetXFuelAnalytics;
exports.getFleetXLiveVehicles = onRequest({ cors: true, invoker: "public", secrets: exports.FLEETX_SECRETS }, async (request, response) => {
  if (request.method !== "GET") return response.status(405).json({ success: false, message: "Method not allowed" });
  const feature = typeof request.query.feature === "string" && ["realtime", "fuelGraph", "vehicles"].includes(request.query.feature) ? request.query.feature : "";
  if (!(await hasFeatureAccess(request, feature))) return response.status(403).json({ success: false, message: "You do not have access to this menu." });

  try {
    return response.status(200).json({ success: true, data: await getFleetXLiveData() });
  } catch (error) {
    console.error("FleetX live data request failed", error instanceof Error ? error.message : "unknown error");
    return response.status(502).json({ success: false, message: "FleetX live data is unavailable." });
  }
});

exports.getFleetXFuelAnalytics = onRequest({ cors: true, invoker: "public", secrets: exports.FLEETX_SECRETS }, async (request, response) => {
  if (request.method !== "GET") return response.status(405).json({ success: false, message: "Method not allowed" });
  if (!(await hasFeatureAccess(request, "fuelGraph"))) return response.status(403).json({ success: false, message: "You do not have access to Fuel Graph." });

  const from = typeof request.query.from === "string" && /^\d+$/.test(request.query.from) ? Number(request.query.from) : NaN;
  const to = typeof request.query.to === "string" && /^\d+$/.test(request.query.to) ? Number(request.query.to) : NaN;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from || to - from > 31 * 24 * 60 * 60 * 1000) {
    return response.status(400).json({ success: false, message: "A valid date range of up to 31 days is required." });
  }

  try {
    return response.status(200).json({ success: true, data: await getFleetXFuelAnalytics({ from, to }) });
  } catch (error) {
    console.error("FleetX fuel analytics request failed", error instanceof Error ? error.message : "unknown error");
    return response.status(502).json({ success: false, message: "FleetX fuel analytics is unavailable." });
  }
});

exports.getFleetXVehicleNumbers = onCall({ secrets: exports.FLEETX_SECRETS }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to check vehicle ownership.");
  const { vehicles } = await getFleetXLiveData();
  return { vehicleNumbers: vehicles.map((vehicle) => vehicle.vehicleNumber) };
});
