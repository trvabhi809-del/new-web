const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { getApps, initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

const VEHICLE_CLASSES = ["car", "lcv", "bus", "multiAxle", "fourToSixAxle", "sevenPlusAxle", "hcm"];
const LEGACY_CLASSES = { multiaxle: "multiAxle", axle_4_6: "fourToSixAxle", axle_7_plus: "sevenPlusAxle" };

function db() {
  const app = getApps().find((candidate) => candidate.name === "[DEFAULT]") ?? initializeApp();
  return getFirestore(app);
}

function validCoordinates(value) {
  return value && Number.isFinite(value.lat) && Number.isFinite(value.lng)
    && value.lat >= -90 && value.lat <= 90 && value.lng >= -180 && value.lng <= 180;
}

function pointToSegmentMeters(point, start, end) {
  const referenceLatitude = (point.lat + start.lat + end.lat) / 3;
  const latitudeScale = 111320;
  const longitudeScale = latitudeScale * Math.cos(referenceLatitude * Math.PI / 180);
  const project = (value) => ({ x: value.lng * longitudeScale, y: value.lat * latitudeScale });
  const projectedPoint = project(point);
  const projectedStart = project(start);
  const projectedEnd = project(end);
  const dx = projectedEnd.x - projectedStart.x;
  const dy = projectedEnd.y - projectedStart.y;
  const lengthSquared = dx * dx + dy * dy;
  const fraction = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
    ((projectedPoint.x - projectedStart.x) * dx + (projectedPoint.y - projectedStart.y) * dy) / lengthSquared));
  const closestX = projectedStart.x + fraction * dx;
  const closestY = projectedStart.y + fraction * dy;
  return { distanceMeters: Math.hypot(projectedPoint.x - closestX, projectedPoint.y - closestY), fraction };
}

function matchPlazas(plazas, route) {
  return plazas.flatMap((plaza) => {
    if (plaza.active === false) return [];
    let closest = { distanceMeters: Number.POSITIVE_INFINITY, routeOrder: 0 };
    for (let index = 0; index < route.length - 1; index += 1) {
      const segment = pointToSegmentMeters(plaza, route[index], route[index + 1]);
      if (segment.distanceMeters < closest.distanceMeters) {
        closest = { distanceMeters: segment.distanceMeters, routeOrder: index + segment.fraction };
      }
    }
    return closest.distanceMeters <= 350 ? [{ ...plaza, ...closest }] : [];
  }).sort((first, second) => first.routeOrder - second.routeOrder || first.id.localeCompare(second.id))
    .filter((plaza, index, matches) => matches.findIndex((candidate) => candidate.id === plaza.id) === index);
}

function finiteNumber(value) {
  if ((typeof value !== "string" && typeof value !== "number") || String(value).trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function classRate(record, vehicleClass) {
  const legacyClass = Object.entries(LEGACY_CLASSES).find(([, canonical]) => canonical === vehicleClass)?.[0];
  const nested = record[vehicleClass] && typeof record[vehicleClass] === "object" ? record[vehicleClass]
    : legacyClass && record[legacyClass] && typeof record[legacyClass] === "object" ? record[legacyClass] : {};
  return finiteNumber(nested.single ?? record[`${vehicleClass}_single`] ?? (legacyClass ? record[`${legacyClass}_single`] : undefined));
}

function plazaCoordinates(record) {
  const coordinates = record.coordinates && typeof record.coordinates === "object" ? record.coordinates : {};
  const location = record.location && typeof record.location === "object" ? record.location : {};
  const lat = finiteNumber(record.latitude ?? location.latitude ?? coordinates.latitude);
  const lng = finiteNumber(record.longitude ?? location.longitude ?? coordinates.longitude);
  return lat === undefined || lng === undefined ? null : { lat, lng };
}

function normalizedPlaza(document) {
  const record = document.data();
  const point = plazaCoordinates(record);
  const id = String(record.id ?? record.tollId ?? record.tollplaza_id ?? document.id).trim();
  const name = String(record.name ?? record.tollplaza_name ?? "").trim();
  const ratePeriod = record.ratePeriod && typeof record.ratePeriod === "object" ? record.ratePeriod : {};
  const dataQuality = record.dataQuality && typeof record.dataQuality === "object" ? record.dataQuality : {};
  if (!point || !id || !name || point.lat < -90 || point.lat > 90 || point.lng < -180 || point.lng > 180) return null;
  return {
    id,
    name,
    ...point,
    active: record.active !== false && String(record.active ?? "").toLowerCase() !== "false" && String(record.status ?? "").toLowerCase() !== "inactive",
    effectiveFrom: String(record.effectiveFrom ?? record.rate_effective_date ?? ratePeriod.effectiveFrom ?? "").slice(0, 10),
    currentRates: record.currentRates && typeof record.currentRates === "object" ? record.currentRates : record.rates && typeof record.rates === "object" ? record.rates : record,
    source: String(record.source ?? record.dataSource ?? record.data_source ?? dataQuality.source ?? "unknown"),
    confidence: String(record.confidence ?? record.data_confidence ?? dataQuality.confidence ?? "unknown"),
  };
}

function applicableHistory(history, vehicleClass, travelDate) {
  return history
    .filter((item) => {
      const effectiveFrom = String(item.effectiveFrom ?? item.rate_effective_date ?? "").slice(0, 10);
      const effectiveTo = String(item.effectiveTo ?? item.effectiveToDate ?? "").slice(0, 10);
      return effectiveFrom && effectiveFrom <= travelDate && (!effectiveTo || effectiveTo >= travelDate)
        && classRate(item.rates && typeof item.rates === "object" ? item.rates : item, vehicleClass) !== undefined;
    })
    .sort((first, second) => String(second.effectiveFrom ?? second.rate_effective_date ?? "").localeCompare(String(first.effectiveFrom ?? first.rate_effective_date ?? "")))[0];
}

exports.calculateTripTollEstimate = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to calculate trip tolls.");
  const tripDocumentId = typeof request.data?.tripDocumentId === "string" ? request.data.tripDocumentId.trim() : "";
  const vehicleClass = request.data?.vehicleClass ?? "fourToSixAxle";
  const travelDate = request.data?.travelDate;
  const route = request.data?.route;
  if (!tripDocumentId || !VEHICLE_CLASSES.includes(vehicleClass) || typeof travelDate !== "string"
    || !/^\d{4}-\d{2}-\d{2}$/.test(travelDate) || !Array.isArray(route) || route.length < 2 || route.length > 5000
    || route.some((point) => !validCoordinates(point))) {
    throw new HttpsError("invalid-argument", "A trip, valid route, toll vehicle class, and rate date are required.");
  }

  const firestore = db();
  const [tripSnapshot, profileSnapshot] = await Promise.all([
    firestore.doc(`trips/${tripDocumentId}`).get(),
    firestore.doc(`users/${request.auth.uid}`).get(),
  ]);
  if (!tripSnapshot.exists) throw new HttpsError("not-found", "Trip not found.");
  const trip = tripSnapshot.data();
  const profile = profileSnapshot.data() || {};
  const isAdmin = profile.isAdmin === true || profile.role === "admin";
  if (!isAdmin && trip.createdBy !== request.auth.uid && trip.userId !== request.auth.uid) {
    throw new HttpsError("permission-denied", "You do not have access to this trip.");
  }

  const plazaSnapshot = await firestore.collection("tollPlazas").get();
  const plazas = plazaSnapshot.docs.map(normalizedPlaza).filter(Boolean);
  const matchedPlazas = matchPlazas(plazas, route);
  const results = await Promise.all(matchedPlazas.map(async (plaza) => {
    const historySnapshot = await firestore.collection("tollPlazas").doc(plaza.id).collection("rateHistory").get();
    const history = historySnapshot.docs.map((document) => document.data());
    const effectiveRate = applicableHistory(history, vehicleClass, travelDate);
    const effectiveFrom = String(effectiveRate?.effectiveFrom ?? effectiveRate?.rate_effective_date ?? "").slice(0, 10);
    const historicalRates = effectiveRate?.rates && typeof effectiveRate.rates === "object" ? effectiveRate.rates : effectiveRate;
    const amount = classRate(historicalRates || {}, vehicleClass)
      ?? (plaza.effectiveFrom && plaza.effectiveFrom <= travelDate ? classRate(plaza.currentRates, vehicleClass) : undefined);
    return {
      plazaId: plaza.id,
      name: plaza.name,
      ...(amount === undefined ? {} : { amount }),
      effectiveFrom: effectiveFrom || plaza.effectiveFrom,
      source: String(effectiveRate?.source ?? effectiveRate?.dataSource ?? plaza.source),
      confidence: String(effectiveRate?.confidence ?? effectiveRate?.data_confidence ?? plaza.confidence),
    };
  }));
  const sources = [...new Set(results.map((plaza) => plaza.source).filter((source) => source && source !== "unknown"))];
  return {
    travelDate,
    vehicleClass,
    total: results.reduce((sum, plaza) => sum + (plaza.amount ?? 0), 0),
    source: sources.join(", ") || "Unknown",
    plazas: results,
  };
});
