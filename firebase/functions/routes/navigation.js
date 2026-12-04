const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { getApps, initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { FLEETX_SECRETS, getFleetXLiveData, hasFeatureAccess } = require("./fleetx");
const { normalizeVehicleNumber } = require("./job-logic");

const GOOGLE_ROUTES_API_KEY = defineSecret("GOOGLE_ROUTES_API_KEY");
const ROUTES_API_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";
const ROUTE_FIELD_MASK = "routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline";
const ACTIVE_JOB_STATUSES = ["queued", "ongoing", "delayed", "setup_required", "idle"];
const CLOSED_PHASES = ["completed", "closed", "cancelled"];

function adminApp() {
  return getApps()[0] || initializeApp();
}

function timestampMillis(value) {
  if (value && typeof value.toMillis === "function") return value.toMillis();
  const parsed = new Date(value ?? 0).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

function validCoordinates(value) {
  return Boolean(value)
    && Number.isFinite(value.lat)
    && Number.isFinite(value.lng)
    && value.lat >= -90
    && value.lat <= 90
    && value.lng >= -180
    && value.lng <= 180;
}

function routesWaypoint(point) {
  return { location: { latLng: { latitude: point.lat, longitude: point.lng } } };
}

async function findCurrentTrip(vehicleKey) {
  const snapshot = await getFirestore(adminApp()).collection("jobs").where("status", "in", ACTIVE_JOB_STATUSES).get();
  const jobs = snapshot.docs
    .map((document) => ({ id: document.id, data: document.data() }))
    .filter(({ data }) => (data.normalizedVehicleNumber || normalizeVehicleNumber(data.vehicleNumber)) === vehicleKey)
    .filter(({ data }) => !CLOSED_PHASES.includes(data.phase));
  // Matches evaluateTripJobs, which advances the earliest unfinished job per vehicle.
  jobs.sort((first, second) => timestampMillis(first.data.queueCreatedAt) - timestampMillis(second.data.queueCreatedAt) || first.id.localeCompare(second.id));
  return jobs[0] || null;
}

async function computeDrivingRoute({ origin, waypoints, destination }) {
  const body = {
    origin: routesWaypoint(origin),
    destination: routesWaypoint(destination),
    travelMode: "DRIVE",
    routingPreference: "TRAFFIC_AWARE",
    units: "METRIC",
    languageCode: "en-IN",
  };
  if (waypoints.length) body.intermediates = waypoints.map(routesWaypoint);

  const response = await fetch(ROUTES_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": GOOGLE_ROUTES_API_KEY.value(),
      "X-Goog-FieldMask": ROUTE_FIELD_MASK,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Routes API request failed with status ${response.status}`);
  const route = Array.isArray(payload.routes) ? payload.routes[0] : null;
  if (!route) return null;

  const durationSeconds = Number.parseFloat(String(route.duration ?? "0").replace(/s$/, ""));
  const distanceMeters = Number(route.distanceMeters ?? 0);
  return {
    distanceMeters,
    distanceKm: Math.round(distanceMeters / 100) / 10,
    durationSeconds: Math.round(durationSeconds),
    etaAt: new Date(Date.now() + durationSeconds * 1000).toISOString(),
    encodedPolyline: String(route.polyline?.encodedPolyline ?? ""),
    origin,
    waypoints,
    destination,
  };
}

function navigationResponse(fields) {
  return { status: "ready", message: null, trip: null, gps: null, route: null, ...fields };
}

exports.getVehicleNavigationRoute = onRequest(
  { cors: true, invoker: "public", secrets: [...FLEETX_SECRETS, GOOGLE_ROUTES_API_KEY] },
  async (request, response) => {
    if (request.method !== "GET") return response.status(405).json({ success: false, message: "Method not allowed" });
    if (!(await hasFeatureAccess(request, "realtime"))) return response.status(403).json({ success: false, message: "You do not have access to this menu." });

    const vehicleNumber = typeof request.query.vehicleNumber === "string" ? request.query.vehicleNumber.trim().slice(0, 40) : "";
    const vehicleKey = normalizeVehicleNumber(vehicleNumber);
    if (!vehicleKey) return response.status(400).json({ success: false, message: "A vehicle number is required." });

    try {
      const trip = await findCurrentTrip(vehicleKey);
      if (!trip) {
        return response.status(200).json({ success: true, data: navigationResponse({ status: "no_active_trip", message: "No active trip for this vehicle." }) });
      }

      const job = trip.data;
      const tripSummary = {
        jobId: trip.id,
        tripId: String(job.tripId ?? ""),
        status: String(job.status ?? ""),
        phase: String(job.phase ?? ""),
        loadingLocation: String(job.loadingLocation ?? ""),
        unloadingLocation: String(job.unloadingLocation ?? ""),
      };

      const unloading = job.unloadingPointCoordinates;
      if (!validCoordinates(unloading)) {
        return response.status(200).json({ success: true, data: navigationResponse({ status: "missing_unloading", message: "Unloading coordinates are missing for this trip.", trip: tripSummary }) });
      }
      const loading = job.loadingPointCoordinates;
      const needsLoadingStop = tripSummary.phase === "to_loading";
      if (needsLoadingStop && !validCoordinates(loading)) {
        return response.status(200).json({ success: true, data: navigationResponse({ status: "missing_loading", message: "Loading coordinates are missing for this trip.", trip: tripSummary }) });
      }

      const liveData = await getFleetXLiveData();
      const vehicle = liveData.vehicles.find((item) => normalizeVehicleNumber(item.vehicleNumber) === vehicleKey);
      if (!vehicle || !Number.isFinite(vehicle.latitude) || !Number.isFinite(vehicle.longitude)) {
        return response.status(200).json({ success: true, data: navigationResponse({ status: "no_gps", message: "No live GPS location is available for this vehicle.", trip: tripSummary }) });
      }

      const gps = {
        latitude: vehicle.latitude,
        longitude: vehicle.longitude,
        speed: vehicle.speed,
        fetchedAt: liveData.fetchedAt,
      };
      const origin = { lat: vehicle.latitude, lng: vehicle.longitude };
      const destination = { lat: unloading.lat, lng: unloading.lng };
      const waypoints = needsLoadingStop ? [{ lat: loading.lat, lng: loading.lng }] : [];
      const route = await computeDrivingRoute({ origin, waypoints, destination });
      if (!route) {
        return response.status(200).json({ success: true, data: navigationResponse({ status: "no_route", message: "Google could not find a driving route.", trip: tripSummary, gps }) });
      }

      return response.status(200).json({ success: true, data: navigationResponse({ trip: tripSummary, gps, route }) });
    } catch (error) {
      console.error("Vehicle navigation request failed", error instanceof Error ? error.message : "unknown error");
      return response.status(502).json({ success: false, message: "Vehicle navigation is unavailable." });
    }
  },
);
