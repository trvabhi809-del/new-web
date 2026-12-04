function normalizeVehicleNumber(value) {
  return String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function distanceKm(first, second) {
  const radians = (value) => (value * Math.PI) / 180;
  const latitudeDifference = radians(second.lat - first.lat);
  const longitudeDifference = radians(second.lng - first.lng);
  const latitudeOne = radians(first.lat);
  const latitudeTwo = radians(second.lat);
  const haversine = Math.min(1, Math.sin(latitudeDifference / 2) ** 2
    + Math.cos(latitudeOne) * Math.cos(latitudeTwo) * Math.sin(longitudeDifference / 2) ** 2);
  return 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

function nextTripPhase(phase, vehicle, loading, unloading, loadingRadiusKm, unloadingRadiusKm) {
  if (phase === "to_loading" && distanceKm(vehicle, loading) <= loadingRadiusKm) return "loading";
  if (phase === "loading" && distanceKm(vehicle, loading) > loadingRadiusKm) return "in_transit";
  if (phase === "in_transit" && distanceKm(vehicle, unloading) <= unloadingRadiusKm) return "unloading";
  if (phase === "unloading" && distanceKm(vehicle, unloading) > unloadingRadiusKm) return "in_transit";
  if (phase === "unloading" && distanceKm(vehicle, unloading) <= unloadingRadiusKm) return "completed";
  return phase;
}

function nextJobStatus(status, deadlineMillis, nowMillis, hasVehicleLocation) {
  if (status === "completed") return status;
  if (!hasVehicleLocation) return "idle";
  if (deadlineMillis && nowMillis > deadlineMillis) return "delayed";
  if (status === "queued" || status === "idle") return "ongoing";
  return status;
}

module.exports = { distanceKm, nextJobStatus, nextTripPhase, normalizeVehicleNumber };
