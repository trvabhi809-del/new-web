const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { getApps, initializeApp } = require("firebase-admin/app");
const { FieldValue, Timestamp, getFirestore } = require("firebase-admin/firestore");
const { FLEETX_SECRETS, getFleetXLiveData } = require("./fleetx");
const { nextJobStatus, nextTripPhase, normalizeVehicleNumber } = require("./job-logic");
const { calculateTripDistance, calculateTripDistanceInWindow, distanceBetweenReadings } = require("./trip-distance");

const ACTIVE_STATUSES = ["queued", "ongoing", "delayed", "setup_required", "idle"];
const TERMINAL_STATUSES = ["completed", "closed", "cancelled"];

function db() {
  const app = getApps().find((candidate) => candidate.name === "[DEFAULT]") ?? initializeApp();
  return getFirestore(app);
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

function numberValue(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value).replace(/[^\d.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function radiusKm(value) {
  const radius = Number(value);
  return Number.isFinite(radius) && radius > 0 ? radius : 0.5;
}

function deadlineTimestamp(value) {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : Timestamp.fromDate(date);
}

function queueTimestamp(value, eventTime) {
  if (value && typeof value.toMillis === "function") return value;
  const date = new Date(eventTime);
  return Number.isNaN(date.getTime()) ? Timestamp.now() : Timestamp.fromDate(date);
}

async function vehicleHasLiveLocation(vehicleNumber) {
  const normalizedVehicleNumber = normalizeVehicleNumber(vehicleNumber);
  if (!normalizedVehicleNumber) return false;
  try {
    const liveData = await getFleetXLiveData();
    const vehicle = liveData.vehicles.find((item) => normalizeVehicleNumber(item.vehicleNumber) === normalizedVehicleNumber);
    return Boolean(vehicle && Number.isFinite(vehicle.latitude) && Number.isFinite(vehicle.longitude));
  } catch (error) {
    console.error("Could not check live vehicle location while creating trip job", error instanceof Error ? error.message : "unknown error");
    return false;
  }
}

function plannedScheduleFields(trip) {
  const stops = Array.isArray(trip.manualScheduleStops) ? trip.manualScheduleStops : [];
  const loading = stops.find((stop) => stop?.type === "loading") || {};
  const unloading = stops.find((stop) => stop?.type === "unloading") || {};
  return {
    plannedLoadingArrivalDate: String(loading.plannedArrivalDate ?? ""),
    plannedLoadingArrivalTime: String(loading.plannedArrivalTime ?? ""),
    plannedLoadingDepartureDate: String(loading.plannedDepartureDate ?? ""),
    plannedLoadingDepartureTime: String(loading.plannedDepartureTime ?? ""),
    plannedUnloadingArrivalDate: String(unloading.plannedArrivalDate ?? ""),
    plannedUnloadingArrivalTime: String(unloading.plannedArrivalTime ?? ""),
    plannedUnloadingDepartureDate: String(unloading.plannedDepartureDate ?? ""),
    plannedUnloadingDepartureTime: String(unloading.plannedDepartureTime ?? ""),
  };
}

function tripJobFields(tripId, trip) {
  const vehicleNumber = String(trip.vehicleNumber ?? "").trim();
  return {
    tripId: String(trip.tripId ?? tripId),
    tripDocumentId: tripId,
    vehicleNumber,
    normalizedVehicleNumber: normalizeVehicleNumber(vehicleNumber),
    loadingLocation: String(trip.fromLocation ?? ""),
    unloadingLocation: String(trip.toLocation ?? ""),
    loadingPointCoordinates: trip.loadingPointCoordinates ?? null,
    unloadingPointCoordinates: trip.unloadingPointCoordinates ?? null,
    loadingPointRadiusKm: radiusKm(trip.loadingRadius ?? trip.loadingPointRadius),
    unloadingPointRadiusKm: radiusKm(trip.unloadingRadius ?? trip.unloadingPointRadius),
    deliveryDeadline: deadlineTimestamp(trip.deliveryDeadline),
    ...plannedScheduleFields(trip),
  };
}

function jobSnapshot(tripId, trip, eventTime) {
  const fields = tripJobFields(tripId, trip);
  const ready = validCoordinates(fields.loadingPointCoordinates)
    && validCoordinates(fields.unloadingPointCoordinates)
    && fields.deliveryDeadline
    && fields.normalizedVehicleNumber;

  return {
    ...fields,
    queueCreatedAt: queueTimestamp(trip.createdAt, eventTime),
    createdBy: String(trip.createdBy ?? trip.userId ?? ""),
    status: ready ? "queued" : "setup_required",
    phase: "to_loading",
    activatedAt: null,
    phaseChangedAt: null,
    completedAt: null,
    loadingArrivedAt: null,
    loadingDepartedAt: null,
    unloadingArrivedAt: null,
    unloadingDepartedAt: null,
    unloadingEnteredAt: null,
    closedAt: null,
    closedBy: "",
    closedByName: "",
    closeReason: "",
    updatedAt: FieldValue.serverTimestamp(),
  };
}

exports.createTripJob = onDocumentCreated({ document: "trips/{tripId}", secrets: FLEETX_SECRETS }, async (event) => {
  const trip = event.data?.data();
  if (!trip || String(trip.status ?? "confirmed").toLowerCase() === "cancelled") return;

  const snapshot = jobSnapshot(event.params.tripId, trip, event.time);
  if (snapshot.status === "queued" && !(await vehicleHasLiveLocation(snapshot.vehicleNumber))) snapshot.status = "idle";
  const jobReference = db().doc(`jobs/${event.params.tripId}`);
  await db().runTransaction(async (transaction) => {
    const existing = await transaction.get(jobReference);
    if (existing.exists) return;
    transaction.create(jobReference, {
      ...snapshot,
      createdAt: FieldValue.serverTimestamp(),
    });
  });
});

exports.syncTripJob = onDocumentUpdated("trips/{tripId}", async (event) => {
  const before = event.data?.before.data();
  const after = event.data?.after.data();
  if (!before || !after) return;

  const jobReference = db().doc(`jobs/${event.params.tripId}`);
  await db().runTransaction(async (transaction) => {
    const jobDocument = await transaction.get(jobReference);
    if (!jobDocument.exists) return;

    const job = jobDocument.data();
    const plannedSchedule = plannedScheduleFields(after);
    if (TERMINAL_STATUSES.includes(job.status)) {
      transaction.update(jobReference, { ...plannedSchedule, updatedAt: FieldValue.serverTimestamp() });
      return;
    }
    if (String(after.status ?? "confirmed").toLowerCase() === "cancelled") {
      transaction.update(jobReference, {
        ...plannedSchedule,
        status: "cancelled",
        cancelledAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      return;
    }

    const fields = tripJobFields(event.params.tripId, after);
    if (!["queued", "setup_required", "idle"].includes(job.status)) {
      transaction.update(jobReference, { ...fields, updatedAt: FieldValue.serverTimestamp() });
      return;
    }

    const replacement = jobSnapshot(event.params.tripId, after, event.time);
    transaction.set(jobReference, {
      ...job,
      ...fields,
      status: job.status === "idle" ? "idle" : replacement.status,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
});

function timestampMillis(value) {
  if (value && typeof value.toMillis === "function") return value.toMillis();
  const parsed = new Date(value ?? 0).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

exports.evaluateTripJobs = onSchedule({
  schedule: "every 5 minutes",
  timeZone: "Asia/Kolkata",
  timeoutSeconds: 300,
  maxInstances: 1,
  secrets: FLEETX_SECRETS,
}, async () => {
  const database = db();
  const activeJobs = await database.collection("jobs").where("status", "in", ACTIVE_STATUSES).get();
  if (activeJobs.empty) return;

  const jobsByVehicle = new Map();
  activeJobs.docs.forEach((document) => {
    const job = document.data();
    const vehicleKey = job.normalizedVehicleNumber || normalizeVehicleNumber(job.vehicleNumber);
    if (!vehicleKey) return;
    const jobs = jobsByVehicle.get(vehicleKey) ?? [];
    jobs.push({ id: document.id, reference: document.ref, data: job });
    jobsByVehicle.set(vehicleKey, jobs);
  });

  let vehicles = [];
  try {
    vehicles = (await getFleetXLiveData()).vehicles;
  } catch (error) {
    console.error("Trip job monitor could not fetch FleetX locations", error instanceof Error ? error.message : "unknown error");
  }
  const liveVehiclesByNumber = new Map(vehicles.map((vehicle) => [normalizeVehicleNumber(vehicle.vehicleNumber), vehicle]));
  const now = Timestamp.now();

  for (const [vehicleKey, jobs] of jobsByVehicle) {
    jobs.sort((first, second) => timestampMillis(first.data.queueCreatedAt) - timestampMillis(second.data.queueCreatedAt) || first.id.localeCompare(second.id));
    const activeJob = jobs[0];
    const job = activeJob.data;
    const deadline = timestampMillis(job.deliveryDeadline);
    let nextStatus = job.status;
    const currentPhase = job.phase || "to_loading";
    let nextPhase = currentPhase;
    let unloadingEnteredAt = job.unloadingEnteredAt || null;
    let completedAt = job.completedAt || null;
    let loadingArrivedAt = job.loadingArrivedAt || null;
    let loadingDepartedAt = job.loadingDepartedAt || null;
    let unloadingArrivedAt = job.unloadingArrivedAt || null;
    let unloadingDepartedAt = job.unloadingDepartedAt || null;

    if (job.status === "setup_required") continue;
    const vehicle = liveVehiclesByNumber.get(vehicleKey);
    const hasVehicleLocation = Boolean(vehicle && Number.isFinite(vehicle.latitude) && Number.isFinite(vehicle.longitude));
    if (hasVehicleLocation) {
      nextPhase = nextTripPhase(
        currentPhase,
        { lat: vehicle.latitude, lng: vehicle.longitude },
        job.loadingPointCoordinates,
        job.unloadingPointCoordinates,
        Number(job.loadingPointRadiusKm),
        Number(job.unloadingPointRadiusKm),
      );
      if (nextPhase === "loading" && currentPhase === "to_loading") loadingArrivedAt = now;
      if (nextPhase === "in_transit" && currentPhase === "loading") loadingDepartedAt = now;
      if (nextPhase === "unloading" && currentPhase === "in_transit") {
        unloadingEnteredAt = now;
        unloadingArrivedAt = now;
      }
      if (nextPhase === "in_transit" && currentPhase === "unloading") {
        unloadingEnteredAt = null;
        unloadingDepartedAt = now;
      }
      if (nextPhase === "completed") {
        nextStatus = "completed";
        completedAt = now;
        unloadingDepartedAt = now;
      }
    }

    nextStatus = nextJobStatus(nextStatus, deadline, now.toMillis(), hasVehicleLocation);

    if (nextStatus !== job.status || nextPhase !== job.phase || unloadingEnteredAt !== job.unloadingEnteredAt || completedAt !== job.completedAt || loadingArrivedAt !== job.loadingArrivedAt || loadingDepartedAt !== job.loadingDepartedAt || unloadingArrivedAt !== job.unloadingArrivedAt || unloadingDepartedAt !== job.unloadingDepartedAt) {
      let completedDistance = null;
      const completionPoint = hasVehicleLocation && nextStatus === "completed" ? {
        latitude: vehicle.latitude,
        longitude: vehicle.longitude,
        capturedAt: now.toMillis(),
        odometerKm: numberValue(vehicle.totalOdometer),
        phase: nextPhase,
      } : null;
      let completedLoadingDistance = null;
      let completedUnloadingDistance = null;
      if (completionPoint && job.activatedAt && job.vehicleId) {
        const history = await database
          .collection("vehiclePlayback")
          .doc(encodeURIComponent(String(job.vehicleId)))
          .collection("readings")
          .where("capturedAt", ">=", Timestamp.fromMillis(timestampMillis(job.activatedAt)))
          .where("capturedAt", "<=", now)
          .orderBy("capturedAt", "asc")
          .get();
        const startingPoint = job.startingPointCoordinates;
        const initialPoint = validCoordinates(startingPoint) ? [{
          latitude: startingPoint.lat,
          longitude: startingPoint.lng,
          capturedAt: timestampMillis(job.activatedAt),
          odometerKm: null,
        }] : [];
        const distancePoints = [...initialPoint, ...history.docs.map((document) => {
          const point = document.data();
          return {
            latitude: Number(point.latitude),
            longitude: Number(point.longitude),
            capturedAt: timestampMillis(point.capturedAt),
            odometerKm: numberValue(point.odometerKm),
          };
        }), completionPoint];
        completedDistance = calculateTripDistance(distancePoints);
        const loadingEndMillis = timestampMillis(loadingArrivedAt) || timestampMillis(loadingDepartedAt) || timestampMillis(job.activatedAt);
        completedLoadingDistance = calculateTripDistanceInWindow(distancePoints, timestampMillis(job.activatedAt), loadingEndMillis);
        if (timestampMillis(loadingDepartedAt)) {
          completedUnloadingDistance = calculateTripDistanceInWindow(distancePoints, timestampMillis(loadingDepartedAt), timestampMillis(unloadingArrivedAt) || now.toMillis());
        }
      }
      const arrivalPhase = nextPhase === "loading" && currentPhase === "to_loading"
        ? "loading"
        : nextPhase === "unloading" && currentPhase === "in_transit"
          ? "unloading"
          : null;
      const arrivalNotification = arrivalPhase ? database.collection("jobArrivalNotifications").doc() : null;
      await database.runTransaction(async (transaction) => {
        const latest = await transaction.get(activeJob.reference);
        if (!latest.exists || !ACTIVE_STATUSES.includes(latest.data().status) || latest.data().status !== job.status || latest.data().phase !== job.phase) return;
        const update = {
          status: nextStatus,
          phase: nextPhase,
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (!latest.data().activatedAt && hasVehicleLocation && nextStatus !== "setup_required") {
          update.activatedAt = FieldValue.serverTimestamp();
          update.startingPointCoordinates = { lat: vehicle.latitude, lng: vehicle.longitude };
        }
        if (hasVehicleLocation && vehicle.vehicleId) update.vehicleId = String(vehicle.vehicleId);
        if (nextPhase !== job.phase) update.phaseChangedAt = FieldValue.serverTimestamp();
        if (unloadingEnteredAt !== job.unloadingEnteredAt) update.unloadingEnteredAt = unloadingEnteredAt;
        if (loadingArrivedAt !== job.loadingArrivedAt) update.loadingArrivedAt = loadingArrivedAt;
        if (loadingDepartedAt !== job.loadingDepartedAt) update.loadingDepartedAt = loadingDepartedAt;
        if (unloadingArrivedAt !== job.unloadingArrivedAt) update.unloadingArrivedAt = unloadingArrivedAt;
        if (unloadingDepartedAt !== job.unloadingDepartedAt) update.unloadingDepartedAt = unloadingDepartedAt;
        if (nextStatus === "completed") update.completedAt = completedAt;
        if (completionPoint) {
          const latestDistancePoint = latest.data().distanceTrackingLastPoint;
          const latestDistanceAt = timestampMillis(latestDistancePoint?.capturedAt);
          if (latestDistanceAt < completionPoint.capturedAt) {
            const completedDistanceKm = latestDistancePoint
              ? Number(latest.data().actualDistanceKm || 0) + distanceBetweenReadings({
                latitude: Number(latestDistancePoint.latitude),
                longitude: Number(latestDistancePoint.longitude),
                capturedAt: latestDistanceAt,
                odometerKm: numberValue(latestDistancePoint.odometerKm),
              }, completionPoint)
              : completedDistance?.totalKm ?? Number(latest.data().actualDistanceKm || 0);
            update.actualDistanceKm = Number(completedDistanceKm.toFixed(3));
            update.distanceTrackingLastPoint = {
              ...completionPoint,
              capturedAt: Timestamp.fromMillis(completionPoint.capturedAt),
            };
            update.vehicleId = String(vehicle.vehicleId || job.vehicleId || "");
          }
          if (completedLoadingDistance !== null) update.actualDistanceToLoadingKm = Number(completedLoadingDistance.toFixed(3));
          if (completedUnloadingDistance !== null) update.actualDistanceToUnloadingKm = Number(completedUnloadingDistance.toFixed(3));
        }
        transaction.update(activeJob.reference, update);
        if (arrivalNotification && arrivalPhase) transaction.create(arrivalNotification, {
          jobId: activeJob.id,
          tripId: String(job.tripId ?? activeJob.id),
          vehicleNumber: String(job.vehicleNumber ?? ""),
          phase: arrivalPhase,
          location: String(arrivalPhase === "loading" ? job.loadingLocation ?? "" : job.unloadingLocation ?? ""),
          createdAt: FieldValue.serverTimestamp(),
        });
      });
    }
  }
});

exports.getTripJobLocationStatuses = onCall({ secrets: FLEETX_SECRETS }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to check job vehicle locations.");
  const jobIds = request.data?.jobIds;
  if (!Array.isArray(jobIds) || jobIds.length > 1000 || jobIds.some((jobId) => typeof jobId !== "string" || !jobId.trim())) {
    throw new HttpsError("invalid-argument", "A list of job IDs is required.");
  }

  const profile = await db().doc(`users/${request.auth.uid}`).get();
  const user = profile.data() || {};
  const isAdmin = user.isAdmin === true || user.role === "admin";
  const jobSnapshots = await Promise.all([...new Set(jobIds)].map((jobId) => db().doc(`jobs/${jobId}`).get()));
  if (jobSnapshots.some((job) => !job.exists)) throw new HttpsError("not-found", "A job could not be found.");
  if (!isAdmin && jobSnapshots.some((job) => job.data().createdBy !== request.auth.uid)) {
    throw new HttpsError("permission-denied", "You do not have access to every requested job.");
  }

  let vehicles = [];
  try {
    vehicles = (await getFleetXLiveData()).vehicles;
  } catch (error) {
    console.error("Could not check FleetX locations for Jobs page", error instanceof Error ? error.message : "unknown error");
  }
  const vehiclesByNumber = new Map(vehicles.map((vehicle) => [normalizeVehicleNumber(vehicle.vehicleNumber), vehicle]));
  const lastLocations = Object.fromEntries(jobSnapshots.map((job) => {
    const vehicle = vehiclesByNumber.get(job.data().normalizedVehicleNumber || normalizeVehicleNumber(job.data().vehicleNumber));
    const hasLocation = vehicle && Number.isFinite(vehicle.latitude) && Number.isFinite(vehicle.longitude);
    return [job.id, hasLocation ? `${vehicle.latitude.toFixed(4)}, ${vehicle.longitude.toFixed(4)}` : "Not available"];
  }));
  const statuses = Object.fromEntries(Object.entries(lastLocations).map(([jobId, location]) => [jobId, location !== "Not available"]));
  return { statuses, lastLocations };
});

exports.closeTripJob = onCall({ secrets: FLEETX_SECRETS }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to close a job.");
  const profile = await db().doc(`users/${request.auth.uid}`).get();
  const user = profile.data() || {};
  if (user.isAdmin !== true && user.role !== "admin") throw new HttpsError("permission-denied", "Administrator access is required.");

  const jobId = typeof request.data?.jobId === "string" ? request.data.jobId.trim() : "";
  const reason = typeof request.data?.reason === "string" ? request.data.reason.trim() : "";
  if (!jobId || !reason || reason.length > 1000) throw new HttpsError("invalid-argument", "A job and a closure reason of at most 1000 characters are required.");

  const jobReference = db().doc(`jobs/${jobId}`);
  const currentJob = await jobReference.get();
  if (!currentJob.exists) throw new HttpsError("not-found", "Job not found.");
  if (TERMINAL_STATUSES.includes(currentJob.data().status)) throw new HttpsError("failed-precondition", "This job is already closed.");
  if (!(await vehicleHasLiveLocation(currentJob.data().vehicleNumber))) throw new HttpsError("failed-precondition", "This job cannot be closed while its vehicle is offline.");
  await db().runTransaction(async (transaction) => {
    const job = await transaction.get(jobReference);
    if (!job.exists) throw new HttpsError("not-found", "Job not found.");
    if (TERMINAL_STATUSES.includes(job.data().status)) throw new HttpsError("failed-precondition", "This job is already closed.");
    if (job.data().vehicleNumber !== currentJob.data().vehicleNumber) throw new HttpsError("failed-precondition", "The vehicle assignment changed. Refresh and try again.");
    transaction.update(jobReference, {
      status: "closed",
      phase: "closed",
      closeReason: reason,
      closedBy: request.auth.uid,
      closedByName: String(user.assigneeName ?? request.auth.token.name ?? request.auth.token.email ?? "Administrator"),
      closedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  return { success: true };
});
