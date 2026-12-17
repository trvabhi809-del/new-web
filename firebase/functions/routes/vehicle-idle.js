const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { getApps, initializeApp } = require("firebase-admin/app");
const { FieldValue, Timestamp, getFirestore } = require("firebase-admin/firestore");
const { FLEETX_SECRETS, getFleetXLiveData } = require("./fleetx");
const { normalizeVehicleNumber } = require("./job-logic");
const {
  DEFAULT_MAX_GPS_ACCURACY_METERS,
  DEFAULT_MOVING_SPEED_KMPH,
  DEFAULT_REMINDER_INTERVAL_MINUTES,
  DEFAULT_STATIONARY_DISTANCE_METERS,
  getAlertLevel,
  hasConfirmedMovement,
  idleAlertId,
  isGpsAvailable,
} = require("./vehicle-idle-logic");

const ACTIVE_JOB_STATUSES = ["ongoing", "delayed", "idle"];
const ACTIVE_JOB_PHASES = ["to_loading", "loading", "in_transit", "unloading"];
const LIVE_ALERT_STATUSES = ["active", "escalated", "overdue"];
const MAX_EXPECTED_MOVE_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;

function db() {
  const app = getApps().find((candidate) => candidate.name === "[DEFAULT]") ?? initializeApp();
  return getFirestore(app);
}

function millisOf(value) {
  return value && typeof value.toMillis === "function" ? value.toMillis() : null;
}

function normalizedConfig(data = {}) {
  const boundedNumber = (value, fallback, minimum, maximum) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, number)) : fallback;
  };
  return {
    stationaryDistanceMeters: boundedNumber(data.stationaryDistanceMeters, DEFAULT_STATIONARY_DISTANCE_METERS, 50, 2000),
    maxGpsAccuracyMeters: boundedNumber(data.maxGpsAccuracyMeters, DEFAULT_MAX_GPS_ACCURACY_METERS, 10, 500),
    movingSpeedKmph: boundedNumber(data.movingSpeedKmph, DEFAULT_MOVING_SPEED_KMPH, 1, 15),
    reminderIntervalMinutes: boundedNumber(data.reminderIntervalMinutes, DEFAULT_REMINDER_INTERVAL_MINUTES, 5, 240),
  };
}

function locationLabel(vehicle) {
  return `${vehicle.latitude.toFixed(5)}, ${vehicle.longitude.toFixed(5)}`;
}

async function writeMovementEvent(database, jobId, trip, vehicleNumber, eventType, location, at) {
  const historyId = `${jobId}_${eventType}_${at}`;
  await database.doc(`vehicleMovementHistory/${historyId}`).create({
    jobId,
    tripDocumentId: String(trip.documentId ?? ""),
    tripId: String(trip.tripId ?? trip.id ?? ""),
    vehicleNumber,
    eventType,
    location,
    occurredAt: Timestamp.fromMillis(at),
    createdAt: FieldValue.serverTimestamp(),
  }).catch((error) => {
    if (error.code !== 6 && error.code !== "already-exists") throw error;
  });
}

exports.evaluateVehicleIdleAlerts = onSchedule({
  schedule: "every 5 minutes",
  timeZone: "Asia/Kolkata",
  timeoutSeconds: 300,
  maxInstances: 1,
  secrets: FLEETX_SECRETS,
}, async () => {
  const database = db();
  const configSnapshot = await database.doc("vehicleIdleConfig/settings").get();
  const config = normalizedConfig(configSnapshot.data());
  const jobsSnapshot = await database.collection("jobs")
    .where("status", "in", ACTIVE_JOB_STATUSES)
    .get();
  const activeJobs = jobsSnapshot.docs.filter((job) => ACTIVE_JOB_PHASES.includes(String(job.data().phase)));
  const tripSnapshots = await Promise.all(activeJobs.map((job) =>
    database.doc(`trips/${job.data().tripDocumentId || job.id}`).get()));
  const watched = activeJobs.flatMap((job, index) => {
    const trip = tripSnapshots[index];
    if (!trip.exists) return [];
    const tripData = trip.data();
    return [{
      jobId: job.id,
      job: job.data(),
      tripDocumentId: trip.id,
      trip: { ...tripData, documentId: trip.id, tripId: tripData.tripId ?? tripData.id },
    }];
  });
  const activeAlertsSnapshot = await database.collection("vehicleIdleAlerts")
    .where("alertStatus", "in", LIVE_ALERT_STATUSES)
    .get();
  const activeAlertsByJob = new Map();
  for (const alertDocument of activeAlertsSnapshot.docs) {
    const alert = alertDocument.data();
    const alerts = activeAlertsByJob.get(alert.jobId) ?? [];
    alerts.push({ ref: alertDocument.ref, data: alert });
    activeAlertsByJob.set(alert.jobId, alerts);
  }

  if (!watched.length && activeAlertsSnapshot.empty) {
    const monitoredStates = await database.collection("vehicleIdleMonitorState")
      .where("monitoringStatus", "==", "active")
      .get();
    await Promise.all(monitoredStates.docs.map((state) => state.ref.update({
      monitoringStatus: "inactive",
      updatedAt: FieldValue.serverTimestamp(),
    })));
    return;
  }

  let liveVehicles;
  let gpsFetchError = false;
  try {
    liveVehicles = (await getFleetXLiveData()).vehicles;
  } catch (error) {
    gpsFetchError = true;
    console.error("Vehicle idle monitor could not fetch FleetX GPS data", error instanceof Error ? error.message : "unknown error");
    liveVehicles = [];
  }

  const nowMillis = Date.now();
  const liveVehiclesByNumber = new Map(liveVehicles.map((vehicle) => [
    normalizeVehicleNumber(vehicle.vehicleNumber),
    vehicle,
  ]));
  const stateByJobId = new Map();

  for (const watch of watched) {
    const stateReference = database.doc(`vehicleIdleMonitorState/${watch.jobId}`);
    const stateSnapshot = await stateReference.get();
    const previousState = stateSnapshot.exists ? stateSnapshot.data() : {};
    const previousMovementAt = millisOf(previousState.lastMovementAt);
    const vehicleNumber = String(watch.job.vehicleNumber ?? watch.trip.vehicleNumber ?? "");
    const vehicle = liveVehiclesByNumber.get(
      watch.job.normalizedVehicleNumber || normalizeVehicleNumber(vehicleNumber),
    );
    const gpsAvailable = !gpsFetchError
      && isGpsAvailable(vehicle, nowMillis, config.maxGpsAccuracyMeters);

    if (!gpsAvailable) {
      stateByJobId.set(watch.jobId, {
        ...previousState,
        gpsStatus: "unavailable",
        lastMovementAt: previousMovementAt,
      });
      await stateReference.set({
        jobId: watch.jobId,
        monitoringStatus: "active",
        tripDocumentId: watch.tripDocumentId,
        tripId: String(watch.trip.tripId ?? ""),
        vehicleNumber,
        gpsStatus: "unavailable",
        gpsErrorAt: FieldValue.serverTimestamp(),
        ...(previousState.gpsStatus !== "unavailable" ? { gpsUnavailableSince: FieldValue.serverTimestamp() } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });

      if (previousState.gpsStatus !== "unavailable") {
        await writeMovementEvent(database, watch.jobId, watch.trip, vehicleNumber, "gps_unavailable", String(previousState.lastKnownLocation ?? ""), nowMillis);
      }
      continue;
    }

    const point = {
      latitude: vehicle.latitude,
      longitude: vehicle.longitude,
      accuracyMeters: Number.isFinite(vehicle.accuracyMeters) ? vehicle.accuracyMeters : null,
    };
    const anchor = previousState.movementAnchor ?? null;
    const initialFix = !previousMovementAt || !anchor;
    const movementConfirmed = !initialFix && hasConfirmedMovement(vehicle, anchor, config);
    const lastMovementAt = initialFix || movementConfirmed ? nowMillis : previousMovementAt;
    const movementAnchor = initialFix || movementConfirmed ? point : anchor;
    const location = locationLabel(vehicle);
    stateByJobId.set(watch.jobId, { ...previousState, gpsStatus: "available", lastMovementAt });

    await stateReference.set({
      jobId: watch.jobId,
      monitoringStatus: "active",
      tripDocumentId: watch.tripDocumentId,
      tripId: String(watch.trip.tripId ?? ""),
      vehicleNumber,
      gpsStatus: "available",
      lastFixAt: FieldValue.serverTimestamp(),
      gpsTimestampMillis: Number.isFinite(vehicle.gpsTimestampMillis) ? vehicle.gpsTimestampMillis : null,
      lastKnownLocation: location,
      lastMovementAt: Timestamp.fromMillis(lastMovementAt),
      movementAnchor,
      updatedAt: FieldValue.serverTimestamp(),
      ...(previousState.gpsStatus === "unavailable" ? { gpsRestoredAt: FieldValue.serverTimestamp() } : {}),
    }, { merge: true });

    if (previousState.gpsStatus === "unavailable") {
      await writeMovementEvent(database, watch.jobId, watch.trip, vehicleNumber, "gps_restored", location, nowMillis);
    }
    if (initialFix || movementConfirmed) {
      await writeMovementEvent(
        database, watch.jobId, watch.trip, vehicleNumber,
        initialFix ? "monitoring_started" : "movement_confirmed", location, nowMillis,
      );
    }

    const idleDurationMs = Math.max(0, nowMillis - lastMovementAt);
    const alertLevel = getAlertLevel(idleDurationMs);
    if (alertLevel === null) continue;

    const alertId = idleAlertId(watch.jobId, lastMovementAt);
    const alertReference = database.doc(`vehicleIdleAlerts/${alertId}`);
    const existingAlert = await alertReference.get();
    if (!existingAlert.exists) {
      await alertReference.create({
        jobId: watch.jobId,
        tripDocumentId: watch.tripDocumentId,
        tripId: String(watch.trip.tripId ?? ""),
        vehicleNumber,
        lastKnownLocation: location,
        lastMovementAt: Timestamp.fromMillis(lastMovementAt),
        idleStartedAt: Timestamp.fromMillis(lastMovementAt),
        idleDurationMs,
        reasonForDelay: "",
        expectedMovementAt: null,
        submittedBy: "",
        submittedAt: null,
        reasonSubmitted: false,
        alertStatus: alertLevel === 2 ? "escalated" : "active",
        escalationLevel: alertLevel,
        gpsStatus: "available",
        snoozedUntil: null,
        resolvedAt: null,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else {
      const currentAlert = existingAlert.data();
      const expectedMovementAt = millisOf(currentAlert.expectedMovementAt);
      const currentAlertLevel = getAlertLevel(idleDurationMs);
      const alertStatus = expectedMovementAt !== null && expectedMovementAt < nowMillis
        ? "overdue"
        : currentAlertLevel === 2 ? "escalated" : currentAlert.alertStatus;
      await alertReference.update({
        lastKnownLocation: location,
        idleDurationMs,
        gpsStatus: "available",
        alertStatus,
        escalationLevel: currentAlertLevel ?? Number(currentAlert.escalationLevel ?? 1),
        ...(alertStatus === "overdue" && currentAlert.overdueAt == null ? { overdueAt: FieldValue.serverTimestamp() } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
  }

  for (const [jobId, alerts] of activeAlertsByJob) {
    const watch = watched.find((entry) => entry.jobId === jobId);
    const state = stateByJobId.get(jobId);
    for (const { ref: alertReference, data: alert } of alerts) {
      const idleStartedAt = millisOf(alert.idleStartedAt);
      if (!watch) {
        await alertReference.update({
          alertStatus: "resolved",
          resolvedReason: "trip_no_longer_active",
          resolvedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        continue;
      }

      if (state?.lastMovementAt && state.lastMovementAt > (idleStartedAt ?? 0)) {
        await alertReference.update({
          alertStatus: "resolved",
          resolvedReason: "vehicle_moved",
          resolvedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        continue;
      }

      const expectedMovementAt = millisOf(alert.expectedMovementAt);
      const idleDurationMs = idleStartedAt ? nowMillis - idleStartedAt : 0;
      const alertLevel = getAlertLevel(idleDurationMs);
      const alertStatus = expectedMovementAt !== null && expectedMovementAt < nowMillis
        ? "overdue"
        : alertLevel === 2 ? "escalated" : alert.alertStatus;
      if (alertStatus !== alert.alertStatus || (state && state.gpsStatus !== alert.gpsStatus)) {
        await alertReference.update({
          alertStatus,
          escalationLevel: alertLevel ?? Number(alert.escalationLevel ?? 1),
          gpsStatus: state?.gpsStatus ?? "unavailable",
          ...(alertStatus === "overdue" && alert.overdueAt == null ? { overdueAt: FieldValue.serverTimestamp() } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }
  }

  const monitoredStates = await database.collection("vehicleIdleMonitorState")
    .where("monitoringStatus", "==", "active")
    .get();
  const activeJobIds = new Set(watched.map((watch) => watch.jobId));
  await Promise.all(monitoredStates.docs
    .filter((state) => !activeJobIds.has(state.id))
    .map((state) => state.ref.update({
      monitoringStatus: "inactive",
      updatedAt: FieldValue.serverTimestamp(),
    })));
});

async function isAuthorizedForTrip(database, uid, tripDocumentId) {
  const [profileSnapshot, tripSnapshot] = await Promise.all([
    database.doc(`users/${uid}`).get(),
    database.doc(`trips/${tripDocumentId}`).get(),
  ]);
  if (!tripSnapshot.exists) throw new HttpsError("not-found", "Trip not found.");
  const profile = profileSnapshot.data() || {};
  const trip = tripSnapshot.data();
  const admin = profile.isAdmin === true || profile.role === "admin";
  const owner = trip.createdBy === uid || trip.userId === uid;
  if (!admin && !owner) throw new HttpsError("permission-denied", "You do not have access to this trip.");
  return { admin, profile, trip };
}

function safeTripDocumentId(value) {
  return typeof value === "string" && value.trim() && !value.includes("/") ? value.trim() : null;
}

exports.addTripComment = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to add a trip comment.");
  const tripDocumentId = safeTripDocumentId(request.data?.tripDocumentId);
  const message = typeof request.data?.message === "string" ? request.data.message.trim() : "";
  const location = typeof request.data?.location === "string" ? request.data.location.trim() : "";
  const expectedMovementAtMillis = request.data?.expectedMovementAtMillis;
  if (!tripDocumentId || message.length < 1 || message.length > 2000 || location.length < 1 || location.length > 200) {
    throw new HttpsError("invalid-argument", "Enter a comment, the submission location, and a valid trip.");
  }
  if (expectedMovementAtMillis !== null && expectedMovementAtMillis !== undefined
    && (!Number.isFinite(expectedMovementAtMillis) || expectedMovementAtMillis < Date.now()
      || expectedMovementAtMillis > Date.now() + MAX_EXPECTED_MOVE_AHEAD_MS)) {
    throw new HttpsError("invalid-argument", "Expected movement must be within the next 30 days.");
  }

  const database = db();
  const { profile, trip } = await isAuthorizedForTrip(database, request.auth.uid, tripDocumentId);
  const commentReference = database.collection("tripComments").doc();
  const displayName = String(profile.assigneeName || profile.name || request.auth.token.name
    || request.auth.token.email || "Fleet User");
  await commentReference.create({
    tripDocumentId,
    tripId: String(trip.tripId ?? trip.id ?? tripDocumentId),
    vehicleNumber: String(trip.vehicleNumber ?? ""),
    authorId: request.auth.uid,
    authorName: displayName,
    location,
    message,
    expectedMovementAt: Number.isFinite(expectedMovementAtMillis) ? Timestamp.fromMillis(expectedMovementAtMillis) : null,
    source: "user",
    createdAt: FieldValue.serverTimestamp(),
  });
  return { success: true, commentId: commentReference.id };
});

exports.submitVehicleIdleReason = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to submit a delay reason.");
  const alertId = typeof request.data?.alertId === "string" ? request.data.alertId.trim() : "";
  const reason = typeof request.data?.reasonForDelay === "string" ? request.data.reasonForDelay.trim() : "";
  const expectedMovementAtMillis = request.data?.expectedMovementAtMillis;
  if (!alertId || alertId.includes("/") || reason.length < 3 || reason.length > 1000) {
    throw new HttpsError("invalid-argument", "Enter a reason between 3 and 1000 characters.");
  }
  if (!Number.isFinite(expectedMovementAtMillis) || expectedMovementAtMillis <= Date.now()
    || expectedMovementAtMillis > Date.now() + MAX_EXPECTED_MOVE_AHEAD_MS) {
    throw new HttpsError("invalid-argument", "Choose a future movement date within 30 days.");
  }

  const database = db();
  const alertReference = database.doc(`vehicleIdleAlerts/${alertId}`);
  const snapshot = await alertReference.get();
  if (!snapshot.exists) throw new HttpsError("not-found", "This idle alert no longer exists.");
  const alert = snapshot.data();
  const { profile } = await isAuthorizedForTrip(database, request.auth.uid, alert.tripDocumentId);
  if (!LIVE_ALERT_STATUSES.includes(alert.alertStatus)) {
    throw new HttpsError("failed-precondition", "This idle alert is no longer active.");
  }
  if (alert.reasonSubmitted) throw new HttpsError("failed-precondition", "A delay reason has already been submitted for this idle event.");

  const submittedAt = Timestamp.now();
  const expectedMovementAt = Timestamp.fromMillis(expectedMovementAtMillis);
  const commentReference = database.collection("tripComments").doc();
  const authorName = String(profile.assigneeName || profile.name || request.auth.token.name
    || request.auth.token.email || "Fleet User");
  await database.runTransaction(async (transaction) => {
    const latestSnapshot = await transaction.get(alertReference);
    if (!latestSnapshot.exists || !LIVE_ALERT_STATUSES.includes(latestSnapshot.data().alertStatus)) {
      throw new HttpsError("failed-precondition", "This idle alert is no longer active.");
    }
    if (latestSnapshot.data().reasonSubmitted) {
      throw new HttpsError("failed-precondition", "A delay reason has already been submitted for this idle event.");
    }
    transaction.update(alertReference, {
      reasonForDelay: reason,
      expectedMovementAt,
      submittedBy: request.auth.uid,
      submittedByName: authorName,
      submittedAt,
      reasonSubmitted: true,
      alertStatus: expectedMovementAtMillis < Date.now() ? "overdue" : latestSnapshot.data().alertStatus,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(commentReference, {
      tripDocumentId: alert.tripDocumentId,
      tripId: alert.tripId,
      vehicleNumber: alert.vehicleNumber,
      authorId: request.auth.uid,
      authorName,
      location: alert.lastKnownLocation || "Location unavailable",
      message: reason,
      expectedMovementAt,
      source: "vehicle_idle_alert",
      idleAlertId: alertId,
      createdAt: submittedAt,
    });
  });
  return { success: true };
});

exports.snoozeVehicleIdleAlert = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to snooze this alert.");
  const alertId = typeof request.data?.alertId === "string" ? request.data.alertId.trim() : "";
  if (!alertId || alertId.includes("/")) throw new HttpsError("invalid-argument", "A valid alert is required.");
  const database = db();
  const alertReference = database.doc(`vehicleIdleAlerts/${alertId}`);
  const snapshot = await alertReference.get();
  if (!snapshot.exists) throw new HttpsError("not-found", "This idle alert no longer exists.");
  const alert = snapshot.data();
  await isAuthorizedForTrip(database, request.auth.uid, alert.tripDocumentId);
  if (!LIVE_ALERT_STATUSES.includes(alert.alertStatus)) {
    throw new HttpsError("failed-precondition", "This idle alert is no longer active.");
  }
  const settings = await database.doc("vehicleIdleConfig/settings").get();
  const config = normalizedConfig(settings.data());
  const snoozedUntil = Timestamp.fromMillis(Date.now() + config.reminderIntervalMinutes * 60 * 1000);
  await alertReference.update({ snoozedUntil, updatedAt: FieldValue.serverTimestamp() });
  return { success: true, snoozedUntilMillis: snoozedUntil.toMillis() };
});
