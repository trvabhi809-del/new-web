const { onSchedule } = require("firebase-functions/v2/scheduler");
const { getApps, initializeApp } = require("firebase-admin/app");
const { FieldValue, Timestamp, getFirestore } = require("firebase-admin/firestore");
const { FLEETX_SECRETS, getFleetXLiveData } = require("./fleetx");
const { normalizeVehicleNumber } = require("./job-logic");
const { calculateTripDistance, calculateTripDistanceInWindow, distanceBetweenReadings } = require("./trip-distance");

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

function timestampMillis(value) {
  if (value && typeof value.toMillis === "function") return value.toMillis();
  const parsed = new Date(value ?? 0).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

function distanceLegForReadings(job, previous, current) {
  const intervalMidpoint = (timestampMillis(previous.capturedAt) + timestampMillis(current.capturedAt)) / 2;
  const loadingArrival = timestampMillis(job.loadingArrivedAt);
  const loadingDeparture = timestampMillis(job.loadingDepartedAt);
  const unloadingArrival = timestampMillis(job.unloadingArrivedAt);
  if (loadingArrival && intervalMidpoint <= loadingArrival) return "to_loading";
  if (loadingDeparture && intervalMidpoint >= loadingDeparture && (!unloadingArrival || intervalMidpoint <= unloadingArrival)) return "in_transit";
  if (!loadingArrival && job.phase === "to_loading" && previous.phase === "to_loading") return "to_loading";
  if (!loadingDeparture && job.phase === "in_transit" && previous.phase === "in_transit") return "in_transit";
  return null;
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
  const fetchedAt = Timestamp.fromDate(new Date(liveData.fetchedAt));
  const readingId = String(Math.floor(fetchedAt.toMillis() / PLAYBACK_INTERVAL_MS) * PLAYBACK_INTERVAL_MS);
  const capturedAt = Timestamp.fromMillis(Number(readingId));
  const firestore = database();
  const writer = firestore.bulkWriter();
  const currentReadings = [];

  for (const vehicle of liveData.vehicles) {
    const vehicleId = String(vehicle.vehicleId || "").trim();
    const latitude = numericValue(vehicle.latitude);
    const longitude = numericValue(vehicle.longitude);
    if (!vehicleId || latitude === null || longitude === null || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) continue;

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
    currentReadings.push({
      vehicleId,
      vehicleNumber: String(vehicle.vehicleNumber || vehicleId),
      latitude,
      longitude,
      capturedAt,
      odometerKm: numericValue(vehicle.totalOdometer),
    });
  }

  await writer.close();

  if (!currentReadings.length) return;
  const activeJobs = await firestore.collection("jobs").where("status", "in", ["ongoing", "delayed", "idle"]).get();
  const jobsByVehicle = new Map();
  activeJobs.docs.forEach((document) => {
    const job = document.data();
    const activatedAtMillis = timestampMillis(job.activatedAt);
    if (!activatedAtMillis) return;
    const vehicleKey = normalizeVehicleNumber(job.normalizedVehicleNumber || job.vehicleNumber);
    if (!vehicleKey) return;
    const current = jobsByVehicle.get(vehicleKey);
    if (!current || activatedAtMillis < timestampMillis(current.data().activatedAt)) {
      jobsByVehicle.set(vehicleKey, document);
    }
  });

  await Promise.all(currentReadings.map(async (reading) => {
    const vehicleKey = normalizeVehicleNumber(reading.vehicleNumber);
    const jobDocument = jobsByVehicle.get(vehicleKey);
    if (!jobDocument) return;
    const jobData = jobDocument.data();
    const activatedAt = timestampMillis(jobData.activatedAt);
    if (reading.capturedAt.toMillis() < activatedAt) return;

    const jobReference = jobDocument.ref;
    const historyReference = firestore.collection("vehiclePlayback").doc(encodeURIComponent(reading.vehicleId)).collection("readings");
    const existingLastPoint = jobData.distanceTrackingLastPoint;
    let historicalDistance = null;
    let historicalLoadingDistance = null;
    let historicalUnloadingDistance = null;
    const loadingDistanceNeedsInitialization = jobData.actualDistanceToLoadingKm === null || jobData.actualDistanceToLoadingKm === undefined;
    const unloadingDistanceNeedsInitialization = jobData.actualDistanceToUnloadingKm === null || jobData.actualDistanceToUnloadingKm === undefined;
    if (!existingLastPoint || loadingDistanceNeedsInitialization || unloadingDistanceNeedsInitialization) {
      const history = await historyReference
        .where("capturedAt", ">=", Timestamp.fromMillis(activatedAt))
        .where("capturedAt", "<=", reading.capturedAt)
        .orderBy("capturedAt", "asc")
        .get();
      const startingPoint = jobData.startingPointCoordinates;
      const startingPointReading = startingPoint
        && Number.isFinite(startingPoint.lat)
        && Number.isFinite(startingPoint.lng)
        ? [{
          latitude: startingPoint.lat,
          longitude: startingPoint.lng,
          capturedAt: activatedAt,
          odometerKm: null,
        }]
        : [];
      const historicalPoints = history.docs.map((document) => {
        const data = document.data();
        return {
          latitude: numericValue(data.latitude),
          longitude: numericValue(data.longitude),
          capturedAt: data.capturedAt instanceof Timestamp ? data.capturedAt.toMillis() : NaN,
          odometerKm: numericValue(data.odometerKm),
        };
      });
      historicalDistance = calculateTripDistance([...startingPointReading, ...historicalPoints]);
      const loadingEndMillis = timestampMillis(jobData.loadingArrivedAt)
        || timestampMillis(jobData.loadingDepartedAt)
        || (jobData.phase === "to_loading" ? reading.capturedAt.toMillis() : activatedAt);
      const loadingDepartureMillis = timestampMillis(jobData.loadingDepartedAt)
        || (jobData.phase === "in_transit" ? timestampMillis(jobData.phaseChangedAt) : 0);
      const unloadingEndMillis = timestampMillis(jobData.unloadingArrivedAt)
        || (["in_transit", "unloading"].includes(jobData.phase) ? reading.capturedAt.toMillis() : activatedAt);
      if (loadingDistanceNeedsInitialization) {
        historicalLoadingDistance = calculateTripDistanceInWindow(historicalDistance.points, activatedAt, loadingEndMillis);
      }
      if (unloadingDistanceNeedsInitialization && loadingDepartureMillis) {
        historicalUnloadingDistance = calculateTripDistanceInWindow(historicalDistance.points, loadingDepartureMillis, unloadingEndMillis);
      }
    }

    await firestore.runTransaction(async (transaction) => {
      const latest = await transaction.get(jobReference);
      if (!latest.exists) return;
      const latestJob = latest.data();
      if (!["ongoing", "delayed", "idle"].includes(latestJob.status)) return;
      const previous = latestJob.distanceTrackingLastPoint;
      const latestCapturedAt = previous?.capturedAt instanceof Timestamp ? previous.capturedAt.toMillis() : 0;
      if (latestCapturedAt >= reading.capturedAt.toMillis()) return;

      const point = {
        latitude: reading.latitude,
        longitude: reading.longitude,
        capturedAt: reading.capturedAt.toMillis(),
        odometerKm: reading.odometerKm,
        phase: latestJob.phase,
      };
      const intervalDistance = previous
        ? distanceBetweenReadings({
          latitude: Number(previous.latitude),
          longitude: Number(previous.longitude),
          capturedAt: timestampMillis(previous.capturedAt),
          odometerKm: numericValue(previous.odometerKm),
        }, point)
        : 0;
      const intervalLeg = previous ? distanceLegForReadings(latestJob, previous, point) : null;
      const distance = previous
        ? Number(latestJob.actualDistanceKm || 0) + intervalDistance
        : historicalDistance?.totalKm ?? 0;
      const loadingDistance = latestJob.actualDistanceToLoadingKm === null || latestJob.actualDistanceToLoadingKm === undefined
        ? historicalLoadingDistance ?? 0
        : Number(latestJob.actualDistanceToLoadingKm || 0)
          + (intervalLeg === "to_loading" ? intervalDistance : 0);
      const unloadingDistance = latestJob.actualDistanceToUnloadingKm === null || latestJob.actualDistanceToUnloadingKm === undefined
        ? historicalUnloadingDistance ?? 0
        : Number(latestJob.actualDistanceToUnloadingKm || 0)
          + (intervalLeg === "in_transit" ? intervalDistance : 0);
      const lastPoint = previous ? point : {
        ...(historicalDistance?.lastPoint || point),
        phase: latestJob.phase,
      };

      transaction.update(jobReference, {
        actualDistanceKm: Number(distance.toFixed(3)),
        actualDistanceToLoadingKm: Number(loadingDistance.toFixed(3)),
        actualDistanceToUnloadingKm: Number(unloadingDistance.toFixed(3)),
        distanceTrackingLastPoint: {
          latitude: lastPoint.latitude,
          longitude: lastPoint.longitude,
          capturedAt: Timestamp.fromMillis(lastPoint.capturedAt),
          odometerKm: lastPoint.odometerKm ?? null,
          phase: lastPoint.phase,
        },
        vehicleId: reading.vehicleId,
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
  }));
});
