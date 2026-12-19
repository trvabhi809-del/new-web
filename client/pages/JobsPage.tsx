import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { AlertTriangle, ArrowRight, CalendarDays, Check, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, CircleX, Clock3, FolderOpen, Flag, Fuel, IndianRupee, Info, MapPin, MessageCircle, MessageSquare, Navigation, Download, Package, PauseCircle, Play, Plus, Printer, Radio, Receipt, Route, Save, Scale, Timer, Trash2, Truck, Upload, User, Wallet, X } from "lucide-react";
import { DateRangeFilter, matchesDateFilter, type DateRange } from "@/components/DateRangeFilter";
import { getFleetXLiveVehicles } from "@/fleetxApi";
import type { FleetXRoutePoint, FleetXVehicle } from "@shared/api";
import { toast } from "sonner";
import { auditLogService } from "@/auditLogService";
import { auth, calculateTripTollEstimate, closeTripJob, getCurrentUserProfile, getTollPlazas, getTrip, getFleetXVehicleNumbers, getTripJobLocationStatuses, getVehiclePlaybackHistory, subscribeJobRequestDecisions, subscribeToDrivers, subscribeToTrip, subscribeTripJobs, updateTripFields, uploadTripDocument, type JobRequestDecision, type JobRouteTrip, type TripJobRecord, type TripRecord, type TripScheduleStop } from "@/firebase";
import { getTollVehicleClassLabel, matchTollPlazasToRoute, normalizeTollVehicleClass, type TollEstimateRecord, type TollPlaza, type TollVehicleClass } from "@/lib/tolls";
import { useJobIdleAlerts } from "@/hooks/use-job-idle-alerts";
import { TripCommentsDialog } from "@/components/TripCommentsDialog";
import { FleetLayout, getDrivingDistanceKm, getDrivingRouteDetails, getDrivingRoutePath, getGoogleMapsLibrary, locationMarkerIcon, resolveLocationLabel, vehicleMarkerIcon } from "./Index";

type JobsPageProps = {
  onSignOut: () => void;
};

type JobDelayReason = { key: string; submittedByName: string; submittedAtMillis: number; location: string; reason: string; expectedMoveAtMillis: number | null };

function collectDelayReasons(alerts: ReturnType<typeof useJobIdleAlerts>): JobDelayReason[] {
  return alerts
    .flatMap((alert) => alert.responses.map((response) => ({
      key: `${alert.id}-${response.round}`,
      submittedByName: response.submittedByName || "User",
      submittedAtMillis: response.submittedAtMillis,
      location: alert.lastLocation || "",
      reason: response.reason,
      expectedMoveAtMillis: response.expectedMoveAtMillis,
    })))
    .sort((a, b) => b.submittedAtMillis - a.submittedAtMillis);
}

type JobFilter = "all" | "scheduled" | "active" | "idle" | "to_loading" | "loading" | "in_transit" | "unloading" | "closed" | "comments";

const JOBS_PER_PAGE = 20;
const terminalStatuses = new Set(["completed", "closed", "cancelled"]);
const normalizeVehicleNumber = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
function fuelEfficiencyKmPerLitre(trip: TripRecord) {
  const weight = Number(trip.weight);
  if (trip.weight && (!Number.isFinite(weight) || weight < 0)) return null;
  const weightInTons = trip.weightUnit === "kg" ? weight / 1000 : weight;
  const rates = [[0, 4], [10, 3.8], [20, 3.5], [30, 3], [40, 2.4], [50, 2.1], [60, 1.8]] as const;
  if (weightInTons > 60) return 1.5;
  for (let index = 1; index < rates.length; index += 1) {
    const [upperWeight, upperRate] = rates[index];
    if (weightInTons <= upperWeight) {
      const [lowerWeight, lowerRate] = rates[index - 1];
      return lowerRate + ((weightInTons - lowerWeight) / (upperWeight - lowerWeight)) * (upperRate - lowerRate);
    }
  }
  return rates[rates.length - 1][1];
}

type JobCoordinates = { lat: number; lng: number };
type JobStoppedLocation = { coordinates: JobCoordinates; startedAt: string; endedAt: string; stoppedDurationMinutes: number };
const emptyRoutePath: JobCoordinates[] = [];

function isStoppedPlaybackPoint(point: FleetXRoutePoint) {
  const status = point.status?.toLowerCase() || "";
  if (status.includes("park") || status.includes("stop") || status.includes("idle")) return true;
  if (status.includes("running") || status.includes("moving")) return false;
  return point.speed <= 1;
}

function getStoppedVehicleLocations(points: FleetXRoutePoint[]): JobStoppedLocation[] {
  const groups: FleetXRoutePoint[][] = [];
  let currentGroup: FleetXRoutePoint[] = [];
  points.forEach((point) => {
    if (isStoppedPlaybackPoint(point)) currentGroup.push(point);
    else if (currentGroup.length) {
      groups.push(currentGroup);
      currentGroup = [];
    }
  });
  if (currentGroup.length) groups.push(currentGroup);

  return groups.flatMap((group, index) => {
    if (group.length < 2) return [];
    const startedAt = group[0].timeStamp;
    const latestPointAt = Date.parse(points[points.length - 1].timeStamp);
    const lastStoppedPointAt = Date.parse(group[group.length - 1].timeStamp);
    const stopIsCurrent = index === groups.length - 1 && Date.now() - latestPointAt <= 10 * 60 * 1000;
    const endedAt = stopIsCurrent ? Date.now() : lastStoppedPointAt;
    const stoppedDurationMinutes = Math.round((endedAt - Date.parse(startedAt)) / 60_000);
    if (!Number.isFinite(stoppedDurationMinutes) || stoppedDurationMinutes <= 0) return [];
    const coordinates = group.reduce((average, point) => ({
      lat: average.lat + point.latitude / group.length,
      lng: average.lng + point.longitude / group.length,
    }), { lat: 0, lng: 0 });
    return [{ coordinates, startedAt, endedAt: new Date(endedAt).toISOString(), stoppedDurationMinutes }];
  });
}

function validActualRouteSegments(points: FleetXRoutePoint[]) {
  const sortedPoints = points
    .filter((point) => Number.isFinite(point.latitude)
      && point.latitude >= -90
      && point.latitude <= 90
      && Number.isFinite(point.longitude)
      && point.longitude >= -180
      && point.longitude <= 180
      && Number.isFinite(Date.parse(point.timeStamp)))
    .sort((first, second) => Date.parse(first.timeStamp) - Date.parse(second.timeStamp));
  const segments: FleetXRoutePoint[][] = [];
  sortedPoints.forEach((point) => {
    const currentSegment = segments[segments.length - 1];
    const previous = currentSegment?.[currentSegment.length - 1];
    if (!previous) {
      segments.push([point]);
      return;
    }
    const elapsedMs = Date.parse(point.timeStamp) - Date.parse(previous.timeStamp);
    if (elapsedMs <= 0) return;
    const movedKm = getCoordinateDistanceKm(
      { lat: previous.latitude, lng: previous.longitude },
      { lat: point.latitude, lng: point.longitude },
    );
    if (movedKm < 0.001) {
      currentSegment[currentSegment.length - 1] = point;
      return;
    }
    if (elapsedMs > 30 * 60 * 1000 || movedKm / (elapsedMs / 3_600_000) > 150) {
      segments.push([point]);
      return;
    }
    currentSegment.push(point);
  });
  return segments.filter((segment) => segment.length > 1);
}

function getCoordinateDistanceKm(first: JobCoordinates, second: JobCoordinates) {
  const radians = (value: number) => value * Math.PI / 180;
  const latitudeDifference = radians(second.lat - first.lat);
  const longitudeDifference = radians(second.lng - first.lng);
  const firstLatitude = radians(first.lat);
  const secondLatitude = radians(second.lat);
  const arc = Math.min(1, Math.sin(latitudeDifference / 2) ** 2
    + Math.cos(firstLatitude) * Math.cos(secondLatitude) * Math.sin(longitudeDifference / 2) ** 2);
  return 6371 * 2 * Math.atan2(Math.sqrt(arc), Math.sqrt(1 - arc));
}

function getCompassDirection(from: JobCoordinates, to: JobCoordinates) {
  const radians = (value: number) => value * Math.PI / 180;
  const latitude1 = radians(from.lat);
  const latitude2 = radians(to.lat);
  const longitudeDifference = radians(to.lng - from.lng);
  const y = Math.sin(longitudeDifference) * Math.cos(latitude2);
  const x = Math.cos(latitude1) * Math.sin(latitude2) - Math.sin(latitude1) * Math.cos(latitude2) * Math.cos(longitudeDifference);
  const bearing = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(bearing / 45) % 8];
}

function projectPointOntoPlannedRoute(point: JobCoordinates, route: JobCoordinates[]) {
  if (route.length < 2) return { distanceKm: Infinity, progressKm: 0 };
  const latitudeScale = 111.32;
  const longitudeScale = latitudeScale * Math.cos(point.lat * Math.PI / 180);
  const pointX = point.lng * longitudeScale;
  const pointY = point.lat * latitudeScale;
  let minimumDistance = Infinity;
  let routeProgressKm = 0;
  let traversedKm = 0;
  for (let index = 1; index < route.length; index += 1) {
    const first = route[index - 1];
    const second = route[index];
    const firstX = first.lng * longitudeScale;
    const firstY = first.lat * latitudeScale;
    const segmentX = second.lng * longitudeScale - firstX;
    const segmentY = second.lat * latitudeScale - firstY;
    const lengthSquared = segmentX ** 2 + segmentY ** 2;
    const position = lengthSquared === 0
      ? 0
      : Math.max(0, Math.min(1, ((pointX - firstX) * segmentX + (pointY - firstY) * segmentY) / lengthSquared));
    const distance = Math.hypot(pointX - (firstX + position * segmentX), pointY - (firstY + position * segmentY));
    if (distance < minimumDistance) {
      minimumDistance = distance;
      routeProgressKm = traversedKm + getCoordinateDistanceKm(first, second) * position;
    }
    traversedKm += getCoordinateDistanceKm(first, second);
  }
  return { distanceKm: minimumDistance, progressKm: routeProgressKm };
}

function getRouteDeviationSummary(segments: FleetXRoutePoint[][], plannedRoute: JobCoordinates[]) {
  if (plannedRoute.length < 2) return { deviations: [], offRouteDistanceKm: 0, additionalDistanceKm: 0 };
  const deviations: { coordinates: JobCoordinates; distanceKm: number }[] = [];
  let offRouteDistanceKm = 0;
  let additionalDistanceKm = 0;
  segments.forEach((segment) => {
    let previousOffRoute = false;
    let previousProjection: ReturnType<typeof projectPointOntoPlannedRoute> | null = null;
    let previousCoordinates: JobCoordinates | null = null;
    segment.forEach((point, index) => {
      const coordinates = { lat: point.latitude, lng: point.longitude };
      const projection = projectPointOntoPlannedRoute(coordinates, plannedRoute);
      const currentOffRoute = projection.distanceKm > 2;
      if (currentOffRoute && !previousOffRoute) deviations.push({ coordinates, distanceKm: projection.distanceKm });
      if (previousProjection && previousCoordinates && (currentOffRoute || previousOffRoute)) {
        const actualSegmentKm = getCoordinateDistanceKm(previousCoordinates, coordinates);
        const plannedSegmentKm = Math.abs(projection.progressKm - previousProjection.progressKm);
        offRouteDistanceKm += actualSegmentKm;
        additionalDistanceKm += Math.max(0, actualSegmentKm - plannedSegmentKm);
      }
      previousOffRoute = currentOffRoute;
      previousProjection = projection;
      previousCoordinates = coordinates;
    });
  });
  return {
    deviations,
    offRouteDistanceKm: Number(offRouteDistanceKm.toFixed(1)),
    additionalDistanceKm: Number(additionalDistanceKm.toFixed(1)),
  };
}

function formatStoppedDuration(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return hours ? `${hours}h ${remainingMinutes}m` : `${remainingMinutes}m`;
}

function formatStoppedTime(value: string) {
  return new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit" }).format(new Date(value));
}
const jobTimingColors: Record<TimingCategory, string> = {
  early: "#3182ce",
  "on-time": "#38a169",
  late: "#e7a93b",
  delayed: "#dc5656",
};
const jobPendingColor = "#d8dfe2";
const routePendingColor = "#01beac";
const jobTimingColor = (category: TimingCategory | null) => category ? jobTimingColors[category] : jobPendingColor;

function JobEstimatedDiesel({ job, trip, liveLocation }: { job: TripJobRecord; trip: TripRecord | null; liveLocation?: JobCoordinates }) {
  const [estimatedFuel, setEstimatedFuel] = useState<number | null>(null);
  const [calculating, setCalculating] = useState(false);

  useEffect(() => {
    let active = true;
    const loading = trip?.loadingPointCoordinates || job.loadingPointCoordinates;
    const unloading = trip?.unloadingPointCoordinates || job.unloadingPointCoordinates;
    const fuelEfficiency = trip ? fuelEfficiencyKmPerLitre(trip) : null;
    if (!trip || !liveLocation || !loading || !unloading || fuelEfficiency === null) {
      setEstimatedFuel(null);
      setCalculating(false);
      return () => { active = false; };
    }

    const savedLoadingToUnloadingDistance = trip.unloadingDistanceKm ? Number(trip.unloadingDistanceKm) : Number.NaN;
    const loadingToUnloadingDistance = Number.isFinite(savedLoadingToUnloadingDistance)
      ? Promise.resolve(savedLoadingToUnloadingDistance)
      : getDrivingDistanceKm(loading, unloading);
    setEstimatedFuel(null);
    setCalculating(true);
    void Promise.all([
      getDrivingDistanceKm(liveLocation, loading),
      loadingToUnloadingDistance,
    ]).then(([vehicleToLoadingDistance, loadingToUnloadingDistanceValue]) => {
      if (active && vehicleToLoadingDistance !== null && loadingToUnloadingDistanceValue !== null) {
        setEstimatedFuel((vehicleToLoadingDistance + loadingToUnloadingDistanceValue) / fuelEfficiency);
      }
    }).catch(() => {
      if (active) setEstimatedFuel(null);
    }).finally(() => {
      if (active) setCalculating(false);
    });
    return () => { active = false; };
  }, [job.loadingPointCoordinates, job.unloadingPointCoordinates, liveLocation?.lat, liveLocation?.lng, trip]);

  return <span className="job-footer-metric"><Fuel size={15} aria-hidden="true" /><span>Est. Diesel<strong>{calculating ? "Calculating…" : estimatedFuel === null ? "—" : `${estimatedFuel.toFixed(2)} L`}</strong></span></span>;
}

const pendingTripTollEstimates = new Map<string, Promise<TollEstimateRecord>>();

function estimateAndSaveTripTolls(job: TripJobRecord, trip: TripRecord) {
  const tripDocumentId = trip.documentId || job.tripDocumentId;
  const pendingEstimate = pendingTripTollEstimates.get(tripDocumentId);
  if (pendingEstimate) return pendingEstimate;

  const origin = trip.loadingPointCoordinates || job.loadingPointCoordinates;
  const destination = trip.unloadingPointCoordinates || job.unloadingPointCoordinates;
  if (!origin || !destination) return Promise.reject(new Error("Route unavailable"));

  const vehicleClass = normalizeTollVehicleClass(trip.tollVehicleClass) || "fourToSixAxle";
  const travelDate = trip.deliveryDeadline?.slice(0, 10) || new Date().toISOString().slice(0, 10);
  const routePromise = trip.unloadingRoutePath && trip.unloadingRoutePath.length > 1
    ? Promise.resolve(trip.unloadingRoutePath)
    : getDrivingRoutePath(origin, destination);
  const estimatePromise = routePromise.then((route) => {
    if (!route || route.length < 2) throw new Error("Google Maps could not provide a driving route.");
    return calculateTripTollEstimate({ tripDocumentId, vehicleClass, travelDate, route });
  }).then(async (estimate) => {
    await updateTripFields(tripDocumentId, { tollEstimate: estimate });
    return estimate;
  });
  pendingTripTollEstimates.set(tripDocumentId, estimatePromise);
  const clearPending = () => {
    if (pendingTripTollEstimates.get(tripDocumentId) === estimatePromise) pendingTripTollEstimates.delete(tripDocumentId);
  };
  void estimatePromise.then(clearPending, clearPending);
  return estimatePromise;
}

function JobTollEstimate({ job, trip, onTollEstimateSaved }: { job: TripJobRecord; trip: TripRecord | null | undefined; onTollEstimateSaved: (jobId: string, estimate: TollEstimateRecord) => void }) {
  const [estimate, setEstimate] = useState<TollEstimateRecord | null>(trip?.tollEstimate || null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;
    if (trip?.tollEstimate) {
      setEstimate(trip.tollEstimate);
      setLoading(false);
      return () => { active = false; };
    }
    if (!trip) {
      setEstimate(null);
      setLoading(false);
      return () => { active = false; };
    }
    setEstimate(null);
    setLoading(true);
    void estimateAndSaveTripTolls(job, trip).then((result) => {
      if (active) {
        setEstimate(result);
        onTollEstimateSaved(job.id, result);
      }
    }).catch(() => {
      if (active) setEstimate(null);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [job.id, job.loadingPointCoordinates, job.tripDocumentId, trip, onTollEstimateSaved]);

  const savedTollAmount = trip?.tollAmount && Number.isFinite(Number(trip.tollAmount)) ? Number(trip.tollAmount) : null;
  const value = loading ? "Calculating…" : estimate
    ? `${formatMoney(estimate.total)} · ${estimate.plazas.length} ${estimate.plazas.length === 1 ? "plaza" : "plazas"}`
    : savedTollAmount !== null ? formatMoney(savedTollAmount) : trip ? "Unavailable" : "—";
  const matchedPlazas = estimate?.plazas.map((plaza) => plaza.name).join(", ");
  return <span className="job-footer-metric" title={matchedPlazas ? `Route toll plazas: ${matchedPlazas}` : undefined}><Receipt size={15} aria-hidden="true" /><span>Est. Toll<strong>{value}</strong></span></span>;
}

function stopReasonKey(startedAt: string) {
  return String(Date.parse(startedAt));
}

function JobStopDetailsPanel({ stop, savedReason, canEdit, onSave, onClose }: { stop: JobStoppedLocation & { placeName: string }; savedReason: string; canEdit: boolean; onSave: (reason: string) => Promise<void>; onClose: () => void }) {
  const [reasonDraft, setReasonDraft] = useState(savedReason);
  const [saving, setSaving] = useState(false);
  const trimmedDraft = reasonDraft.trim();

  const submitReason = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    await onSave(trimmedDraft);
    setSaving(false);
  };

  return <aside className="job-stop-panel" aria-label="Stop details">
    <header>
      <div>
        <strong>{stop.placeName}</strong>
        <small>Stopped from {formatStoppedTime(stop.startedAt)} to {formatStoppedTime(stop.endedAt)} · {formatStoppedDuration(stop.stoppedDurationMinutes)}</small>
      </div>
      <button type="button" onClick={onClose} aria-label="Close stop details"><X size={16} /></button>
    </header>
    <form onSubmit={submitReason}>
      <label htmlFor="job-stop-reason">Reason for stop</label>
      <textarea id="job-stop-reason" value={reasonDraft} onChange={(event) => setReasonDraft(event.target.value)} maxLength={500} disabled={!canEdit || saving} placeholder={canEdit ? "Why did the vehicle stop here?" : "No reason recorded"} />
      {canEdit && <button type="submit" className="job-form-save" disabled={saving || trimmedDraft === savedReason.trim()}><Save size={14} />{saving ? "Saving…" : "Save Reason"}</button>}
    </form>
  </aside>;
}

export function JobRouteMap({ job, trip, liveLocation, startingPointLabel, isAdmin, canEditRoute, onStopReasonSaved, onRouteSaved, onClose, inline = false, focusLiveVehicle = false }: { job: TripJobRecord; trip: JobRouteTrip | null; liveLocation?: JobCoordinates; startingPointLabel?: string; isAdmin: boolean; canEditRoute: boolean; onStopReasonSaved: (jobId: string, stopReasons: Record<string, string>) => void; onRouteSaved: (jobId: string, routePath: JobCoordinates[], distanceKm: string) => void; onClose?: () => void; inline?: boolean; focusLiveVehicle?: boolean }) {
  const mapContainerReference = useRef<HTMLDivElement>(null);
  const routeDraftReference = useRef<{ result: google.maps.DirectionsResult; path: JobCoordinates[]; distanceKm: string } | null>(null);
  const [editingRoute, setEditingRoute] = useState(false);
  const [routeDraftReady, setRouteDraftReady] = useState(false);
  const [savingRoute, setSavingRoute] = useState(false);
  const [mapError, setMapError] = useState(false);
  const [selectedStopKey, setSelectedStopKey] = useState<string | null>(null);
  const loading = trip?.loadingPointCoordinates || job.loadingPointCoordinates;
  const unloading = trip?.unloadingPointCoordinates || job.unloadingPointCoordinates;
  const [historyStartingPoint, setHistoryStartingPoint] = useState<JobCoordinates | null>(null);
  const [historyStartingPointLabel, setHistoryStartingPointLabel] = useState<string | null>(null);
  const startingPoint = job.activatedAt ? job.startingPointCoordinates || historyStartingPoint : null;
  const startingMapColor = "#e7a93b";
  const plannedRoutePath = trip?.plannedUnloadingRoutePath?.length
    ? trip.plannedUnloadingRoutePath
    : trip?.unloadingRoutePath || emptyRoutePath;
  const routePath = trip?.unloadingRoutePath?.length ? trip.unloadingRoutePath : plannedRoutePath;
  const routeWasRevised = JSON.stringify(routePath) !== JSON.stringify(plannedRoutePath);
  const startingRoutePath = trip?.plannedStartingToLoadingRoutePath || emptyRoutePath;
  const loadingRadiusKm = trip ? Number(trip.loadingRadius || trip.loadingPointRadius || job.loadingPointRadiusKm) : job.loadingPointRadiusKm;
  const unloadingRadiusKm = trip ? Number(trip.unloadingRadius || trip.unloadingPointRadius || job.unloadingPointRadiusKm) : job.unloadingPointRadiusKm;
  const schedule = manualScheduleFields(trip?.manualScheduleStops);
  const now = Date.now();
  const loadingReached = hasReachedLoading(job) || routeProgress(startingPoint, loading, liveLocation) === 1;
  const loadingTiming = reachedTiming(job, getLoadingPointTiming(job, schedule, now), loadingReached);
  const unloadingTiming = getUnloadingPointTiming(job, schedule, now);
  const loadingColor = jobTimingColor(loadingTiming.category);
  const unloadingColor = jobTimingColor(unloadingTiming.category);
  const activeRouteTiming = loadingReached ? unloadingTiming : loadingTiming;
  const actualRouteTiming = activeRouteTiming.category || job.status !== "delayed"
    ? activeRouteTiming
    : { category: "delayed" as const, timingLabel: "Delayed" };
  const actualRouteColor = jobTimingColor(actualRouteTiming.category);
  const routeLineColor = unloadingColor === jobPendingColor ? routePendingColor : unloadingColor;
  const [stoppedLocations, setStoppedLocations] = useState<(JobStoppedLocation & { placeName: string })[]>([]);
  const [actualRoutePoints, setActualRoutePoints] = useState<FleetXRoutePoint[]>([]);
  const [historyError, setHistoryError] = useState(false);
  const actualRouteSegments = useMemo(() => validActualRouteSegments(actualRoutePoints), [actualRoutePoints]);
  const unloadingLegPoints = hasReachedLoading(job)
    ? actualRoutePoints.filter((point) => Date.parse(point.timeStamp) >= Date.parse(job.loadingDepartedAt || job.loadingArrivedAt || job.activatedAt))
    : [];
  const unloadingLegSegments = useMemo(() => validActualRouteSegments(unloadingLegPoints), [unloadingLegPoints]);
  const routeDeviationSummary = useMemo(() => getRouteDeviationSummary(unloadingLegSegments, plannedRoutePath), [unloadingLegSegments, plannedRoutePath]);

  useEffect(() => {
    let active = true;
    setStoppedLocations([]);
    setActualRoutePoints([]);
    setHistoryError(false);
    setHistoryStartingPoint(null);
    setHistoryStartingPointLabel(null);
    if (!job.activatedAt) return () => { active = false; };
    const activatedAt = Date.parse(job.activatedAt);
    const to = Date.parse(job.completedAt || job.closedAt) || Date.now();
    const from = Number.isFinite(activatedAt) ? activatedAt : to - 24 * 60 * 60 * 1000;
    const resolveVehicleId = job.vehicleId
      ? Promise.resolve(job.vehicleId)
      : getFleetXLiveVehicles().then(({ vehicles }) => vehicles.find((item) => normalizeVehicleNumber(item.vehicleNumber) === normalizeVehicleNumber(job.vehicleNumber))?.vehicleId || "");
    void resolveVehicleId.then((vehicleId) => {
      if (!vehicleId) return null;
      const recentHistory = getVehiclePlaybackHistory(vehicleId, from, to);
      const activationHistory = Number.isFinite(activatedAt)
        ? getVehiclePlaybackHistory(vehicleId, activatedAt, Math.min(to, activatedAt + 10 * 60 * 1000))
        : Promise.resolve(null);
      return Promise.all([recentHistory, activationHistory]);
    }).then(async (histories) => {
      if (!histories) return [];
      const [history, activationHistory] = histories;
      const activationPoint = activationHistory?.trips.flatMap((item) => item.routePoints)[0];
      if (active && !job.startingPointCoordinates && activationPoint) {
        const coordinates = { lat: activationPoint.latitude, lng: activationPoint.longitude };
        setHistoryStartingPoint(coordinates);
        void resolveLocationLabel(`${coordinates.lat.toFixed(4)}, ${coordinates.lng.toFixed(4)}`).then((label) => {
          if (active) setHistoryStartingPointLabel(label);
        });
      }
      const points = history.trips.flatMap((item) => item.routePoints);
      if (active) setActualRoutePoints(points);
      return Promise.all(getStoppedVehicleLocations(points).map(async (stop) => ({
        ...stop,
        placeName: await resolveLocationLabel(`${stop.coordinates.lat.toFixed(4)}, ${stop.coordinates.lng.toFixed(4)}`),
      })));
    }).then((stops) => {
      if (active) setStoppedLocations(stops);
    }).catch(() => {
      if (active) {
        setStoppedLocations([]);
        setActualRoutePoints([]);
        setHistoryError(true);
      }
    });
    return () => { active = false; };
  }, [job.activatedAt, job.completedAt, job.closedAt, job.actualDistanceKm, job.vehicleId, job.vehicleNumber]);

  useEffect(() => {
    if (!mapContainerReference.current) return;
    let active = true;
    let map: google.maps.Map | null = null;
    const markers: google.maps.Marker[] = [];
    const circles: google.maps.Circle[] = [];
    const tollMarkers: google.maps.Marker[] = [];
    const routeLines: google.maps.Polyline[] = [];
    const stopInfoWindows: google.maps.InfoWindow[] = [];
    const routeSegments: JobCoordinates[][] = [];
    let tollPlazas: TollPlaza[] = [];
    let routeEditor: google.maps.DirectionsRenderer | null = null;

    void getGoogleMapsLibrary().then((mapsLibrary) => {
      if (!active || !mapContainerReference.current) return;
      const lastTrackedPoint = actualRoutePoints[actualRoutePoints.length - 1];
      const initialCenter = focusLiveVehicle
        ? liveLocation || (lastTrackedPoint ? { lat: lastTrackedPoint.latitude, lng: lastTrackedPoint.longitude } : startingPoint || loading || unloading || { lat: 0, lng: 0 })
        : liveLocation || startingPoint || loading || unloading || { lat: 0, lng: 0 };
      map = new mapsLibrary.Map(mapContainerReference.current, { center: initialCenter, zoom: 8, mapTypeControl: true, streetViewControl: false, fullscreenControl: true, clickableIcons: false });
      const bounds = new google.maps.LatLngBounds();
      const addMarker = (position: JobCoordinates, title: string, color: string) => {
        markers.push(new google.maps.Marker({
          map: map!,
          position,
          title,
          icon: { path: google.maps.SymbolPath.CIRCLE, scale: 8, fillColor: color, fillOpacity: 1, strokeColor: "#fff", strokeWeight: 2 },
        }));
        bounds.extend(position);
      };
      const addLiveVehicleMarker = (position: JobCoordinates) => {
        markers.push(new google.maps.Marker({
          map: map!,
          position,
          title: `Live vehicle · ${job.vehicleNumber}`,
          zIndex: google.maps.Marker.MAX_ZINDEX + 1,
          icon: vehicleMarkerIcon({ status: "on-job" }, true, undefined, job.vehicleNumber),
        }));
        bounds.extend(position);
      };
      const addTollMarkers = (route: JobCoordinates[]) => {
        tollMarkers.forEach((marker) => marker.setMap(null));
        tollMarkers.length = 0;
        matchTollPlazasToRoute(tollPlazas, route).forEach(({ plaza }) => {
          tollMarkers.push(new google.maps.Marker({
            map: map!,
            position: { lat: plaza.latitude, lng: plaza.longitude },
            title: `Toll plaza: ${plaza.name}`,
            icon: locationMarkerIcon("#7847b8", 24),
            zIndex: 100,
          }));
        });
      };
      const addRadius = (position: JobCoordinates, radiusKm: number, fillColor: string, strokeColor: string) => {
        if (!Number.isFinite(radiusKm) || radiusKm <= 0) return;
        const circle = new google.maps.Circle({ map: map!, center: position, radius: radiusKm * 1000, fillColor, fillOpacity: 0.18, strokeColor, strokeOpacity: 0.9, strokeWeight: 2 });
        circles.push(circle);
        const circleBounds = circle.getBounds();
        if (circleBounds) bounds.union(circleBounds);
      };

      if (loading) {
        addRadius(loading, loadingRadiusKm, loadingColor, loadingColor);
        addMarker(loading, "Loading point", loadingColor);
      }
      if (unloading) {
        addRadius(unloading, unloadingRadiusKm, unloadingColor, unloadingColor);
        addMarker(unloading, "Unloading point", unloadingColor);
      }
      if (startingPoint) {
        markers.push(new google.maps.Marker({
          map: map!,
          position: startingPoint,
          title: `Starting Point · ${startingPointLabel || historyStartingPointLabel || "Finding place…"}`,
          icon: locationMarkerIcon(startingMapColor, 24),
          zIndex: google.maps.Marker.MAX_ZINDEX + 2,
        }));
        bounds.extend(startingPoint);
      }
      if (liveLocation) addLiveVehicleMarker(liveLocation);
      stoppedLocations.forEach(({ coordinates, placeName, startedAt, endedAt, stoppedDurationMinutes }) => {
        const marker = new google.maps.Marker({
          map: map!,
          position: coordinates,
          title: `Stopped at ${placeName} · ${formatStoppedDuration(stoppedDurationMinutes)}`,
          icon: locationMarkerIcon("#c82328", 24),
          zIndex: 100,
        });
        const content = document.createElement("div");
        const name = document.createElement("strong");
        name.textContent = placeName;
        const duration = document.createElement("div");
        duration.textContent = `Stopped for ${formatStoppedDuration(stoppedDurationMinutes)}`;
        const interval = document.createElement("small");
        interval.textContent = `${formatStoppedTime(startedAt)} – ${formatStoppedTime(endedAt)}`;
        content.append(name, duration, interval);
        const infoWindow = new google.maps.InfoWindow({ content });
        stopInfoWindows.push(infoWindow);
        marker.addListener("mouseover", () => infoWindow.open({ map: map!, anchor: marker }));
        marker.addListener("mouseout", () => infoWindow.close());
        marker.addListener("click", () => setSelectedStopKey(stopReasonKey(startedAt)));
        markers.push(marker);
        bounds.extend(coordinates);
      });

      if (routePath.length > 1) {
        if (!editingRoute) routeLines.push(new google.maps.Polyline({ map, path: routePath, strokeColor: routeWasRevised ? "#258b96" : routeLineColor, strokeOpacity: 0.9, strokeWeight: 5 }));
        routePath.forEach((point) => bounds.extend(point));
      }
      if (plannedRoutePath.length > 1 && routeWasRevised) {
        routeLines.push(new google.maps.Polyline({ map, path: plannedRoutePath, strokeColor: routeLineColor, strokeOpacity: 0.72, strokeWeight: 7, zIndex: 1 }));
        plannedRoutePath.forEach((point) => bounds.extend(point));
      }

      void getTollPlazas().then((plazas) => {
        if (!active) return;
        tollPlazas = plazas;
        addTollMarkers(editingRoute && routeDraftReference.current ? routeDraftReference.current.path : routePath);
      }).catch(() => {});

      if (editingRoute && loading && unloading) {
        const editor = new google.maps.DirectionsRenderer({
          map,
          suppressMarkers: true,
          preserveViewport: true,
          draggable: true,
          polylineOptions: { strokeColor: routeLineColor, strokeOpacity: 0.95, strokeWeight: 6, zIndex: 50 },
        });
        routeEditor = editor;
        editor.addListener("directions_changed", () => {
          const result = editor.getDirections();
          const route = result?.routes[0];
          if (!result || !route?.overview_path.length) return;
          const path = route.overview_path.map((point) => ({ lat: point.lat(), lng: point.lng() }));
          const distanceMeters = route.legs.reduce((total, leg) => total + (leg.distance?.value || 0), 0);
          routeDraftReference.current = { result, path, distanceKm: String(distanceMeters / 1000) };
          setRouteDraftReady(true);
          addTollMarkers(path);
        });
        const savedDraft = routeDraftReference.current?.result;
        if (savedDraft) editor.setDirections(savedDraft);
        else {
          void new google.maps.DirectionsService().route({ origin: loading, destination: unloading, travelMode: google.maps.TravelMode.DRIVING }, (response, status) => {
            if (!active) return;
            if (status === "OK" && response) editor.setDirections(response);
            else toast.error("The route could not be loaded for editing.");
          });
        }
      }

      const drawLine = (path: JobCoordinates[], color: string) => {
        routeLines.push(new google.maps.Polyline({ map: map!, path, strokeColor: color, strokeOpacity: 0.9, strokeWeight: 5 }));
      };
      const addRouteSegment = (origin: JobCoordinates, destination: JobCoordinates, drawPath: (path: JobCoordinates[]) => void) => {
        void getDrivingRoutePath(origin, destination).then((path) => {
          if (!active) return;
          if (!path || path.length < 2) {
            setMapError(true);
            return;
          }
          drawPath(path);
          routeSegments.push(path);
          addTollMarkers([...routePath, ...routeSegments.flat()]);
        }).catch(() => {
          if (active) setMapError(true);
        });
      };
      if (startingPoint && loading && (startingPoint.lat !== loading.lat || startingPoint.lng !== loading.lng)) {
        if (startingRoutePath.length > 1) {
          drawLine(startingRoutePath, loadingReached ? loadingColor : routePendingColor);
          startingRoutePath.forEach((point) => bounds.extend(point));
        } else {
          addRouteSegment(startingPoint, loading, (path) => {
            if (loadingReached) {
              drawLine(path, loadingColor);
              return;
            }
            if (!liveLocation) {
              drawLine(path, routePendingColor);
              return;
            }
            const { traveled, remaining } = splitPathAtPoint(path, liveLocation);
            drawLine(remaining, routePendingColor);
            if (traveled.length > 1) drawLine(traveled, loadingColor);
          });
        }
      }
      if (routePath.length < 2 && loading && unloading && !editingRoute) {
        addRouteSegment(loading, unloading, (path) => drawLine(path, routeLineColor));
      }
      actualRouteSegments.forEach((segment) => {
        const path = segment.map((point) => ({ lat: point.latitude, lng: point.longitude }));
        routeLines.push(new google.maps.Polyline({ map, path, strokeColor: actualRouteColor, strokeOpacity: 0.9, strokeWeight: 4, zIndex: 20 }));
        path.forEach((point) => bounds.extend(point));
      });
      routeDeviationSummary.deviations.forEach(({ coordinates, distanceKm }, index) => {
        markers.push(new google.maps.Marker({
          map: map!,
          position: coordinates,
          title: `Route deviation ${index + 1} · ${distanceKm.toFixed(1)} km from the planned route`,
          icon: { path: google.maps.SymbolPath.CIRCLE, scale: 6, fillColor: "#d94c43", fillOpacity: 1, strokeColor: "#fff", strokeWeight: 2 },
          zIndex: 120,
        }));
        bounds.extend(coordinates);
      });
      if (focusLiveVehicle && liveLocation) {
        map.setCenter(liveLocation);
        map.setZoom(14);
      } else if (!bounds.isEmpty()) {
        map.fitBounds(bounds, 48);
      }
    }).catch(() => {
      if (active) setMapError(true);
    });

    return () => {
      active = false;
      routeEditor?.setMap(null);
      routeLines.forEach((line) => line.setMap(null));
      markers.forEach((marker) => marker.setMap(null));
      tollMarkers.forEach((marker) => marker.setMap(null));
      stopInfoWindows.forEach((infoWindow) => infoWindow.close());
      circles.forEach((circle) => circle.setMap(null));
      map = null;
    };
  }, [job.loadingPointCoordinates, job.startingPointCoordinates, job.unloadingPointCoordinates, job.vehicleNumber, liveLocation?.lat, liveLocation?.lng, loading, routePath, routeWasRevised, plannedRoutePath, startingRoutePath, startingPoint, historyStartingPoint, startingPointLabel, historyStartingPointLabel, stoppedLocations, unloading, loadingRadiusKm, unloadingRadiusKm, startingMapColor, loadingColor, loadingReached, unloadingColor, editingRoute, actualRouteSegments, routeDeviationSummary.deviations, focusLiveVehicle]);

  const startRouteEditing = () => {
    routeDraftReference.current = null;
    setRouteDraftReady(false);
    setSelectedStopKey(null);
    setEditingRoute(true);
  };

  const cancelRouteEditing = () => {
    routeDraftReference.current = null;
    setRouteDraftReady(false);
    setEditingRoute(false);
  };

  const saveEditedRoute = async () => {
    const draft = routeDraftReference.current;
    if (!draft || savingRoute) return;
    setSavingRoute(true);
    try {
      await updateTripFields(job.tripDocumentId, { unloadingRoutePath: draft.path, unloadingDistanceKm: draft.distanceKm });
      onRouteSaved(job.id, draft.path, draft.distanceKm);
      routeDraftReference.current = null;
      setRouteDraftReady(false);
      setEditingRoute(false);
      toast.success("Route updated");
    } catch (caughtError) {
      toast.error(caughtError instanceof Error ? caughtError.message : "Route could not be saved.");
    } finally {
      setSavingRoute(false);
    }
  };

  const stopReasons = trip?.stopReasons || {};
  const selectedStop = stoppedLocations.find((stop) => stopReasonKey(stop.startedAt) === selectedStopKey) ?? null;

  const saveSelectedStopReason = async (reason: string) => {
    if (!selectedStopKey) return;
    const nextStopReasons = { ...stopReasons, [selectedStopKey]: reason };
    try {
      await updateTripFields(job.tripDocumentId, { stopReasons: nextStopReasons });
      onStopReasonSaved(job.id, nextStopReasons);
      toast.success("Stop reason saved");
    } catch (caughtError) {
      toast.error(caughtError instanceof Error ? caughtError.message : "Stop reason could not be saved.");
    }
  };

  const content = <>
      <div className="job-route-map-legend">
        <span><i className="vehicle"><Truck size={14} /></i>Vehicle · <strong>{job.vehicleNumber}</strong></span>
        {job.activatedAt && <span><i style={{ backgroundColor: startingMapColor }} />Starting Point</span>}
        <span><i style={{ backgroundColor: loadingColor }} />Loading · {loadingRadiusKm} km radius</span>
        <span><i style={{ backgroundColor: unloadingColor }} />Unloading · {unloadingRadiusKm} km radius</span>
        <span><i style={{ backgroundColor: routeLineColor }} />Planned route</span>
        {routeWasRevised && <span><i style={{ backgroundColor: "#258b96" }} />Current route revision</span>}
        <span><i style={{ backgroundColor: actualRouteColor }} />Actual GPS route · {actualRouteTiming.timingLabel}</span>
        {routeDeviationSummary.deviations.length > 0 && <span><i className="job-route-deviation-marker" />{routeDeviationSummary.deviations.length} deviation{routeDeviationSummary.deviations.length === 1 ? "" : "s"} · +{routeDeviationSummary.additionalDistanceKm} km extra · {routeDeviationSummary.offRouteDistanceKm} km off route</span>}
        <span><i className="stopped" />Stopped vehicle</span>
        <span><i className="toll" />Toll plaza</span>
      </div>
      {canEditRoute && trip !== null && loading && unloading && <div className="job-route-map-toolbar">
        {editingRoute
          ? <>
            <span>Drag the route line to reshape it, then save to update the trip route.</span>
            <button type="button" className="job-route-edit-cancel" onClick={cancelRouteEditing} disabled={savingRoute}>Cancel</button>
            <button type="button" className="job-form-save" onClick={() => void saveEditedRoute()} disabled={!routeDraftReady || savingRoute}><Save size={14} />{savingRoute ? "Saving…" : "Save Route"}</button>
          </>
          : <button type="button" className="job-form-save" onClick={startRouteEditing}><Navigation size={14} />Edit Route</button>}
      </div>}
      <div className="job-route-map-canvas" ref={mapContainerReference} />
      {selectedStop && <JobStopDetailsPanel key={selectedStopKey} stop={selectedStop} savedReason={stopReasons[stopReasonKey(selectedStop.startedAt)] || ""} canEdit={isAdmin && trip !== null} onSave={saveSelectedStopReason} onClose={() => setSelectedStopKey(null)} />}
      {mapError && <p className="job-route-map-error">The route map could not be loaded.</p>}
      {historyError && <p className="job-route-map-error">GPS history could not be loaded; the planned route is still shown.</p>}
      {(!loading || !unloading) && <p className="job-route-map-error">Loading and unloading coordinates are required to show the full route.</p>}
    </>;
  if (inline) return <div className="job-route-map-inline">{content}</div>;
  return <div className="job-details-backdrop" role="presentation">
    <section className="job-details-dialog job-route-map-dialog" role="dialog" aria-modal="true" aria-labelledby="job-route-map-title">
      <header className="job-details-header"><div><span className="jobs-eyebrow">Live vehicle route</span><h2 id="job-route-map-title">Trip {job.tripId}</h2></div><button type="button" className="job-close-dialog-dismiss" onClick={onClose} aria-label="Close route map"><X size={18} /></button></header>
      {content}
    </section>
  </div>;
}

const scheduledStatuses = new Set(["queued", "setup_required"]);
const JOB_FILTER_OPTIONS = [
  { value: "all", label: "All", icon: CheckCircle2 },
  { value: "scheduled", label: "Scheduled", icon: Clock3 },
  { value: "active", label: "Active", icon: Play },
  { value: "idle", label: "Offline", icon: PauseCircle },
  { value: "to_loading", label: "In Transit to Loading Point", icon: Navigation },
  { value: "loading", label: "Loading Point", icon: MapPin },
  { value: "in_transit", label: "In Transit to Unloading Point", icon: Navigation },
  { value: "unloading", label: "Unloading Point", icon: MapPin },
  { value: "closed", label: "Closed", icon: CheckCircle2 },
  { value: "comments", label: "Comments", icon: MessageCircle },
] as const;

function isActiveJob(job: TripJobRecord) {
  return job.status === "ongoing" || job.status === "delayed";
}

function matchesJobFilter(job: TripJobRecord, filter: JobFilter, jobIdsWithComments: Map<string, unknown>) {
  if (filter === "all") return true;
  if (filter === "comments") return jobIdsWithComments.has(job.id);
  if (filter === "idle") return job.status === "idle";
  if (filter === "scheduled") return scheduledStatuses.has(job.status);
  if (filter === "active") return isActiveJob(job);
  if (filter === "closed") return terminalStatuses.has(job.status);
  return isActiveJob(job) && job.phase === filter;
}

function formatDate(value: string) {
  if (!value) return "Not set";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Not set" : new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function statusLabel(job: TripJobRecord) {
  if (job.status === "idle") return "Idle";
  if (scheduledStatuses.has(job.status)) return "Scheduled";
  if (terminalStatuses.has(job.status)) return "Closed";
  const labels: Record<string, string> = {
    to_loading: "In Transit to Loading Point",
    loading: "Loading Point",
    in_transit: "In Transit to Unloading Point",
    unloading: "Unloading Point",
  };
  return labels[job.phase] || "Active";
}

type LoadingDecisionStatus = "approved" | "rejected" | null;

function loadingDecisionStatus(decisions: JobRequestDecision[], tripDocumentId: string): LoadingDecisionStatus {
  const loading = decisions.filter((decision) => decision.point === "loading" && decision.tripDocumentId === tripDocumentId);
  if (loading.some((decision) => decision.status === "rejected")) return "rejected";
  if (loading.some((decision) => decision.status === "approved")) return "approved";
  return null;
}

function JobStatusIcon({ job }: { job: TripJobRecord }) {
  if (job.status === "idle") return <PauseCircle size={16} />;
  if (scheduledStatuses.has(job.status)) return <Clock3 size={16} />;
  if (terminalStatuses.has(job.status)) return <CheckCircle2 size={16} />;
  if (job.phase === "to_loading" || job.phase === "in_transit") return <Navigation size={16} />;
  if (job.phase === "loading" || job.phase === "unloading") return <MapPin size={16} />;
  return <Play size={16} />;
}

type JobLegProgress = { live: boolean; toLoading: number; toUnloading: number };

function jobLegProgress(job: TripJobRecord, trip: TripRecord | null | undefined, liveLocation: JobCoordinates | null | undefined, activationCoordinates: JobCoordinates | null | undefined, lastLegs: JobLegProgress | undefined): JobLegProgress {
  if (job.status === "completed") return { live: false, toLoading: 1, toUnloading: 1 };
  const loadingReached = hasReachedLoading(job);
  const unloadingReached = hasReachedUnloading(job);
  const heldLegs = { live: false, toLoading: loadingReached ? 1 : lastLegs?.toLoading ?? 0, toUnloading: unloadingReached ? 1 : lastLegs?.toUnloading ?? 0 };
  if (!liveLocation) return heldLegs;
  const loadingCoordinates = trip?.loadingPointCoordinates || job.loadingPointCoordinates;
  const unloadingCoordinates = trip?.unloadingPointCoordinates || job.unloadingPointCoordinates;
  const toLoading = loadingReached ? 1 : routeProgress(job.startingPointCoordinates || activationCoordinates, loadingCoordinates, liveLocation);
  if (toLoading === null) return heldLegs;
  const toUnloading = unloadingReached ? 1 : toLoading < 1 ? 0 : routeProgress(loadingCoordinates, unloadingCoordinates, liveLocation);
  if (toUnloading === null) return heldLegs;
  return { live: true, toLoading, toUnloading };
}

function jobProgressPercent(legs: JobLegProgress) {
  return Math.round((legs.toLoading + legs.toUnloading) * 50);
}

function JobProgress({ percentage }: { percentage: number | null }) {
  if (percentage === null) return null;
  return <div className="job-progress">
    <div className="job-progress-label"><span>Progress</span><strong>{percentage}%</strong></div>
    <div className="job-progress-track" role="progressbar" aria-label="Job completion" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage}><span style={{ width: `${percentage}%` }} /></div>
  </div>;
}

type TimingCategory = "early" | "on-time" | "late" | "delayed";

const TIMING_CATEGORIES: { value: TimingCategory; label: string }[] = [
  { value: "early", label: "Early" },
  { value: "on-time", label: "On Time" },
  { value: "late", label: "Late" },
  { value: "delayed", label: "Delayed" },
];

function formatDurationParts(totalMinutes: number) {
  const minutes = Math.max(0, Math.round(totalMinutes));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  const parts = [days ? `${days} day${days === 1 ? "" : "s"}` : "", hours ? `${hours} hr${hours === 1 ? "" : "s"}` : "", mins || !(days || hours) ? `${mins} min` : ""].filter(Boolean);
  return parts.join(" ");
}

type TimingDetail = { target: string; plannedAt: string; actualAt: string | null };

function timingDetailSummary(detail: TimingDetail | null, now: number) {
  if (!detail || !detail.plannedAt) return null;
  const planned = new Date(detail.plannedAt).getTime();
  if (!Number.isFinite(planned)) return null;
  const actual = detail.actualAt ? Date.parse(detail.actualAt) : now;
  const diff = Math.round((actual - planned) / 60_000);
  const abs = Math.abs(diff);
  let result: string;
  if (!detail.actualAt && diff < 0) result = `Due in ${formatDurationParts(abs)}`;
  else if (abs <= 15) result = diff < 0 ? `On time (${formatDurationParts(abs)} early)` : diff === 0 ? "On time" : `On time (${formatDurationParts(abs)} late)`;
  else result = diff < 0 ? `${formatDurationParts(abs)} early` : `${formatDurationParts(abs)} late`;
  return { result, planned: formatDate(detail.plannedAt), actualLabel: detail.actualAt ? "Reached" : "Now", actual: formatDate(new Date(actual).toISOString()) };
}

function TimingStatusDropdown({ category, label, detail }: { category: TimingCategory | null; label: string; detail?: TimingDetail | null }) {
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  const summary = hover && !open ? timingDetailSummary(detail ?? null, Date.now()) : null;
  return <div className="job-timing-status" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button type="button" className="job-timing-status-trigger" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      <i className={category || "pending"} />
      <span>{label}</span>
      <ChevronDown size={13} aria-hidden="true" className={open ? "open" : undefined} />
    </button>
    {summary && <div className="job-timing-status-tooltip" role="tooltip">
      <strong>{detail?.target}</strong>
      <span>Planned: {summary.planned}</span>
      <span>{summary.actualLabel}: {summary.actual}</span>
      <em className={category || "pending"}>{summary.result}</em>
    </div>}
    {open && <div className="job-timing-status-menu" role="listbox" aria-label="Schedule timing statuses">
      {TIMING_CATEGORIES.map(({ value, label: optionLabel }) => <div key={value} role="option" aria-selected={category === value} className="job-timing-status-option"><i className={value} /><span>{optionLabel}</span></div>)}
    </div>}
  </div>;
}

function checkpointTimingCategory(plannedDate: string, plannedTime: string, actualAt: string, now: number, jobDelayed: boolean, reachedByGps: boolean): TimingCategory | null {
  if (!plannedDate || !plannedTime) return null;
  const plannedAt = new Date(`${plannedDate}T${plannedTime}`).getTime();
  if (!Number.isFinite(plannedAt)) return null;
  if (!actualAt && !reachedByGps && now < plannedAt) return null;
  if (!actualAt && !reachedByGps && jobDelayed) return "delayed";
  const differenceMinutes = ((actualAt ? Date.parse(actualAt) : now) - plannedAt) / 60_000;
  if (differenceMinutes < -15) return "early";
  if (differenceMinutes <= 15) return "on-time";
  if (differenceMinutes <= 60) return "late";
  return "delayed";
}

function manualScheduleFields(stops: TripScheduleStop[] = []) {
  const loading = stops.find((stop) => stop.type === "loading");
  const unloading = stops.find((stop) => stop.type === "unloading");
  return {
    plannedLoadingArrivalDate: loading?.plannedArrivalDate || "",
    plannedLoadingArrivalTime: loading?.plannedArrivalTime || "",
    plannedLoadingDepartureDate: loading?.plannedDepartureDate || "",
    plannedLoadingDepartureTime: loading?.plannedDepartureTime || "",
    plannedUnloadingArrivalDate: unloading?.plannedArrivalDate || "",
    plannedUnloadingArrivalTime: unloading?.plannedArrivalTime || "",
    plannedUnloadingDepartureDate: unloading?.plannedDepartureDate || "",
    plannedUnloadingDepartureTime: unloading?.plannedDepartureTime || "",
  };
}

function getStartingPointTiming(job: TripJobRecord): { category: TimingCategory | null; timingLabel: string } {
  if (job.status === "delayed") return { category: "delayed", timingLabel: "Delayed" };
  if (job.status === "completed") return { category: "on-time", timingLabel: "On Time" };
  if (job.status === "idle" || job.status === "setup_required" || job.status === "closed" || job.status === "cancelled") {
    return { category: null, timingLabel: "Pending" };
  }
  if (["to_loading", "loading", "in_transit", "unloading"].includes(job.phase) || job.status === "ongoing") {
    return { category: "on-time", timingLabel: "On Time" };
  }
  return { category: null, timingLabel: "Pending" };
}

function getLoadingPointTiming(
  job: TripJobRecord,
  schedule: ReturnType<typeof manualScheduleFields>,
  now: number
): { category: TimingCategory | null; timingLabel: string } {
  const arrivalDate = job.plannedLoadingArrivalDate || schedule.plannedLoadingArrivalDate;
  const arrivalTime = job.plannedLoadingArrivalTime || schedule.plannedLoadingArrivalTime;
  const actualArrival = job.loadingArrivedAt;
  const reachedLoading = ["loading", "in_transit", "unloading", "completed"].includes(job.phase) || Boolean(actualArrival);

  const departureDate = job.plannedLoadingDepartureDate || schedule.plannedLoadingDepartureDate;
  const departureTime = job.plannedLoadingDepartureTime || schedule.plannedLoadingDepartureTime;
  const actualDeparture = job.loadingDepartedAt;
  const reachedDeparture = ["in_transit", "unloading", "completed"].includes(job.phase) || Boolean(actualDeparture);

  if (reachedDeparture) {
    const depCat = checkpointTimingCategory(departureDate, departureTime, actualDeparture, now, job.status === "delayed", true);
    if (depCat) {
      return { category: depCat, timingLabel: TIMING_CATEGORIES.find((c) => c.value === depCat)?.label || "On Time" };
    }
    const arrCat = checkpointTimingCategory(arrivalDate, arrivalTime, actualArrival, now, job.status === "delayed", true);
    if (arrCat) {
      return { category: arrCat, timingLabel: TIMING_CATEGORIES.find((c) => c.value === arrCat)?.label || "On Time" };
    }
    return {
      category: job.status === "delayed" ? "delayed" : "on-time",
      timingLabel: job.status === "delayed" ? "Delayed" : "On Time",
    };
  }

  if (job.phase === "loading" || reachedLoading) {
    const arrCat = checkpointTimingCategory(arrivalDate, arrivalTime, actualArrival, now, job.status === "delayed", true);
    if (arrCat) {
      return { category: arrCat, timingLabel: TIMING_CATEGORIES.find((c) => c.value === arrCat)?.label || "On Time" };
    }
    return {
      category: job.status === "delayed" ? "delayed" : "on-time",
      timingLabel: job.status === "delayed" ? "Delayed" : "On Time",
    };
  }

  const arrCat = checkpointTimingCategory(arrivalDate, arrivalTime, actualArrival, now, job.status === "delayed", false);
  if (arrCat) {
    return { category: arrCat, timingLabel: TIMING_CATEGORIES.find((c) => c.value === arrCat)?.label || "Not due" };
  }
  return { category: null, timingLabel: "Pending" };
}

function hasReachedLoading(job: TripJobRecord) {
  return ["loading", "in_transit", "unloading", "completed"].includes(job.phase) || Boolean(job.loadingArrivedAt);
}

function hasReachedUnloading(job: TripJobRecord) {
  return ["unloading", "completed"].includes(job.phase) || Boolean(job.unloadingArrivedAt);
}

function getUnloadingPointTiming(
  job: TripJobRecord,
  schedule: ReturnType<typeof manualScheduleFields>,
  now: number
): { category: TimingCategory | null; timingLabel: string } {
  const arrivalDate = job.plannedUnloadingArrivalDate || schedule.plannedUnloadingArrivalDate;
  const arrivalTime = job.plannedUnloadingArrivalTime || schedule.plannedUnloadingArrivalTime;
  const actualArrival = job.unloadingArrivedAt;
  const reachedUnloading = hasReachedUnloading(job);

  const departureDate = job.plannedUnloadingDepartureDate || schedule.plannedUnloadingDepartureDate;
  const departureTime = job.plannedUnloadingDepartureTime || schedule.plannedUnloadingDepartureTime;
  const actualDeparture = job.unloadingDepartedAt || job.completedAt;
  const isCompleted = job.phase === "completed" || job.status === "completed" || Boolean(actualDeparture);

  if (isCompleted) {
    const depCat = checkpointTimingCategory(departureDate, departureTime, actualDeparture, now, job.status === "delayed", true);
    if (depCat) {
      return { category: depCat, timingLabel: TIMING_CATEGORIES.find((c) => c.value === depCat)?.label || "On Time" };
    }
    const arrCat = checkpointTimingCategory(arrivalDate, arrivalTime, actualArrival, now, job.status === "delayed", true);
    if (arrCat) {
      return { category: arrCat, timingLabel: TIMING_CATEGORIES.find((c) => c.value === arrCat)?.label || "On Time" };
    }
    return {
      category: job.status === "delayed" ? "delayed" : "on-time",
      timingLabel: job.status === "delayed" ? "Delayed" : "On Time",
    };
  }

  if (job.phase === "unloading" || reachedUnloading) {
    const arrCat = checkpointTimingCategory(arrivalDate, arrivalTime, actualArrival, now, job.status === "delayed", true);
    if (arrCat) {
      return { category: arrCat, timingLabel: TIMING_CATEGORIES.find((c) => c.value === arrCat)?.label || "On Time" };
    }
    return {
      category: job.status === "delayed" ? "delayed" : "on-time",
      timingLabel: job.status === "delayed" ? "Delayed" : "On Time",
    };
  }

  const arrCat = checkpointTimingCategory(arrivalDate, arrivalTime, actualArrival, now, job.status === "delayed", false);
  if (arrCat) {
    return { category: arrCat, timingLabel: TIMING_CATEGORIES.find((c) => c.value === arrCat)?.label || "Not due" };
  }
  return { category: null, timingLabel: "Pending" };
}

function LoadingDecisionTag({ status, className }: { status: "approved" | "rejected"; className?: string }) {
  const approved = status === "approved";
  return <span className={`${approved ? "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[9px] font-semibold ring-1 bg-emerald-50 text-emerald-800 ring-emerald-200" : "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[9px] font-semibold ring-1 bg-red-50 text-red-800 ring-red-200"} ${className ?? ""}`}>
    {approved ? "Approved" : "Rejected"}
    <span className={approved ? "inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-emerald-600 text-white" : "inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-red-600 text-white"}>{approved ? <Check size={8} strokeWidth={3} /> : <X size={8} strokeWidth={3} />}</span>
  </span>;
}

function routeProgress(from: JobCoordinates | null | undefined, to: JobCoordinates | null | undefined, current: JobCoordinates | null | undefined) {
  if (!from || !to || !current) return null;
  const longitudeScale = Math.cos((((from.lat + to.lat) / 2) * Math.PI) / 180);
  const routeX = (to.lng - from.lng) * longitudeScale;
  const routeY = to.lat - from.lat;
  const routeLengthSquared = routeX * routeX + routeY * routeY;
  if (routeLengthSquared === 0) return null;
  const vehicleX = (current.lng - from.lng) * longitudeScale;
  const vehicleY = current.lat - from.lat;
  return Math.min(1, Math.max(0, (vehicleX * routeX + vehicleY * routeY) / routeLengthSquared));
}

function reachedTiming(job: TripJobRecord, timing: { category: TimingCategory | null; timingLabel: string }, reached: boolean) {
  if (timing.category || !reached) return timing;
  return job.status === "delayed" ? { category: "delayed" as const, timingLabel: "Delayed" } : { category: "on-time" as const, timingLabel: "On Time" };
}

function storedDistanceKm(value: string | undefined) {
  const distance = Number(value);
  return value && Number.isFinite(distance) && distance >= 0 ? distance : null;
}

function formatKilometres(distance: number) {
  const roundedDistance = Number(distance.toFixed(1));
  return `${Number.isInteger(roundedDistance) ? roundedDistance.toFixed(0) : roundedDistance.toFixed(1)} KM`;
}

function JobDistanceSummary({ job, trip, activationCoordinates }: { job: TripJobRecord; trip?: TripRecord | null; activationCoordinates?: JobCoordinates | null }) {
  const [startingToLoadingKm, setStartingToLoadingKm] = useState<number | null>(null);
  const [loadingToUnloadingKm, setLoadingToUnloadingKm] = useState<number | null>(null);
  const [baselineSaveError, setBaselineSaveError] = useState(false);
  const start = job.startingPointCoordinates || activationCoordinates || null;
  const loading = trip?.loadingPointCoordinates || job.loadingPointCoordinates;
  const unloading = trip?.unloadingPointCoordinates || job.unloadingPointCoordinates;

  useEffect(() => {
    let active = true;
    setStartingToLoadingKm(storedDistanceKm(trip?.startingToLoadingDistanceKm));
    setLoadingToUnloadingKm(storedDistanceKm(trip?.plannedUnloadingDistanceKm) ?? storedDistanceKm(trip?.unloadingDistanceKm));
    setBaselineSaveError(false);
    const saveStartingRoute = async () => {
      if (!start || !loading) return;
      const savedDistance = storedDistanceKm(trip?.startingToLoadingDistanceKm);
      if (savedDistance !== null && trip?.plannedStartingToLoadingRoutePath?.length) return;
      const route = await getDrivingRouteDetails(start, loading);
      if (!route || route.path.length < 2) throw new Error("Google Routes returned no starting-to-loading route.");
      if (!active) return;
      setStartingToLoadingKm(savedDistance ?? route.distanceKm);
      if (trip && ((!savedDistance && !trip.startingToLoadingDistanceKm) || !trip.plannedStartingToLoadingRoutePath?.length)) {
        await updateTripFields(trip.documentId || job.tripDocumentId, {
          startingToLoadingDistanceKm: String(savedDistance ?? route.distanceKm),
          plannedStartingToLoadingRoutePath: route.path,
        });
      }
    };
    const saveUnloadingRoute = async () => {
      if (!trip || !loading || !unloading) return;
      const savedDistance = storedDistanceKm(trip.plannedUnloadingDistanceKm) ?? storedDistanceKm(trip.unloadingDistanceKm);
      if (savedDistance !== null && (trip.plannedUnloadingRoutePath?.length || trip.unloadingRoutePath?.length)) return;
      const route = await getDrivingRouteDetails(loading, unloading);
      if (!route || route.path.length < 2) throw new Error("Google Routes returned no loading-to-unloading route.");
      if (!active) return;
      setLoadingToUnloadingKm(savedDistance ?? route.distanceKm);
      if (!trip.plannedUnloadingDistanceKm || !trip.plannedUnloadingRoutePath?.length) {
        await updateTripFields(trip.documentId || job.tripDocumentId, {
          plannedUnloadingDistanceKm: String(savedDistance ?? route.distanceKm),
          plannedUnloadingRoutePath: trip.plannedUnloadingRoutePath?.length
            ? trip.plannedUnloadingRoutePath
            : trip.unloadingRoutePath?.length ? trip.unloadingRoutePath : route.path,
        });
      }
    };
    void Promise.all([saveStartingRoute(), saveUnloadingRoute()]).catch((caughtError: unknown) => {
      if (!active) return;
      setBaselineSaveError(true);
      console.error(`Planned route distance could not be calculated or saved for trip ${job.tripId}:`, caughtError);
    });
    return () => { active = false; };
  }, [job.id, job.tripDocumentId, job.tripId, job.loadingPointCoordinates?.lat, job.loadingPointCoordinates?.lng, start?.lat, start?.lng, loading?.lat, loading?.lng, unloading?.lat, unloading?.lng, trip?.documentId, trip?.startingToLoadingDistanceKm, trip?.plannedStartingToLoadingRoutePath, trip?.plannedUnloadingDistanceKm, trip?.plannedUnloadingRoutePath, trip?.unloadingDistanceKm, trip?.unloadingRoutePath]);

  const plannedDistance = startingToLoadingKm !== null && loadingToUnloadingKm !== null
    ? startingToLoadingKm + loadingToUnloadingKm
    : null;
  const actualDistance = job.actualDistanceKm;
  const tripCompleted = job.status === "completed" || job.phase === "completed";
  const difference = plannedDistance !== null && actualDistance !== null ? actualDistance - plannedDistance : null;
  const comparisonLabel = difference === null
    ? null
    : Math.abs(difference) < 0.5
      ? "On plan"
      : difference > 0
        ? `${tripCompleted ? "Excess" : "Provisional excess"} +${formatKilometres(difference)}`
        : `${tripCompleted ? "Under plan" : "Remaining"} ${formatKilometres(Math.abs(difference))}`;

  return <div className="job-schedule-distances" aria-label="Trip distance tracking">
    <div className="job-schedule-actual-summary">
      <span>Actual Distance <strong>{actualDistance === null ? job.activatedAt ? "Collecting GPS…" : "Not started" : formatKilometres(actualDistance)}</strong></span>
      {comparisonLabel && <strong className={difference !== null && difference > 0.5 ? "job-distance-over-plan" : "job-distance-under-plan"}>{comparisonLabel}</strong>}
    </div>
    {baselineSaveError && <small className="job-distance-warning">A route distance or its baseline could not be saved.</small>}
  </div>;
}

function splitPathAtPoint(path: JobCoordinates[], point: JobCoordinates) {
  const longitudeScale = Math.cos((point.lat * Math.PI) / 180);
  let nearest = 0;
  let nearestDistance = Infinity;
  path.forEach((vertex, index) => {
    const distance = ((vertex.lng - point.lng) * longitudeScale) ** 2 + (vertex.lat - point.lat) ** 2;
    if (distance < nearestDistance) {
      nearest = index;
      nearestDistance = distance;
    }
  });
  return { traveled: path.slice(0, nearest + 1), remaining: path.slice(nearest) };
}

function JobScheduleTiming({
  job,
  scheduleStops,
  trip,
  activationStartingPoint,
  activationCoordinates,
  currentLocation,
  liveCoordinates,
  onPointOpen,
  onConnectorDoubleClick,
  loadingDecision,
  legs,
}: {
  job: TripJobRecord;
  scheduleStops?: TripScheduleStop[];
  trip?: TripRecord | null;
  activationStartingPoint?: string;
  activationCoordinates?: JobCoordinates | null;
  currentLocation?: string;
  liveCoordinates?: JobCoordinates | null;
  onPointOpen?: (phase: PointPhase) => void;
  onConnectorDoubleClick?: () => void;
  loadingDecision?: LoadingDecisionStatus;
  legs: JobLegProgress;
}) {
  const schedule = manualScheduleFields(scheduleStops || trip?.manualScheduleStops);
  const now = Date.now();

  const startingPlace = job.activatedAt ? activationStartingPoint || "Finding place…" : "Pending activation";

  const loadingPlace = job.loadingLocation?.trim() || trip?.fromLocation?.trim() || scheduleStops?.find((s) => s.type === "loading")?.location?.trim() || "Not set";
  const unloadingPlace = job.unloadingLocation?.trim() || trip?.toLocation?.trim() || scheduleStops?.find((s) => s.type === "unloading")?.location?.trim() || "Not set";

  const startTiming = getStartingPointTiming(job);
  const loadingTiming = reachedTiming(job, getLoadingPointTiming(job, schedule, now), legs.toLoading >= 1);
  const unloadingTiming = reachedTiming(job, getUnloadingPointTiming(job, schedule, now), legs.toUnloading >= 1);
  const activeLegTiming = legs.toLoading < 1
    ? loadingTiming
    : unloadingTiming;
  const activeLeg = {
    destination: legs.toLoading < 1 ? "Loading Point" : "Unloading Point",
    ...(activeLegTiming.category || job.status !== "delayed"
      ? activeLegTiming
      : { category: "delayed" as const, timingLabel: "Delayed" }),
  };
  const loadingCoordinates = trip?.loadingPointCoordinates || job.loadingPointCoordinates;
  const unloadingCoordinates = trip?.unloadingPointCoordinates || job.unloadingPointCoordinates;
  const routeDestination = legs.toLoading < 1 ? loadingCoordinates : unloadingCoordinates;
  const storedRoute = legs.toLoading < 1
    ? trip?.plannedStartingToLoadingRoutePath
    : trip?.plannedUnloadingRoutePath?.length ? trip.plannedUnloadingRoutePath : trip?.unloadingRoutePath;
  const distanceFromPlanKm = liveCoordinates && storedRoute && storedRoute.length > 1
    ? projectPointOntoPlannedRoute(liveCoordinates, storedRoute).distanceKm
    : null;
  const headingToDestination = liveCoordinates && routeDestination
    ? getCompassDirection(liveCoordinates, routeDestination)
    : null;
  const routeStatusLabel = distanceFromPlanKm === null
    ? "Planned route unavailable"
    : `${distanceFromPlanKm <= 2 ? "On route" : "Off route"} · ${distanceFromPlanKm < 1 ? `${Math.round(distanceFromPlanKm * 1000)} m` : `${distanceFromPlanKm.toFixed(1)} km`} from plan`;

  const canOpenLoadingPoint = hasReachedLoading(job);
  const canOpenUnloadingPoint = hasReachedUnloading(job);

  const steps = [
    { id: "start", label: "Starting Point", placeName: startingPlace, ...startTiming },
    { id: "loading", label: "Loading Point", placeName: loadingPlace, ...loadingTiming },
    { id: "unloading", label: "Unloading Point", placeName: unloadingPlace, ...unloadingTiming },
  ];

  const scheduledTimes: Record<string, string> = {
    start: job.activatedAt ? formatDate(job.activatedAt) : "Not started",
    loading: formatDate(combineDateTime(job.plannedLoadingArrivalDate || schedule.plannedLoadingArrivalDate, job.plannedLoadingArrivalTime || schedule.plannedLoadingArrivalTime)),
    unloading: formatDate(combineDateTime(job.plannedUnloadingArrivalDate || schedule.plannedUnloadingArrivalDate, job.plannedUnloadingArrivalTime || schedule.plannedUnloadingArrivalTime)),
  };

  const progress = jobProgressPercent(legs);
  const segmentProgress: Record<string, number> = { loading: legs.toLoading, unloading: legs.toUnloading };
  const segmentState = (id: string) => {
    const progress = segmentProgress[id] ?? 0;
    return progress >= 1 ? "complete" : progress > 0 ? "in-transit" : "idle";
  };
  const plannedStartingDistance = storedDistanceKm(trip?.startingToLoadingDistanceKm);
  const plannedUnloadingDistance = storedDistanceKm(trip?.plannedUnloadingDistanceKm) ?? storedDistanceKm(trip?.unloadingDistanceKm);
  const plannedTotalDistance = plannedStartingDistance !== null && plannedUnloadingDistance !== null
    ? plannedStartingDistance + plannedUnloadingDistance
    : null;
  const plannedLegsValid = plannedStartingDistance !== null && plannedUnloadingDistance !== null && plannedStartingDistance > 0 && plannedUnloadingDistance > 0;
  const leg1Percent = plannedLegsValid ? Math.min(94, Math.max(6, plannedStartingDistance / (plannedStartingDistance + plannedUnloadingDistance) * 100)) : 50;
  const milestonePositions = [0, leg1Percent, 100];
  const compactDistanceLabel = (distance: number | null) => distance === null ? "—" : formatKilometres(distance).replace(" KM", " km");
  const distanceTooltip = (label: string, actual: number | null, planned: string | number | null | undefined) => {
    const actualText = actual === null ? "GPS distance not available yet" : `${formatKilometres(actual)} travelled`;
    const plannedValue = planned === undefined || planned === null || planned === "" ? null : Number(planned);
    const plannedText = plannedValue !== null && Number.isFinite(plannedValue) ? ` · Planned ${formatKilometres(plannedValue)}` : "";
    return `${label}: ${actualText}${plannedText}. Double-click to open the live vehicle map.`;
  };

  return <div className="job-schedule-timing">
    <div className="job-schedule-summary">
      {plannedTotalDistance !== null && <span className="job-schedule-total-distance">Total {compactDistanceLabel(plannedTotalDistance)}</span>}
      {progress !== null && <div className="job-schedule-timing-progress">
        <span className="job-schedule-progress-copy"><span>Progress</span><strong>{progress}%</strong></span>
      </div>}
    </div>
    {!plannedLegsValid && <div className="job-schedule-distance-points">
      <span className="job-schedule-distance-pending">Planned distances not available</span>
    </div>}
    <TimingStatusDropdown category={activeLeg.category} label={activeLeg.category ? activeLeg.timingLabel : liveCoordinates ? "No schedule" : "Awaiting GPS"} detail={legs.toLoading < 1
      ? { target: "Loading Point arrival", plannedAt: combineDateTime(job.plannedLoadingArrivalDate || schedule.plannedLoadingArrivalDate, job.plannedLoadingArrivalTime || schedule.plannedLoadingArrivalTime), actualAt: job.loadingArrivedAt || null }
      : { target: "Unloading Point arrival", plannedAt: combineDateTime(job.plannedUnloadingArrivalDate || schedule.plannedUnloadingArrivalDate, job.plannedUnloadingArrivalTime || schedule.plannedUnloadingArrivalTime), actualAt: job.unloadingArrivedAt || null }} />
    <div className={`job-schedule-timing-line milestones-${steps.length}`} role="group" aria-label="Scheduled job milestones">
      {steps.slice(1).map((step, index) => {
        const from = index === 0 ? 0 : leg1Percent;
        const to = index === 0 ? leg1Percent : 100;
        const distance = index === 0 ? plannedStartingDistance : plannedUnloadingDistance;
        const connectorLabel = index === 0 ? "Starting to Loading" : "Loading to Unloading";
        const connectorActual = index === 0 ? job.actualDistanceToLoadingKm : job.actualDistanceToUnloadingKm;
        return (
          <span key={step.id} className={`job-schedule-route-segment ${step.category || "pending"}`} data-segment={segmentState(step.id)} style={{ left: `${from}%`, width: `${to - from}%`, "--segment-fill": `${(segmentProgress[step.id] ?? 0) * 100}%` } as CSSProperties}>
            {plannedLegsValid && <em className="job-schedule-route-distance">{compactDistanceLabel(distance)}</em>}
            <button type="button" className="job-schedule-connector-hit-area" title={distanceTooltip(connectorLabel, connectorActual, distance)} aria-label={distanceTooltip(connectorLabel, connectorActual, distance)} onDoubleClick={onConnectorDoubleClick} />
          </span>
        );
      })}
      {steps.map((step, index) => (
        <div key={step.id} className={`job-schedule-timing-step ${step.category || "pending"} ${index === 0 ? "edge-start" : index === steps.length - 1 ? "edge-end" : ""}`} data-segment={segmentState(step.id)} style={{ left: `${milestonePositions[index]}%` } as CSSProperties}>
          {((step.id === "loading" && canOpenLoadingPoint) || (step.id === "unloading" && canOpenUnloadingPoint)) && onPointOpen ? <button
            type="button"
            className="job-schedule-timing-node job-schedule-timing-node-action"
            title={`Open loading point details · ${step.placeName}`}
            aria-label={`${index + 1}. ${step.label}: ${step.placeName} · ${step.timingLabel}. Open loading point details`}
            onClick={() => onPointOpen(step.id === "unloading" ? "unloading" : "loading")}
          >{index + 1}</button> : <span
            className="job-schedule-timing-node"
            title={`${step.label}: ${step.placeName} · ${step.timingLabel}`}
            aria-label={`${index + 1}. ${step.label}: ${step.placeName} · ${step.timingLabel}`}
          >{index + 1}</span>}
          {step.id === "loading" && loadingDecision && <LoadingDecisionTag status={loadingDecision} className="job-schedule-decision-badge" />}
          <small>
            <span className="job-schedule-step-label">{step.label}</span>
            <span className="job-schedule-step-place" title={step.placeName}>{step.placeName}</span>
            <span className="job-schedule-step-time">{scheduledTimes[step.id]}</span>
          </small>
        </div>
      ))}
    </div>
    <div className={`job-schedule-live-status ${activeLeg.category || "pending"} ${distanceFromPlanKm !== null && distanceFromPlanKm > 2 ? "off-route" : ""}`}>
      <span><Navigation size={12} aria-hidden="true" />Towards {job.status === "completed" ? "Destination" : activeLeg.destination}</span>
      {headingToDestination && <span>Heading {headingToDestination}</span>}
      <span className="job-schedule-route-state"><i aria-hidden="true" />{routeStatusLabel}</span>
      {currentLocation && <strong title={currentLocation}>From {currentLocation}</strong>}
    </div>
    <JobDistanceSummary job={job} trip={trip} activationCoordinates={activationCoordinates} />
  </div>;
}

function RoutePlanningAccordion({ job, trip, startingPointLabel, liveLocation, isAdmin, canEditRoute, onStopReasonSaved, onRouteSaved }: { job: TripJobRecord; trip: TripRecord; startingPointLabel?: string; liveLocation?: JobCoordinates; isAdmin: boolean; canEditRoute: boolean; onStopReasonSaved: (jobId: string, stopReasons: Record<string, string>) => void; onRouteSaved: (jobId: string, routePath: JobCoordinates[], distanceKm: string) => void }) {
  const [open, setOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const mapSectionReference = useRef<HTMLElement>(null);
  const savedStops = trip.manualScheduleStops ?? [];
  const stops = savedStops.length ? savedStops : [
    { type: "loading" as const, location: trip.fromLocation || job.loadingLocation, plannedArrivalDate: "", plannedArrivalTime: "" },
    { type: "unloading" as const, location: trip.toLocation || job.unloadingLocation, plannedArrivalDate: "", plannedArrivalTime: "" },
  ];
  const startingPlace = job.activatedAt ? startingPointLabel || "Finding place…" : "Pending activation";
  const loadingPlace = stops.find((stop) => stop.type === "loading")?.location?.trim() || "Not set";
  const unloadingPlace = stops.find((stop) => stop.type === "unloading")?.location?.trim() || "Not set";
  const loadingRadiusKm = Number(trip.loadingRadius || trip.loadingPointRadius || job.loadingPointRadiusKm);
  const unloadingRadiusKm = Number(trip.unloadingRadius || trip.unloadingPointRadius || job.unloadingPointRadiusKm);

  const plannedDistanceKm = Number(trip.plannedUnloadingDistanceKm);
  const plannedDistanceLabel = Number.isFinite(plannedDistanceKm) && plannedDistanceKm > 0 ? formatKilometres(plannedDistanceKm) : "Not planned";
  const savedLoadingStop = savedStops.find((stop) => stop.type === "loading");
  const savedUnloadingStop = savedStops.find((stop) => stop.type === "unloading");
  const plannedDuration = scheduleDurationLabel(
    combineDateTime(savedLoadingStop?.plannedDepartureDate ?? "", savedLoadingStop?.plannedDepartureTime ?? ""),
    combineDateTime(savedUnloadingStop?.plannedArrivalDate ?? "", savedUnloadingStop?.plannedArrivalTime ?? ""),
  );
  const tollExpense = trip.tollAmount && Number.isFinite(Number(trip.tollAmount)) ? Number(trip.tollAmount) : trip.tollEstimate?.total ?? null;
  const tollPlazaCount = trip.tollEstimate?.plazas.length ?? 0;
  const dieselLitres = Number(trip.estimatedDieselLitres);
  const fuelPrice = Number(trip.fuelPricePerLitre);
  const fuelCost = dieselLitres > 0 && fuelPrice > 0 ? dieselLitres * fuelPrice : null;
  const routeAlerts = [
    !(trip.loadingPointCoordinates || job.loadingPointCoordinates) && "Loading point coordinates are missing",
    !(trip.unloadingPointCoordinates || job.unloadingPointCoordinates) && "Unloading point coordinates are missing",
    !trip.plannedUnloadingRoutePath?.length && "Planned route has not been saved",
    ...stops.filter((stop) => !stop.plannedArrivalDate || !stop.plannedArrivalTime).map((stop) => `${stop.type === "loading" ? "Loading" : "Unloading"} point has no planned arrival`),
  ].filter((alert): alert is string => typeof alert === "string");

  return <details className="job-detail-accordion job-route-planning" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary><span><strong>Route Planning</strong><small>Review the planned route from start to unloading.</small></span></summary>
    <div className="rp-body">
      <div className="rp-points">
        <span className="rp-point rp-point-vehicle"><Truck size={16} aria-hidden="true" /><span><small>Vehicle</small><strong>{job.vehicleNumber}</strong></span></span>
        <span className="rp-point rp-point-start"><MapPin size={16} aria-hidden="true" /><span><small>Starting Point</small><strong title={startingPlace}>{startingPlace}</strong></span></span>
        <span className="rp-point rp-point-load"><MapPin size={16} aria-hidden="true" /><span><small>Loading Point</small><strong title={loadingPlace}>{loadingPlace}</strong><em>{loadingRadiusKm} km radius</em></span></span>
        <span className="rp-point rp-point-unload"><MapPin size={16} aria-hidden="true" /><span><small>Unloading Point</small><strong title={unloadingPlace}>{unloadingPlace}</strong><em>{unloadingRadiusKm} km radius</em></span></span>
      </div>
      <div className="rp-direction">
        <span className="rp-direction-chip"><Navigation size={14} aria-hidden="true" />{statusLabel(job)}</span>
        <span className="rp-direction-note">Planned distance {plannedDistanceLabel}</span>
      </div>
      <div className="rp-stats">
        <article className="rp-stat rp-stat-blue"><span><Route size={18} aria-hidden="true" /></span><small>Total Distance</small><strong>{plannedDistanceLabel}</strong><em>Planned distance</em></article>
        <article className="rp-stat rp-stat-green"><span><Timer size={18} aria-hidden="true" /></span><small>Travel Time (Est.)</small><strong>{plannedDuration}</strong><em>Loading departure to unloading arrival</em></article>
        <article className="rp-stat rp-stat-purple"><span><Receipt size={18} aria-hidden="true" /></span><small>Toll Expenses</small><strong>{formatMoney(tollExpense)}</strong><em>{tollPlazaCount} toll plaza{tollPlazaCount === 1 ? "" : "s"} on route</em></article>
        <article className="rp-stat rp-stat-orange"><span><Fuel size={18} aria-hidden="true" /></span><small>Fuel Cost (Est.)</small><strong>{formatMoney(fuelCost)}</strong><em>Estimated diesel × fuel price</em></article>
        <button type="button" className="rp-stat rp-stat-red" aria-expanded={alertsOpen} onClick={() => setAlertsOpen((current) => !current)}>
          <span><AlertTriangle size={18} aria-hidden="true" /></span><small>Route Alerts</small><strong>{routeAlerts.length}</strong><em>{routeAlerts.length ? alertsOpen ? "Hide details" : "Click to view" : "All clear"}</em>
        </button>
      </div>
      {alertsOpen && <ul className="rp-alerts">
        {routeAlerts.length ? routeAlerts.map((alert) => <li key={alert}><AlertTriangle size={14} aria-hidden="true" />{alert}</li>) : <li className="rp-alerts-clear"><CheckCircle2 size={14} aria-hidden="true" />No route issues found.</li>}
      </ul>}
      <section className="rp-map" ref={mapSectionReference}>
        <header><strong>Route Map &amp; Overview</strong></header>
        {open && <JobRouteMap job={job} trip={trip} liveLocation={liveLocation} startingPointLabel={startingPointLabel} isAdmin={isAdmin} canEditRoute={canEditRoute} onStopReasonSaved={onStopReasonSaved} onRouteSaved={onRouteSaved} inline />}
      </section>
      <div className="rp-footer">
        <div><small>From</small><strong>{startingPlace}</strong></div>
        <div><small>To</small><strong>{unloadingPlace}</strong></div>
        <div><small>Via</small><strong>{tollPlazaCount} toll plaza{tollPlazaCount === 1 ? "" : "s"}</strong></div>
        <div><small>Distance</small><strong>{plannedDistanceLabel}</strong></div>
        <div><small>Status</small><strong><span className="rp-status-pill">{statusLabel(job)}</span></strong></div>
        <button type="button" className="rp-view-details" onClick={() => mapSectionReference.current?.scrollIntoView({ behavior: "smooth", block: "start" })}>View Route Details<ArrowRight size={15} aria-hidden="true" /></button>
      </div>
    </div>
  </details>;
}

function JobOverviewPanel({ job, trip, progress, startingPointLabel, liveLocation, onNavigate }: { job: TripJobRecord; trip: TripRecord | null; progress: number | null; startingPointLabel?: string; liveLocation?: JobCoordinates; onNavigate: (tab: JobDetailTab) => void }) {
  const stageOrder = ["to_loading", "loading", "in_transit", "unloading"];
  const stageIndex = Math.max(0, stageOrder.indexOf(job.phase));
  const milestoneStates = [
    stageIndex > 0 ? "done" : "current",
    stageIndex > 1 ? "done" : stageIndex === 1 ? "current" : "upcoming",
    stageIndex === 3 ? "current" : "upcoming",
  ] as const;
  const milestones = [
    { label: "Starting Point", place: startingPointLabel || "Not set" },
    { label: "Loading Point", place: job.loadingLocation || "Not set" },
    { label: "Unloading Point", place: job.unloadingLocation || "Not set" },
  ];
  const stateLabels = { done: "Completed", current: "In progress", upcoming: "Upcoming" };
  const deadlineTime = new Date(job.deliveryDeadline).getTime();
  const daysToDeadline = Number.isNaN(deadlineTime) ? null : Math.ceil((deadlineTime - Date.now()) / 86_400_000);
  const deadlineHint = daysToDeadline === null ? null : daysToDeadline > 0 ? `${daysToDeadline} days left` : daysToDeadline === 0 ? "Due today" : `${-daysToDeadline} days overdue`;
  const plannedDistanceKm = Number(trip?.plannedUnloadingDistanceKm);
  const plannedDistanceLabel = Number.isFinite(plannedDistanceKm) && plannedDistanceKm > 0 ? formatKilometres(plannedDistanceKm) : "Not planned";
  const gpsLabel = liveLocation ? `${liveLocation.lat.toFixed(4)}, ${liveLocation.lng.toFixed(4)}` : "No live signal";

  const saveOverviewReport = () => {
    const lines = [
      `Job ${job.id} · Trip ${job.tripId}`,
      `Vehicle: ${job.vehicleNumber || "Not assigned"}`,
      `Current stage: ${statusLabel(job)}`,
      `Completion: ${progress === null ? "Not available" : `${progress}%`}`,
      `Starting point: ${startingPointLabel || "Not set"}`,
      `Loading point: ${job.loadingLocation || "Not set"}`,
      `Unloading point: ${job.unloadingLocation || "Not set"}`,
      `Planned distance: ${plannedDistanceLabel}`,
      `Queue created: ${formatDate(job.queueCreatedAt)}`,
      `Delivery deadline: ${formatDate(job.deliveryDeadline)}`,
      `Live GPS: ${gpsLabel}`,
    ];
    const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `job-${job.id}-overview.txt`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return <section className="jo-panel">
    <header className="jo-header"><strong><Route size={16} />Current job status and route information</strong><span>Trip {job.tripId} · {statusLabel(job)}</span></header>

    <div className="jo-milestones">
      {milestones.map((milestone, index) => <div key={milestone.label} className={`jo-milestone jo-${milestoneStates[index]}`}>
        <span className="jo-milestone-icon">{milestoneStates[index] === "done" ? <CheckCircle2 size={16} /> : <MapPin size={16} />}</span>
        <div><small>{milestone.label}</small><strong>{milestone.place}</strong><em>{stateLabels[milestoneStates[index]]}</em></div>
      </div>)}
    </div>
    <div className="jo-progress">
      <div className="jo-progress-track"><span style={{ width: `${progress ?? 0}%` }} /></div>
      <b style={{ left: `${Math.min(Math.max(progress ?? 0, 4), 96)}%` }}>{progress === null ? "—" : `${progress}% completed`}</b>
    </div>

    <div className="jo-grid">
      <section className="jo-card">
        <h4><Info size={14} />Trip &amp; Job Metadata</h4>
        <div className="jo-fields">
          <div><span>Job ID</span><strong>{job.id || "—"}</strong></div>
          <div><span>Trip ID</span><strong>{job.tripId || "—"}</strong></div>
          <div><span>Queue Created</span><strong>{formatDate(job.queueCreatedAt)}</strong></div>
          <div><span>Delivery Deadline</span><strong>{formatDate(job.deliveryDeadline)}{deadlineHint && <em className={daysToDeadline !== null && daysToDeadline < 0 ? "jo-alert" : "jo-hint"}>{deadlineHint}</em>}</strong></div>
        </div>
      </section>

      <section className="jo-card">
        <h4><Radio size={14} />Current Status &amp; Parameters</h4>
        <div className="jo-fields">
          <div><span>Current Stage</span><strong><em className="jo-stage">{statusLabel(job)}</em></strong></div>
          <div><span>Completion</span><strong>{progress === null ? "Not available" : `${progress}%`}</strong></div>
          <div><span>Loading Radius</span><strong>{job.loadingPointRadiusKm} km</strong></div>
          <div><span>Unloading Radius</span><strong>{job.unloadingPointRadiusKm} km</strong></div>
        </div>
      </section>

      <section className="jo-card jo-route-card">
        <h4><Navigation size={14} />Live Route Status</h4>
        <div className="jo-fields">
          <div><span>Planned Distance</span><strong>{plannedDistanceLabel}</strong></div>
          <div><span>GPS Signal</span><strong className={liveLocation ? "jo-online" : "jo-offline"}>{liveLocation ? "Active / Online" : "No live signal"}</strong></div>
          <div className="jo-wide"><span>Last Known Position</span><strong>{gpsLabel}</strong></div>
        </div>
        <button type="button" className="jo-link" onClick={() => onNavigate("route")}>Open route map <Route size={14} /></button>
      </section>
    </div>

    <footer className="jo-actions">
      <button type="button" onClick={() => onNavigate("route")}><Route size={14} />View Route Details</button>
      <button type="button" onClick={() => window.print()}><Printer size={14} />Print Summary</button>
      <button type="button" onClick={() => onNavigate("point")}><Navigation size={14} />Edit Trip Parameters</button>
      <button type="button" className="jo-primary" onClick={saveOverviewReport}><Download size={14} />Save Overview Report</button>
    </footer>
  </section>;
}

type OtherExpenseDraft = { description: string; amount: string; fileUrl: string; file?: File };

const numericValue = (value: string) => Number(value) || 0;
const paymentSummary = (payments: { description: string; amount: string }[]) => payments.filter((payment) => payment.description.trim() || numericValue(payment.amount) > 0).map((payment) => `${payment.description.trim()}: ${payment.amount}`).join(" | ");
const formatMoney = (value: number | null | undefined) => value == null ? "—" : `₹${value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function JobEstimatedTripExpense({ trip }: { trip: TripRecord | null | undefined }) {
  if (!trip) return <span>Estimated Trip Expense <strong>—</strong></span>;
  const dieselCost = numericValue(trip.actualDieselCost || "");
  const otherExpenses = (trip.otherTripExpenses || []).reduce((total, expense) => total + numericValue(expense.amount), 0);
  return <span className="job-footer-metric"><Wallet size={15} aria-hidden="true" /><span>Est. Trip Expense<strong>{formatMoney(dieselCost + numericValue(trip.tollAmount || "") + otherExpenses)}</strong></span></span>;
}

function combineDateTime(date: string, time: string) {
  return date && time ? `${date}T${time}` : "";
}

const scheduleDateTimeLabel = (value: string) => value ? new Date(value).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "Not set";

const scheduleDurationLabel = (start: string, end: string) => {
  if (!start || !end) return "—";
  const minutes = Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60000);
  if (!Number.isFinite(minutes) || minutes < 0) return "—";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return [days && `${days}D`, hours && `${hours}H`, `${minutes % 60}M`].filter(Boolean).join(" ");
};

function ManualScheduleForm({ job, trip, startingPointLabel }: { job: TripJobRecord; trip: TripRecord; startingPointLabel?: string }) {
  const [startingLocation, setStartingLocation] = useState(job.activatedAt ? startingPointLabel || "Finding place…" : "");
  useEffect(() => {
    if (startingLocation === "Finding place…" && startingPointLabel) setStartingLocation(startingPointLabel);
  }, [startingLocation, startingPointLabel]);
  const defaultStops = (): TripScheduleStop[] => [
    { type: "loading", location: trip.fromLocation || job.loadingLocation, source: "trip", plannedArrivalDate: "", plannedArrivalTime: "", plannedDepartureDate: "", plannedDepartureTime: "", haltHours: "", tatHours: "" },
    { type: "unloading", location: trip.toLocation || job.unloadingLocation, source: "trip", plannedArrivalDate: "", plannedArrivalTime: "", plannedDepartureDate: "", plannedDepartureTime: "", haltHours: "", tatHours: "" },
  ];
  const [stops, setStops] = useState<TripScheduleStop[]>(trip.manualScheduleStops?.length ? trip.manualScheduleStops : defaultStops());
  const [saving, setSaving] = useState(false);
  const resetSchedule = () => {
    setStops(trip.manualScheduleStops?.length ? trip.manualScheduleStops : defaultStops());
    setStartingLocation(trip.manualScheduleStartingLocation || startingLocation);
  };

  const updateStop = (index: number, key: keyof TripScheduleStop, value: string) => setStops((current) => current.map((stop, itemIndex) => itemIndex === index ? { ...stop, [key]: value, ...(key === "location" ? { source: "manual" as const } : {}) } : stop));
  const updateStopDateTime = (index: number, dateKey: keyof TripScheduleStop, timeKey: keyof TripScheduleStop, value: string) => {
    const [date = "", time = ""] = value.split("T");
    updateStop(index, dateKey, date);
    updateStop(index, timeKey, time);
  };
  const removeStop = (index: number) => setStops((current) => current.filter((_, itemIndex) => itemIndex !== index));

  const saveSchedule = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    try {
      await updateTripFields(trip.documentId || job.tripDocumentId, {
        manualScheduleStartingLocation: startingLocation,
        manualScheduleStops: stops,
      });
      toast.success("Manual job schedule saved.");
    } catch (caughtError) {
      toast.error(caughtError instanceof Error ? caughtError.message : "The manual schedule could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  const loadingStop = stops.find((stop) => stop.type === "loading");
  const unloadingStop = stops.find((stop) => stop.type === "unloading");
  const loadingDeparture = loadingStop ? combineDateTime(loadingStop.plannedDepartureDate, loadingStop.plannedDepartureTime) : "";
  const unloadingArrival = unloadingStop ? combineDateTime(unloadingStop.plannedArrivalDate, unloadingStop.plannedArrivalTime) : "";
  const timingsFilled = stops.reduce(
    (total, stop) => total + [
      combineDateTime(stop.plannedArrivalDate, stop.plannedArrivalTime),
      combineDateTime(stop.plannedDepartureDate, stop.plannedDepartureTime),
    ].filter(Boolean).length,
    0,
  );
  const timingsTotal = stops.length * 2;
  const scheduleComplete = timingsTotal > 0 && timingsFilled === timingsTotal;
  const plannedKm = Number(trip.plannedUnloadingDistanceKm);
  const plannedDistanceLabel = Number.isFinite(plannedKm) && plannedKm > 0 ? formatKilometres(plannedKm) : "Not planned";

  const setStopToNow = (index: number, dateKey: keyof TripScheduleStop, timeKey: keyof TripScheduleStop) => {
    const now = new Date();
    now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
    updateStopDateTime(index, dateKey, timeKey, now.toISOString().slice(0, 16));
  };

  return <details className="job-detail-accordion job-manual-schedule" open>
    <summary><span><strong>Manual Job Schedule</strong><small>Create the planned route sequence and timings for this job.</small></span></summary>
    <form className="msched-form" onSubmit={saveSchedule}>
      <div className="msched-banner">
        <Info size={15} aria-hidden="true" />
        <span>{job.activatedAt ? "Vehicle location captured when job activated; remains separate from the Loading Point." : "Vehicle location is captured automatically when the job activates."}</span>
      </div>
      <div className="msched-body">
        <div className="msched-main msched-timeline">
          <section className="msched-step msched-step-start">
            <span className="msched-node">1</span>
            <div className="msched-card">
              <header>
                <div>
                  <div className="msched-card-title"><strong>Start</strong><span className="msched-source msched-source-gps">GPS Source</span></div>
                  <small>Vehicle starting point used for route planning.</small>
                </div>
              </header>
              <div className="msched-fields">
                <label className="msched-span-2">Starting Location<span className="msched-input"><MapPin size={15} aria-hidden="true" /><input value={startingLocation} onChange={(event) => setStartingLocation(event.target.value)} placeholder="Enter vehicle starting location" /></span></label>
              </div>
            </div>
          </section>
          {stops.map((stop, index) => {
            const radius = stop.type === "loading" ? job.loadingPointRadiusKm : job.unloadingPointRadiusKm;
            return <section className={`msched-step msched-step-${stop.type}`} key={`${stop.type}-${index}`}>
              <span className="msched-node">{index + 2}</span>
              <div className="msched-card">
                <header>
                  <div>
                    <div className="msched-card-title">
                      <strong>{stop.type === "loading" ? "Loading Point" : "Unloading Point"}</strong>
                      <span className={`msched-source msched-source-${stop.source === "trip" ? "trip" : "manual"}`}>Source: {stop.source === "trip" ? "Trip Dispatch" : "Manual Entry"}</span>
                    </div>
                    <small>{stop.type === "loading" ? "Stop Type: Loading Hub" : "Stop Type: Unloading Hub"}{radius ? ` • Geofence: ${radius} km` : ""}</small>
                  </div>
                  {stops.filter((item) => item.type === stop.type).length > 1 && <button type="button" aria-label={`Delete ${stop.type} point ${index + 2}`} onClick={() => removeStop(index)}><Trash2 size={14} aria-hidden="true" /> Delete</button>}
                </header>
                <div className="msched-fields">
                  <label className="msched-span-2">{stop.type === "loading" ? "Loading Location" : "Unloading Location"}<span className="msched-input"><MapPin size={15} aria-hidden="true" /><input value={stop.location} onChange={(event) => updateStop(index, "location", event.target.value)} placeholder="Enter location" /></span></label>
                  <label>Planned Arrival<span className="msched-input-row"><input type="datetime-local" lang="en-GB" value={combineDateTime(stop.plannedArrivalDate, stop.plannedArrivalTime)} onChange={(event) => updateStopDateTime(index, "plannedArrivalDate", "plannedArrivalTime", event.target.value)} /><button type="button" className="msched-set-now" onClick={() => setStopToNow(index, "plannedArrivalDate", "plannedArrivalTime")}><Clock3 size={13} aria-hidden="true" />Set Current</button></span></label>
                  <label>Planned Departure<span className="msched-input-row"><input type="datetime-local" lang="en-GB" value={combineDateTime(stop.plannedDepartureDate, stop.plannedDepartureTime)} onChange={(event) => updateStopDateTime(index, "plannedDepartureDate", "plannedDepartureTime", event.target.value)} /><button type="button" className="msched-set-now" onClick={() => setStopToNow(index, "plannedDepartureDate", "plannedDepartureTime")}><Clock3 size={13} aria-hidden="true" />Set Current</button></span></label>
                </div>
              </div>
            </section>;
          })}
        </div>
        <aside className="msched-aside">
          <div className="msched-aside-card">
            <h4>Trip Schedule Summary</h4>
            <dl className="msched-status-list">
              <div><dt>Total Distance</dt><dd>{plannedDistanceLabel}</dd></div>
              <div><dt>Est. Drive Time</dt><dd>{scheduleDurationLabel(loadingDeparture, unloadingArrival)}</dd></div>
              <div><dt>Loading Departure</dt><dd>{scheduleDateTimeLabel(loadingDeparture)}</dd></div>
              <div><dt>Target Unloading Arrival</dt><dd>{scheduleDateTimeLabel(unloadingArrival)}</dd></div>
            </dl>
          </div>
          <div className="msched-aside-card">
            <h4>Plan Status</h4>
            <dl className="msched-status-list">
              <div><dt>Timings completed</dt><dd>{timingsFilled} / {timingsTotal}</dd></div>
              <div><dt>Schedule</dt><dd className={scheduleComplete ? "msched-ready" : "msched-pending"}>{scheduleComplete ? "Complete" : "Incomplete"}</dd></div>
            </dl>
            <p className="msched-aside-note"><Info size={13} aria-hidden="true" />Timings are based on the planned schedule. Actuals may vary during trip execution.</p>
          </div>
        </aside>
      </div>
      <div className="msched-footer">
        <button className="msched-reset" type="button" onClick={resetSchedule} disabled={saving}>Reset Schedule</button>
        <button className="msched-save" type="submit" disabled={saving}><Save size={15} aria-hidden="true" />{saving ? "Saving…" : "Save Manual Schedule"}</button>
      </div>
    </form>
  </details>;
}

function TripExpensesForm({ job, trip, initialDiesel, liveVehicle, onTollEstimateSaved }: { job: TripJobRecord; trip: TripRecord; initialDiesel: string; liveVehicle: FleetXVehicle | null; onTollEstimateSaved: (jobId: string, estimate: TollEstimateRecord) => void }) {
  const [dieselRequired, setDieselRequired] = useState(trip.dieselRequiredLitres || "");
  const [reserveDiesel, setReserveDiesel] = useState(trip.reserveDieselLitres || "50");
  const [fuelPrice, setFuelPrice] = useState(trip.fuelPricePerLitre || "105");
  const initialFuelLitres = Number.parseFloat(initialDiesel) || 0;
  const totalRequiredFuel = numericValue(dieselRequired) + numericValue(reserveDiesel) - initialFuelLitres;
  const totalRequiredLitres = dieselRequired ? totalRequiredFuel.toFixed(2) : "";
  const dieselExpenseCost = numericValue(totalRequiredLitres) * numericValue(fuelPrice);
  const driverDieselFills = trip.dieselFills ?? [];
  const driverOtherExpenses = trip.driverOtherExpenses ?? [];
  const [assignedDriverName, setAssignedDriverName] = useState("");
  useEffect(() => subscribeToDrivers(
    (drivers) => setAssignedDriverName(drivers.find((driver) => driver.status === "active" && driver.assignedVehicleNumber === job.vehicleNumber)?.name ?? ""),
    () => setAssignedDriverName(""),
  ), [job.vehicleNumber]);
  const driverFillLitres = driverDieselFills.reduce((total, fill) => total + numericValue(fill.litres), 0);
  const driverFillCost = driverDieselFills.reduce((total, fill) => total + numericValue(fill.cost), 0);
  const driverOtherExpensesTotal = driverOtherExpenses.reduce((total, expense) => total + numericValue(expense.amount), 0);
  const [expenseTab, setExpenseTab] = useState<"estimated" | "manager" | "driver">("estimated");
  const [tollAmount, setTollAmount] = useState(trip.tollAmount || "");
  const [otherExpenses, setOtherExpenses] = useState<OtherExpenseDraft[]>([{ description: "", amount: "", fileUrl: "" }]);
  const [remarks, setRemarks] = useState(trip.tripExpenseRemarks || "");
  const allowedExcess = trip.allowedExcessFuelLitres || "10";
  const fuelAlertEnabled = trip.fuelUsageAlertEnabled ?? true;
  const [saving, setSaving] = useState(false);
  const [tollEstimate, setTollEstimate] = useState<TollEstimateRecord | null>(trip.tollEstimate || null);
  const [tollEstimateLoading, setTollEstimateLoading] = useState(false);
  const [tollEstimateError, setTollEstimateError] = useState("");
  const tollVehicleClass = normalizeTollVehicleClass(trip.tollVehicleClass) || "fourToSixAxle";
  const tollTravelDate = trip.tollEstimate?.travelDate || trip.deliveryDeadline?.slice(0, 10) || new Date().toISOString().slice(0, 10);

  const otherExpensesTotal = otherExpenses.reduce((total, expense) => total + numericValue(expense.amount), 0);
  const totalExpenses = dieselExpenseCost + numericValue(tollAmount) + otherExpensesTotal;
  const proofLinks = [
    ...(trip.dieselFills ?? []).filter((fill) => fill.fileUrl).map((fill, index) => ({ key: `fill-${index}`, label: `Diesel refill ${index + 1} · ${fill.litres} L · ${formatMoney(numericValue(fill.cost))}`, url: fill.fileUrl })),
    ...(trip.dieselFills ?? []).filter((fill) => fill.meterFileUrl).map((fill, index) => ({ key: `meter-${index}`, label: `Diesel refill ${index + 1} meter reading`, url: fill.meterFileUrl })),
    ...(trip.driverOtherExpenses ?? []).filter((expense) => expense.fileUrl).map((expense, index) => ({ key: `expense-${index}`, label: `Expense: ${expense.description || `Expense ${index + 1}`}${expense.place ? ` · ${expense.place}` : ""} · ${formatMoney(numericValue(expense.amount))}`, url: expense.fileUrl })),
  ];
  const [routeDistanceKm, setRouteDistanceKm] = useState<number | null>(null);
  const [routeDistanceLoading, setRouteDistanceLoading] = useState(false);
  const fuelEfficiency = fuelEfficiencyKmPerLitre(trip);

  useEffect(() => {
    let active = true;
    const loading = trip.loadingPointCoordinates || job.loadingPointCoordinates;
    const unloading = trip.unloadingPointCoordinates || job.unloadingPointCoordinates;
    const savedLoadingToUnloadingDistance = trip.unloadingDistanceKm ? Number(trip.unloadingDistanceKm) : Number.NaN;
    const hasSavedRouteDistance = Number.isFinite(savedLoadingToUnloadingDistance);
    if (!liveVehicle || !Number.isFinite(liveVehicle.latitude) || !Number.isFinite(liveVehicle.longitude) || !loading || (!hasSavedRouteDistance && !unloading)) {
      setRouteDistanceKm(null);
      setRouteDistanceLoading(false);
      return () => { active = false; };
    }
    setRouteDistanceKm(null);
    setRouteDistanceLoading(true);
    const loadingToUnloadingDistance = hasSavedRouteDistance
      ? Promise.resolve(savedLoadingToUnloadingDistance)
      : getDrivingDistanceKm(loading, unloading!);
    void Promise.all([
      getDrivingDistanceKm({ lat: liveVehicle.latitude!, lng: liveVehicle.longitude! }, loading),
      loadingToUnloadingDistance,
    ]).then(([vehicleToLoadingDistance, loadingToUnloadingDistanceValue]) => {
      if (active) setRouteDistanceKm(vehicleToLoadingDistance === null || loadingToUnloadingDistanceValue === null ? null : vehicleToLoadingDistance + loadingToUnloadingDistanceValue);
    }).catch(() => {
      if (active) setRouteDistanceKm(null);
    }).finally(() => {
      if (active) setRouteDistanceLoading(false);
    });
    return () => { active = false; };
  }, [liveVehicle, trip.loadingPointCoordinates, trip.unloadingDistanceKm]);

  const estimatedFuel = routeDistanceKm === null || fuelEfficiency === null ? null : routeDistanceKm / fuelEfficiency;
  const estimatedDieselCost = (estimatedFuel ?? 0) * numericValue(fuelPrice);

  useEffect(() => {
    let active = true;
    const origin = trip.loadingPointCoordinates || job.loadingPointCoordinates;
    const destination = trip.unloadingPointCoordinates || job.unloadingPointCoordinates;
    if (trip.tollEstimate) {
      setTollEstimate(trip.tollEstimate);
      setTollAmount((current) => current || String(trip.tollEstimate.total));
      setTollEstimateError("");
      setTollEstimateLoading(false);
      return () => { active = false; };
    }
    if (!tollVehicleClass || !origin || !destination) {
      setTollEstimate(null);
      setTollEstimateError("");
      setTollEstimateLoading(false);
      return () => { active = false; };
    }
    setTollEstimate(null);
    setTollEstimateLoading(true);
    setTollEstimateError("");
    void estimateAndSaveTripTolls(job, trip).then((estimate) => {
      if (active) {
        setTollEstimate(estimate);
        setTollAmount((current) => current || String(estimate.total));
        onTollEstimateSaved(job.id, estimate);
      }
    }).catch((caughtError: unknown) => {
      if (active) {
        setTollEstimate(null);
        setTollEstimateError(caughtError instanceof Error ? caughtError.message : "Toll estimate could not be calculated.");
      }
    }).finally(() => {
      if (active) setTollEstimateLoading(false);
    });
    return () => { active = false; };
  }, [job.id, job.loadingPointCoordinates, job.tripDocumentId, tollVehicleClass, trip.documentId, trip.loadingPointCoordinates, trip.tollEstimate, trip.unloadingPointCoordinates, trip.unloadingRoutePath, onTollEstimateSaved]);

  const updateExpense = (index: number, values: Partial<OtherExpenseDraft>) => setOtherExpenses((current) => current.map((expense, itemIndex) => itemIndex === index ? { ...expense, ...values } : expense));
  const selectExpensePhoto = (index: number, event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024 || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      toast.error("Choose a JPEG, PNG, or WebP photo under 5 MB.");
      event.target.value = "";
      return;
    }
    updateExpense(index, { file });
  };
  const saveExpenses = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    try {
      const savedExpenses = await Promise.all(otherExpenses.map(async (expense, index) => ({
        description: expense.description.trim(),
        amount: expense.amount || "0",
        fileUrl: expense.file ? await uploadTripDocument(expense.file, `trip-expense-${job.tripId}-${index + 1}`) : expense.fileUrl,
      })));
      await updateTripFields(trip.documentId || job.tripDocumentId, {
        dieselRequiredLitres: dieselRequired,
        reserveDieselLitres: reserveDiesel,
        estimatedDieselLitres: estimatedFuel === null ? "" : estimatedFuel.toFixed(2),
        fuelQuantityLitres: totalRequiredLitres,
        fuelPricePerLitre: fuelPrice,
        tollAmount,
        tollVehicleClass,
        tollEstimate: tollEstimate ? { ...tollEstimate, vehicleClass: tollVehicleClass, confirmedAmount: numericValue(tollAmount) } : trip.tollEstimate,
        otherTripExpenses: savedExpenses,
        driverOtherExpenses: driverOtherExpenses,
        tripExpenseRemarks: remarks,
        allowedExcessFuelLitres: allowedExcess,
        fuelUsageAlertEnabled: fuelAlertEnabled,
      });
      setOtherExpenses(savedExpenses);
      toast.success("Trip expenses saved.");
    } catch (caughtError) {
      toast.error(caughtError instanceof Error ? caughtError.message : "Trip expenses could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  const expenseSlices = [
    { label: "Diesel", value: dieselExpenseCost, color: "#f59e0b" },
    { label: "Tolls", value: numericValue(tollAmount), color: "#6366f1" },
    { label: "Others", value: otherExpensesTotal, color: "#14b8a6" },
  ];
  const breakdownTotal = expenseSlices.reduce((sum, slice) => sum + slice.value, 0);
  let slicePosition = 0;
  const donutStops = expenseSlices.map((slice) => {
    const start = slicePosition;
    slicePosition += breakdownTotal > 0 ? (slice.value / breakdownTotal) * 100 : 0;
    return `${slice.color} ${start}% ${slicePosition}%`;
  });
  const donutBackground = breakdownTotal > 0 ? `conic-gradient(${donutStops.join(", ")})` : "conic-gradient(#e5ecef 0 100%)";

  return <details className="job-detail-accordion">
    <summary><span><strong>Trip Expenses</strong><small>Job {job.id} · Trip {job.tripId}</small></span></summary>
    <form className="job-expenses-form te-form" onSubmit={saveExpenses}>
      <div className="job-expense-tabs" role="tablist">
        {([["estimated", "Estimated Cost"], ["manager", "Manager Cost"], ["driver", "Driver Cost"]] as const).map(([tab, label]) => <button key={tab} type="button" role="tab" aria-selected={expenseTab === tab} className={expenseTab === tab ? "active" : undefined} onClick={() => setExpenseTab(tab)}>{label}</button>)}
      </div>
      <div className="te-layout"><div className="te-main">
      {expenseTab === "estimated" && <>
      <section className="job-diesel-setup">
        <strong><Fuel size={14} />Diesel Refill Setup</strong><small>Fuel is checked automatically when GPS places the vehicle within 1 km of the unloading point.</small>
        <div className="job-expense-fields three"><label>Initial Diesel (L)<input value={initialDiesel} placeholder="—" disabled /></label><label>Diesel Required (L)<input type="number" min="0" step="any" value={dieselRequired} onChange={(event) => setDieselRequired(event.target.value)} /></label><label>Reserve Diesel (L)<input type="number" min="0" step="any" value={reserveDiesel} onChange={(event) => setReserveDiesel(event.target.value)} /></label></div>
        <div className="job-fuel-stats"><span>Total Required<strong>{totalRequiredLitres ? `${totalRequiredLitres} L` : "—"}</strong></span><span>Estimated Diesel<strong>{estimatedFuel === null ? "—" : `${estimatedFuel.toFixed(2)} L`}</strong></span><span>Unloading Distance<strong>{routeDistanceLoading ? "Calculating…" : routeDistanceKm === null ? "—" : `${routeDistanceKm.toFixed(2)} km${trip.weight ? ` (${trip.weight} ${trip.weightUnit || "tons"})` : ""}`}</strong></span></div>
      </section>
      <section className="job-expense-summary te-estimate"><strong><Receipt size={14} />Estimated Cost</strong><div><span>Estimated Diesel Cost<strong>{formatMoney(estimatedDieselCost)}</strong></span><span>Estimated Toll<strong>{formatMoney(tollEstimate?.total ?? 0)}</strong></span><span className="total"><small>Total Estimated Cost</small><strong>{formatMoney(estimatedDieselCost + (tollEstimate?.total ?? 0))}</strong></span></div></section>
      </>}
      {expenseTab === "manager" && <>
      <h4>Diesel Expense</h4>
      <div className="job-expense-fields three"><label>Fuel Quantity (Litres)<input value={totalRequiredLitres} placeholder="Enter Diesel Required" readOnly /></label><label>Fuel Price (₹/Litre)<input type="number" min="0" step="any" value={fuelPrice} onChange={(event) => setFuelPrice(event.target.value)} /></label><div className="job-expense-total"><small>Total Diesel Cost</small><strong>{formatMoney(dieselExpenseCost)}</strong></div></div>
      </>}
      {expenseTab === "driver" && <>
      <section className="job-expense-summary"><strong>Driver Expenses{assignedDriverName ? ` · ${assignedDriverName}` : ""}</strong>{driverDieselFills.length || driverOtherExpenses.length ? <><ul>{driverDieselFills.map((fill, index) => <li key={`driver-fill-${index}`}><span>Diesel refill {index + 1} · {fill.litres} L · {formatMoney(numericValue(fill.cost))}</span>{fill.fileUrl && <a href={fill.fileUrl} target="_blank" rel="noreferrer">View bill</a>}{fill.meterFileUrl && <a href={fill.meterFileUrl} target="_blank" rel="noreferrer">View meter reading</a>}</li>)}{driverOtherExpenses.map((expense, index) => <li key={`driver-expense-${index}`}><span>{expense.category && expense.category !== "Other" ? expense.category : `Other expense ${index + 1}`}{expense.place ? ` · ${expense.place}` : ""} · {formatMoney(numericValue(expense.amount))}</span>{expense.fileUrl && <a href={expense.fileUrl} target="_blank" rel="noreferrer">View bill</a>}</li>)}</ul>{driverDieselFills.length > 0 && <p className="job-toll-status">Total driver diesel: {driverFillLitres.toFixed(2)} L · {formatMoney(driverFillCost)}</p>}</> : <p className="job-toll-status">No driver expenses submitted.</p>}</section>
      <section className="job-expense-summary"><strong>Driver Cost</strong><div><span>Diesel Bills<strong>{formatMoney(driverFillCost)}</strong></span><span>Other Expenses<strong>{formatMoney(driverOtherExpensesTotal)}</strong></span><span className="total"><small>Total Driver Cost</small><strong>{formatMoney(driverFillCost + driverOtherExpensesTotal)}</strong></span></div></section>
      </>}
      {expenseTab === "manager" && <>
      <details className="job-detail-accordion job-toll-accordion">
        <summary><span><strong>Toll Expense</strong><small>View the estimate and confirm the toll amount.</small></span></summary>
        <div className="job-toll-accordion-content">
          <section className="job-toll-calculator">
            <div className="job-toll-context">{tollVehicleClass ? `${getTollVehicleClassLabel(tollVehicleClass)} · Rate date ${tollTravelDate}` : "Toll vehicle class is not set on this trip."}</div>
            {tollEstimateLoading && <p className="job-toll-status">Calculating toll costs…</p>}
            {tollEstimateError && <p className="job-toll-error" role="alert">{tollEstimateError}</p>}
            {!tollEstimateLoading && tollEstimate && <div className="job-toll-result">
              {tollEstimate.plazas.length ? <ul>{tollEstimate.plazas.map((plaza) => <li key={plaza.plazaId}><span>{plaza.name}<small>{plaza.effectiveFrom ? `Rate from ${plaza.effectiveFrom}` : "No effective date"}</small></span><strong>{plaza.amount == null ? "Rate unavailable" : formatMoney(plaza.amount)}</strong></li>)}</ul> : <p className="job-toll-status">No toll plazas matched this route.</p>}
              <div className="job-toll-total"><span>Total toll amount</span><strong>{formatMoney(tollEstimate.total)}</strong></div>
              {tollEstimate.plazas.some((plaza) => plaza.amount == null) && <p className="job-toll-error">Some matched tolls have no rate for this class and date.</p>}
            </div>}
            {!tollEstimateLoading && !tollEstimate && !tollEstimateError && tollVehicleClass && <p className="job-toll-status">Toll costs are not available yet.</p>}
          </section>
          <label className="job-expense-single">Toll Amount (₹)<input type="number" min="0" step="any" value={tollAmount} onChange={(event) => setTollAmount(event.target.value)} /></label>
        </div>
      </details>
      <div className="job-other-expenses-heading"><h4>Other Expenses</h4><button type="button" onClick={() => setOtherExpenses((current) => [...current, { description: "", amount: "", fileUrl: "" }])}><Plus size={14} /> Add More Expense</button></div>
      {otherExpenses.map((expense, index) => <section className="job-other-expense" key={index}><div className="job-stop-title"><strong>Other Expense {index + 1}</strong>{otherExpenses.length > 1 && <button type="button" onClick={() => setOtherExpenses((current) => current.filter((_, itemIndex) => itemIndex !== index))}><Trash2 size={14} /> Delete</button>}</div><div className="job-expense-fields"><label>Description<input value={expense.description} onChange={(event) => updateExpense(index, { description: event.target.value })} placeholder="Driver food, parking, repair…" /></label><label>Amount (₹)<input type="number" min="0" step="any" value={expense.amount} onChange={(event) => updateExpense(index, { amount: event.target.value })} /></label></div><label className="job-upload-button"><Upload size={14} />{expense.file?.name || (expense.fileUrl ? "File uploaded" : "Upload Photo")}<input type="file" accept="image/jpeg,image/png,image/webp" onChange={(event) => selectExpensePhoto(index, event)} /></label>{expense.fileUrl && !expense.file && <a className="job-expense-photo-link" href={expense.fileUrl} target="_blank" rel="noreferrer">View uploaded file</a>}</section>)}
      <label className="job-expense-remarks">Remarks<textarea value={remarks} onChange={(event) => setRemarks(event.target.value)} placeholder="Add notes about this trip’s expenses" /></label>
      </>}
      {proofLinks.length > 0 && <section className="job-expense-summary"><strong>Uploaded Proofs</strong><ul>{proofLinks.map((proof) => <li key={proof.key}><span>{proof.label}</span><a href={proof.url} target="_blank" rel="noreferrer">View bill</a></li>)}</ul></section>}
      <section className="job-expense-summary te-summary"><strong><IndianRupee size={14} />Trip Expense Summary</strong><div><span>Diesel Cost<strong>{formatMoney(dieselExpenseCost)}</strong></span><span>Toll Expense<strong>{formatMoney(numericValue(tollAmount))}</strong></span><span>Other Expenses<strong>{formatMoney(otherExpensesTotal)}</strong></span><span className="total"><small>Total Expenses</small><strong>{formatMoney(totalExpenses)}</strong></span></div></section>
      </div>
      <aside className="te-aside"><section className="te-breakdown"><strong>Expense Breakdown</strong><div className="te-donut" style={{ background: donutBackground }}><span>{formatMoney(breakdownTotal)}</span></div><ul>{expenseSlices.map((slice) => <li key={slice.label}><i style={{ background: slice.color }} /><span>{slice.label}</span><small>{breakdownTotal > 0 ? Math.round((slice.value / breakdownTotal) * 100) : 0}%</small></li>)}</ul><div className="te-breakdown-total"><span>Total</span><strong>{formatMoney(breakdownTotal)}</strong></div></section></aside>
      </div>
      <div className="job-form-actions"><button className="job-form-save" type="submit" disabled={saving}><Save size={14} />{saving ? "Saving…" : "Save Trip Expenses"}</button></div>
    </form>
  </details>;
}

type PointPhase = "loading" | "unloading";

function TripPointForm({ job, trip, phase, onClose }: { job: TripJobRecord; trip: TripRecord; phase: PointPhase; onClose: () => void }) {
  const isLoading = phase === "loading";
  const [freightAmount, setFreightAmount] = useState(trip.freightAmount || "");
  const [changeReason, setChangeReason] = useState("");
  const [materialDimensions, setMaterialDimensions] = useState(trip.materialDimensions || "");
  const [weight, setWeight] = useState(trip.weight || "");
  const [otherPayments, setOtherPayments] = useState<OtherExpenseDraft[]>(trip.otherPayments.length
    ? trip.otherPayments.map((payment) => ({ ...payment, fileUrl: payment.fileUrl || "" }))
    : [{ description: "", amount: "0.00", fileUrl: "" }]);
  const [waitingDays, setWaitingDays] = useState((isLoading ? trip.loadingWaitingDays : trip.unloadingWaitingDays) || "0");
  const [waitingCostPerDay, setWaitingCostPerDay] = useState((isLoading ? trip.loadingWaitingCostPerDay : trip.unloadingWaitingCostPerDay) || "0");
  const [excessRatePerKm, setExcessRatePerKm] = useState((isLoading ? trip.excessDistanceRatePerKm : trip.unloadingExcessDistanceRatePerKm) || "0");
  const [excessKilometers, setExcessKilometers] = useState((isLoading ? trip.excessKilometers : trip.unloadingExcessKilometers) || "0");
  const [saving, setSaving] = useState(false);
  const freightPerKm = trip.isFreightPerKm === true;
  const pointLabel = isLoading ? "Loading" : "Unloading";
  const freightChanged = !freightPerKm && numericValue(freightAmount) !== numericValue(trip.freightAmount || "");
  const chargeLabels: Record<string, string> = {
    waitingDays: `Waiting Days at ${pointLabel} Point`,
    waitingCostPerDay: "Waiting Cost per Day",
    excessRatePerKm: "Excess Distance Charge per km",
    excessKilometers: "Excess Kilometers",
  };
  const savedCharges = isLoading
    ? { waitingDays: trip.loadingWaitingDays, waitingCostPerDay: trip.loadingWaitingCostPerDay, excessRatePerKm: trip.excessDistanceRatePerKm, excessKilometers: trip.excessKilometers }
    : { waitingDays: trip.unloadingWaitingDays, waitingCostPerDay: trip.unloadingWaitingCostPerDay, excessRatePerKm: trip.unloadingExcessDistanceRatePerKm, excessKilometers: trip.unloadingExcessKilometers };
  const currentCharges = { waitingDays, waitingCostPerDay, excessRatePerKm, excessKilometers };
  const changes: [string, string, string][] = [];
  if (freightChanged) changes.push(["Freight Amount", trip.freightAmount || "", freightAmount]);
  if (isLoading && materialDimensions.trim() !== (trip.materialDimensions || "").trim()) changes.push(["Material Dimensions", trip.materialDimensions || "", materialDimensions.trim()]);
  if (isLoading && weight !== (trip.weight || "")) changes.push(["Weight", trip.weight || "", weight]);
  const savedPaymentSummary = paymentSummary(trip.otherPayments);
  const currentPaymentSummary = paymentSummary(otherPayments);
  if (currentPaymentSummary !== savedPaymentSummary || otherPayments.some((payment) => payment.file)) changes.push(["Other Payments", savedPaymentSummary, currentPaymentSummary]);
  for (const [key, value] of Object.entries(currentCharges)) {
    const saved = savedCharges[key as keyof typeof savedCharges] || "0";
    if ((value || "0") !== saved) changes.push([chargeLabels[key], saved, value || "0"]);
  }
  const reasonMissing = changes.length > 0 && !changeReason.trim();

  const updatePayment = (index: number, key: "description" | "amount", value: string) => {
    setOtherPayments((current) => current.map((payment, itemIndex) => itemIndex === index ? { ...payment, [key]: value } : payment));
  };

  const saveTripPoint = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    try {
      const payments = otherPayments
        .filter((payment) => payment.description.trim() || numericValue(payment.amount) > 0)
        .map(({ description, amount, fileUrl }) => ({ description: description.trim(), amount, fileUrl }));
      const consignment = {
        ...(freightPerKm ? {} : { freightAmount }),
        ...(isLoading ? { materialDimensions: materialDimensions.trim(), weight } : {}),
        otherPayments: payments,
        otherPaymentsDescription: payments.map(({ description }) => description).filter(Boolean).join(" | "),
        otherPaymentsAmount: payments.map(({ amount }) => amount).join(" | "),
        otherPaymentsFileUrl: payments.map(({ fileUrl }) => fileUrl).filter(Boolean).join(" | "),
      };
      const charges = isLoading ? {
        loadingWaitingDays: waitingDays || "0",
        loadingWaitingCostPerDay: waitingCostPerDay || "0",
        excessDistanceRatePerKm: excessRatePerKm || "0",
        excessKilometers: excessKilometers || "0",
      } : {
        unloadingWaitingDays: waitingDays || "0",
        unloadingWaitingCostPerDay: waitingCostPerDay || "0",
        unloadingExcessDistanceRatePerKm: excessRatePerKm || "0",
        unloadingExcessKilometers: excessKilometers || "0",
      };
      const tripDocumentId = trip.documentId || job.tripDocumentId;
      await updateTripFields(tripDocumentId, { ...consignment, ...charges });
      const reason = changeReason.trim();
      try {
        await Promise.all(changes.map(([field, oldValue, newValue]) => auditLogService.createAuditLog(tripDocumentId, "update", field, oldValue, newValue, undefined, reason, phase)));
      } catch (auditError) {
        console.error("Point change audit logging failed:", auditError);
      }
      toast.success(`${pointLabel} point details saved.`);
      onClose();
    } catch (caughtError) {
      toast.error(caughtError instanceof Error ? caughtError.message : `${pointLabel} point details could not be saved.`);
    } finally {
      setSaving(false);
    }
  };

  return <form className="job-expenses-form" onSubmit={saveTripPoint}>
    <div className="job-point-grid">
      <div className="job-point-column">
        <section className="job-point-section job-point-section-blue">
          <header className="job-point-section-head"><span><Package size={16} /></span><div><strong>Consignment &amp; Freight Details</strong><small>Update these if this point changed the consignment.</small></div></header>
          <div className="job-point-section-body">
            <div className="job-expense-fields">
              {isLoading && <label>Dimensions (L x W x H)<input value={materialDimensions} onChange={(event) => setMaterialDimensions(event.target.value)} placeholder="e.g., 10x5x5 ft" required /></label>}
              {isLoading && <label>Weight ({trip.weightUnit || "tons"})<input type="number" min="0" step="any" value={weight} onChange={(event) => setWeight(event.target.value)} required /></label>}
              <label>Freight (₹)<input type="number" min="0" step="any" value={freightAmount} onChange={(event) => setFreightAmount(event.target.value)} disabled={freightPerKm} required={!freightPerKm} /></label>
            </div>
            {freightPerKm && <small className="job-tab-intro">Freight is calculated from the per-km rate on this trip.</small>}
          </div>
        </section>
        <section className="job-point-section job-point-section-orange">
          <header className="job-point-section-head"><span><Clock3 size={16} /></span><div><strong>Waiting &amp; Excess Charges</strong><small>Charges for time spent at the {pointLabel.toLowerCase()} point and distance beyond the agreed route.</small></div></header>
          <div className="job-point-section-body">
            <div className="job-expense-fields">
              <label>Waiting Days at {pointLabel} Point<input type="number" min="0" step="any" value={waitingDays} onChange={(event) => setWaitingDays(event.target.value)} /></label>
              <label>Waiting Cost per Day (₹)<input type="number" min="0" step="any" value={waitingCostPerDay} onChange={(event) => setWaitingCostPerDay(event.target.value)} /></label>
              <label>Excess Kilometers<input type="number" min="0" step="any" value={excessKilometers} onChange={(event) => setExcessKilometers(event.target.value)} /></label>
              <label>Excess Distance Charge per km (₹)<input type="number" min="0" step="any" value={excessRatePerKm} onChange={(event) => setExcessRatePerKm(event.target.value)} /></label>
            </div>
          </div>
        </section>
      </div>
      <div className="job-point-column">
        <section className="job-point-section job-point-section-purple">
          <header className="job-point-section-head"><span><Wallet size={16} /></span><div><strong>Other Payments</strong><small>Additional payments made at this point.</small></div></header>
          <div className="job-point-section-body">
            {otherPayments.map((payment, index) => <div className="job-other-payment" key={index}>
              <div className="job-stop-title"><strong>Payment {index + 1}</strong>{otherPayments.length > 1 && <button type="button" aria-label={`Remove payment ${index + 1}`} onClick={() => setOtherPayments((current) => current.filter((_, itemIndex) => itemIndex !== index))}><Trash2 size={14} /> Remove</button>}</div>
              <div className="job-expense-fields">
                <label>Payment Type<input value={payment.description} onChange={(event) => updatePayment(index, "description", event.target.value)} /></label>
                <label>Amount (₹)<input type="number" min="0" step="any" value={payment.amount} onChange={(event) => updatePayment(index, "amount", event.target.value)} /></label>
              </div>
            </div>)}
            {otherPayments.length < 5 && <button type="button" className="job-point-add-button" onClick={() => setOtherPayments((current) => [...current, { description: "", amount: "0.00", fileUrl: "" }])}><Plus size={14} /> Add More Payment</button>}
          </div>
        </section>
        <section className="job-point-section job-point-section-green">
          <header className="job-point-section-head"><span><Upload size={16} /></span><div><strong>Documents &amp; Attachments</strong><small>Upload relevant documents for this job.</small></div></header>
          <div className="job-point-section-body">
            <div className="job-point-upload"><small>Upload relevant documents for this job</small><button type="button" disabled title="Document upload is not available yet"><Upload size={14} /> Upload Files</button></div>
          </div>
        </section>
      </div>
    </div>
    {changes.length > 0 && <label className="job-change-reason">Reason for change <b className="job-required-mark">*</b><small>Changed: {changes.map(([field]) => field).join(", ")}</small><textarea value={changeReason} onChange={(event) => setChangeReason(event.target.value)} placeholder="Why were these details changed?" required /></label>}
    <div className="job-form-actions"><button className="job-form-save" type="submit" disabled={saving || changes.length === 0 || reasonMissing}><Save size={14} />{saving ? "Saving…" : `Save ${pointLabel} Point`}</button></div>
  </form>;
}

function TripPointDialog({ job, phase, onClose }: { job: TripJobRecord; phase: PointPhase; onClose: () => void }) {
  const [trip, setTrip] = useState<TripRecord | null>(null);
  const [error, setError] = useState("");
  const isLoading = phase === "loading";

  useEffect(() => {
    let active = true;
    void getTrip(job.tripDocumentId).then((loadedTrip) => {
      if (active) setTrip(loadedTrip);
    }).catch((caughtError: unknown) => {
      if (active) setError(caughtError instanceof Error ? caughtError.message : "Trip details could not be loaded.");
    });
    return () => { active = false; };
  }, [job.tripDocumentId]);

  return <div className="job-details-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="job-details-dialog job-trip-point-dialog" role="dialog" aria-modal="true" aria-labelledby="trip-point-title">
      <header className="job-details-header">
        <div>
          <span className="jobs-eyebrow">{isLoading ? "Loading point reached" : "Unloading point reached"}</span>
          <h2 id="trip-point-title">Trip {job.tripId}</h2>
        </div>
        <button type="button" className="job-close-dialog-dismiss" onClick={onClose} aria-label={`Close ${phase} point details`}><X size={18} /></button>
      </header>
      <div className="job-details-body">
        <div className="job-details-summary"><span className={`job-status-icon job-status-${job.status}`}><MapPin size={16} /></span><div><strong>{job.vehicleNumber || "Vehicle not assigned"}</strong><span>{(isLoading ? job.loadingLocation : job.unloadingLocation) || `${isLoading ? "Loading" : "Unloading"} location not set`}</span></div></div>
        {trip ? <TripPointForm job={job} trip={trip} phase={phase} onClose={onClose} /> : <div className={`job-detail-message${error ? " job-detail-error" : ""}`}>{error || "Loading trip details…"}</div>}
      </div>
    </section>
  </div>;
}

const jobDetailTabs = [
  { id: "point", label: "Loading Point Details", Icon: Package },
  { id: "fill", label: "Manual Job Schedule", Icon: CalendarDays },
  { id: "route", label: "Route Planning", Icon: Navigation },
  { id: "expense", label: "Trip Expenses and Changes", Icon: Receipt },
  { id: "overview", label: "Job Overview", Icon: FolderOpen },
] as const;
type JobDetailTab = (typeof jobDetailTabs)[number]["id"];

function JobDetailsAccordions({ job, progress, startingPointLabel, liveLocation, isAdmin, canEditRoute, onTollEstimateSaved, onStopReasonSaved, onRouteSaved }: { job: TripJobRecord; progress: number | null; startingPointLabel?: string; liveLocation?: JobCoordinates; isAdmin: boolean; canEditRoute: boolean; onTollEstimateSaved: (jobId: string, estimate: TollEstimateRecord) => void; onStopReasonSaved: (jobId: string, stopReasons: Record<string, string>) => void; onRouteSaved: (jobId: string, routePath: JobCoordinates[], distanceKm: string) => void }) {
  const [trip, setTrip] = useState<TripRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [activeTab, setActiveTab] = useState<JobDetailTab>("point");
  const [liveVehicle, setLiveVehicle] = useState<FleetXVehicle | null>(null);
  const currentLiveVehicle = liveVehicle && normalizeVehicleNumber(liveVehicle.vehicleNumber) === normalizeVehicleNumber(job.vehicleNumber) ? liveVehicle : null;
  const currentFuel = currentLiveVehicle?.otherAttributes.fuel;
  const initialDiesel = typeof currentFuel === "string" || typeof currentFuel === "number" ? String(currentFuel) : "";

  useEffect(() => {
    let active = true;
    setLiveVehicle(null);
    void getFleetXLiveVehicles().then((data) => {
      const vehicle = data.vehicles.find((item) => normalizeVehicleNumber(item.vehicleNumber) === normalizeVehicleNumber(job.vehicleNumber));
      if (active) setLiveVehicle(vehicle || null);
    }).catch(() => {});
    return () => { active = false; };
  }, [job.vehicleNumber]);

  useEffect(() => {
    setLoading(true);
    return subscribeToTrip(job.tripDocumentId, (loadedTrip) => {
      setTrip(loadedTrip);
      setError("");
      setLoading(false);
    }, (caughtError) => {
      setError(caughtError.message || "Trip details could not be loaded.");
      setLoading(false);
    });
  }, [job.tripDocumentId]);

  return <>
    <div className="job-details-tablist" role="tablist" aria-label="Job details sections">
      {jobDetailTabs.map((tab) => <button key={tab.id} type="button" role="tab" id={`job-tab-${tab.id}`} aria-controls={`job-panel-${tab.id}`} aria-selected={activeTab === tab.id} className={activeTab === tab.id ? "active" : ""} onClick={() => setActiveTab(tab.id)}><tab.Icon className="job-details-tab-icon" size={16} />{tab.label}</button>)}
    </div>
    {loading && !trip ? <div className="job-detail-message">Loading trip details…</div> : error ? <div className="job-detail-message job-detail-error">{error}</div> : null}
    <div className="job-details-tab-panel" role="tabpanel" id="job-panel-point" aria-labelledby="job-tab-point" hidden={activeTab !== "point"}>
      <p className="job-tab-intro">Update vehicle, freight and charge details for this point.</p>
      {trip && <TripPointForm job={job} trip={trip} phase="loading" onClose={() => setActiveTab("fill")} />}
    </div>
    <div className="job-details-accordions job-details-tab-panel" role="tabpanel" id="job-panel-fill" aria-labelledby="job-tab-fill" hidden={activeTab !== "fill"}>
      <p className="job-tab-intro">Create the planned route sequence and timings for this job.</p>
      {trip && <ManualScheduleForm job={job} trip={trip} startingPointLabel={startingPointLabel} />}
    </div>
    <div className="job-details-tab-panel" role="tabpanel" id="job-panel-overview" aria-labelledby="job-tab-overview" hidden={activeTab !== "overview"}>
      <JobOverviewPanel job={job} trip={trip} progress={progress} startingPointLabel={startingPointLabel} liveLocation={liveLocation} onNavigate={setActiveTab} />
    </div>
    <div className="job-details-accordions job-details-tab-panel" role="tabpanel" id="job-panel-route" aria-labelledby="job-tab-route" hidden={activeTab !== "route"}>
      {trip && <RoutePlanningAccordion job={job} trip={trip} startingPointLabel={startingPointLabel} liveLocation={liveLocation} isAdmin={isAdmin} canEditRoute={canEditRoute} onStopReasonSaved={onStopReasonSaved} onRouteSaved={onRouteSaved} />}
    </div>
    <div className="job-details-accordions job-details-tab-panel" role="tabpanel" id="job-panel-expense" aria-labelledby="job-tab-expense" hidden={activeTab !== "expense"}>
      {trip && <TripExpensesForm job={job} trip={trip} initialDiesel={initialDiesel} liveVehicle={currentLiveVehicle} onTollEstimateSaved={onTollEstimateSaved} />}
    </div>
  </>;
}

export default function JobsPage({ onSignOut }: JobsPageProps) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedJobId = searchParams.get("jobId");
  const linkedPhase = searchParams.get("phase");
  const [jobs, setJobs] = useState<TripJobRecord[]>([]);
  const [jobRequestDecisions, setJobRequestDecisions] = useState<JobRequestDecision[]>([]);
  useEffect(() => subscribeJobRequestDecisions(setJobRequestDecisions, () => setJobRequestDecisions([])), []);
  const [manualSchedules, setManualSchedules] = useState<Record<string, TripScheduleStop[]>>({});
  const [jobLocationStatuses, setJobLocationStatuses] = useState<Record<string, boolean>>({});
  const [jobLastLocations, setJobLastLocations] = useState<Record<string, string>>({});
  const [jobActivationStartingPoints, setJobActivationStartingPoints] = useState<Record<string, string>>({});
  const [jobLiveLocations, setJobLiveLocations] = useState<Record<string, JobCoordinates | null>>({});
  const [jobActivationCoordinates, setJobActivationCoordinates] = useState<Record<string, JobCoordinates | null>>({});
  const [jobTrips, setJobTrips] = useState<Record<string, TripRecord | null>>({});
  const lastJobLegs = useRef<Record<string, JobLegProgress>>({});
  const [jobLocationsLoaded, setJobLocationsLoaded] = useState(false);
  const [jobLocationsAvailable, setJobLocationsAvailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [profileLoaded, setProfileLoaded] = useState(false);
  const idleAlerts = useJobIdleAlerts(isAdmin, auth.currentUser?.uid ?? null);
  const idleAlertsByJob = useMemo(() => {
    const grouped = new Map<string, typeof idleAlerts>();
    idleAlerts.filter((alert) => alert.responses.length > 0).forEach((alert) => grouped.set(alert.jobId, [...(grouped.get(alert.jobId) ?? []), alert]));
    return grouped;
  }, [idleAlerts]);
  const [filter, setFilter] = useState<JobFilter>("active");
  const [currentPage, setCurrentPage] = useState(1);
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [dateFilter, setDateFilter] = useState("All dates");
  const [customDateRange, setCustomDateRange] = useState<DateRange | null>(null);
  const [dateMenuOpen, setDateMenuOpen] = useState(false);
  const [vehicleTab, setVehicleTab] = useState<"own" | "thirdParty">("own");
  const [fleetxVehicleKeys, setFleetxVehicleKeys] = useState<Set<string>>(new Set());
  useEffect(() => {
    void getFleetXVehicleNumbers()
      .then((vehicleNumbers) => setFleetxVehicleKeys(new Set(vehicleNumbers.map((vehicleNumber) => normalizeVehicleNumber(vehicleNumber)))))
      .catch((caughtError: unknown) => console.error("FleetX vehicles could not be loaded for job ownership:", caughtError));
  }, []);
  const [commentsJob, setCommentsJob] = useState<TripJobRecord | null>(null);
  const delayReasonsForDialog = useMemo(() => commentsJob ? collectDelayReasons(idleAlertsByJob.get(commentsJob.id) ?? []) : [], [commentsJob, idleAlertsByJob]);
  const [jobToView, setJobToView] = useState<TripJobRecord | null>(null);
  const [jobToMap, setJobToMap] = useState<TripJobRecord | null>(null);
  const [focusLiveVehicleOnMap, setFocusLiveVehicleOnMap] = useState(false);
  const [jobToClose, setJobToClose] = useState<TripJobRecord | null>(null);
  const [pointDialog, setPointDialog] = useState<{ job: TripJobRecord; phase: PointPhase } | null>(null);
  const [closeReason, setCloseReason] = useState("");
  const [closing, setClosing] = useState(false);
  const saveJobTollEstimate = useCallback((jobId: string, estimate: TollEstimateRecord) => {
    setJobTrips((current) => current[jobId] ? { ...current, [jobId]: { ...current[jobId]!, tollEstimate: estimate } } : current);
  }, []);
  const saveJobRoute = useCallback((jobId: string, unloadingRoutePath: JobCoordinates[], unloadingDistanceKm: string) => {
    setJobTrips((current) => current[jobId] ? { ...current, [jobId]: { ...current[jobId]!, unloadingRoutePath, unloadingDistanceKm } } : current);
  }, []);
  const saveJobStopReasons = useCallback((jobId: string, stopReasons: Record<string, string>) => {
    setJobTrips((current) => current[jobId] ? { ...current, [jobId]: { ...current[jobId]!, stopReasons } } : current);
  }, []);

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    if (import.meta.env.DEV) console.info("[Jobs] Page opened; starting Firestore subscriptions.");
    void getCurrentUserProfile().then((profile) => {
      if (!active) return;
      const isFleetAdmin = profile?.isAdmin === true || profile?.role === "admin";
      setIsAdmin(isFleetAdmin);
      setProfileLoaded(true);
      if (import.meta.env.DEV) console.info("[Jobs] User profile loaded.", { isFleetAdmin });
    }).catch((caughtError: unknown) => {
      setProfileLoaded(true);
      if (import.meta.env.DEV) console.error("[Jobs] User profile lookup failed.", caughtError);
    });
    void subscribeTripJobs((nextJobs) => {
      if (!active) return;
      setJobs(nextJobs);
      setError("");
      setLoading(false);
      if (import.meta.env.DEV) {
        const statusCounts = nextJobs.reduce<Record<string, number>>((counts, job) => {
          counts[job.status] = (counts[job.status] ?? 0) + 1;
          return counts;
        }, {});
        console.info("[Jobs] Firestore snapshot received.", { count: nextJobs.length, statusCounts });
      }
    }, (caughtError) => {
      if (!active) return;
      setError(caughtError.message || "Jobs could not be loaded.");
      setLoading(false);
      if (import.meta.env.DEV) console.error("[Jobs] Firestore subscription failed.", caughtError);
    }).then((stop) => {
      if (active) unsubscribe = stop;
      else stop();
    }).catch((caughtError: unknown) => {
      if (!active) return;
      setError(caughtError instanceof Error ? caughtError.message : "Jobs could not be loaded.");
      setLoading(false);
      if (import.meta.env.DEV) console.error("[Jobs] Could not start Firestore subscription.", caughtError);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    let active = true;
    const activatedJobs = jobs.filter((job) => job.activatedAt);
    const jobsNeedingHistory = activatedJobs.filter((job) => !job.startingPointCoordinates);
    setJobActivationStartingPoints(Object.fromEntries(activatedJobs.map((job) => [job.id, "Finding place…"])));
    void (async () => {
      const vehicles = jobsNeedingHistory.length ? (await getFleetXLiveVehicles().catch(() => ({ vehicles: [] }))).vehicles : [];
      const resolved = await Promise.all(activatedJobs.map(async (job) => {
        let coordinates = job.startingPointCoordinates || null;
        if (!coordinates && Number.isFinite(Date.parse(job.activatedAt))) {
          const vehicle = vehicles.find((item) => normalizeVehicleNumber(item.vehicleNumber) === normalizeVehicleNumber(job.vehicleNumber));
          if (vehicle) {
            try {
              const history = await getVehiclePlaybackHistory(vehicle.vehicleId, Date.parse(job.activatedAt), Date.parse(job.activatedAt) + 10 * 60 * 1000);
              const activationPoint = history.trips.flatMap((item) => item.routePoints).sort((first, second) => Date.parse(first.timeStamp) - Date.parse(second.timeStamp))[0];
              if (activationPoint) coordinates = { lat: activationPoint.latitude, lng: activationPoint.longitude };
            } catch {
              coordinates = null;
            }
          }
        }
        const label = coordinates ? await resolveLocationLabel(`${coordinates.lat.toFixed(4)}, ${coordinates.lng.toFixed(4)}`) : "Not available";
        return [job.id, coordinates, label] as const;
      }));
      if (!active) return;
      setJobActivationStartingPoints(Object.fromEntries(resolved.map(([jobId, _coordinates, label]) => [jobId, label])));
      setJobActivationCoordinates(Object.fromEntries(resolved.map(([jobId, coordinates]) => [jobId, coordinates])));
    })();
    return () => { active = false; };
  }, [jobs]);

  useEffect(() => {
    if (!profileLoaded) return;
    if (jobs.length === 0) {
      setJobLocationStatuses({});
      setJobLastLocations({});
      setJobLiveLocations({});
      setJobLocationsLoaded(true);
      setJobLocationsAvailable(true);
      return;
    }
    let active = true;
    const loadLocationStatuses = async (showPending: boolean) => {
      if (showPending) setJobLocationsLoaded(false);
      try {
        let statuses: Record<string, boolean>;
        let lastLocations: Record<string, string>;
        let liveLocations: Record<string, JobCoordinates | null>;
        if (isAdmin) {
          const vehicles = (await getFleetXLiveVehicles()).vehicles;
          const vehiclesByNumber = new Map(vehicles.map((vehicle) => [normalizeVehicleNumber(vehicle.vehicleNumber), vehicle]));
          lastLocations = Object.fromEntries(jobs.map((job) => {
            const vehicle = vehiclesByNumber.get(normalizeVehicleNumber(job.vehicleNumber));
            const location = vehicle && Number.isFinite(vehicle.latitude) && Number.isFinite(vehicle.longitude)
              ? `${vehicle.latitude!.toFixed(4)}, ${vehicle.longitude!.toFixed(4)}`
              : "Not available";
            return [job.id, location];
          }));
          liveLocations = Object.fromEntries(jobs.map((job) => {
            const vehicle = vehiclesByNumber.get(normalizeVehicleNumber(job.vehicleNumber));
            return [job.id, vehicle && Number.isFinite(vehicle.latitude) && Number.isFinite(vehicle.longitude)
              ? { lat: vehicle.latitude!, lng: vehicle.longitude! }
              : null];
          }));
          statuses = Object.fromEntries(jobs.map((job) => [job.id, lastLocations[job.id] !== "Not available"]));
        } else {
          const result = await getTripJobLocationStatuses(jobs.map((job) => job.id));
          statuses = result.statuses;
          lastLocations = result.lastLocations;
          liveLocations = Object.fromEntries(jobs.map((job) => {
            const [lat, lng] = (lastLocations[job.id] || "").split(",").map(Number);
            return [job.id, Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null];
          }));
        }
        if (active) {
          setJobLocationStatuses(statuses);
          setJobLiveLocations(liveLocations);
          setJobLastLocations(Object.fromEntries(Object.entries(lastLocations).map(([jobId, location]) => [jobId, location === "Not available" ? location : "Finding place…"])));
          setJobLocationsAvailable(true);
          void Promise.all(Object.entries(lastLocations).map(async ([jobId, location]) => [jobId, location === "Not available" ? location : await resolveLocationLabel(location)] as const)).then((entries) => {
            if (active) setJobLastLocations(Object.fromEntries(entries));
          });
        }
      } catch {
        if (active) setJobLocationsAvailable(false);
      } finally {
        if (active) setJobLocationsLoaded(true);
      }
    };
    void loadLocationStatuses(true);
    const interval = window.setInterval(() => { void loadLocationStatuses(false); }, 60_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [isAdmin, jobs, profileLoaded]);

  const jobsWithLiveStatus = useMemo(() => {
    if (!jobLocationsLoaded || !jobLocationsAvailable) return jobs;
    return jobs.map((job) => {
      if (terminalStatuses.has(job.status) || job.status === "setup_required") return job;
      const hasLiveLocation = jobLocationStatuses[job.id] === true;
      const status: TripJobRecord["status"] = hasLiveLocation ? (job.status === "idle" ? "ongoing" : job.status) : "idle";
      return { ...job, status };
    });
  }, [jobs, jobLocationStatuses, jobLocationsAvailable, jobLocationsLoaded]);

  const tabJobs = useMemo(() => jobsWithLiveStatus.filter((job) => fleetxVehicleKeys.has(normalizeVehicleNumber(job.vehicleNumber)) === (vehicleTab === "own")), [fleetxVehicleKeys, jobsWithLiveStatus, vehicleTab]);
  const ownJobCount = useMemo(() => jobsWithLiveStatus.filter((job) => fleetxVehicleKeys.has(normalizeVehicleNumber(job.vehicleNumber))).length, [fleetxVehicleKeys, jobsWithLiveStatus]);
  const filterCounts = useMemo(() => Object.fromEntries(JOB_FILTER_OPTIONS.map(({ value }) => [value, tabJobs.filter((job) => matchesJobFilter(job, value, idleAlertsByJob)).length])) as Record<JobFilter, number>, [idleAlertsByJob, tabJobs]);
  const queuePositions = new Map<string, number>();
  const queuedCounts = new Map<string, number>();
  jobsWithLiveStatus.filter((job) => !terminalStatuses.has(job.status)).forEach((job) => {
    const vehicleKey = normalizeVehicleNumber(job.vehicleNumber);
    const position = (queuedCounts.get(vehicleKey) ?? 0) + 1;
    queuedCounts.set(vehicleKey, position);
    queuePositions.set(job.id, position);
  });
  const visibleJobs = useMemo(() => tabJobs.filter((job) => {
    const searchValue = `${job.tripId} ${job.vehicleNumber} ${job.loadingLocation} ${job.unloadingLocation}`.toLowerCase();
    return matchesJobFilter(job, filter, idleAlertsByJob)
      && searchValue.includes(search.trim().toLowerCase())
      && (dateFilter === "All dates" || matchesDateFilter(job.queueCreatedAt, dateFilter, customDateRange));
  }).sort((first, second) => (Date.parse(second.queueCreatedAt) || 0) - (Date.parse(first.queueCreatedAt) || 0)), [customDateRange, dateFilter, filter, idleAlertsByJob, tabJobs, search]);
  const pageCount = Math.max(1, Math.ceil(visibleJobs.length / JOBS_PER_PAGE));
  const paginatedJobs = useMemo(() => visibleJobs.slice((currentPage - 1) * JOBS_PER_PAGE, currentPage * JOBS_PER_PAGE), [currentPage, visibleJobs]);
  const firstVisibleJob = visibleJobs.length ? (currentPage - 1) * JOBS_PER_PAGE + 1 : 0;
  const lastVisibleJob = Math.min(currentPage * JOBS_PER_PAGE, visibleJobs.length);

  useEffect(() => {
    const jobsNeedingTrips = paginatedJobs.filter((job) => !Object.prototype.hasOwnProperty.call(jobTrips, job.id));
    if (!jobsNeedingTrips.length) return;
    let active = true;
    void Promise.all(jobsNeedingTrips.map(async (job) => {
      try {
        return [job.id, await getTrip(job.tripDocumentId)] as const;
      } catch {
        return [job.id, null] as const;
      }
    })).then((entries) => {
      if (active) setJobTrips((current) => ({ ...current, ...Object.fromEntries(entries) }));
    });
    return () => { active = false; };
  }, [jobTrips, paginatedJobs]);

  useEffect(() => {
    const jobsNeedingSchedule = paginatedJobs.filter((job) => !manualSchedules[job.id] && [job.plannedLoadingArrivalDate, job.plannedLoadingArrivalTime, job.plannedLoadingDepartureDate, job.plannedLoadingDepartureTime, job.plannedUnloadingArrivalDate, job.plannedUnloadingArrivalTime, job.plannedUnloadingDepartureDate, job.plannedUnloadingDepartureTime].some((value) => !value));
    if (!jobsNeedingSchedule.length) return;
    let active = true;
    void Promise.all(jobsNeedingSchedule.map(async (job) => {
      try {
        const trip = await getTrip(job.tripDocumentId);
        return [job.id, trip.manualScheduleStops || []] as const;
      } catch {
        return [job.id, []] as const;
      }
    })).then((entries) => {
      if (active) setManualSchedules((current) => ({ ...current, ...Object.fromEntries(entries) }));
    });
    return () => { active = false; };
  }, [manualSchedules, paginatedJobs]);

  useEffect(() => {
    setCurrentPage(1);
  }, [customDateRange, dateFilter, filter, search, vehicleTab]);

  useEffect(() => {
    setCurrentPage((page) => Math.min(page, pageCount));
  }, [pageCount]);

  useEffect(() => {
    if (!linkedJobId) return;
    if (filter !== "all" || search || dateFilter !== "All dates" || customDateRange) {
      setFilter("all");
      setSearch("");
      setDateFilter("All dates");
      setCustomDateRange(null);
      return;
    }
    const jobIndex = visibleJobs.findIndex((job) => job.id === linkedJobId);
    if (jobIndex < 0) return;
    const targetPage = Math.floor(jobIndex / JOBS_PER_PAGE) + 1;
    if (currentPage !== targetPage) {
      setCurrentPage(targetPage);
      return;
    }
    document.getElementById(`job-card-${linkedJobId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [currentPage, customDateRange, dateFilter, filter, linkedJobId, search, visibleJobs]);

  useEffect(() => {
    if (!jobToView) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setJobToView(null);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [jobToView]);

  useEffect(() => {
    if (!jobToView) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previousOverflow; };
  }, [jobToView]);


  useEffect(() => {
    if (!dateMenuOpen && !statusMenuOpen) return;
    const closeFilterMenus = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("[data-date-filter], [data-job-status-filter]")) return;
      setDateMenuOpen(false);
      setStatusMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeFilterMenus, true);
    return () => document.removeEventListener("pointerdown", closeFilterMenus, true);
  }, [dateMenuOpen, statusMenuOpen]);

  const selectedFilterOption = JOB_FILTER_OPTIONS.find((option) => option.value === filter)!;
  const SelectedFilterIcon = selectedFilterOption.icon;

  const submitClose = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!jobToClose || jobToClose.status === "idle" || closeReason.trim().length < 3) return;
    setClosing(true);
    try {
      await closeTripJob(jobToClose.id, closeReason.trim());
      toast.success(`Job ${jobToClose.tripId} closed.`);
      setJobToClose(null);
      setCloseReason("");
    } catch (caughtError) {
      toast.error(caughtError instanceof Error ? caughtError.message : "The job could not be closed.");
    } finally {
      setClosing(false);
    }
  };
  useEffect(() => {
    if (!isAdmin || !linkedJobId || (linkedPhase !== "loading" && linkedPhase !== "unloading")) return;
    const linkedJob = jobs.find((job) => job.id === linkedJobId);
    if (linkedJob && (linkedPhase === "loading" || hasReachedUnloading(linkedJob))) setPointDialog({ job: linkedJob, phase: linkedPhase });
  }, [isAdmin, jobs, linkedJobId, linkedPhase]);

  const seenJobPhases = useRef<Record<string, string>>({});
  useEffect(() => {
    if (!isAdmin || pointDialog) return;
    const seen = seenJobPhases.current;
    const reachedLoading = jobs.find((job) => job.phase === "loading" && seen[job.id] !== undefined && seen[job.id] !== "loading");
    for (const job of jobs) seen[job.id] = job.phase;
    if (reachedLoading) setPointDialog({ job: reachedLoading, phase: "loading" });
  }, [isAdmin, jobs, pointDialog]);

  const closePointDialog = () => {
    setPointDialog(null);
    if (!linkedPhase) return;
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete("phase");
    setSearchParams(nextParams, { replace: true });
  };

  const jobDetailsStartingPoint = jobToView?.activatedAt
    ? jobActivationStartingPoints[jobToView.id] || "Finding place…"
    : "";
  const jobLegs = (job: TripJobRecord) => {
    const legs = jobLegProgress(job, jobTrips[job.id], jobLiveLocations[job.id], jobActivationCoordinates[job.id], lastJobLegs.current[job.id]);
    if (legs.live) lastJobLegs.current[job.id] = legs;
    return legs;
  };
  const jobPercent = (job: TripJobRecord) => jobProgressPercent(jobLegs(job));

  return <FleetLayout onSignOut={onSignOut} activeNav="Jobs">
    <div className="jobs-page">
      <header className="jobs-page-header">
        <div>
          <h1>Jobs<span>({jobs.length})</span></h1>
          <p>Trips are queued by vehicle and progress automatically from FleetX location updates.</p>
        </div>
      </header>

      <section className="jobs-panel">
        <div className="fleetx-tabs jobs-vehicle-tabs" role="tablist" aria-label="Vehicle ownership">
          <button type="button" role="tab" aria-selected={vehicleTab === "own"} className={vehicleTab === "own" ? "active" : ""} onClick={() => setVehicleTab("own")}>Own Jobs ({ownJobCount})</button>
          <button type="button" role="tab" aria-selected={vehicleTab === "thirdParty"} className={vehicleTab === "thirdParty" ? "active" : ""} onClick={() => setVehicleTab("thirdParty")}>Third Party Jobs ({jobsWithLiveStatus.length - ownJobCount})</button>
        </div>
        <div className="jobs-toolbar">
          <div className="jobs-status-filter" data-job-status-filter>
            <button type="button" className="jobs-status-trigger" aria-expanded={statusMenuOpen} onClick={() => { setStatusMenuOpen((open) => !open); setDateMenuOpen(false); }}>
              <SelectedFilterIcon className={`jobs-status-option-icon ${selectedFilterOption.value}`} size={15} />
              <span>{selectedFilterOption.label}</span>
              <span className="jobs-status-count">{filterCounts[filter]}</span>
              <ChevronDown size={14} />
            </button>
            {statusMenuOpen && <div className="jobs-status-menu" role="listbox" aria-label="Filter jobs by status">
              {JOB_FILTER_OPTIONS.map(({ value, label, icon: Icon }) => <button key={value} type="button" role="option" aria-selected={filter === value} className={filter === value ? "selected" : ""} onClick={() => { setFilter(value); setStatusMenuOpen(false); }}>
                <Icon className={`jobs-status-option-icon ${value}`} size={21} />
                <span>{label}</span>
                <span className="jobs-status-count">{filterCounts[value]}</span>
              </button>)}
            </div>}
          </div>
          <DateRangeFilter activeFilter={dateFilter} customRange={customDateRange} isOpen={dateMenuOpen} onToggle={() => { setDateMenuOpen((open) => !open); setStatusMenuOpen(false); }} onClose={() => setDateMenuOpen(false)} onQuickRange={(value) => { setDateFilter(value); setCustomDateRange(null); setDateMenuOpen(false); }} onApplyCustom={(range) => { setCustomDateRange(range); setDateFilter("Custom range"); setDateMenuOpen(false); }} />
          <input className="jobs-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search trip, vehicle, or location" aria-label="Search jobs" />
        </div>

        {loading ? <div className="jobs-state">Loading jobs…</div> : error ? <div className="jobs-state jobs-error">{error}</div> : visibleJobs.length === 0 ? <div className="jobs-empty"><span><Truck size={21} /></span><strong>{jobs.length ? "No jobs match these filters" : "No trip jobs yet"}</strong><p>Jobs are created automatically when a new trip is saved.</p></div> : <div className="jobs-list">
          {paginatedJobs.map((job) => <article id={`job-card-${job.id}`} className={`job-card job-status-${job.status}${job.id === linkedJobId ? " job-card-linked" : ""}`} key={job.id}>
            <div className="job-card-top">
              <div className="job-title-group"><span className={`job-status-icon job-status-${job.status}`}><JobStatusIcon job={job} /></span><div><div className="job-title-line"><strong>Trip {job.tripId}</strong><span className={`job-card-status job-status-${job.status}`}><i />{statusLabel(job)}</span></div><small className="job-card-vehicle"><Truck size={13} /> <strong>{job.vehicleNumber || "Vehicle not assigned"}</strong> {!terminalStatuses.has(job.status) && <span className="job-queue-position">Queue position {queuePositions.get(job.id)}</span>}</small><small className="job-booked-by"><User size={13} /> Booked by <strong>{jobTrips[job.id]?.userName?.trim() || (Object.prototype.hasOwnProperty.call(jobTrips, job.id) ? "Not available" : "Loading...")}</strong></small>{jobTrips[job.id] && <small className="job-trip-summary"><span><Package size={13} /> Dimensions <strong>{jobTrips[job.id].materialDimensions || "—"}</strong></span><span><Scale size={13} /> Weight <strong>{jobTrips[job.id].weight ? `${jobTrips[job.id].weight} ${jobTrips[job.id].weightUnit || "tons"}` : "—"}</strong></span><span><IndianRupee size={13} /> Freight <strong>{formatMoney(numericValue(jobTrips[job.id].freightAmount))}</strong></span></small>}</div></div>
              <div className="job-actions">
                <button type="button" className="job-comments-button" aria-label={`View trip comments and delay reasons for trip ${job.tripId}`} title="Trip comments and delay reasons" onClick={() => setCommentsJob(job)}><MessageSquare size={16} /></button>
                <button type="button" className="job-open-button" aria-label={`Open job details for trip ${job.tripId}`} disabled={!jobLocationsLoaded || !jobLocationsAvailable || job.status === "idle"} title={!jobLocationsLoaded ? "Checking live vehicle location" : !jobLocationsAvailable ? "Live vehicle location could not be verified" : job.status === "idle" ? "Unavailable while the vehicle is offline" : "Open job details"} onClick={() => { if (jobLocationsLoaded && jobLocationsAvailable && job.status !== "idle") setJobToView(job); }}><FolderOpen size={18} aria-hidden="true" /></button>
                {job.status === "setup_required" && <button type="button" className="job-secondary-button" onClick={() => navigate(`/trips/${job.tripDocumentId}/edit`)}>Complete trip setup <ArrowRight size={14} /></button>}
                {isAdmin && !terminalStatuses.has(job.status) && <button type="button" className="job-close-button" aria-label={`Close job for trip ${job.tripId}`} disabled={!jobLocationsLoaded || !jobLocationsAvailable || job.status === "idle"} title={!jobLocationsLoaded ? "Checking live vehicle location" : !jobLocationsAvailable ? "Live vehicle location could not be verified" : job.status === "idle" ? "Unavailable while the vehicle is offline" : "Close job"} onClick={() => { if (jobLocationsLoaded && jobLocationsAvailable && job.status !== "idle") { setJobToClose(job); setCloseReason(""); } }}><CircleX size={18} aria-hidden="true" /></button>}
              </div>
              <div className="job-card-tracking"><JobScheduleTiming job={job} legs={jobLegs(job)} scheduleStops={manualSchedules[job.id]} trip={jobTrips[job.id]} activationStartingPoint={jobActivationStartingPoints[job.id]} activationCoordinates={jobActivationCoordinates[job.id]} currentLocation={jobLastLocations[job.id]} liveCoordinates={jobLiveLocations[job.id]} loadingDecision={loadingDecisionStatus(jobRequestDecisions, job.tripDocumentId)} onPointOpen={isAdmin ? (phase) => setPointDialog({ job, phase }) : undefined} onConnectorDoubleClick={() => { setFocusLiveVehicleOnMap(true); setJobToMap(job); }} /></div>
            </div>
            <footer className="job-card-footer">
              <span className="job-footer-metric"><CalendarDays size={15} aria-hidden="true" /><span>Deadline<strong>{formatDate(job.deliveryDeadline)}</strong></span></span>
              {job.activatedAt && <span className="job-footer-metric"><Clock3 size={15} aria-hidden="true" /><span>Activated<strong>{formatDate(job.activatedAt)}</strong></span></span>}
              <button type="button" className="job-route-map-link job-footer-metric" aria-label={`Show route map with starting, loading, unloading, and live vehicle locations for ${job.vehicleNumber || "vehicle"}`} onClick={() => { setFocusLiveVehicleOnMap(false); setJobToMap(job); }}><MapPin size={15} aria-hidden="true" /><span>Track Route<strong>{jobLastLocations[job.id] || "Not available"}</strong></span></button>
              <JobEstimatedDiesel job={job} trip={jobTrips[job.id] || null} liveLocation={jobLiveLocations[job.id] || undefined} />
              <JobTollEstimate job={job} trip={Object.prototype.hasOwnProperty.call(jobTrips, job.id) ? jobTrips[job.id] : undefined} onTollEstimateSaved={saveJobTollEstimate} />
              <JobEstimatedTripExpense trip={Object.prototype.hasOwnProperty.call(jobTrips, job.id) ? jobTrips[job.id] : undefined} />
              {job.status === "idle" && <span className="job-offline-message"><PauseCircle size={13} /> Vehicle offline — waiting for live location</span>}
              {jobLocationsLoaded && !jobLocationsAvailable && <span className="job-offline-message"><PauseCircle size={13} /> Live vehicle location unavailable — actions blocked</span>}
              {job.status === "closed" && job.closeReason && <span className="job-close-reason">Reason: {job.closeReason}</span>}
            </footer>
          </article>)}
        </div>}
        <div className="trips-pagination jobs-pagination" aria-label="Jobs pagination">
          <span>Showing {firstVisibleJob}–{lastVisibleJob} of {visibleJobs.length} jobs</span>
          <div className="trips-pagination-controls">
            <button type="button" aria-label="Previous page" onClick={() => setCurrentPage((page) => Math.max(1, page - 1))} disabled={currentPage === 1 || !visibleJobs.length}><ChevronLeft size={16} /></button>
            <span>Page {currentPage} of {pageCount}</span>
            <button type="button" aria-label="Next page" onClick={() => setCurrentPage((page) => Math.min(pageCount, page + 1))} disabled={currentPage === pageCount || !visibleJobs.length}><ChevronRight size={16} /></button>
          </div>
        </div>
      </section>

    </div>

    {jobToView && <div className="job-details-backdrop job-details-workspace-backdrop" role="presentation">
      <section className="job-details-dialog job-details-workspace" role="dialog" aria-modal="true" aria-labelledby="job-details-title">
        <header className="job-details-header">
          <div className="job-details-title-group">
            <div>
              <span className="jobs-eyebrow">Job Details</span>
              <div><h2 id="job-details-title">Trip {jobToView.tripId}</h2><span className="job-details-status-pill">{statusLabel(jobToView)}</span></div>
            </div>
          </div>
          <div className="job-details-header-actions">
            <button type="button" className="job-close-dialog-dismiss" onClick={() => setJobToView(null)} aria-label="Close job details"><X size={18} /></button>
          </div>
        </header>
        <div className="job-details-body">
          <div className="job-route-strip">
            <div className="job-route-card job-route-card-start"><span><MapPin size={16} /></span><div><small>Load From</small><strong>{jobDetailsStartingPoint || "Starting point not set"}</strong></div></div>
            <div className="job-route-card job-route-card-loading"><span><MapPin size={16} /></span><div><small>Loading Point</small><strong>{jobToView.loadingLocation || "Location not set"}</strong></div></div>
            <div className="job-route-card job-route-card-unloading"><span><MapPin size={16} /></span><div><small>Unload To</small><strong>{jobToView.unloadingLocation || "Location not set"}</strong></div></div>
          </div>
          <JobProgress percentage={jobPercent(jobToView)} />
          <JobDetailsAccordions job={jobToView} progress={jobPercent(jobToView)} startingPointLabel={jobActivationStartingPoints[jobToView.id]} liveLocation={jobLiveLocations[jobToView.id] || undefined} isAdmin={isAdmin} canEditRoute={isAdmin || jobToView.createdBy === auth.currentUser?.uid} onTollEstimateSaved={saveJobTollEstimate} onStopReasonSaved={saveJobStopReasons} onRouteSaved={saveJobRoute} />
          <div className="job-details-footer">
            <div className="job-details-footer-card"><span><Receipt size={16} /></span><div><small>Trip ID</small><strong>{jobToView.tripId}</strong></div></div>
            <div className="job-details-footer-card"><span><CheckCircle2 size={16} /></span><div><small>Job Status</small><strong>{statusLabel(jobToView)}</strong></div></div>
            <div className="job-details-footer-card"><span><Truck size={16} /></span><div><small>Vehicle</small><strong>{jobToView.vehicleNumber || "Not assigned"}</strong></div></div>
            <div className="job-details-footer-card"><span><Navigation size={16} /></span><div><small>Loading Radius</small><strong>{jobToView.loadingPointRadiusKm} km</strong></div></div>
            <div className="job-details-footer-card"><span><MapPin size={16} /></span><div><small>Unloading Radius</small><strong>{jobToView.unloadingPointRadiusKm} km</strong></div></div>
            <div className="job-details-footer-card"><span><CalendarDays size={16} /></span><div><small>Created On</small><strong>{jobToView.queueCreatedAt ? formatDate(jobToView.queueCreatedAt) : "Not set"}</strong></div></div>
          </div>
        </div>
      </section>
    </div>}

    {jobToMap && <JobRouteMap job={jobToMap} trip={jobTrips[jobToMap.id] || null} liveLocation={jobLiveLocations[jobToMap.id] || undefined} startingPointLabel={jobActivationStartingPoints[jobToMap.id]} isAdmin={isAdmin} canEditRoute={false} onStopReasonSaved={saveJobStopReasons} onRouteSaved={saveJobRoute} onClose={() => { setJobToMap(null); setFocusLiveVehicleOnMap(false); }} focusLiveVehicle={focusLiveVehicleOnMap} />}

    {commentsJob && <TripCommentsDialog
      open
      tripDocumentId={commentsJob.tripDocumentId}
      tripId={commentsJob.tripId}
      vehicleNumber={commentsJob.vehicleNumber}
      initialLocation={jobLastLocations[commentsJob.id] || ""}
      additionalComments={delayReasonsForDialog.map((item) => ({
        id: `idle:${item.key}`,
        authorName: item.submittedByName,
        location: item.location,
        message: item.reason,
        expectedMovementAtMillis: item.expectedMoveAtMillis,
        createdAtMillis: item.submittedAtMillis,
      }))}
      onClose={() => setCommentsJob(null)}
    />}

    {pointDialog && <TripPointDialog job={pointDialog.job} phase={pointDialog.phase} onClose={closePointDialog} />}

    {jobToClose && <div className="job-close-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !closing) setJobToClose(null); }}>
      <section className="job-close-dialog" role="dialog" aria-modal="true" aria-labelledby="job-close-title">
        <button type="button" className="job-close-dialog-dismiss" onClick={() => setJobToClose(null)} aria-label="Close dialog" disabled={closing}><X size={18} /></button>
        <span className="job-close-dialog-icon"><AlertTriangle size={20} /></span>
        <h2 id="job-close-title">Close trip {jobToClose.tripId}?</h2>
        <p>Closing this job will release the vehicle queue so its next trip can begin.</p>
        <form onSubmit={submitClose}>
          <label htmlFor="job-close-reason">Problem or exception reason</label>
          <textarea id="job-close-reason" value={closeReason} onChange={(event) => setCloseReason(event.target.value)} maxLength={1000} minLength={3} required placeholder="Describe why this job must be closed" />
          <div className="job-close-dialog-actions"><button type="button" className="job-secondary-button" onClick={() => setJobToClose(null)} disabled={closing}>Keep job open</button><button type="submit" className="job-confirm-close" disabled={closing || closeReason.trim().length < 3}>{closing ? "Closing…" : "Close job"}</button></div>
        </form>
      </section>
    </div>}
  </FleetLayout>;
}
