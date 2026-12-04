const { onSchedule } = require("firebase-functions/v2/scheduler");
const { getApps, initializeApp } = require("firebase-admin/app");
const { FieldValue, Timestamp, getFirestore } = require("firebase-admin/firestore");
const { FLEETX_SECRETS, getFleetXLiveData } = require("./fleetx");
const { normalizeVehicleNumber } = require("./job-logic");

const SAMPLE_INTERVAL_MS = 5 * 60 * 1000;
const PLAYBACK_INTERVAL_MS = 5 * 60 * 1000;
const FUEL_THEFT_THRESHOLD_LITRES = 3;
const RAPID_LOSS_THRESHOLD_LITRES = 10;
const RAPID_LOSS_WINDOW_MS = 8 * 60 * 1000;
const LOW_SPEED_THRESHOLD_KMH = 5;
const ACTIVE_JOB_STATUSES = ["queued", "ongoing", "delayed", "setup_required", "idle"];

function database() {
  const app = getApps().find((candidate) => candidate.name === "[DEFAULT]") ?? initializeApp();
  return getFirestore(app);
}

function numericValue(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value).replace(/[^\d.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

async function activeTripForVehicle(firestore, vehicleNumber) {
  const normalizedVehicleNumber = normalizeVehicleNumber(vehicleNumber);
  if (!normalizedVehicleNumber) return null;
  const jobs = await firestore.collection("jobs").where("status", "in", ACTIVE_JOB_STATUSES).get();
  const job = jobs.docs.find((document) => normalizeVehicleNumber(document.data().vehicleNumber) === normalizedVehicleNumber);
  if (!job) return null;
  const trip = await firestore.collection("trips").doc(job.data().tripDocumentId || job.id).get();
  return trip.exists ? { id: trip.id, data: trip.data() } : null;
}

function fuelTheftReason(previous, current, expectedFuelPerKm) {
  const fuelLossLitres = previous.fuelLitres - current.fuelLitres;
  if (fuelLossLitres < FUEL_THEFT_THRESHOLD_LITRES) return null;
  const elapsedMs = current.capturedAt.toMillis() - previous.capturedAt.toMillis();
  const distanceKm = previous.odometerKm === null || current.odometerKm === null ? null : Math.max(0, current.odometerKm - previous.odometerKm);
  const expectedFuelLitres = distanceKm === null || expectedFuelPerKm === null ? null : distanceKm * expectedFuelPerKm;
  const lowSpeed = Math.max(previous.speedKmh, current.speedKmh) <= LOW_SPEED_THRESHOLD_KMH;
  const rapidLoss = elapsedMs <= RAPID_LOSS_WINDOW_MS && fuelLossLitres > RAPID_LOSS_THRESHOLD_LITRES;
  const unexpectedConsumption = expectedFuelLitres !== null && fuelLossLitres - expectedFuelLitres >= FUEL_THEFT_THRESHOLD_LITRES;
  const reason = rapidLoss ? "rapid-loss" : lowSpeed ? "low-speed-loss" : unexpectedConsumption ? "unexpected-consumption" : null;
  return reason ? { reason, fuelLossLitres, expectedFuelLitres, distanceKm } : null;
}

exports.collectFuelReadings = onSchedule({
  schedule: "every 5 minutes",
  timeZone: "Asia/Kolkata",
  timeoutSeconds: 300,
  maxInstances: 1,
  secrets: FLEETX_SECRETS,
}, async () => {
  const liveData = await getFleetXLiveData();
  const capturedAt = Timestamp.fromDate(new Date(liveData.fetchedAt));
  const readingId = String(Math.floor(capturedAt.toMillis() / SAMPLE_INTERVAL_MS) * SAMPLE_INTERVAL_MS);
  const firestore = database();
  const writer = firestore.bulkWriter();

  for (const vehicle of liveData.vehicles) {
    const vehicleId = String(vehicle.vehicleId || "").trim();
    const fuelLitres = numericValue(vehicle.otherAttributes.fuel);
    if (!vehicleId || fuelLitres === null) continue;

    const reference = firestore.collection("fuelVehicles").doc(encodeURIComponent(vehicleId));
    const tankCapacityLitres = numericValue(vehicle.otherAttributes.fuelTankCapacity);
    const odometerKm = numericValue(vehicle.totalOdometer);
    const speedKmh = numericValue(vehicle.speed) ?? 0;
    const latitude = numericValue(vehicle.latitude);
    const longitude = numericValue(vehicle.longitude);
    const vehicleNumber = String(vehicle.vehicleNumber || vehicleId);
    const currentReading = { capturedAt, fuelLitres, odometerKm, speedKmh };
    const previousSnapshot = await reference.collection("readings").orderBy("capturedAt", "desc").limit(1).get();

    writer.set(reference, {
      vehicleId,
      vehicleNumber,
      driverName: vehicle.driverName || "Unassigned",
      tankCapacityLitres,
      latestFuelLitres: fuelLitres,
      latestOdometerKm: odometerKm,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    writer.set(reference.collection("readings").doc(readingId), {
      vehicleId,
      vehicleNumber,
      capturedAt,
      fuelLitres,
      tankCapacityLitres,
      odometerKm,
      speedKmh,
      latitude,
      longitude,
    }, { merge: true });

    const previousData = previousSnapshot.docs[0]?.data();
    if (!previousData || previousSnapshot.docs[0]?.id === readingId) continue;
    const previous = {
      capturedAt: previousData.capturedAt,
      fuelLitres: numericValue(previousData.fuelLitres),
      odometerKm: numericValue(previousData.odometerKm),
      speedKmh: numericValue(previousData.speedKmh) ?? 0,
    };
    if (!(previous.capturedAt instanceof Timestamp) || previous.fuelLitres === null) continue;

    const trip = await activeTripForVehicle(firestore, vehicleNumber);
    const estimatedFuelLitres = numericValue(trip?.data?.estimatedDieselLitres);
    const tripDistanceKm = numericValue(trip?.data?.distanceKm) ?? numericValue(trip?.data?.unloadingDistanceKm);
    const expectedFuelPerKm = estimatedFuelLitres !== null && tripDistanceKm !== null && tripDistanceKm > 0 ? estimatedFuelLitres / tripDistanceKm : null;
    const theft = fuelTheftReason(previous, currentReading, expectedFuelPerKm);
    if (!theft) continue;

    writer.create(firestore.collection("fuelTheftAlerts").doc(`${vehicleId}_${readingId}`), {
      vehicleId,
      vehicleNumber,
      tripId: trip?.id ?? null,
      capturedAt,
      previousCapturedAt: previous.capturedAt,
      fuelLossLitres: theft.fuelLossLitres,
      expectedFuelLitres: theft.expectedFuelLitres,
      distanceKm: theft.distanceKm,
      reason: theft.reason,
      notificationStatus: "pending",
      createdAt: FieldValue.serverTimestamp(),
    });
  }

  await writer.close();
});

exports.collectVehiclePlayback = onSchedule({
  schedule: "every 5 minutes",
  timeZone: "Asia/Kolkata",
  timeoutSeconds: 300,
  maxInstances: 1,
  secrets: FLEETX_SECRETS,
}, async () => {
  const liveData = await getFleetXLiveData();
  const capturedAt = Timestamp.fromDate(new Date(liveData.fetchedAt));
  const readingId = String(Math.floor(capturedAt.toMillis() / PLAYBACK_INTERVAL_MS) * PLAYBACK_INTERVAL_MS);
  const firestore = database();
  const writer = firestore.bulkWriter();

  for (const vehicle of liveData.vehicles) {
    const vehicleId = String(vehicle.vehicleId || "").trim();
    const latitude = numericValue(vehicle.latitude);
    const longitude = numericValue(vehicle.longitude);
    if (!vehicleId || latitude === null || longitude === null) continue;

    const reference = firestore.collection("vehiclePlayback").doc(encodeURIComponent(vehicleId)).collection("readings").doc(readingId);
    writer.set(reference, {
      vehicleId,
      vehicleNumber: String(vehicle.vehicleNumber || vehicleId),
      driverName: vehicle.driverName || "Unassigned",
      capturedAt,
      latitude,
      longitude,
      speedKmh: numericValue(vehicle.speed) ?? 0,
      odometerKm: numericValue(vehicle.totalOdometer),
      status: String(vehicle.status || ""),
      course: numericValue(vehicle.otherAttributes.course) ?? 0,
    }, { merge: true });
  }

  await writer.close();
});
