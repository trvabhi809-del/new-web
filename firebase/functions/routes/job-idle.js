const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { getApps, initializeApp } = require("firebase-admin/app");
const { FieldValue, Timestamp, getFirestore } = require("firebase-admin/firestore");
const { FLEETX_SECRETS, getFleetXLiveData } = require("./fleetx");
const { normalizeVehicleNumber } = require("./job-logic");
const {
  FINAL_ALERT_ROUND,
  IDLE_ALERT_THRESHOLD_MS,
  idleAlertId,
  isVehicleMoving,
  shouldReopenAlert,
} = require("./job-idle-logic");

const RUNNING_STATUSES = ["ongoing", "delayed"];
const PENDING_ALERT_STATUSES = ["open", "awaiting_movement"];
const MAX_EXPECTED_MOVE_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;

function db() {
  const app = getApps().find((candidate) => candidate.name === "[DEFAULT]") ?? initializeApp();
  return getFirestore(app);
}

function millisOf(value) {
  return value && typeof value.toMillis === "function" ? value.toMillis() : null;
}

exports.evaluateJobIdleAlerts = onSchedule({
  schedule: "every 5 minutes",
  timeZone: "Asia/Kolkata",
  timeoutSeconds: 300,
  maxInstances: 1,
  secrets: FLEETX_SECRETS,
}, async () => {
  const database = db();
  const [runningJobs, pendingAlerts] = await Promise.all([
    database.collection("jobs").where("status", "in", RUNNING_STATUSES).get(),
    database.collection("jobIdleAlerts").where("status", "in", PENDING_ALERT_STATUSES).get(),
  ]);
  if (runningJobs.empty && pendingAlerts.empty) return;

  let vehicles;
  try {
    vehicles = (await getFleetXLiveData()).vehicles;
  } catch (error) {
    console.error("Idle alert monitor could not fetch FleetX locations", error instanceof Error ? error.message : "unknown error");
    return;
  }
  const vehiclesByNumber = new Map(vehicles.map((vehicle) => [normalizeVehicleNumber(vehicle.vehicleNumber), vehicle]));
  const nowTimestamp = Timestamp.now();
  const nowMillis = nowTimestamp.toMillis();
  const idleSinceByJob = new Map();

  for (const document of runningJobs.docs) {
    const job = document.data();
    let idleSinceMillis = millisOf(job.idleSince);
    idleSinceByJob.set(document.id, idleSinceMillis);

    const vehicle = vehiclesByNumber.get(job.normalizedVehicleNumber || normalizeVehicleNumber(job.vehicleNumber));
    if (!vehicle || !Number.isFinite(vehicle.latitude) || !Number.isFinite(vehicle.longitude)) continue;

    if (isVehicleMoving(vehicle, job.idleAnchor)) {
      if (idleSinceMillis !== null || job.idleAnchor) await document.ref.update({ idleSince: null, idleAnchor: null });
      idleSinceByJob.set(document.id, null);
      continue;
    }

    if (idleSinceMillis === null) {
      await document.ref.update({ idleSince: nowTimestamp, idleAnchor: { lat: vehicle.latitude, lng: vehicle.longitude } });
      idleSinceByJob.set(document.id, nowMillis);
      continue;
    }

    if (nowMillis - idleSinceMillis < IDLE_ALERT_THRESHOLD_MS) continue;

    const alertReference = database.doc(`jobIdleAlerts/${idleAlertId(document.id, idleSinceMillis)}`);
    await database.runTransaction(async (transaction) => {
      if ((await transaction.get(alertReference)).exists) return;
      transaction.create(alertReference, {
        jobId: document.id,
        tripId: String(job.tripId ?? document.id),
        vehicleNumber: String(job.vehicleNumber ?? ""),
        loadingLocation: String(job.loadingLocation ?? ""),
        unloadingLocation: String(job.unloadingLocation ?? ""),
        createdBy: String(job.createdBy ?? ""),
        lastLocation: `${vehicle.latitude.toFixed(4)}, ${vehicle.longitude.toFixed(4)}`,
        idleSince: Timestamp.fromMillis(idleSinceMillis),
        idleSinceMillis,
        round: 1,
        status: "open",
        responses: [],
        latestReason: "",
        expectedMoveAt: null,
        expectedMoveAtMillis: null,
        reopenedAt: null,
        resolvedAt: null,
        resolvedReason: "",
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
  }

  for (const document of pendingAlerts.docs) {
    const alert = document.data();
    const jobIsRunning = idleSinceByJob.has(alert.jobId);
    const stillIdle = jobIsRunning && idleSinceByJob.get(alert.jobId) === alert.idleSinceMillis;

    if (!stillIdle) {
      await document.ref.update({
        status: "resolved",
        resolvedReason: jobIsRunning ? "vehicle_moved" : "job_ended",
        resolvedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      continue;
    }

    if (shouldReopenAlert(alert, nowMillis, stillIdle)) {
      await database.runTransaction(async (transaction) => {
        const latest = await transaction.get(document.ref);
        if (!latest.exists || latest.data().status !== "awaiting_movement") return;
        transaction.update(document.ref, {
          status: "open",
          round: Number(latest.data().round) + 1,
          reopenedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
    }
  }
});

exports.submitJobIdleReason = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to submit a delay reason.");
  const alertId = request.data?.alertId;
  const reason = typeof request.data?.reason === "string" ? request.data.reason.trim() : "";
  const expectedMoveAtMillis = request.data?.expectedMoveAtMillis;
  if (typeof alertId !== "string" || !alertId.trim() || alertId.includes("/")) throw new HttpsError("invalid-argument", "A valid alert is required.");
  if (reason.length < 3 || reason.length > 1000) throw new HttpsError("invalid-argument", "Enter a reason between 3 and 1000 characters.");

  const database = db();
  const profile = (await database.doc(`users/${request.auth.uid}`).get()).data() || {};
  const isAdmin = profile.isAdmin === true || profile.role === "admin";
  const submittedByName = String(profile.assigneeName || request.auth.token.name || request.auth.token.email || "User");
  const alertReference = database.doc(`jobIdleAlerts/${alertId}`);

  await database.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(alertReference);
    if (!snapshot.exists) throw new HttpsError("not-found", "This alert no longer exists.");
    const alert = snapshot.data();
    if (!isAdmin && alert.createdBy !== request.auth.uid) throw new HttpsError("permission-denied", "You do not have access to this alert.");
    if (alert.status !== "open") throw new HttpsError("failed-precondition", "A reason has already been recorded or the alert is closed.");

    const round = Number(alert.round) || 1;
    const isFinalRound = round >= FINAL_ALERT_ROUND;
    const nowMillis = Date.now();
    let expectedTimestamp = null;
    if (!isFinalRound) {
      if (!Number.isFinite(expectedMoveAtMillis) || expectedMoveAtMillis <= nowMillis || expectedMoveAtMillis > nowMillis + MAX_EXPECTED_MOVE_AHEAD_MS) {
        throw new HttpsError("invalid-argument", "Choose a future date and time within 30 days for the vehicle to move.");
      }
      expectedTimestamp = Timestamp.fromMillis(expectedMoveAtMillis);
    }

    const response = {
      round,
      reason,
      expectedMoveAt: expectedTimestamp,
      submittedBy: request.auth.uid,
      submittedByName,
      submittedAt: Timestamp.now(),
    };
    transaction.update(alertReference, {
      responses: FieldValue.arrayUnion(response),
      latestReason: reason,
      status: isFinalRound ? "answered" : "awaiting_movement",
      ...(isFinalRound ? {} : { expectedMoveAt: expectedTimestamp, expectedMoveAtMillis }),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  return { success: true };
});
