const IDLE_ALERT_THRESHOLD_MS = 60 * 60 * 1000;
const ESCALATION_THRESHOLD_MS = 120 * 60 * 1000;
const DEFAULT_STATIONARY_DISTANCE_METERS = 200;
const DEFAULT_MAX_GPS_ACCURACY_METERS = 100;
const DEFAULT_MOVING_SPEED_KMPH = 3;
const DEFAULT_REMINDER_INTERVAL_MINUTES = 15;
const GPS_FIX_MAX_AGE_MS = 15 * 60 * 1000;

function distanceMeters(first, second) {
  const radians = (value) => value * Math.PI / 180;
  const latitudeDelta = radians(second.latitude - first.latitude);
  const longitudeDelta = radians(second.longitude - first.longitude);
  const latitudeOne = radians(first.latitude);
  const latitudeTwo = radians(second.latitude);
  const haversine = Math.min(1, Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(latitudeOne) * Math.cos(latitudeTwo) * Math.sin(longitudeDelta / 2) ** 2);
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

function isValidFix(vehicle, maxAccuracyMeters) {
  if (!Number.isFinite(vehicle?.latitude) || !Number.isFinite(vehicle?.longitude)
    || vehicle.latitude < -90 || vehicle.latitude > 90
    || vehicle.longitude < -180 || vehicle.longitude > 180) return false;
  return !Number.isFinite(vehicle.accuracyMeters) || vehicle.accuracyMeters <= maxAccuracyMeters;
}

function isGpsAvailable(vehicle, nowMillis, maxAccuracyMeters) {
  if (!vehicle || !isValidFix(vehicle, maxAccuracyMeters)) return false;
  const status = String(vehicle.status ?? "").toLowerCase();
  if (/offline|disconnected|no signal|gps (lost|unavailable|disconnected)|invalid gps/.test(status)) return false;
  return !Number.isFinite(vehicle.gpsTimestampMillis)
    || (vehicle.gpsTimestampMillis <= nowMillis + 60_000
      && nowMillis - vehicle.gpsTimestampMillis <= GPS_FIX_MAX_AGE_MS);
}

function hasConfirmedMovement(vehicle, movementAnchor, config) {
  if (Number(vehicle.speed) >= config.movingSpeedKmph) return true;
  if (!movementAnchor) return false;
  const accuracyMargin = Math.max(0, Number(vehicle.accuracyMeters) || 0)
    + Math.max(0, Number(movementAnchor.accuracyMeters) || 0);
  return distanceMeters(vehicle, movementAnchor) > config.stationaryDistanceMeters + accuracyMargin;
}

function idleAlertId(jobId, idleStartedAtMillis) {
  return `${jobId}_${idleStartedAtMillis}`;
}

function getAlertLevel(idleDurationMs) {
  if (idleDurationMs < IDLE_ALERT_THRESHOLD_MS) return null;
  return idleDurationMs >= ESCALATION_THRESHOLD_MS ? 2 : 1;
}

module.exports = {
  DEFAULT_MAX_GPS_ACCURACY_METERS,
  DEFAULT_MOVING_SPEED_KMPH,
  DEFAULT_REMINDER_INTERVAL_MINUTES,
  DEFAULT_STATIONARY_DISTANCE_METERS,
  ESCALATION_THRESHOLD_MS,
  IDLE_ALERT_THRESHOLD_MS,
  distanceMeters,
  getAlertLevel,
  hasConfirmedMovement,
  idleAlertId,
  isGpsAvailable,
  isValidFix,
};
