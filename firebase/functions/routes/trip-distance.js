const MAX_TRACKED_GAP_MS = 30 * 60 * 1000;
const MAX_VEHICLE_SPEED_KMH = 150;
const ODOMETER_TOLERANCE_KM = 2;

function validPoint(point) {
  return point
    && Number.isFinite(point.latitude)
    && Number.isFinite(point.longitude)
    && point.latitude >= -90
    && point.latitude <= 90
    && point.longitude >= -180
    && point.longitude <= 180
    && Number.isFinite(point.capturedAt);
}

function gpsDistanceKm(first, second) {
  const radians = (value) => value * Math.PI / 180;
  const latitudeDifference = radians(second.latitude - first.latitude);
  const longitudeDifference = radians(second.longitude - first.longitude);
  const firstLatitude = radians(first.latitude);
  const secondLatitude = radians(second.latitude);
  const arc = Math.min(1, Math.sin(latitudeDifference / 2) ** 2
    + Math.cos(firstLatitude) * Math.cos(secondLatitude) * Math.sin(longitudeDifference / 2) ** 2);
  return 6371 * 2 * Math.atan2(Math.sqrt(arc), Math.sqrt(1 - arc));
}

function distanceBetweenReadings(previous, current) {
  if (!validPoint(previous) || !validPoint(current)) return 0;
  const elapsedMs = current.capturedAt - previous.capturedAt;
  if (elapsedMs <= 0) return 0;

  const maximumPlausibleKm = MAX_VEHICLE_SPEED_KMH * elapsedMs / 3_600_000;
  const odometerDifference = current.odometerKm - previous.odometerKm;
  if (Number.isFinite(previous.odometerKm)
    && Number.isFinite(current.odometerKm)
    && odometerDifference > 0
    && odometerDifference <= maximumPlausibleKm + ODOMETER_TOLERANCE_KM) {
    return odometerDifference;
  }

  if (elapsedMs > MAX_TRACKED_GAP_MS) return 0;
  const gpsKm = gpsDistanceKm(previous, current);
  if (gpsKm > maximumPlausibleKm + ODOMETER_TOLERANCE_KM) return 0;
  return gpsKm;
}

function calculateTripDistance(points) {
  const orderedPoints = points
    .filter(validPoint)
    .sort((first, second) => first.capturedAt - second.capturedAt);
  let totalKm = 0;
  let previous = null;
  const uniquePoints = [];

  orderedPoints.forEach((point) => {
    if (previous?.capturedAt === point.capturedAt) return;
    if (previous) totalKm += distanceBetweenReadings(previous, point);
    uniquePoints.push(point);
    previous = point;
  });

  return {
    totalKm: Number(totalKm.toFixed(3)),
    lastPoint: uniquePoints[uniquePoints.length - 1] || null,
    points: uniquePoints,
  };
}

function calculateTripDistanceInWindow(points, startAt, endAt) {
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt < startAt) return 0;
  const validPoints = calculateTripDistance(points).points.filter((point) => point.capturedAt <= endAt);
  let startIndex = 0;
  for (let index = 0; index < validPoints.length; index += 1) {
    if (validPoints[index].capturedAt > startAt) break;
    startIndex = index;
  }
  return calculateTripDistance(validPoints.slice(startIndex)).totalKm;
}

module.exports = { calculateTripDistance, calculateTripDistanceInWindow, distanceBetweenReadings };
