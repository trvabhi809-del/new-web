const { distanceKm } = require("./job-logic");

const IDLE_ALERT_THRESHOLD_MS = 60 * 60 * 1000;
const MOVING_SPEED_KMPH = 3;
const MOVING_DISTANCE_KM = 0.2;
const FINAL_ALERT_ROUND = 2;

function isVehicleMoving(vehicle, idleAnchor) {
  if (Number(vehicle.speed) >= MOVING_SPEED_KMPH) return true;
  if (!idleAnchor || !Number.isFinite(idleAnchor.lat) || !Number.isFinite(idleAnchor.lng)) return false;
  return distanceKm({ lat: vehicle.latitude, lng: vehicle.longitude }, idleAnchor) >= MOVING_DISTANCE_KM;
}

function idleAlertId(jobId, idleSinceMillis) {
  return `${jobId}_${idleSinceMillis}`;
}

function shouldReopenAlert(alert, nowMillis, stillIdle) {
  return alert.status === "awaiting_movement"
    && stillIdle
    && Number(alert.round) < FINAL_ALERT_ROUND
    && Number(alert.expectedMoveAtMillis) <= nowMillis;
}

module.exports = {
  FINAL_ALERT_ROUND,
  IDLE_ALERT_THRESHOLD_MS,
  idleAlertId,
  isVehicleMoving,
  shouldReopenAlert,
};
