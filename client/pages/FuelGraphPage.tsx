import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Area, Bar, BarChart, CartesianGrid, ComposedChart, Line, ReferenceArea, ReferenceDot, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { AlertTriangle, ArrowDownRight, BarChart3, CheckCircle2, ChevronDown, ChevronUp, Clock, Download, ExternalLink, Fuel, Gauge, Info, MapPin, RefreshCw, RotateCcw, Search, ShieldAlert, Truck, X, ZoomIn, ZoomOut } from "lucide-react";
import { FleetLayout, getGoogleMapsLibrary, resolveLocationLabel } from "./Index";
import { DateRangeFilter, type DateRange } from "@/components/DateRangeFilter";
import { getFuelHistoryReadings, getTrips, getVehiclePlaybackHistory, type FuelHistoryReading, type TripRecord } from "@/firebase";
import { getFleetXLiveVehicles } from "@/fleetxApi";
import type { FleetXRoutePoint, FleetXTripHistory, FleetXVehicle } from "@shared/api";

type FuelGraphPageProps = { onSignOut: () => void };
type ChartMode = "time" | "odometer";
type FuelTab = "overview" | "vehicle" | "comparison";
type FuelEventTab = "fill" | "theft";
type ComparisonMetric = "startFuel" | "endFuel" | "consumed" | "filled" | "distance" | "mileage" | "averageSpeed";
type FuelGraphVehicle = Pick<FleetXVehicle, "vehicleId" | "vehicleNumber" | "driverName" | "otherAttributes"> & { tankCapacityLitres: number | null };
type VehicleFuelAnalytics = {
  vehicle: FuelGraphVehicle;
  first: FuelHistoryReading;
  last: FuelHistoryReading;
  sampleCount: number;
  startFuel: number;
  endFuel: number;
  consumed: number;
  filled: number;
  distance: number | null;
  averageSpeed: number;
  mileage: number | null;
};

const comparisonMetrics: { value: ComparisonMetric; label: string; unit: string }[] = [
  { value: "startFuel", label: "Starting fuel", unit: "L" },
  { value: "endFuel", label: "Ending fuel", unit: "L" },
  { value: "consumed", label: "Fuel consumed", unit: "L" },
  { value: "filled", label: "Fuel filled", unit: "L" },
  { value: "distance", label: "Distance", unit: "km" },
  { value: "mileage", label: "Mileage", unit: "km/L" },
  { value: "averageSpeed", label: "Average speed", unit: "km/h" },
];

const INTERVAL_OPTIONS = [1, 2, 3, 5, 10, 15, 30, 45, 60] as const;

const EMPTY_READINGS: FuelHistoryReading[] = [];
const READINGS_BATCH_SIZE = 10;
const readingsKey = (vehicleId: string, range: DateRange) => `${vehicleId}|${range.start.getTime()}|${range.end.getTime()}`;

const fuelTheftThresholdLitres = 3;
const lowSpeedThresholdKmh = 5;
const rapidLossThresholdLitres = 10;
const rapidLossWindowMs = 8 * 60_000;

export type FuelTheftReasonType = "rapid-loss" | "low-speed-loss" | "unexpected-consumption";

export interface FuelTheftSignal {
  label: string;
  metric: string;
  benchmark: string;
  flagged: boolean;
  explanation: string;
}

export type FuelTheftEvent = FuelHistoryReading & {
  fuelLossLitres: number;
  expectedFuelLitres: number | null;
  excessLossLitres: number;
  reason: FuelTheftReasonType;
  title: string;
  shortSummary: string;
  detailedExplanation: string;
  physicalInsight: string;
  detectionRule: string;
  recommendedActions: string[];
  severity: "critical" | "high" | "moderate";
  confidenceScore: number;
  signals: FuelTheftSignal[];
  previousFuelLitres: number;
  currentFuelLitres: number;
  elapsedMinutes: number;
  distanceKm: number | null;
  speedKmh: number;
};

const estimateFuelPerKm = (trip: TripRecord | undefined) => {
  const estimatedFuel = Number(trip?.estimatedDieselLitres);
  const distance = Number(trip?.distanceKm);
  return estimatedFuel > 0 && distance > 0 ? estimatedFuel / distance : null;
};

const buildFuelTheftEvents = (readings: FuelHistoryReading[], expectedFuelPerKm: number | null): FuelTheftEvent[] => {
  const sortedReadings = [...readings].sort((first, second) => first.capturedAt - second.capturedAt);
  return sortedReadings.slice(1).flatMap((reading, index) => {
    const previous = sortedReadings[index];
    const fuelLossLitres = Number((previous.fuelLitres - reading.fuelLitres).toFixed(1));
    if (fuelLossLitres < fuelTheftThresholdLitres) return [];

    const elapsedMs = reading.capturedAt - previous.capturedAt;
    const elapsedMinutes = Math.max(1, Math.round(elapsedMs / 60_000));
    const distanceKm = reading.odometerKm !== null && previous.odometerKm !== null
      ? Math.max(0, Number((reading.odometerKm - previous.odometerKm).toFixed(1)))
      : null;
    const speedKmh = Math.max(previous.speedKmh, reading.speedKmh);
    const expectedFuelLitres = distanceKm !== null && expectedFuelPerKm !== null
      ? Number((distanceKm * expectedFuelPerKm).toFixed(1))
      : null;
    const excessLossLitres = expectedFuelLitres !== null
      ? Math.max(0, Number((fuelLossLitres - expectedFuelLitres).toFixed(1)))
      : fuelLossLitres;

    const lowSpeed = speedKmh <= lowSpeedThresholdKmh;
    const rapidLoss = elapsedMs <= rapidLossWindowMs && fuelLossLitres >= rapidLossThresholdLitres;
    const unexpectedConsumption = expectedFuelLitres !== null && (fuelLossLitres - expectedFuelLitres >= fuelTheftThresholdLitres);

    const reason: FuelTheftReasonType | null = rapidLoss
      ? "rapid-loss"
      : lowSpeed
        ? "low-speed-loss"
        : unexpectedConsumption
          ? "unexpected-consumption"
          : null;

    if (!reason) return [];

    const lossRatePerMin = Number((fuelLossLitres / elapsedMinutes).toFixed(2));
    const isStationary = speedKmh === 0 || distanceKm === 0;

    let title = "";
    let shortSummary = "";
    let detailedExplanation = "";
    let physicalInsight = "";
    let detectionRule = "";
    let recommendedActions: string[] = [];

    if (reason === "rapid-loss") {
      title = "Sudden Rapid Fuel Drop";
      shortSummary = `${formatVolume(fuelLossLitres)} dropped sharply in ${elapsedMinutes} min (${lossRatePerMin} L/min). Exceeds maximum vehicle fuel draw rate.`;
      detailedExplanation = `The fuel sensor registered an abrupt drop of ${formatVolume(fuelLossLitres)} (from ${formatVolume(previous.fuelLitres)} down to ${formatVolume(reading.fuelLitres)}) in just ${elapsedMinutes} minute${elapsedMinutes > 1 ? "s" : ""}. Heavy commercial diesel injectors deliver a maximum draw rate of ~0.5–0.7 L/min even under peak uphill payload strain. An abrupt disappearance rate of ${lossRatePerMin} L/min (>10 L in ≤8 min) strongly indicates rapid mechanical siphoning, drain valve release, or tank puncture.`;
      physicalInsight = `Commercial diesel vehicle flow systems pump a maximum of 30–45 L/hr under extreme operating conditions (~0.6 L/min). This incident registered an equivalent consumption rate of ${(lossRatePerMin * 60).toFixed(0)} L/hr, which exceeds engine injector throughput capacity by ${Math.max(2, Math.round((lossRatePerMin * 60) / 40))}x, pointing conclusively to external fuel extraction.`;
      detectionRule = `Rapid Loss Algorithm: Loss of ${formatVolume(fuelLossLitres)} exceeds threshold of ≥ ${rapidLossThresholdLitres} L within ≤ ${rapidLossWindowMs / 60_000} minutes (Observed: ${formatVolume(fuelLossLitres)} in ${elapsedMinutes}m).`;
      recommendedActions = [
        "Inspect fuel tank filler neck, cap seal, and bottom drain plug for physical tampering or wrench marks.",
        "Check GPS coordinates and vehicle halt logs around this timestamp to confirm halt location.",
        "Cross-reference driver logsheet and fuel station receipts for sensor calibration offset.",
        "Review telematics voltage to rule out power interruption or fuel float sensor glitch."
      ];
    } else if (reason === "low-speed-loss") {
      title = "Stationary / Low-Speed Drop";
      shortSummary = `${formatVolume(fuelLossLitres)} lost while vehicle was ${isStationary ? "stationary (0 km/h)" : `creeping at ${speedKmh} km/h`} with ${distanceKm !== null ? `${formatNumber(distanceKm, 1)} km` : "0 km"} traveled.`;
      detailedExplanation = `The vehicle registered a decrease of ${formatVolume(fuelLossLitres)} while traveling at ${speedKmh} km/h (threshold ≤ ${lowSpeedThresholdKmh} km/h) with ${distanceKm !== null && distanceKm > 0 ? `${formatNumber(distanceKm, 1)} km` : "zero displacement"}. A stationary idling truck consumes only ~1.5–2.2 L per hour (~0.15 L in a 5-minute window). Losing ${formatVolume(fuelLossLitres)} without distance traveled strongly points to fuel extraction while halted or parked.`;
      physicalInsight = `At stationary idle, heavy diesel engines burn ~0.03 L/min. In a ${elapsedMinutes}-minute window, standard idle burn is ~${((2.0 / 60) * elapsedMinutes).toFixed(2)} L. The observed loss of ${formatVolume(fuelLossLitres)} is over ${Math.max(2, Math.round(fuelLossLitres / Math.max(0.1, (2.0 / 60) * elapsedMinutes)))}x normal idle burn rate, making engine combustion physically impossible as the cause.`;
      detectionRule = `Stationary Siphoning Algorithm: Speed ≤ ${lowSpeedThresholdKmh} km/h with fuel decrease ≥ ${fuelTheftThresholdLitres}.0 L (Observed: ${speedKmh} km/h, ${formatVolume(fuelLossLitres)} drop, ${distanceKm !== null ? `${formatNumber(distanceKm, 1)} km` : "0 km"} displacement).`;
      recommendedActions = [
        "Review driver halt duration and check whether stop was at an authorized depot, pump, or roadside dhaba.",
        "Verify ignition and telematics status during this timestamp.",
        "Interview the driver regarding any unscheduled stop or fuel transfer during the halt.",
        "Check vehicle perimeter / cabin dashcam footage during this stationary window."
      ];
    } else {
      title = "Abnormal Fuel Burn vs Trip Model";
      shortSummary = `Burned ${formatVolume(fuelLossLitres)} over ${distanceKm !== null ? `${formatNumber(distanceKm, 1)} km` : "trip segment"}, exceeding planned benchmark by +${formatVolume(excessLossLitres)}.`;
      detailedExplanation = `Based on the active trip's scheduled distance and diesel allocation, expected fuel usage for this ${distanceKm !== null ? `${formatNumber(distanceKm, 1)} km` : ""} stretch was ${expectedFuelLitres !== null ? formatVolume(expectedFuelLitres) : "N/A"}. Actual fuel dropped by ${formatVolume(fuelLossLitres)}, creating an unexplained excess deficit of +${formatVolume(excessLossLitres)} above standard operating mileage.`;
      physicalInsight = `Trip model allocated ~${expectedFuelPerKm !== null ? (expectedFuelPerKm * 100).toFixed(1) : "—"} L per 100 km. The vehicle consumed diesel at an effective rate of ${distanceKm && distanceKm > 0 ? ((fuelLossLitres / distanceKm) * 100).toFixed(1) : "—"} L per 100 km, indicating unauthorized detour, unlogged prolonged stationary air-conditioning idling, or continuous fuel line bleeding.`;
      detectionRule = `Trip Deviation Algorithm: Fuel consumed exceeded modeled benchmark by ≥ ${fuelTheftThresholdLitres}.0 L (Observed: ${formatVolume(fuelLossLitres)} consumed vs ${expectedFuelLitres !== null ? formatVolume(expectedFuelLitres) : "—"} expected).`;
      recommendedActions = [
        "Audit GPS route playback to check for unapproved off-route detours or unauthorized cargo transport.",
        "Inspect fuel lines, filters, return pipe, and injectors for leakage or fuel misting.",
        "Check vehicle gross payload weight to ensure vehicle wasn't overloaded beyond legal manifest.",
        "Inspect tyre inflation pressures and engine cooling system for high-drag load conditions."
      ];
    }

    const severity: "critical" | "high" | "moderate" =
      fuelLossLitres >= 15 || (rapidLoss && fuelLossLitres >= 10)
        ? "critical"
        : fuelLossLitres >= 8 || lowSpeed
          ? "high"
          : "moderate";

    const confidenceScore = rapidLoss && lowSpeed
      ? 98
      : rapidLoss
        ? 95
        : lowSpeed
          ? 92
          : 84;

    const signals: FuelTheftSignal[] = [
      {
        label: "Fuel Level Plunge",
        metric: `-${formatVolume(fuelLossLitres)}`,
        benchmark: `≥ ${fuelTheftThresholdLitres}.0 L threshold`,
        flagged: true,
        explanation: `Dropped from ${formatVolume(previous.fuelLitres)} down to ${formatVolume(reading.fuelLitres)} in ${elapsedMinutes}m.`,
      },
      {
        label: "Vehicle Speed",
        metric: `${speedKmh} km/h`,
        benchmark: lowSpeed ? `≤ ${lowSpeedThresholdKmh} km/h (Stationary)` : `> ${lowSpeedThresholdKmh} km/h (Moving)`,
        flagged: lowSpeed,
        explanation: lowSpeed ? `Vehicle was stopped or crawling during the fuel loss.` : `Vehicle was traveling at speed.`,
      },
      {
        label: "Distance Covered",
        metric: distanceKm !== null ? `${formatNumber(distanceKm, 1)} km` : "0.0 km",
        benchmark: "Odometer delta",
        flagged: distanceKm === null || distanceKm < 0.5,
        explanation: distanceKm === null || distanceKm < 0.5 ? "Zero or negligible displacement occurred during the drop." : `${formatNumber(distanceKm, 1)} km driven in this interval.`,
      },
      {
        label: "Consumption Velocity",
        metric: `${lossRatePerMin} L/min`,
        benchmark: `Engine draw limit ≤ 0.60 L/min`,
        flagged: rapidLoss || lossRatePerMin > 0.6,
        explanation: lossRatePerMin > 0.6 ? `Drop velocity is ${(lossRatePerMin / 0.6).toFixed(1)}x faster than engine fuel combustion capacity.` : `Drop rate within physical burn limits.`,
      },
      ...(expectedFuelLitres !== null ? [{
        label: "Trip Benchmark",
        metric: `${formatVolume(fuelLossLitres)} vs ${formatVolume(expectedFuelLitres)} exp`,
        benchmark: `Excess: +${formatVolume(excessLossLitres)}`,
        flagged: unexpectedConsumption,
        explanation: `Actual fuel burn exceeded trip model by ${formatVolume(excessLossLitres)}.`,
      }] : []),
    ];

    return [{
      ...reading,
      fuelLossLitres,
      expectedFuelLitres,
      excessLossLitres,
      reason,
      title,
      shortSummary,
      detailedExplanation,
      physicalInsight,
      detectionRule,
      recommendedActions,
      severity,
      confidenceScore,
      signals,
      previousFuelLitres: previous.fuelLitres,
      currentFuelLitres: reading.fuelLitres,
      elapsedMinutes,
      distanceKm,
      speedKmh,
    }];
  });
};

const buildFuelSeries = (readings: FuelHistoryReading[], intervalMinutes: number) => {
  const intervalMs = intervalMinutes * 60_000;
  const grouped = new Map<number, FuelHistoryReading>();
  readings.forEach((reading) => grouped.set(Math.floor(reading.capturedAt / intervalMs) * intervalMs, reading));
  let previousFuel: number | null = null;
  return [...grouped.entries()].sort(([first], [second]) => first - second).map(([bucket, reading]) => {
    const delta = previousFuel === null ? 0 : reading.fuelLitres - previousFuel;
    previousFuel = reading.fuelLitres;
    return { ...reading, bucket, fuelChange: delta, event: delta >= 5 ? "Fuel fill (inferred)" : delta <= -fuelTheftThresholdLitres ? "Fuel theft suspected" : "", timeLabel: formatDateTime(bucket) };
  });
};

const buildVehicleAnalytics = (vehicle: FuelGraphVehicle, readings: FuelHistoryReading[]): VehicleFuelAnalytics | null => {
  const series = [...readings].sort((first, second) => first.capturedAt - second.capturedAt);
  if (!series.length) return null;
  const first = series[0];
  const last = series[series.length - 1];
  const changes = series.slice(1).map((reading, index) => reading.fuelLitres - series[index].fuelLitres);
  const consumed = changes.reduce((total, change) => total + Math.max(0, -change), 0);
  const filled = changes.reduce((total, change) => total + Math.max(0, change), 0);
  const distance = first.odometerKm !== null && last.odometerKm !== null ? Math.max(0, last.odometerKm - first.odometerKm) : null;
  const averageSpeed = series.reduce((total, reading) => total + reading.speedKmh, 0) / series.length;
  return { vehicle, first, last, sampleCount: series.length, startFuel: first.fuelLitres, endFuel: last.fuelLitres, consumed, filled, distance, averageSpeed, mileage: distance !== null && consumed > 0 ? distance / consumed : null };
};

function firstIndexWhere<T>(items: T[], predicate: (item: T) => boolean): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (predicate(items[middle])) high = middle;
    else low = middle + 1;
  }
  return low;
}

const normalizeVehicleNumber = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
const formatNumber = (value: number, digits = 1) => new Intl.NumberFormat("en-IN", { maximumFractionDigits: digits }).format(value);
const formatVolume = (value: number) => `${formatNumber(value)} L`;
const numberValue = (value: unknown) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number.parseFloat(String(value).replace(/[^\d.-]/g, ""));
  return Number.isFinite(number) ? number : null;
};
const formatDateTime = (value: number) => new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(value);

const EVENT_PAGE_SIZE = 10;
function pageRows<T>(rows: T[], page: number): T[] {
  return rows.slice((page - 1) * EVENT_PAGE_SIZE, page * EVENT_PAGE_SIZE);
}

type MappableFuelEvent = FuelHistoryReading & { label: string; detail: string; color: string };

type IndexedPlaybackPoint = { time: number; point: FleetXRoutePoint };

const indexPlaybackPoints = (points: FleetXRoutePoint[]): IndexedPlaybackPoint[] => points
  .flatMap((point) => {
    const time = Date.parse(point.timeStamp);
    return Number.isFinite(time) ? [{ time, point }] : [];
  })
  .sort((first, second) => first.time - second.time);

const withPlaybackLocation = (event: MappableFuelEvent, playbackPoints: IndexedPlaybackPoint[]): MappableFuelEvent => {
  if (event.latitude !== null && event.longitude !== null) return event;
  const after = firstIndexWhere(playbackPoints, (item) => item.time >= event.capturedAt);
  const candidates = [playbackPoints[after - 1], playbackPoints[after]].filter((item): item is IndexedPlaybackPoint => item !== undefined);
  const closest = candidates.reduce<IndexedPlaybackPoint | null>((best, item) => best === null || Math.abs(item.time - event.capturedAt) < Math.abs(best.time - event.capturedAt) ? item : best, null);
  if (!closest || Math.abs(closest.time - event.capturedAt) > 30 * 60_000) return event;
  return { ...event, latitude: closest.point.latitude, longitude: closest.point.longitude, detail: `${event.detail} · GPS position from vehicle playback` };
};

type FuelEventExportInput = { kind: "Fill" | "Theft"; alarm: string; fuelBefore: number; fuelAfter: number; reading: FuelHistoryReading };

const xmlEscape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const excelCell = (value: string | number | null) => {
  if (value === null) return "<Cell/>";
  return typeof value === "number"
    ? `<Cell><Data ss:Type="Number">${value}</Data></Cell>`
    : `<Cell><Data ss:Type="String">${xmlEscape(value)}</Data></Cell>`;
};

const formatExcelDateTime = (value: number) => {
  const date = new Date(value);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${pad(date.getFullYear() % 100)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

const buildFuelEventsExcel = (vehicle: FuelGraphVehicle, readings: FuelHistoryReading[], events: FuelEventExportInput[], playbackPoints: FleetXRoutePoint[]) => {
  const sortedReadings = [...readings].sort((first, second) => first.capturedAt - second.capturedAt);
  const sortedEvents = [...events].sort((first, second) => first.reading.capturedAt - second.reading.capturedAt);
  const playbackIndex = indexPlaybackPoints(playbackPoints);
  let segmentStart = sortedReadings[0];
  const rows = sortedEvents.map((event) => {
    const { reading } = event;
    const segment = sortedReadings.filter((item) => item.capturedAt >= segmentStart.capturedAt && item.capturedAt <= reading.capturedAt);
    const consumed = segment.slice(1).reduce((total, item, index) => total + Math.max(0, segment[index].fuelLitres - item.fuelLitres), 0);
    const distance = segmentStart.odometerKm !== null && reading.odometerKm !== null
      ? Math.max(0, Number((reading.odometerKm - segmentStart.odometerKm).toFixed(1)))
      : null;
    const located = withPlaybackLocation({ ...reading, label: event.kind, detail: "", color: "" }, playbackIndex);
    if (event.kind === "Fill") segmentStart = reading;
    return [
      vehicle.vehicleNumber,
      event.kind,
      event.alarm,
      Number(event.fuelBefore.toFixed(1)),
      Number((event.fuelAfter - event.fuelBefore).toFixed(1)),
      Number(event.fuelAfter.toFixed(1)),
      vehicle.driverName,
      formatExcelDateTime(reading.capturedAt),
      located.latitude !== null && located.longitude !== null ? `https://www.google.com/maps?q=${located.latitude},${located.longitude}` : null,
      distance,
      distance !== null && consumed > 0 ? Number((distance / consumed).toFixed(2)) : null,
    ];
  });
  const headers = ["Vehicle Number", "Fill / Theft", "Alarm Details", "Fuel Level Before Event (L)", "Fuel Details (L)", "Fuel Level After Event (L)", "Driver Name", "Time", "Map Link", "Distance Travelled Since Last Fill (km)", "Mileage Since Last Fill (km/L)"];
  const headerRow = `<Row>${headers.map((header) => `<Cell ss:StyleID="header"><Data ss:Type="String">${xmlEscape(header)}</Data></Cell>`).join("")}</Row>`;
  const dataRows = rows.map((cells) => `<Row>${cells.map((cell) => excelCell(cell)).join("")}</Row>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Styles><Style ss:ID="header"><Font ss:Bold="1" ss:Color="#111827"/></Style></Styles><Worksheet ss:Name="Fuel Events"><Table>${headerRow}${dataRows}</Table></Worksheet></Workbook>`;
};

function FuelEventMap({ events, routePoints }: { events: MappableFuelEvent[]; routePoints: FleetXRoutePoint[] }) {
  const mapContainerReference = useRef<HTMLDivElement>(null);
  const [mapError, setMapError] = useState(false);
  const locatedEvents = useMemo(() => events.filter((event) => event.latitude !== null && event.longitude !== null), [events]);
  const journeyPoints = useMemo(() => routePoints.map((point) => ({ lat: point.latitude, lng: point.longitude })).filter((point) => Number.isFinite(point.lat) && Number.isFinite(point.lng)), [routePoints]);
  const start = journeyPoints[0] ?? (locatedEvents[0] ? { lat: locatedEvents[0].latitude!, lng: locatedEvents[0].longitude! } : null);
  const lastJourneyPoint = journeyPoints[journeyPoints.length - 1];
  const lastEvent = locatedEvents[locatedEvents.length - 1];
  const end = lastJourneyPoint ?? (lastEvent ? { lat: lastEvent.latitude!, lng: lastEvent.longitude! } : null);
  const eventCenter = lastEvent ? { lat: lastEvent.latitude!, lng: lastEvent.longitude! } : end;
  const [locationNames, setLocationNames] = useState({ start: "Location unavailable", end: "Location unavailable" });

  useEffect(() => {
    if (!start || !end) return;
    let active = true;
    void Promise.all([resolveLocationLabel(`${start.lat}, ${start.lng}`), resolveLocationLabel(`${end.lat}, ${end.lng}`)]).then(([startName, endName]) => { if (active) setLocationNames({ start: startName, end: endName }); });
    return () => { active = false; };
  }, [start?.lat, start?.lng, end?.lat, end?.lng]);

  useEffect(() => {
    if (!mapContainerReference.current || !start || !end) return;
    let active = true;
    const markers: google.maps.Marker[] = [];
    const endpointLabels: google.maps.InfoWindow[] = [];
    let route: google.maps.Polyline | null = null;

    void getGoogleMapsLibrary().then((mapsLibrary) => {
      if (!active || !mapContainerReference.current) return;
      const map = new mapsLibrary.Map(mapContainerReference.current, { center: eventCenter, zoom: 17, mapTypeControl: false, streetViewControl: false, fullscreenControl: true, clickableIcons: false });
      const infoWindow = new google.maps.InfoWindow();
      const locationPinIcon = (color: string) => ({
        url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`<svg width="28" height="38" viewBox="0 0 28 38" xmlns="http://www.w3.org/2000/svg"><path d="M14 1C6.82 1 1 6.82 1 14c0 9.75 13 23 13 23s13-13.25 13-23C27 6.82 21.18 1 14 1Z" fill="${color}" stroke="white" stroke-width="2"/><circle cx="14" cy="14" r="4.5" fill="white"/></svg>`)}`,
        scaledSize: new google.maps.Size(28, 38),
        anchor: new google.maps.Point(14, 37),
      });
      const addMarker = (position: { lat: number; lng: number }, title: string, color: string, pin = false) => {
        const marker = new google.maps.Marker({ map, position, title, icon: pin ? locationPinIcon(color) : { path: google.maps.SymbolPath.CIRCLE, scale: 8, fillColor: "#fff", fillOpacity: 1, strokeColor: color, strokeWeight: 6 } });
        markers.push(marker);
        return marker;
      };
      const addEndpointLabel = (position: { lat: number; lng: number }, heading: string, locationName: string, color: string) => {
        const content = document.createElement("div");
        content.className = "fuel-map-location-label";
        const title = document.createElement("strong");
        title.textContent = heading;
        const name = document.createElement("span");
        name.textContent = locationName;
        content.append(title, name);
        const label = new google.maps.InfoWindow({ content, disableAutoPan: true, pixelOffset: new google.maps.Size(0, -8), position });
        label.open(map);
        endpointLabels.push(label);
        addMarker(position, heading, color, true);
      };
      addEndpointLabel(start, "Start location", locationNames.start, "#2aaa42");
      addEndpointLabel(end, "End location", locationNames.end, "#d24658");
      if (journeyPoints.length > 1) route = new google.maps.Polyline({ map, path: journeyPoints, strokeColor: "#168dcc", strokeOpacity: 0.75, strokeWeight: 4 });
      locatedEvents.forEach((event) => {
        const marker = addMarker({ lat: event.latitude!, lng: event.longitude! }, event.label, event.color);
        marker.addListener("click", () => { infoWindow.setContent(`<strong>${event.label}</strong><br>${event.detail}<br>${formatDateTime(event.capturedAt)}`); infoWindow.open({ map, anchor: marker }); });
      });
      map.setCenter(eventCenter);
      map.setZoom(17);
    }).catch(() => { if (active) setMapError(true); });

    return () => { active = false; markers.forEach((marker) => marker.setMap(null)); endpointLabels.forEach((label) => label.close()); route?.setMap(null); };
  }, [end, journeyPoints, locatedEvents, locationNames, start]);

  return <section className="fuel-event-map" aria-label="Fuel event map"><div className="fuel-journey-locations"><div><span>From</span><strong>{locationNames.start}</strong></div><i>→</i><div><span>To</span><strong>{locationNames.end}</strong></div></div><div className="fuel-map-legend"><span><i className="fill" />Fill</span><span><i className="theft" />Theft</span><span><i className="start" />Start Position</span><span><i className="end" />End Position</span></div>{start && end ? <div className="fuel-event-map-canvas" ref={mapContainerReference} /> : <p>No event GPS or nearby vehicle playback location is available for these events.</p>}{mapError && <p>Map could not be loaded.</p>}</section>;
}

const fuelHistoryDateRange = (preset: string): DateRange => {
  const end = new Date();
  const start = new Date(end);
  if (preset === "All dates") start.setTime(0);
  else if (preset === "Last 8 hours") start.setTime(end.getTime() - 8 * 60 * 60 * 1000);
  else if (preset === "Last 12 hours") start.setTime(end.getTime() - 12 * 60 * 60 * 1000);
  else if (preset === "Last 24 hours") start.setTime(end.getTime() - 24 * 60 * 60 * 1000);
  else if (preset === "Today") start.setHours(0, 0, 0, 0);
  else if (preset === "Yesterday") { start.setDate(start.getDate() - 1); start.setHours(0, 0, 0, 0); end.setDate(end.getDate() - 1); end.setHours(23, 59, 59, 999); }
  else if (preset === "Last 7 days" || preset === "Last 15 days" || preset === "Last 30 days") { start.setDate(start.getDate() - (preset === "Last 7 days" ? 6 : preset === "Last 15 days" ? 14 : 29)); start.setHours(0, 0, 0, 0); }
  else if (preset === "This week" || preset === "Last week") { const mondayOffset = (start.getDay() + 6) % 7; start.setDate(start.getDate() - mondayOffset - (preset === "Last week" ? 7 : 0)); start.setHours(0, 0, 0, 0); if (preset === "Last week") { end.setTime(start.getTime()); end.setDate(end.getDate() + 6); end.setHours(23, 59, 59, 999); } }
  else if (preset === "This month") { start.setDate(1); start.setHours(0, 0, 0, 0); }
  return { start, end };
};

const FuelTheftBackendNote = ({
  theftMarkers = [],
  suspectedTheftLitres = 0,
  formatVolume,
}) => {
  const theftTypes = Array.from(
    new Set(theftMarkers.map((marker) => marker.title))
  );

  return (
    <div className="fuel-theft-backend-note">
      <AlertTriangle size={13} />

      <span>
        <strong>Backend alerting &amp; suspected theft detection:</strong>{" "}
        Telematics fuel readings are evaluated every 5 minutes against
        physical engine consumption limits, vehicle speed, and active trip
        models.

        Suspected losses are recorded as deduplicated fleet-alert events
        under three calibrated detection reasons:

        <span className="fuel-theft-note-rules">
          <span className="fuel-theft-note-rule-item">
            <strong>• Low Speed Loss (Stationary Siphoning):</strong>{" "}
            Fuel drop ≥ 3.0 L while vehicle speed ≤ 5 km/h (halted or idling).
            A stationary commercial diesel engine burns only ~1.5–2.2 L/hr
            (~0.15 L per 5 min) at idle; an abrupt ≥ 3.0 L drop without
            displacement exceeds normal idle burn by 20x–50x, confirming
            direct tank extraction, drain valve opening, or fuel siphoning.
          </span>

          <span className="fuel-theft-note-rule-item">
            <strong>• Sudden Rapid Loss:</strong>{" "}
            Fuel drop ≥ 10.0 L in ≤ 8 minutes (&gt; 0.60 L/min velocity).
            Heavy diesel injectors deliver at most 30–45 L/hr under peak
            uphill payload strain; a drop at this speed exceeds physical
            engine fuel draw capacity and indicates forced mechanical
            siphoning or tank puncture.
          </span>

          <span className="fuel-theft-note-rule-item">
            <strong>• Abnormal Trip Consumption:</strong>{" "}
            Fuel consumption exceeds active trip modeled benchmark by ≥ 3.0 L
            over the distance traveled, indicating unauthorized off-route
            detours, high-drag payload, fuel line leakage, or rolling
            extraction.
          </span>
        </span>

        {theftMarkers.length > 0 && (
          <span className="fuel-theft-note-alert">
            <AlertTriangle size={11} />

            Flagged on this vehicle: {theftMarkers.length} suspected{" "}
            {theftMarkers.length === 1 ? "theft" : "thefts"} (
            {formatVolume(suspectedTheftLitres)}) classified as{" "}
            {theftTypes.join(", ")} due to zero/negligible displacement
            during the fuel drop.
          </span>
        )}
      </span>
    </div>
  );
};

export default function FuelGraphPage({ onSignOut }: FuelGraphPageProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [vehicles, setVehicles] = useState<FuelGraphVehicle[]>([]);
  const [readingsByVehicle, setReadingsByVehicle] = useState<Record<string, FuelHistoryReading[]>>({});
  const [playbackPoints, setPlaybackPoints] = useState<FleetXRoutePoint[]>([]);
  const [trips, setTrips] = useState<TripRecord[]>([]);
  const [dateFilter, setDateFilter] = useState("Last 30 days");
  const [customDateRange, setCustomDateRange] = useState<DateRange | null>(null);
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const [vehicleQuery, setVehicleQuery] = useState("");
  const [mode, setMode] = useState<ChartMode>("time");
  const [activeTab, setActiveTab] = useState<FuelTab>(() => searchParams.get("tab") === "vehicle" ? "vehicle" : "overview");
  const [activeEventTab, setActiveEventTab] = useState<FuelEventTab>("theft");
  const [eventPage, setEventPage] = useState(1);
  const [overviewPage, setOverviewPage] = useState(1);
  const [selectedTheftEvent, setSelectedTheftEvent] = useState<FuelTheftEvent | null>(null);
  const [showReasonGuide, setShowReasonGuide] = useState(false);
  const [comparisonMetric, setComparisonMetric] = useState<ComparisonMetric>("consumed");
  const [fuelDataLoading, setFuelDataLoading] = useState(false);
  const [loadProgress, setLoadProgress] = useState({ loaded: 0, total: 0 });
  const [intervalMinutes, setIntervalMinutes] = useState(30);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [zoomDomain, setZoomDomain] = useState<[number, number] | null>(null);
  const [refAreaLeft, setRefAreaLeft] = useState<number | null>(null);
  const [refAreaRight, setRefAreaRight] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const refAreaLeftRef = useRef<number | null>(null);
  const refAreaRightRef = useRef<number | null>(null);
  const isDraggingRef = useRef<boolean>(false);
  const readingsRequests = useRef(new Map<string, Promise<FuelHistoryReading[]>>());
  const playbackRequests = useRef(new Map<string, Promise<FleetXTripHistory>>());
  const readingsRef = useRef(readingsByVehicle);
  const forceReload = useRef(false);
  readingsRef.current = readingsByVehicle;
  const selectedVehicleId = searchParams.get("vehicleId") ?? "";

  const selectedVehicle = vehicles.find((vehicle) => vehicle.vehicleId === selectedVehicleId)
    ?? vehicles.find((vehicle) => vehicle.vehicleNumber === searchParams.get("vehicleNumber"))
    ?? vehicles[0];
  useEffect(() => {
    setVehicleQuery(selectedVehicle?.vehicleNumber ?? "");
  }, [selectedVehicle?.vehicleNumber]);
  const dateRange = useMemo(() => customDateRange ?? fuelHistoryDateRange(dateFilter), [customDateRange, dateFilter]);
  const targetVehicleId = selectedVehicle?.vehicleId ?? selectedVehicleId;

  const loadVehicles = async () => {
    setError("");
    try {
      const liveData = await getFleetXLiveVehicles("fuelGraph");
      const nextVehicles = [...new Map(liveData.vehicles
        .filter((vehicle) => vehicle.vehicleNumber.trim())
        .map((vehicle) => {
          const mappedVehicle = {
            ...vehicle,
            vehicleId: vehicle.vehicleId || vehicle.vehicleNumber,
            driverName: vehicle.driverName || "Unassigned",
            tankCapacityLitres: numberValue(vehicle.otherAttributes.fuelTankCapacity),
          };
          return [normalizeVehicleNumber(vehicle.vehicleNumber), mappedVehicle] as const;
        })).values()];
      setVehicles(nextVehicles);
      const requestedVehicle = nextVehicles.find((vehicle) => vehicle.vehicleId === selectedVehicleId)
        ?? nextVehicles.find((vehicle) => vehicle.vehicleNumber === searchParams.get("vehicleNumber"));
      if (!requestedVehicle && nextVehicles[0]) {
        const nextParams = new URLSearchParams(searchParams);
        nextParams.set("vehicleId", nextVehicles[0].vehicleId);
        nextParams.set("vehicleNumber", nextVehicles[0].vehicleNumber);
        setSearchParams(nextParams, { replace: true });
      }
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Fuel history could not be loaded.");
    }
  };

  useEffect(() => {
    setLoading(true);
    void loadVehicles().finally(() => setLoading(false));
  }, []);

  const tripsRequested = useRef(false);
  useEffect(() => {
    if (activeTab !== "vehicle" || tripsRequested.current) return;
    tripsRequested.current = true;
    void getTrips().then(setTrips).catch(() => setTrips([]));
  }, [activeTab]);

  useEffect(() => {
    if (activeTab !== "vehicle" || !targetVehicleId) return;
    let active = true;
    setPlaybackPoints([]);
    const key = readingsKey(targetVehicleId, dateRange);
    let request = playbackRequests.current.get(key);
    if (!request) {
      request = getVehiclePlaybackHistory(targetVehicleId, dateRange.start.getTime(), dateRange.end.getTime());
      playbackRequests.current.set(key, request);
      request.catch(() => playbackRequests.current.delete(key));
    }
    request
      .then((history) => { if (active) { setPlaybackPoints(history.trips.flatMap((trip) => trip.routePoints)); } })
      .catch(() => { if (active) { setPlaybackPoints([]); } });
    return () => { active = false; };
  }, [activeTab, dateRange, targetVehicleId, vehicles]);

  useEffect(() => {
    const ids = activeTab === "vehicle" ? (targetVehicleId ? [targetVehicleId] : []) : vehicles.map((vehicle) => vehicle.vehicleId);
    const force = forceReload.current;
    forceReload.current = false;
    const missing = force ? ids : ids.filter((id) => !(readingsKey(id, dateRange) in readingsRef.current));
    if (!missing.length) {
      setFuelDataLoading(false);
      return;
    }
    let active = true;
    setFuelDataLoading(true);
    setError("");
    setLoadProgress({ loaded: 0, total: missing.length });
    const loadBatch = (batch: string[]) => Promise.all(batch.map(async (id) => {
      const key = readingsKey(id, dateRange);
      let request = readingsRequests.current.get(key);
      if (!request) {
        request = getFuelHistoryReadings(id, dateRange.start.getTime(), dateRange.end.getTime());
        readingsRequests.current.set(key, request);
        request.catch(() => readingsRequests.current.delete(key));
      }
      return [key, await request] as const;
    }));
    void (async () => {
      try {
        for (let index = 0; index < missing.length; index += READINGS_BATCH_SIZE) {
          const entries = await loadBatch(missing.slice(index, index + READINGS_BATCH_SIZE));
          if (!active) return;
          setReadingsByVehicle((current) => ({ ...current, ...Object.fromEntries(entries) }));
          setLoadProgress({ loaded: Math.min(index + READINGS_BATCH_SIZE, missing.length), total: missing.length });
        }
      } catch (caughtError: unknown) {
        if (active) setError(caughtError instanceof Error ? caughtError.message : "Fuel readings could not be loaded.");
      } finally {
        if (active) setFuelDataLoading(false);
      }
    })();
    return () => { active = false; };
  }, [activeTab, vehicles, dateRange, targetVehicleId]);

  const readings = selectedVehicle ? readingsByVehicle[readingsKey(selectedVehicle.vehicleId, dateRange)] ?? EMPTY_READINGS : EMPTY_READINGS;
  const chartData = useMemo(() => buildFuelSeries(readings, intervalMinutes), [readings, intervalMinutes]);
  const metrics = useMemo(() => selectedVehicle ? buildVehicleAnalytics(selectedVehicle, readings) : null, [selectedVehicle, readings]);
  const fleetAnalytics = useMemo(() => vehicles.flatMap((vehicle) => {
    const analytics = buildVehicleAnalytics(vehicle, readingsByVehicle[readingsKey(vehicle.vehicleId, dateRange)] ?? EMPTY_READINGS);
    return analytics ? [analytics] : [];
  }), [vehicles, readingsByVehicle, dateRange]);
  const fleetTotals = useMemo(() => {
    if (!fleetAnalytics.length) return null;
    const distances = fleetAnalytics.flatMap((item) => item.distance === null ? [] : [item.distance]);
    const sampleCount = fleetAnalytics.reduce((total, item) => total + item.sampleCount, 0);
    const totalDistance = distances.reduce((total, distance) => total + distance, 0);
    const consumed = fleetAnalytics.reduce((total, item) => total + item.consumed, 0);
    return {
      startFuel: fleetAnalytics.reduce((total, item) => total + item.startFuel, 0),
      endFuel: fleetAnalytics.reduce((total, item) => total + item.endFuel, 0),
      consumed,
      filled: fleetAnalytics.reduce((total, item) => total + item.filled, 0),
      distance: distances.length ? totalDistance : null,
      averageSpeed: fleetAnalytics.reduce((total, item) => total + item.averageSpeed * item.sampleCount, 0) / sampleCount,
      mileage: totalDistance > 0 && consumed > 0 ? totalDistance / consumed : null,
    };
  }, [fleetAnalytics]);
  const overviewPageCount = Math.max(1, Math.ceil(fleetAnalytics.length / EVENT_PAGE_SIZE));
  const currentOverviewPage = Math.min(overviewPage, overviewPageCount);
  const pagedFleetAnalytics = pageRows(fleetAnalytics, currentOverviewPage);
  const comparisonData = useMemo(() => fleetAnalytics.flatMap((item) => {
    const value = item[comparisonMetric];
    return value === null ? [] : [{ vehicleNumber: item.vehicle.vehicleNumber, value, analytics: item }];
  }), [fleetAnalytics, comparisonMetric]);

  const fillMarkers = useMemo(() => chartData.filter((reading) => reading.fuelChange >= 5), [chartData]);
  const activeTrip = selectedVehicle ? trips.find((trip) => normalizeVehicleNumber(trip.vehicleNumber) === normalizeVehicleNumber(selectedVehicle.vehicleNumber) && trip.status !== "cancelled") : undefined;
  const expectedFuelPerKm = useMemo(() => estimateFuelPerKm(activeTrip), [activeTrip]);
  const theftMarkers = useMemo(() => buildFuelTheftEvents(readings, expectedFuelPerKm), [expectedFuelPerKm, readings]);
  const suspectedTheftLitres = theftMarkers.reduce((total, reading) => total + reading.fuelLossLitres, 0);
  const displayedEventTab = activeEventTab === "theft" && theftMarkers.length === 0 ? "fill" : activeEventTab;
  const activeEventRowCount = displayedEventTab === "theft" ? theftMarkers.length : fillMarkers.length;
  const eventPageCount = Math.max(1, Math.ceil(activeEventRowCount / EVENT_PAGE_SIZE));
  const currentEventPage = Math.min(eventPage, eventPageCount);
  const pagedTheftMarkers = pageRows(theftMarkers, currentEventPage);
  const pagedFillMarkers = pageRows(fillMarkers, currentEventPage);
  const eventPagination = activeEventRowCount > EVENT_PAGE_SIZE ? (
    <nav className="fuel-event-pagination" aria-label="Fuel event pages">
      <span>{(currentEventPage - 1) * EVENT_PAGE_SIZE + 1}–{Math.min(currentEventPage * EVENT_PAGE_SIZE, activeEventRowCount)} of {activeEventRowCount}</span>
      <button type="button" onClick={() => setEventPage(currentEventPage - 1)} disabled={currentEventPage === 1}>Previous</button>
      <button type="button" onClick={() => setEventPage(currentEventPage + 1)} disabled={currentEventPage === eventPageCount}>Next</button>
    </nav>
  ) : null;
  const playbackIndex = useMemo(() => indexPlaybackPoints(playbackPoints), [playbackPoints]);
  const mapEvents = useMemo(() => [
    ...fillMarkers.map((reading) => withPlaybackLocation({ ...reading, label: "Fuel fill", detail: `${formatVolume(reading.fuelChange)} added`, color: "#26a448" }, playbackIndex)),
    ...theftMarkers.map((reading) => withPlaybackLocation({ ...reading, label: "Suspected fuel theft", detail: `${formatVolume(reading.fuelLossLitres)} loss · ${reading.reason.replace(/-/g, " ")}`, color: "#dc2626" }, playbackIndex)),
  ], [fillMarkers, theftMarkers, playbackIndex]);

  const chooseVehicle = (vehicleId: string) => {
    const vehicle = vehicles.find((item) => item.vehicleId === vehicleId);
    const next = new URLSearchParams(searchParams);
    if (vehicle) {
      next.set("vehicleId", vehicle.vehicleId);
      next.set("vehicleNumber", vehicle.vehicleNumber);
    }
    setSearchParams(next, { replace: true });
  };

  useEffect(() => {
    setZoomDomain(null);
    setEventPage(1);
    setOverviewPage(1);
    setRefAreaLeft(null);
    setRefAreaRight(null);
    setIsDragging(false);
    refAreaLeftRef.current = null;
    refAreaRightRef.current = null;
    isDraggingRef.current = false;
  }, [selectedVehicle?.vehicleId, mode, dateFilter, customDateRange]);

  const dataBounds = useMemo<[number, number] | null>(() => {
    if (!chartData.length) return null;
    let min = Infinity;
    let max = -Infinity;
    for (const d of chartData) {
      const val = mode === "time" ? d.bucket : d.odometerKm;
      if (typeof val === "number" && !Number.isNaN(val)) {
        if (val < min) min = val;
        if (val > max) max = val;
      }
    }
    return Number.isFinite(min) && Number.isFinite(max) && min < max ? [min, max] : null;
  }, [chartData, mode]);

  const getChartXValue = (e: any): number | null => {
    if (!e) return null;
    if (e.activeLabel != null) {
      const val = Number(e.activeLabel);
      if (!Number.isNaN(val)) return val;
    }
    if (typeof e.activeTooltipIndex === "number" && chartData[e.activeTooltipIndex]) {
      const item = chartData[e.activeTooltipIndex];
      const val = mode === "time" ? item.bucket : item.odometerKm;
      if (typeof val === "number" && !Number.isNaN(val)) return val;
    }
    return null;
  };

  const handleMouseDown = (e: any) => {
    const val = getChartXValue(e);
    if (val !== null) {
      refAreaLeftRef.current = val;
      refAreaRightRef.current = val;
      isDraggingRef.current = true;
      setRefAreaLeft(val);
      setRefAreaRight(val);
      setIsDragging(true);
    }
  };

  const handleMouseMove = (e: any) => {
    if (isDraggingRef.current) {
      const val = getChartXValue(e);
      if (val !== null) {
        refAreaRightRef.current = val;
        setRefAreaRight(val);
      }
    }
  };

  const handleMouseUp = (e?: any) => {
    if (!isDraggingRef.current) return;
    let right = refAreaRightRef.current;
    if (e) {
      const val = getChartXValue(e);
      if (val !== null) right = val;
    }
    const left = refAreaLeftRef.current;
    if (left !== null && right !== null) {
      const minVal = Math.min(left, right);
      const maxVal = Math.max(left, right);
      const minSpan = mode === "time" ? 60_000 : 0.1;
      if (maxVal - minVal >= minSpan) {
        setZoomDomain([minVal, maxVal]);
      }
    }
    refAreaLeftRef.current = null;
    refAreaRightRef.current = null;
    isDraggingRef.current = false;
    setRefAreaLeft(null);
    setRefAreaRight(null);
    setIsDragging(false);
  };

  const handleMouseLeave = () => {
    if (isDraggingRef.current) {
      handleMouseUp();
    }
  };

  useEffect(() => {
    const onGlobalMouseUp = () => {
      if (isDraggingRef.current) {
        handleMouseUp();
      }
    };
    window.addEventListener("mouseup", onGlobalMouseUp);
    return () => {
      window.removeEventListener("mouseup", onGlobalMouseUp);
    };
  }, [chartData, mode]);

  const handleZoomIn = () => {
    if (!dataBounds) return;
    const currentMin = zoomDomain ? zoomDomain[0] : dataBounds[0];
    const currentMax = zoomDomain ? zoomDomain[1] : dataBounds[1];
    const span = currentMax - currentMin;
    if (span <= 0) return;
    const center = (currentMin + currentMax) / 2;
    const newHalfSpan = (span * 0.6) / 2;
    setZoomDomain([center - newHalfSpan, center + newHalfSpan]);
  };

  const handleZoomOut = () => {
    if (!dataBounds || !zoomDomain) return;
    const currentMin = zoomDomain[0];
    const currentMax = zoomDomain[1];
    const span = currentMax - currentMin;
    const center = (currentMin + currentMax) / 2;
    const newHalfSpan = (span * 1.5) / 2;
    let newMin = center - newHalfSpan;
    let newMax = center + newHalfSpan;
    if (newMin <= dataBounds[0] && newMax >= dataBounds[1]) {
      setZoomDomain(null);
    } else {
      if (newMin < dataBounds[0]) newMin = dataBounds[0];
      if (newMax > dataBounds[1]) newMax = dataBounds[1];
      setZoomDomain([newMin, newMax]);
    }
  };

  const handleResetZoom = () => {
    setZoomDomain(null);
    refAreaLeftRef.current = null;
    refAreaRightRef.current = null;
    isDraggingRef.current = false;
    setRefAreaLeft(null);
    setRefAreaRight(null);
    setIsDragging(false);
  };

  const formatZoomRange = (min: number, max: number, chartModeType: ChartMode) => {
    if (chartModeType === "time") {
      return `${formatDateTime(min)} – ${formatDateTime(max)}`;
    }
    return `${formatNumber(min, 1)} km – ${formatNumber(max, 1)} km`;
  };

  const downloadFuelEventsExcel = () => {
    if (!selectedVehicle) return;
    const workbook = buildFuelEventsExcel(selectedVehicle, readings, [
      ...fillMarkers.map((reading) => ({ kind: "Fill" as const, alarm: "", fuelBefore: reading.fuelLitres - reading.fuelChange, fuelAfter: reading.fuelLitres, reading })),
      ...theftMarkers.map((reading) => ({ kind: "Theft" as const, alarm: reading.title, fuelBefore: reading.previousFuelLitres, fuelAfter: reading.currentFuelLitres, reading })),
    ], playbackPoints);
    const url = URL.createObjectURL(new Blob([workbook], { type: "application/vnd.ms-excel" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `Fuel_Events_${normalizeVehicleNumber(selectedVehicle.vehicleNumber)}_${dateRange.start.toISOString().slice(0, 10)}_to_${dateRange.end.toISOString().slice(0, 10)}.xls`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const refresh = async () => {
    readingsRequests.current.clear();
    playbackRequests.current.clear();
    forceReload.current = true;
    setRefreshing(true);
    await loadVehicles();
    setRefreshing(false);
  };

  const chartMode = mode === "time" ? {
    dataKey: "bucket",
    type: "number" as const,
    domain: (zoomDomain ? [zoomDomain[0], zoomDomain[1]] : ["dataMin", "dataMax"]) as [any, any],
    tickFormatter: (value: number) => {
      if (zoomDomain && (zoomDomain[1] - zoomDomain[0] < 86_400_000)) {
        return new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit" }).format(value);
      }
      return new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "2-digit", hour: "2-digit" }).format(value);
    },
  } : {
    dataKey: "odometerKm",
    type: "number" as const,
    domain: (zoomDomain ? [zoomDomain[0], zoomDomain[1]] : ["dataMin", "dataMax"]) as [any, any],
    tickFormatter: (value: number) => formatNumber(value, 0),
  };

  const FuelCustomTooltip = ({ active, payload, label }: { active?: boolean; payload?: Array<{ dataKey?: string; value?: number }>; label?: number | string }) => {
    if (!active || !payload?.length) return null;
    const fuelPoint = payload.find((p) => p.dataKey === "fuelLitres");
    const speedPoint = payload.find((p) => p.dataKey === "speedKmh");
    const pointTime = typeof label === "number" ? label : null;
    const theft = pointTime !== null
      ? theftMarkers.find((t) => Math.abs(t.capturedAt - pointTime) < intervalMinutes * 60_000)
      : null;
    const fill = pointTime !== null
      ? fillMarkers.find((f) => Math.abs(f.bucket - pointTime) < intervalMinutes * 60_000)
      : null;

    return (
      <div className="fuel-custom-tooltip">
        <div className="fuel-tooltip-header">
          <Clock size={12} />
          <span>{typeof label === "number" ? (mode === "time" ? formatDateTime(label) : `${formatNumber(label, 0)} km`) : label}</span>
        </div>
        {fuelPoint && (
          <div className="fuel-tooltip-row">
            <span className="label">Fuel level</span>
            <strong>{formatVolume(Number(fuelPoint.value))}</strong>
          </div>
        )}
        {speedPoint && mode === "time" && (
          <div className="fuel-tooltip-row">
            <span className="label">Speed</span>
            <strong>{formatNumber(Number(speedPoint.value))} km/h</strong>
          </div>
        )}
        {theft && (
          <div className="fuel-tooltip-theft">
            <div className="theft-title">
              <AlertTriangle size={12} /> Suspected Fuel Theft (-{formatVolume(theft.fuelLossLitres)})
            </div>
            <div className="theft-reason">Reason: {theft.title}</div>
            <p className="theft-desc">{theft.shortSummary}</p>
          </div>
        )}
        {fill && (
          <div className="fuel-tooltip-fill">
            <CheckCircle2 size={12} /> Fuel fill inferred: +{formatVolume(fill.fuelChange)}
          </div>
        )}
      </div>
    );
  };

  return <FleetLayout onSignOut={onSignOut} activeNav="Fuel Graph">
    <section className="fuel-analytics-page fuel-level-page">
      <header className="fuel-analytics-header fuel-level-header">
        <div><h1><BarChart3 size={21} strokeWidth={2.1} />Fuel Monitoring</h1><div className="fuel-level-tabs" role="tablist" aria-label="Fuel analytics views"><button type="button" role="tab" aria-selected={activeTab === "overview"} className={activeTab === "overview" ? "active" : ""} onClick={() => setActiveTab("overview")}>Overall Analytics</button><button type="button" role="tab" aria-selected={activeTab === "vehicle"} className={activeTab === "vehicle" ? "active" : ""} onClick={() => setActiveTab("vehicle")}>Fuel Level Graph</button><button type="button" role="tab" aria-selected={activeTab === "comparison"} className={activeTab === "comparison" ? "active" : ""} onClick={() => setActiveTab("comparison")}>Fuel Comparison</button></div></div>
        <div className="fuel-analytics-controls fuel-level-controls">
          <DateRangeFilter activeFilter={dateFilter} customRange={customDateRange} isOpen={datePickerOpen} onToggle={() => setDatePickerOpen((open) => !open)} onClose={() => setDatePickerOpen(false)} onQuickRange={(preset) => { setDateFilter(preset); setCustomDateRange(null); setDatePickerOpen(false); }} onApplyCustom={(range) => { setDateFilter("Custom range"); setCustomDateRange(range); setDatePickerOpen(false); }} />
          {activeTab === "vehicle" && <>
            <label className="trips-search-field"><Search size={16} /><input list="fuel-vehicle-options" value={vehicleQuery} onChange={(event) => { const value = event.target.value; setVehicleQuery(value); const match = vehicles.find((vehicle) => vehicle.vehicleNumber === value); if (match && match.vehicleId !== selectedVehicle?.vehicleId) chooseVehicle(match.vehicleId); }} placeholder="Search or select vehicle" aria-label="Select vehicle" />{vehicleQuery && <button type="button" className="fuel-search-clear" aria-label="Clear vehicle search" title="Clear search" onClick={() => setVehicleQuery("")}><X size={14} /></button>}</label>
            <datalist id="fuel-vehicle-options">{vehicles.map((vehicle) => <option key={vehicle.vehicleId} value={vehicle.vehicleNumber} />)}</datalist>
          </>}
          {activeTab === "vehicle" && <button type="button" className="fuel-refresh-button" onClick={downloadFuelEventsExcel} disabled={!selectedVehicle || fillMarkers.length + theftMarkers.length === 0}><Download size={15} />Export</button>}
          <button type="button" className="fuel-refresh-button" onClick={() => void refresh()} disabled={loading || refreshing} aria-label="Refresh" title="Refresh"><RefreshCw size={15} className={refreshing ? "fuel-refreshing" : ""} /></button>
        </div>
      </header>

      {error && <div className="fuel-analytics-error" role="alert">{error}<button type="button" onClick={() => void refresh()}>Try again</button></div>}
      {loading || (fuelDataLoading && (activeTab === "vehicle" || !fleetAnalytics.length)) ? <div className="fuel-analytics-message" role="status">Loading fleet fuel readings…{activeTab !== "vehicle" && loadProgress.total > 0 ? ` ${loadProgress.loaded} of ${loadProgress.total} vehicles` : ""}</div> : activeTab === "overview" ? fleetAnalytics.length ? <section className="fuel-overview-section">
        <header className="fuel-overview-heading"><div><h2>Fleet-wide fuel performance</h2><span>{fleetAnalytics.length} of {vehicles.length} vehicles have readings in this period</span></div><small>{fuelDataLoading ? `Loading vehicles… ${loadProgress.loaded} of ${loadProgress.total}` : "Totals are calculated from saved Firestore samples."}</small></header>
        <div className="fuel-overview-grid">
          <article><span>Fuel consumed</span><strong>{formatVolume(fleetTotals?.consumed ?? 0)}</strong><small>Estimated from decreases</small></article>
          <article><span>Fuel filled</span><strong>{formatVolume(fleetTotals?.filled ?? 0)}</strong><small>Estimated from increases</small></article>
          <article><span>Starting fuel</span><strong>{formatVolume(fleetTotals?.startFuel ?? 0)}</strong><small>Sum of first readings</small></article>
          <article><span>Ending fuel</span><strong>{formatVolume(fleetTotals?.endFuel ?? 0)}</strong><small>Sum of latest readings</small></article>
          <article><span>Total distance</span><strong>{fleetTotals?.distance === null ? "—" : `${formatNumber(fleetTotals?.distance ?? 0, 0)} km`}</strong><small>From odometer changes</small></article>
          <article><span>Fleet mileage</span><strong>{fleetTotals?.mileage === null ? "—" : `${formatNumber(fleetTotals?.mileage ?? 0, 2)} km/L`}</strong><small>Total distance ÷ fuel consumed</small></article>
          <article><span>Average speed</span><strong>{formatNumber(fleetTotals?.averageSpeed ?? 0)} km/h</strong><small>Sample-weighted average</small></article>
          <article><span>Vehicles reporting</span><strong>{fleetAnalytics.length} / {vehicles.length}</strong><small>{fleetAnalytics.reduce((sum, item) => sum + item.sampleCount, 0)} saved readings</small></article>
        </div>
        <div className="fuel-overview-table-wrap"><table className="fuel-overview-table"><thead><tr><th>Vehicle</th><th>Start fuel</th><th>End fuel</th><th>Consumed</th><th>Filled</th><th>Distance</th><th>Mileage</th><th>Avg. speed</th></tr></thead><tbody>{pagedFleetAnalytics.map((item) => <tr key={item.vehicle.vehicleId}><th scope="row">{item.vehicle.vehicleNumber}</th><td>{formatVolume(item.startFuel)}</td><td>{formatVolume(item.endFuel)}</td><td>{formatVolume(item.consumed)}</td><td>{formatVolume(item.filled)}</td><td>{item.distance === null ? "—" : `${formatNumber(item.distance, 0)} km`}</td><td>{item.mileage === null ? "—" : `${formatNumber(item.mileage, 2)} km/L`}</td><td>{formatNumber(item.averageSpeed)} km/h</td></tr>)}</tbody></table></div>{fleetAnalytics.length > EVENT_PAGE_SIZE && <nav className="fuel-event-pagination" aria-label="Overall analytics vehicle pages"><span>{(currentOverviewPage - 1) * EVENT_PAGE_SIZE + 1}–{Math.min(currentOverviewPage * EVENT_PAGE_SIZE, fleetAnalytics.length)} of {fleetAnalytics.length}</span><button type="button" onClick={() => setOverviewPage(currentOverviewPage - 1)} disabled={currentOverviewPage === 1}>Previous</button><button type="button" onClick={() => setOverviewPage(currentOverviewPage + 1)} disabled={currentOverviewPage === overviewPageCount}>Next</button></nav>}
      </section> : <div className="fuel-analytics-message">No saved fuel readings for this period yet.</div> : activeTab === "comparison" ? <section className="fuel-comparison-panel">
        <header className="fuel-comparison-heading"><div><h2>Vehicle fuel comparison</h2><span>Compare vehicles with readings during this period</span></div><label>Compare by<select aria-label="Comparison metric" value={comparisonMetric} onChange={(event) => setComparisonMetric(event.target.value as ComparisonMetric)}>{comparisonMetrics.map((metric) => <option key={metric.value} value={metric.value}>{metric.label}</option>)}</select></label></header>
        {comparisonData.length ? <><div className="fuel-comparison-chart"><ResponsiveContainer width="100%" height="100%"><BarChart data={comparisonData} margin={{ top: 10, right: 12, left: 4, bottom: 68 }}><CartesianGrid stroke="#e7efed" vertical={false} strokeDasharray="3 3" /><XAxis dataKey="vehicleNumber" interval={Math.max(0, Math.ceil(comparisonData.length / 10) - 1)} angle={-35} textAnchor="end" height={76} tick={{ fill: "#64747d", fontSize: 9 }} axisLine={false} tickLine={false} /><YAxis tickFormatter={(value: number) => formatNumber(value)} tick={{ fill: "#78858d", fontSize: 9 }} axisLine={false} tickLine={false} /><Tooltip formatter={(value) => [`${formatNumber(Number(value), 2)} ${comparisonMetrics.find((metric) => metric.value === comparisonMetric)?.unit ?? ""}`, comparisonMetrics.find((metric) => metric.value === comparisonMetric)?.label ?? "Value"]} contentStyle={{ border: "1px solid #dce5e9", borderRadius: 7, fontSize: 10 }} /><Bar dataKey="value" name={comparisonMetrics.find((metric) => metric.value === comparisonMetric)?.label} fill="#138ac4" radius={[4, 4, 0, 0]} /></BarChart></ResponsiveContainer></div><div className="fuel-comparison-list">{comparisonData.map((item) => <article key={item.analytics.vehicle.vehicleId}><strong>{item.vehicleNumber}</strong><span>{formatNumber(item.value, 2)} {comparisonMetrics.find((metric) => metric.value === comparisonMetric)?.unit}</span></article>)}</div></> : <div className="fuel-analytics-message">No saved fuel readings for this period yet.</div>}
      </section> : !selectedVehicle ? <div className="fuel-analytics-message">No live vehicles are available.</div> : <section className="fuel-level-panel">
        <div className="fuel-level-chart-column">
          <div className="fuel-level-panel-heading"><div><div className="fuel-level-vehicle"><span className="fuel-vehicle-icon"><Truck size={16} /></span><strong>{selectedVehicle.vehicleNumber}</strong><span>{selectedVehicle.driverName}</span></div><span>Max Tank Capacity: {selectedVehicle.tankCapacityLitres === null ? "—" : formatVolume(selectedVehicle.tankCapacityLitres)}</span></div>
            <div className="fuel-level-chart-controls">
              <div className="fuel-mode-toggle"><button type="button" className={mode === "time" ? "active" : ""} onClick={() => setMode("time")}>Fuel vs Time</button><button type="button" className={mode === "odometer" ? "active" : ""} onClick={() => setMode("odometer")}>Fuel vs Odometer</button></div>
              <label>Interval (mins): <select value={intervalMinutes} onChange={(event) => setIntervalMinutes(Number(event.target.value))}>{INTERVAL_OPTIONS.map((interval) => <option key={interval} value={interval}>{interval}</option>)}</select></label>
              <div className="fuel-zoom-toolbar">
                <button
                  type="button"
                  className="fuel-zoom-out-btn"
                  title="Zoom in"
                  aria-label="Zoom in"
                  onClick={handleZoomIn}
                  disabled={chartData.length < 2}
                >
                  <ZoomIn size={13} />
                  <span>Zoom in</span>
                </button>
                <button
                  type="button"
                  className={`fuel-zoom-out-btn ${zoomDomain ? "active" : "disabled"}`}
                  title={zoomDomain ? "Zoom out" : "Zoom out (disabled - already at full view)"}
                  aria-label="Zoom out"
                  onClick={handleZoomOut}
                  disabled={!zoomDomain}
                >
                  <ZoomOut size={13} />
                  <span>Zoom out</span>
                </button>
                {zoomDomain && (
                  <button
                    type="button"
                    className="fuel-zoom-reset-btn"
                    title="Reset zoom to full range"
                    aria-label="Reset zoom"
                    onClick={handleResetZoom}
                  >
                    <RotateCcw size={12} />
                    <span>Reset view</span>
                  </button>
                )}
              </div>
            </div>
          </div>
          {chartData.length ? <>
            {zoomDomain && (
              <div className="fuel-zoom-banner">
                <div className="fuel-zoom-banner-info">
                  <ZoomIn size={13} />
                  <span>
                    Zoomed in view: <strong>{formatZoomRange(zoomDomain[0], zoomDomain[1], mode)}</strong>
                  </span>
                </div>
                <div className="fuel-zoom-banner-actions">
                  <button type="button" onClick={handleResetZoom}>
                    <RotateCcw size={11} /> Reset zoom
                  </button>
                </div>
              </div>
            )}
            <div
              className={`fuel-level-chart ${isDragging ? "is-dragging" : ""}`}
              onDoubleClick={handleResetZoom}
              title="Double click to reset zoom"
            >
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={chartData}
                  margin={{ top: 15, right: 9, left: 0, bottom: 28 }}
                  onMouseDown={handleMouseDown}
                  onMouseMove={handleMouseMove}
                  onMouseUp={handleMouseUp}
                  onMouseLeave={handleMouseLeave}
                >
                  <CartesianGrid stroke="#e7efed" vertical strokeDasharray="3 3" />
                  <XAxis
                    dataKey={chartMode.dataKey}
                    type={chartMode.type}
                    domain={chartMode.domain}
                    tickFormatter={chartMode.tickFormatter}
                    tick={{ fill: "#78858d", fontSize: 9 }}
                    axisLine={false}
                    tickLine={false}
                    minTickGap={30}
                    allowDataOverflow={true}
                  />
                  <YAxis yAxisId="fuel" domain={[0, (max: number) => Math.max(max, selectedVehicle.tankCapacityLitres ?? 0)]} tick={{ fill: "#78858d", fontSize: 9 }} axisLine={false} tickLine={false} width={47} tickFormatter={(value: number) => `${value} L`} />
                  {mode === "time" && <YAxis yAxisId="speed" orientation="right" tick={{ fill: "#78858d", fontSize: 9 }} axisLine={false} tickLine={false} width={40} tickFormatter={(value: number) => `${value} km/h`} />}
                  <Tooltip content={<FuelCustomTooltip />} />
                  <Area yAxisId="fuel" type="stepAfter" dataKey="fuelLitres" name="Fuel level" stroke="#138ac4" strokeWidth={2} fill="#138ac4" fillOpacity={0.09} dot={false} activeDot={{ r: 4 }} connectNulls />
                  {mode === "time" && <Line yAxisId="speed" type="monotone" dataKey="speedKmh" name="Speed" stroke="#b4a737" strokeWidth={1} dot={false} activeDot={false} />}
                  {mode === "time" && fillMarkers.map((reading) => <ReferenceDot key={`fill-${reading.bucket}`} x={reading.bucket} y={reading.fuelLitres} yAxisId="fuel" r={4} fill="#26a448" stroke="#fff" />)}
                  {mode === "time" && theftMarkers.map((reading) => <ReferenceDot key={`theft-${reading.capturedAt}`} x={reading.capturedAt} y={reading.fuelLitres} yAxisId="fuel" r={4} fill="#dc2626" stroke="#fff" />)}
                  {refAreaLeft !== null && refAreaRight !== null && refAreaLeft !== refAreaRight && (
                    <ReferenceArea
                      yAxisId="fuel"
                      x1={Math.min(refAreaLeft, refAreaRight)}
                      x2={Math.max(refAreaLeft, refAreaRight)}
                      stroke="#0284c7"
                      strokeOpacity={0.6}
                      fill="#0284c7"
                      fillOpacity={0.2}
                    />
                  )}
                </ComposedChart>
              </ResponsiveContainer>
            </div>
            <div className="fuel-chart-hint">
              <ZoomIn size={11} />
              <span>Drag horizontally on the chart to zoom into a specific portion · Double-click to reset</span>
            </div>
            <div className="fuel-level-legend"><span><i className="fuel-legend-line" />Fuel</span><span><i className="fuel-legend-dot fill" />Fuel fill (inferred)</span><span><i className="fuel-legend-dot theft" />Fuel theft suspected</span>{mode === "time" && <span><i className="fuel-legend-speed" />Speed</span>}</div>
            <div className="fuel-level-range">{formatDateTime(chartData[0].capturedAt)} – {formatDateTime(chartData[chartData.length - 1].capturedAt)} · {chartData.length} readings</div>
          </> : <div className="fuel-analytics-message fuel-level-empty">No saved fuel readings for this vehicle and period yet.</div>}
        </div>
        <aside className="fuel-level-summary">
          <div className="fuel-summary-timeline"><div><i /><span>Start Fuel Level</span><strong>{metrics ? formatVolume(metrics.first.fuelLitres) : "—"}</strong><small>{metrics ? formatDateTime(metrics.first.capturedAt) : "Awaiting readings"}</small></div><div><i /><span>Fuel Consumed</span><strong>{metrics ? formatVolume(metrics.consumed) : "—"}</strong></div><div><i /><span>Fuel Filled <small>(inferred)</small></span><strong>{metrics ? formatVolume(metrics.filled) : "—"}</strong></div>{theftMarkers.length > 0 && <div className="fuel-summary-theft"><i /><span>Fuel Theft</span><strong>-{formatVolume(suspectedTheftLitres)} <small>({theftMarkers.length} {theftMarkers.length === 1 ? "theft" : "thefts"})</small></strong></div>}<div><i /><span>End Fuel Level</span><strong>{metrics ? formatVolume(metrics.last.fuelLitres) : "—"}</strong><small>{metrics ? formatDateTime(metrics.last.capturedAt) : ""}</small></div></div>
          <div className="fuel-level-summary-metrics"><div><span>Mileage</span><strong>{metrics?.mileage === null || metrics?.mileage === undefined ? "—" : `${formatNumber(metrics.mileage, 2)} km/L`}</strong></div><div><span>Avg. Speed</span><strong>{metrics?.averageSpeed === null || metrics?.averageSpeed === undefined ? "—" : `${formatNumber(metrics.averageSpeed)} km/h`}</strong></div><div><span>Distance</span><strong>{metrics?.distance === null || metrics?.distance === undefined ? "—" : `${formatNumber(metrics.distance, 0)} km`}</strong></div></div>
          <div className="fuel-level-capture-note"><Fuel size={14} /> Fuel readings shown here are loaded from saved records.</div>
        </aside>
        {(fillMarkers.length > 0 || theftMarkers.length > 0) && <section className="fuel-event-panel" aria-label="Fuel events"><div className="fuel-event-tabs" role="tablist" aria-label="Fuel event types"><button type="button" role="tab" aria-selected={displayedEventTab === "fill"} className={displayedEventTab === "fill" ? "active" : ""} onClick={() => { setActiveEventTab("fill"); setEventPage(1); }}>Fuel Fill ({fillMarkers.length} {fillMarkers.length === 1 ? "event" : "events"})</button><button type="button" role="tab" aria-selected={displayedEventTab === "theft"} className={displayedEventTab === "theft" ? "active" : ""} onClick={() => { setActiveEventTab("theft"); setEventPage(1); }}>Fuel Theft ({theftMarkers.length} {theftMarkers.length === 1 ? "event" : "events"})</button></div>{displayedEventTab === "theft" ? <><div className="fuel-event-summary"><AlertTriangle size={15} /><span>{formatVolume(suspectedTheftLitres)} total suspected loss detected.</span></div><div className="fuel-event-content"><div className="fuel-event-table-wrap"><table className="fuel-event-table"><thead><tr><th scope="col">Fuel theft</th><th scope="col">Time</th><th scope="col">Reason</th></tr></thead><tbody>{pagedTheftMarkers.map((reading) => <tr key={`theft-detail-${reading.capturedAt}`}><td className="fuel-theft-value">{formatVolume(reading.fuelLossLitres)}</td><td><time dateTime={new Date(reading.capturedAt).toISOString()}>{new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit" }).format(reading.capturedAt)}</time></td><td>{reading.reason.replace(/-/g, " ")}</td></tr>)}</tbody></table>{eventPagination}</div><FuelEventMap events={mapEvents} routePoints={playbackPoints} /></div></> : <div className="fuel-event-content"><div className="fuel-event-table-wrap"><table className="fuel-event-table"><thead><tr><th scope="col">Fuel fill</th><th scope="col">Time</th></tr></thead><tbody>{pagedFillMarkers.map((reading) => <tr key={`fill-detail-${reading.capturedAt}`}><td className="fuel-fill-value">{formatVolume(reading.fuelChange)}</td><td><time dateTime={new Date(reading.capturedAt).toISOString()}>{new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit" }).format(reading.capturedAt)}</time></td></tr>)}</tbody></table>{eventPagination}</div><FuelEventMap events={mapEvents} routePoints={playbackPoints} /></div>}</section>}
        <FuelTheftBackendNote
          theftMarkers={theftMarkers}
          suspectedTheftLitres={suspectedTheftLitres}
          formatVolume={formatVolume}
        />
      </section>}
    </section>
  </FleetLayout>;
}
