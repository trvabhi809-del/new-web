import { type CSSProperties, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { importLibrary, setOptions } from "@googlemaps/js-api-loader";
import { useNavigate } from "react-router-dom";
import { auth, getCurrentUserProfile, getVehiclePlaybackHistory, markArrivalNotificationsRead, subscribeToArrivalReadAt, subscribeToEnquiryNotifications, subscribeToIssues, subscribeToJobArrivalNotifications, subscribeToTaskReminders, subscribeTripJobs, type IssueRecord, type JobArrivalNotification, type JobIdleAlert, type LeadTaskReminder, type ManagedEnquiry, type TripJobRecord, type UserProfile } from "@/firebase";
import { enableArrivalPush, getArrivalPushState, type ArrivalPushState } from "@/pushNotifications";
import { JOB_REQUEST_ALLOWED_UIDS } from "@/jobRequestAccess";
import { applyTheme, getStoredTheme, THEMES, type ThemeId } from "@/lib/theme";
import { DateRangeFilter, type DateRange } from "@/components/DateRangeFilter";
import { HeaderSearch, SEARCHABLE_FEATURES } from "@/components/HeaderSearch";
import { getFleetXLiveVehicles } from "@/fleetxApi";
import { useJobIdleAlerts } from "@/hooks/use-job-idle-alerts";
import { JobIdleAlertDialog, formatAlertDateTime } from "@/components/JobIdleAlertDialog";
import type { FleetXLiveData, FleetXRoutePoint, FleetXTripHistory, FleetXTripHistoryRecord, FleetXVehicle } from "@shared/api";
import {
  AlertCircle,
  Activity,
  ArrowLeft,
  Bell,
  BriefcaseBusiness,
  Check,
  Contact,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FileText,
  Filter,
  Fuel,
  ClipboardList,
  BarChart3,
  Download,
  Grid2X2,
  History as HistoryIcon,
  IdCard,
  Layers3,
  LogOut,
  MapPin,
  Maximize2,
  Minus,
  Navigation,
  Pause,
  PhoneCall,
  Play,
  Plus,
  Route,
  Search,
  Square,
  TrafficCone,
  Trophy,
  Truck,
  UserCircle,
  Users,
  X,
} from "lucide-react";

type VehicleStatus = "running" | "on-job" | "not-on-job" | "late";
type Tab = "vehicles" | "location";
type PlaceSelection = { label: string; lat: number; lng: number };

type Vehicle = {
  id: string;
  plate: string;
  group: string;
  driver: string;
  insurance: boolean;
  status: VehicleStatus;
  fuel: string;
  fuelPercent: number;
  duration: string;
  distance: string;
  speed: string;
  odometer: string;
  location: string;
  since: string;
  x: number;
  y: number;
  latitude?: number | null;
  longitude?: number | null;
};

function normalizeVehicleNumber(value: string) {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const DEFAULT_VEHICLE_PANEL_WIDTH = 480;
const MIN_VEHICLE_PANEL_WIDTH = 360;
const MAX_VEHICLE_PANEL_WIDTH = 680;
const GOOGLE_MAP_CENTER = { lat: 17.72, lng: 83.12 };
const GOOGLE_MAP_ZOOM = 10;
const GOOGLE_MAPS_API_KEY = 'AIzaSyCEd5nXub2AukPzSbRfjXz2Y2z5ojR6K_U';
let googleMapsOptionsConfigured = false;

const vehicleStatusColors: Record<VehicleStatus, string> = {
  running: "#2687d8",
  "on-job": "#f6b916",
  "not-on-job": "#5b8dee",
  late: "#d98916",
};

const vehiclePosition = (vehicle: Vehicle) => ({
  lat: vehicle.latitude ?? 17.35 + (100 - vehicle.y) * 0.007,
  lng: vehicle.longitude ?? 82.88 + vehicle.x * 0.006,
});

function distanceInKm(point: Pick<PlaceSelection, "lat" | "lng">, vehicle: Vehicle) {
  if (!Number.isFinite(vehicle.latitude) || !Number.isFinite(vehicle.longitude)) return Number.POSITIVE_INFINITY;
  const radians = (value: number) => (value * Math.PI) / 180;
  const latitudeDelta = radians(vehicle.latitude! - point.lat);
  const longitudeDelta = radians(vehicle.longitude! - point.lng);
  const haversine = Math.min(1, Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(radians(point.lat)) * Math.cos(radians(vehicle.latitude!)) * Math.sin(longitudeDelta / 2) ** 2);
  return 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

export function locationMarkerIcon(color: string, size = 32): google.maps.Icon {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="48" viewBox="0 0 40 48"><path fill="${color}" stroke="#ffffff" stroke-width="3" d="M20 2C10.6 2 3 9.6 3 19c0 12.4 17 27 17 27s17-14.6 17-27C37 9.6 29.4 2 20 2z"/><circle cx="20" cy="19" r="6" fill="#ffffff"/></svg>`;
  const height = size * 1.2;
  return { url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`, scaledSize: new google.maps.Size(size, height), anchor: new google.maps.Point(size / 2, height) };
}

// export function vehicleMarkerIcon(vehicle: Pick<Vehicle, "status">, selected: boolean, statusColor?: string): google.maps.Icon {
//   const size = selected ? 52 : 44;
//   const color = statusColor ?? vehicleStatusColors[vehicle.status];
//   const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size * 1.25}" height="${size}" viewBox="0 0 64 48"><defs><linearGradient id="body" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".48" stop-color="#e8f3f7"/><stop offset="1" stop-color="#9fbcc7"/></linearGradient><linearGradient id="cab" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f8ffff"/><stop offset="1" stop-color="#b2d0db"/></linearGradient><filter id="shadow" x="-20%" y="-30%" width="140%" height="170%"><feDropShadow dx="0" dy="3" stdDeviation="2" flood-color="#173b4d" flood-opacity=".34"/></filter></defs><ellipse cx="32" cy="42" rx="25" ry="3" fill="#173b4d" opacity=".2"/><g filter="url(#shadow)"><path d="M7 17h34v18H7z" fill="url(#body)" stroke="#3e5b68" stroke-width="1.5" stroke-linejoin="round"/><path d="M41 20h8l8 8v7H41z" fill="url(#cab)" stroke="#3e5b68" stroke-width="1.5" stroke-linejoin="round"/><path d="M44 22h5l5 5H44z" fill="#62b1ca" stroke="#3e5b68" stroke-width="1" stroke-linejoin="round"/><path d="M9 21h30v5H9z" fill="${color}"/><path d="M11 18h29" stroke="#ffffff" stroke-width="1.5" opacity=".85"/><circle cx="18" cy="37" r="4.5" fill="#263f4b" stroke="#ffffff" stroke-width="1.5"/><circle cx="49" cy="37" r="4.5" fill="#263f4b" stroke="#ffffff" stroke-width="1.5"/><circle cx="18" cy="37" r="1.5" fill="#b9d0d8"/><circle cx="49" cy="37" r="1.5" fill="#b9d0d8"/></g></svg>`;
//   return {
//     url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
//     scaledSize: new google.maps.Size(size * 1.25, size),
//     anchor: new google.maps.Point(size * .625, size / 2),
//   };
// }


export function vehicleMarkerIcon(
  vehicle: Pick<Vehicle, "status">,
  selected: boolean,
  statusColor?: string,
  vehicleNumber?: string,
  heading?: number
): google.maps.Icon {
  const size = selected ? 52 : 44;
  const dimension = size * 1.2;
  const color = statusColor ?? vehicleStatusColors[vehicle.status];

  const badgeText = String(vehicleNumber ?? "").replace(/\D/g, "").slice(-4);
  const badgeWidth = Math.max(38, badgeText.length * 8 + 16);
  const badgeHeight = 22;
  const badgeX = 80 - badgeWidth - 2;

  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${dimension}" height="${dimension}" viewBox="0 0 80 80">
      <defs>
        <linearGradient id="cap" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#eef2f4"/>
          <stop offset="1" stop-color="#8f9ba3"/>
        </linearGradient>
        <filter id="shadow" x="-30%" y="-20%" width="160%" height="150%">
          <feDropShadow dx="0" dy="2" stdDeviation="2" flood-color="#173b4d" flood-opacity=".34"/>
        </filter>
      </defs>

      ${badgeText
        ? `<rect x="${badgeX}" y="0" width="${badgeWidth}" height="${badgeHeight}" rx="5" fill="#173B6D"/>
      <text x="${badgeX + badgeWidth / 2}" y="15" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="12" font-weight="700" fill="#ffffff">${badgeText}</text>`
        : ""}

      <g filter="url(#shadow)" ${heading === undefined ? "" : `transform="rotate(${heading} 40 40)"`}>
        <rect x="28" y="3" width="25" height="18" rx="1" fill="url(#cap)" stroke="#5b6870" stroke-width="1.5"/>
        <rect x="32" y="9" width="17" height="5" rx="0.5" fill="#111111"/>
        <rect x="26" y="20" width="28" height="50" rx="2" fill="#ffffff" stroke="#6b7a84" stroke-width="2"/>
        <rect x="31" y="25" width="18" height="40" rx="1" fill="${color}"/>
      </g>
    </svg>
  `;

  const anchor = new google.maps.Point(dimension / 2, (40 / 80) * dimension);

  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
    scaledSize: new google.maps.Size(dimension, dimension),
    anchor,
  };
}

function legacyVehicleMarkerIcon(vehicle: Vehicle, selected: boolean): google.maps.Icon {
  const size = selected ? 46 : 38;
  const color = vehicleStatusColors[vehicle.status];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 48 48"><defs><linearGradient id="ring" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity=".95"/><stop offset="1" stop-color="#dce7ed" stop-opacity=".95"/></linearGradient><linearGradient id="body" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".48" stop-color="#e8f3f7"/><stop offset="1" stop-color="#aac3ce"/></linearGradient><linearGradient id="cab" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f8ffff"/><stop offset="1" stop-color="#b9d6e0"/></linearGradient><filter id="shadow" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="0" dy="2" stdDeviation="1.5" flood-color="#173b4d" flood-opacity=".35"/></filter></defs><circle cx="24" cy="24" r="21" fill="${color}" opacity=".92"/><circle cx="24" cy="24" r="18.5" fill="url(#ring)" stroke="${color}" stroke-width="2.5" filter="url(#shadow)"/><path d="M10 18.5h19v13H10z" fill="url(#body)" stroke="#4c6977" stroke-width="1.4" stroke-linejoin="round"/><path d="M29 21h5.3l5 5v5.5H29z" fill="url(#cab)" stroke="#4c6977" stroke-width="1.4" stroke-linejoin="round"/><path d="M31 22.5v3h5l-2.8-3z" fill="#54a7c4" opacity=".9"/><path d="M12 21h14" stroke="#ffffff" stroke-width="1.3" opacity=".85"/><circle cx="16" cy="33" r="3.1" fill="#263f4b" stroke="#ffffff" stroke-width="1.2"/><circle cx="34" cy="33" r="3.1" fill="#263f4b" stroke="#ffffff" stroke-width="1.2"/><circle cx="16" cy="33" r="1" fill="#b9d0d8"/><circle cx="34" cy="33" r="1" fill="#b9d0d8"/></svg>`;
  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
    scaledSize: new google.maps.Size(size, size),
    anchor: new google.maps.Point(size / 2, size / 2),
  };
}

function vehicleClusterIcon(clusterVehicles: Vehicle[]): google.maps.Icon {
  const size = Math.min(58, 40 + Math.min(clusterVehicles.length, 12) * 0.8);
  const colors = clusterVehicles.map((vehicle) => vehicleStatusColors[vehicle.status]);
  const glowColors = Array.from(new Set(colors)).slice(0, 4);
  const glowLayers = glowColors.map((color, index) => {
    const angle = (index / Math.max(glowColors.length, 1)) * Math.PI * 2 - Math.PI / 2;
    const x = 32 + Math.cos(angle) * 7;
    const y = 32 + Math.sin(angle) * 7;
    return `<circle cx="${x}" cy="${y}" r="20" fill="${color}" opacity=".34" filter="url(#outer-glow)"/>`;
  }).join("");
  const dominantColor = glowColors.sort((left, right) => colors.filter((color) => color === right).length - colors.filter((color) => color === left).length)[0] ?? "#2687d8";
  const primaryColor = dominantColor;
  const secondaryColor = glowColors.find((color) => color !== primaryColor) ?? primaryColor;
  const segments = colors.slice(0, 12).map((color, index) => {
    const angle = (index / Math.max(Math.min(colors.length, 12), 1)) * 360 - 90;
    const radians = angle * Math.PI / 180;
    const x = 32 + Math.cos(radians) * 22;
    const y = 32 + Math.sin(radians) * 22;
    return `<rect x="${x - 4}" y="${y - 2}" width="8" height="4" rx="2" fill="${color}" transform="rotate(${angle + 90} ${x} ${y})"/>`;
  }).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64"><defs><filter id="outer-glow" x="-80%" y="-80%" width="260%" height="260%"><feGaussianBlur stdDeviation="6"/></filter><filter id="inner-glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="2.5"/></filter><radialGradient id="core" cx="35%" cy="28%"><stop stop-color="${primaryColor}"/><stop offset=".72" stop-color="${primaryColor}"/><stop offset="1" stop-color="${secondaryColor}"/></radialGradient></defs>${glowLayers}<circle cx="32" cy="32" r="24" fill="${primaryColor}" opacity=".16" filter="url(#inner-glow)"/><circle cx="32" cy="32" r="20" fill="${secondaryColor}" opacity=".12" filter="url(#inner-glow)"/><g opacity=".95">${segments}</g><circle cx="32" cy="32" r="16.5" fill="${primaryColor}" opacity=".28" filter="url(#inner-glow)"/><circle cx="32" cy="32" r="16" fill="url(#core)"/><text x="32" y="37" text-anchor="middle" fill="#202020" font-family="Arial, Helvetica, sans-serif" font-size="14" font-weight="700">${clusterVehicles.length}</text></svg>`;
  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
    scaledSize: new google.maps.Size(size, size),
    anchor: new google.maps.Point(size / 2, size / 2),
  };
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}

function formatNumericPrecision(value: string) {
  return value.replace(/-?\d+\.\d+/g, (number) => Number(number).toFixed(3).replace(/\.?0+$/, ""));
}

function formatSpeed(value: string | number) {
  return String(value).replace(/-?\d+(\.\d+)?/, (number) => Number(number).toFixed(1));
}

function vehicleInfoWindowContent(vehicle: Vehicle) {
  const statusLabel = vehicle.status === "on-job" ? "On Job" : vehicle.status === "late" ? "Late" : vehicle.status === "running" ? "Running" : "Not On Job";
  const color = vehicleStatusColors[vehicle.status];
  return `<div class="fleet-map-info-window"><div class="fleet-map-info-header"><div><strong>${escapeHtml(vehicle.id)} <span>${escapeHtml(vehicle.plate)}</span></strong><small>Group: ${escapeHtml(vehicle.group)} · Driver: ${escapeHtml(vehicle.driver)}</small></div></div><div class="fleet-map-info-status"><i style="background:${color}"></i>${statusLabel}<span>Since ${escapeHtml(vehicle.since)}</span></div><div class="fleet-map-info-grid"><span>Fuel</span><strong>${escapeHtml(formatNumericPrecision(vehicle.fuel))}, ${vehicle.fuelPercent}%</strong><span>Speed</span><strong>${escapeHtml(formatNumericPrecision(vehicle.speed))}</strong><span>Odometer</span><strong>${escapeHtml(formatNumericPrecision(vehicle.odometer))}</strong></div><div class="fleet-map-info-location"><span>Location</span><strong>${escapeHtml(vehicle.location)}</strong></div></div>`;
}

let cachedProfileUserId: string | null = null;
let cachedUserProfile: UserProfile | undefined;

function getCachedUserProfile() {
  const userId = auth.currentUser?.uid;
  return userId && userId === cachedProfileUserId ? cachedUserProfile : undefined;
}

const seedVehicles: Vehicle[] = [
  {
    id: "3377",
    plate: "AP39T3377",
    group: "RUNNING VEHICLES",
    driver: "SATYAM",
    insurance: true,
    status: "not-on-job",
    fuel: "266L / 392L",
    fuelPercent: 68,
    duration: "43m",
    distance: "32.2 km",
    speed: "4 km/h",
    odometer: "18724 KM",
    location: "NAKKAPALLI 3KM RADIUS",
    since: "2003 hrs",
    x: 56,
    y: 64,
  },
  {
    id: "5345",
    plate: "AP16TE5345",
    group: "RUNNING VEHICLES",
    driver: "HARISH CHANDRA",
    insurance: true,
    status: "running",
    fuel: "311L / 392L",
    fuelPercent: 79,
    duration: "1h 18m",
    distance: "54.8 km",
    speed: "38 km/h",
    odometer: "24109 KM",
    location: "VISAKHAPATNAM HIGHWAY",
    since: "2011 hrs",
    x: 44,
    y: 35,
  },
  {
    id: "7821",
    plate: "AP31TG7821",
    group: "LONG HAUL",
    driver: "RAVI KUMAR",
    insurance: true,
    status: "on-job",
    fuel: "184L / 392L",
    fuelPercent: 47,
    duration: "2h 04m",
    distance: "87.1 km",
    speed: "51 km/h",
    odometer: "38291 KM",
    location: "TUNI CHECKPOST",
    since: "1846 hrs",
    x: 70,
    y: 45,
  },
  {
    id: "4218",
    plate: "AP05TX4218",
    group: "SERVICE VEHICLES",
    driver: "PRASAD",
    insurance: false,
    status: "late",
    fuel: "102L / 240L",
    fuelPercent: 42,
    duration: "4h 12m",
    distance: "12.6 km",
    speed: "0 km/h",
    odometer: "15901 KM",
    location: "NARSIPATNAM DEPOT",
    since: "1638 hrs",
    x: 29,
    y: 57,
  },
  {
    id: "9184",
    plate: "AP39Y9184",
    group: "RUNNING VEHICLES",
    driver: "MANOJ",
    insurance: true,
    status: "running",
    fuel: "278L / 392L",
    fuelPercent: 71,
    duration: "26m",
    distance: "18.4 km",
    speed: "29 km/h",
    odometer: "19455 KM",
    location: "KASIMKOTA ROAD",
    since: "2021 hrs",
    x: 64,
    y: 28,
  },
  {
    id: "6620",
    plate: "AP16TY6620",
    group: "IDLE VEHICLES",
    driver: "KIRAN",
    insurance: true,
    status: "not-on-job",
    fuel: "225L / 392L",
    fuelPercent: 57,
    duration: "6h 41m",
    distance: "0 km",
    speed: "0 km/h",
    odometer: "31088 KM",
    location: "ANAKAPALLI YARD",
    since: "1543 hrs",
    x: 78,
    y: 71,
  },
];

const generatedLocations = [
  "VISAKHAPATNAM HIGHWAY",
  "ANAKAPALLI YARD",
  "NAKKAPALLI 3KM RADIUS",
  "TUNI CHECKPOST",
  "NARSIPATNAM DEPOT",
  "KASIMKOTA ROAD",
];
const generatedStatuses: VehicleStatus[] = ["running", "not-on-job", "on-job", "late"];
const vehicles: Vehicle[] = Array.from({ length: 39 }, (_, index) => {
  const source = seedVehicles[index % seedVehicles.length];
  if (index < seedVehicles.length) return source;
  const fleetNumber = 1000 + index;
  return {
    ...source,
    id: String(fleetNumber),
    plate: `AP${String((index % 39) + 1).padStart(2, "0")}T${String(8500 + index)}`,
    group: index % 3 === 0 ? "RUNNING VEHICLES" : index % 3 === 1 ? "LONG HAUL" : "SERVICE VEHICLES",
    driver: `DRIVER ${String(index + 1).padStart(2, "0")}`,
    insurance: index % 5 !== 0,
    status: generatedStatuses[index % generatedStatuses.length],
    fuel: `${150 + (index * 13) % 190}L / 392L`,
    fuelPercent: 38 + (index * 7) % 58,
    duration: `${index + 1}h ${String((index * 11) % 60).padStart(2, "0")}m`,
    distance: `${(12 + index * 4.7).toFixed(1)} km`,
    speed: `${index % 4 === 3 ? 0 : 18 + (index * 5) % 42} km/h`,
    odometer: `${16000 + index * 913} KM`,
    location: generatedLocations[index % generatedLocations.length],
    since: `${1600 + index} hrs`,
    x: 14 + (index * 17) % 72,
    y: 22 + (index * 23) % 58,
  };
});

function liveVehicleStatus(status: string): VehicleStatus {
  const normalized = status.trim().toLowerCase();
  if (normalized.includes("run") || normalized.includes("mov") || normalized.includes("active") || normalized.includes("transit")) return "running";
  if (normalized.includes("job") || normalized.includes("load") || normalized.includes("unload")) return "on-job";
  if (normalized.includes("late")) return "late";
  return "not-on-job";
}

function liveVehicleLocation(vehicle: FleetXVehicle) {
  if (vehicle.latitude === null || vehicle.longitude === null) return "Location unavailable";
  return `${vehicle.latitude.toFixed(4)}, ${vehicle.longitude.toFixed(4)}`;
}

const locationLabelCache = new Map<string, Promise<string>>();
let geocoderPromise: Promise<google.maps.Geocoder> | null = null;

function isCoordinateLocation(location: string) {
  return /^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/.test(location);
}

export function resolveLocationLabel(location: string) {
  if (!isCoordinateLocation(location)) return Promise.resolve(location);
  const cachedLabel = locationLabelCache.get(location);
  if (cachedLabel) return cachedLabel;

  const [latitude, longitude] = location.split(",").map(Number);
  const request = (async () => {
    if (!googleMapsOptionsConfigured) {
      setOptions({ key: GOOGLE_MAPS_API_KEY, v: "weekly" });
      googleMapsOptionsConfigured = true;
    }
    geocoderPromise ??= importLibrary("geocoding").then((library) => new (library as google.maps.GeocodingLibrary).Geocoder());
    const geocoder = await geocoderPromise;
    const { results } = await geocoder.geocode({ location: { lat: latitude, lng: longitude } });
    const components = results[0]?.address_components ?? [];
    return components.find((component) => component.types.includes("locality"))?.long_name
      ?? components.find((component) => component.types.includes("postal_town"))?.long_name
      ?? components.find((component) => component.types.includes("sublocality"))?.long_name
      ?? components.find((component) => component.types.includes("administrative_area_level_3"))?.long_name
      ?? components.find((component) => component.types.includes("administrative_area_level_2"))?.long_name
      ?? results[0]?.formatted_address
      ?? "Place name unavailable";
  })().catch(() => "Place name unavailable");
  locationLabelCache.set(location, request);
  return request;
}

export async function getGoogleMapsLibrary() {
  if (!googleMapsOptionsConfigured) {
    setOptions({ key: GOOGLE_MAPS_API_KEY, v: "weekly" });
    googleMapsOptionsConfigured = true;
  }
  const [mapsLibrary] = await Promise.all([importLibrary("maps"), importLibrary("routes")]);
  return mapsLibrary as google.maps.MapsLibrary;
}

export async function getDrivingRoutePath(origin: { lat: number; lng: number }, destination: { lat: number; lng: number }) {
  await getGoogleMapsLibrary();
  const { Route } = await importLibrary("routes") as google.maps.RoutesLibrary;
  const { routes } = await Route.computeRoutes({ origin, destination, travelMode: "DRIVING", fields: ["path"] });
  const path = routes?.[0]?.path;
  return path?.map((point) => ({ lat: point.lat, lng: point.lng })) ?? null;
}

export async function getDrivingRouteDetails(origin: { lat: number; lng: number }, destination: { lat: number; lng: number }) {
  await getGoogleMapsLibrary();
  const { Route } = await importLibrary("routes") as google.maps.RoutesLibrary;
  const { routes } = await Route.computeRoutes({ origin, destination, travelMode: "DRIVING", fields: ["distanceMeters", "path"] });
  const route = routes?.[0];
  if (route?.distanceMeters === undefined) return null;
  return {
    distanceKm: route.distanceMeters / 1000,
    path: route.path?.map((point) => ({ lat: point.lat, lng: point.lng })) ?? [],
  };
}

export async function getDrivingDistanceKm(origin: { lat: number; lng: number }, destination: { lat: number; lng: number }) {
  const route = await getDrivingRouteDetails(origin, destination);
  return route?.distanceKm ?? null;
}

function useLocationLabels(locations: string[]) {
  const [labels, setLabels] = useState<Record<string, string>>({});
  const locationKey = locations.filter(isCoordinateLocation).join("\n");

  useEffect(() => {
    const pendingLocations = locationKey ? locationKey.split("\n") : [];
    if (!pendingLocations.length) return;
    let active = true;
    void Promise.all(pendingLocations.map(async (location) => [location, await resolveLocationLabel(location)] as const)).then((entries) => {
      if (!active) return;
      setLabels((current) => {
        const next = { ...current };
        entries.forEach(([location, label]) => { next[location] = label; });
        return next;
      });
    });
    return () => { active = false; };
  }, [locationKey]);

  return labels;
}

function displayLocation(location: string, labels: Record<string, string>) {
  return labels[location] ?? (isCoordinateLocation(location) ? "Finding place…" : location);
}

function liveVehicleFuel(vehicle: FleetXVehicle) {
  const fuel = vehicle.otherAttributes.fuel;
  const capacity = vehicle.otherAttributes.fuelTankCapacity;
  if (fuel === undefined || fuel === null) return { label: "—", percent: 0 };
  const numericFuel = Number.parseFloat(String(fuel));
  const numericCapacity = Number.parseFloat(String(capacity));
  const percent = Number.isFinite(numericFuel) && Number.isFinite(numericCapacity) && numericCapacity > 0 ? Math.round((numericFuel / numericCapacity) * 100) : 0;
  return { label: `${fuel}${capacity ? ` / ${capacity}` : ""}`, percent: Math.min(100, Math.max(0, percent)) };
}

function mapLiveVehicle(vehicle: FleetXVehicle, fetchedAt: string): Vehicle {
  const fuel = liveVehicleFuel(vehicle);
  return {
    id: vehicle.vehicleId || vehicle.vehicleNumber,
    plate: vehicle.vehicleNumber,
    group: "LIVE FLEET",
    driver: vehicle.driverName || "Unassigned",
    insurance: false,
    status: liveVehicleStatus(vehicle.status),
    fuel: fuel.label,
    fuelPercent: fuel.percent,
    duration: "—",
    distance: "—",
    speed: `${vehicle.speed ?? 0} km/h`,
    odometer: vehicle.totalOdometer === null ? "—" : `${vehicle.totalOdometer} KM`,
    location: liveVehicleLocation(vehicle),
    since: new Date(fetchedAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }),
    x: 50,
    y: 50,
    latitude: vehicle.latitude,
    longitude: vehicle.longitude,
  };
}

const navItems = [
  { label: "Realtime", icon: Navigation, menuAccess: "realtime" },
  { label: "Trips", icon: Route, expandable: true },
  { label: "Vehicle Idle Monitoring", icon: Activity, adminOnly: true },
  { label: "Customers", icon: Contact, menuAccess: "customers" },
  { label: "Fuel Graph", icon: BarChart3, menuAccess: "fuelGraph" },
  { label: "Audit Logs", icon: HistoryIcon },
  { label: "Enquiries", icon: ClipboardList },
  { label: "Vehicles", icon: Truck, menuAccess: "vehicles" },
  { label: "Drivers", icon: IdCard, menuAccess: "drivers" },
  { label: "Jobs", icon: BriefcaseBusiness, expandable: true },
  { label: "Job Requests", icon: ClipboardList, allowedUserIds: JOB_REQUEST_ALLOWED_UIDS, sidebarHidden: true },
  { label: "Issues", icon: AlertCircle },
  { label: "Sales Calls", icon: PhoneCall, adminOnly: true, expandable: true },
  { label: "Users", icon: Users, adminOnly: true },
  { label: "Job Applications", icon: FileText, adminOnly: true },
  { label: "Account", icon: UserCircle, expandable: true },
];

function isNavItemVisible(item: { adminOnly?: boolean; menuAccess?: string; allowedUserIds?: readonly string[]; sidebarHidden?: boolean }, isAdmin: boolean, menuAccess: UserProfile["menuAccess"]) {
  if (item.allowedUserIds) return item.allowedUserIds.includes(auth.currentUser?.uid ?? "");
  if (item.adminOnly) return isAdmin;
  return !item.menuAccess || isAdmin || menuAccess?.[item.menuAccess] === true;
}

const topNavItems = [
  "Realtime",
  "Trips",
  "Vehicle Idle Monitoring",
  "Customers",
  "Fuel Graph",
  "Audit Logs",
  "Enquiries",
  "Vehicles",
  "Drivers",
  "Jobs",
  "Issues",
  "Sales Calls",
  "Users",
  "Job Applications",
];

const sidebarFlyouts: Record<string, { label: string; icon: typeof BriefcaseBusiness; allowedUserIds?: readonly string[]; adminOnly?: boolean }[]> = {
  Trips: [
    { label: "Trips", icon: Route },
    { label: "Running Trips", icon: Truck },
    { label: "Vehicle Idle Monitoring", icon: Activity, adminOnly: true },
  ],
  Jobs: [
    { label: "Jobs", icon: BriefcaseBusiness },
    { label: "Job Reports", icon: FileText },
    { label: "Job Requests", icon: ClipboardList, allowedUserIds: JOB_REQUEST_ALLOWED_UIDS },
  ],
  "Sales Calls": [
    { label: "Leaderboard", icon: Trophy },
    { label: "Filters", icon: Filter },
    { label: "Report Download", icon: Download },
  ],
  Account: [
    { label: "Sign Out", icon: LogOut },
  ],
};

function FleetLogo() {
  return (
    <div className="vasudev-logo">
      <img className="vasudev-logo-image" src="/vasudev-logo.webp" alt="Vasudev" />
    </div>
  );
}

function SidebarToggleIcon({ expanded }: { expanded: boolean }) {
  return (
    <span className={`sidebar-toggle-icon ${expanded ? "expanded" : "collapsed"}`} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <b />
    </span>
  );
}

const TOP_NAV_OVERFLOW_TRIGGER_WIDTH = 30;

function TopNavigation({
  onMenu,
  onSignOut,
  onNavigate,
  activeNav,
  setActiveNav,
  sidebarExpanded,
  openDropdown,
  setOpenDropdown,
  profileName: providedProfileName,
  isAdmin,
  menuAccess,
  jobsCount,
  arrivalNotifications,
  unreadArrivalCount,
  arrivalReadAt,
  pushState,
  onEnablePush,
  onMarkArrivalNotificationsRead,
  onArrivalNotificationClick,
  taskReminders,
  taskRemindersReadAt,
  onMarkTaskRemindersRead,
  idleAlerts,
  answeredIdleAlerts,
  onIdleAlertClick,
}: {
  onMenu: () => void;
  onSignOut: () => void;
  onNavigate: (item: string) => void;
  activeNav: string;
  setActiveNav: (item: string) => void;
  sidebarExpanded: boolean;
  openDropdown: string | null;
  setOpenDropdown: (dropdown: string | null) => void;
  profileName?: string;
  isAdmin: boolean;
  menuAccess: UserProfile["menuAccess"];
  jobsCount: number | null;
  arrivalNotifications: JobArrivalNotification[];
  unreadArrivalCount: number;
  arrivalReadAt: number | null;
  pushState: ArrivalPushState;
  onEnablePush: () => void;
  onMarkArrivalNotificationsRead: () => void;
  onArrivalNotificationClick: (notification: JobArrivalNotification) => void;
  taskReminders: LeadTaskReminder[];
  taskRemindersReadAt: number | null;
  onMarkTaskRemindersRead: (upToMillis?: number) => void;
  idleAlerts: JobIdleAlert[];
  answeredIdleAlerts: JobIdleAlert[];
  onIdleAlertClick: (alert: JobIdleAlert) => void;
}) {
  const navigate = useNavigate();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);
  const dueTaskReminders = taskReminders.filter((reminder) => reminder.status === "Pending" && reminder.dueAt <= now);
  const isTaskReminderUnread = (reminder: LeadTaskReminder) => taskRemindersReadAt === null || reminder.dueAt > taskRemindersReadAt;
  const unreadTaskReminderCount = dueTaskReminders.filter(isTaskReminderUnread).length;
  const unreadNotificationCount = unreadArrivalCount + unreadTaskReminderCount + idleAlerts.length;
  const [notificationTab, setNotificationTab] = useState<"unseen" | "seen">("unseen");
  const [seenPage, setSeenPage] = useState(0);
  const SEEN_PAGE_SIZE = 10;
  const notificationsOpen = openDropdown === "notifications";
  useEffect(() => {
    if (!notificationsOpen || !isAdmin) return;
    return () => {
      onMarkArrivalNotificationsRead();
      onMarkTaskRemindersRead();
    };
  }, [notificationsOpen, isAdmin]);
  const isArrivalUnread = (notification: JobArrivalNotification) => arrivalReadAt !== null && notification.createdAtMillis > arrivalReadAt;
  const unseenArrivals = arrivalNotifications.filter(isArrivalUnread);
  const seenArrivals = arrivalNotifications.filter((notification) => !isArrivalUnread(notification));
  const unseenReminders = dueTaskReminders.filter(isTaskReminderUnread);
  const seenReminders = dueTaskReminders.filter((reminder) => !isTaskReminderUnread(reminder));
  const showingUnseen = notificationTab === "unseen";
  const seenNotificationCount = answeredIdleAlerts.length + seenReminders.length + (isAdmin ? seenArrivals.length : 0);
  const seenPageCount = Math.max(1, Math.ceil(seenNotificationCount / SEEN_PAGE_SIZE));
  const currentSeenPage = Math.min(seenPage, seenPageCount - 1);
  const seenPageStart = currentSeenPage * SEEN_PAGE_SIZE;
  const seenPageEnd = seenPageStart + SEEN_PAGE_SIZE;
  const seenPageSlice = <T,>(items: T[], offset: number) => items.slice(Math.max(0, seenPageStart - offset), Math.max(0, seenPageEnd - offset));
  const visibleIdleAlerts = showingUnseen ? idleAlerts : [];
  const visibleAnsweredIdleAlerts = showingUnseen ? [] : seenPageSlice(answeredIdleAlerts, 0);
  const visibleReminders = showingUnseen ? unseenReminders : seenPageSlice(seenReminders, answeredIdleAlerts.length);
  const visibleArrivals = isAdmin ? (showingUnseen ? unseenArrivals : seenPageSlice(seenArrivals, answeredIdleAlerts.length + seenReminders.length)) : [];
  const visibleNotificationCount = visibleIdleAlerts.length + visibleAnsweredIdleAlerts.length + visibleReminders.length + visibleArrivals.length;
  const openMenu = openDropdown?.startsWith("top:") ? openDropdown.slice(4) : null;
  const profileOpen = openDropdown === "profile";
  const profileName = providedProfileName?.trim() || auth.currentUser?.displayName?.trim() || auth.currentUser?.email?.split("@")[0] || "Fleet User";
  const searchableFeatures = SEARCHABLE_FEATURES.filter((feature) => {
    const navItem = navItems.find((candidate) => candidate.label === feature.label);
    return !navItem || isNavItemVisible(navItem, isAdmin, menuAccess);
  });
  const visibleNavItems = useMemo(
    () =>
      topNavItems.filter((item) => {
        const navItem = navItems.find((candidate) => candidate.label === item);
        return !navItem || isNavItemVisible(navItem, isAdmin, menuAccess);
      }),
    [isAdmin, menuAccess],
  );
  const navLinksRef = useRef<HTMLElement>(null);
  const navItemWidthsRef = useRef(new Map<string, number>());
  const [visibleNavCount, setVisibleNavCount] = useState(visibleNavItems.length);
  const fitNavItems = useCallback(() => {
    const nav = navLinksRef.current;
    if (!nav || nav.clientWidth === 0) return;
    const widths = navItemWidthsRef.current;
    nav.querySelectorAll<HTMLElement>("[data-nav-item]").forEach((element) => {
      widths.set(element.dataset.navItem ?? "", element.offsetWidth);
    });
    const itemWidths: number[] = [];
    for (const item of visibleNavItems) {
      const width = widths.get(item);
      if (width === undefined) {
        setVisibleNavCount(visibleNavItems.length);
        return;
      }
      itemWidths.push(width);
    }
    const availableWidth = nav.clientWidth;
    if (itemWidths.reduce((sum, width) => sum + width, 0) <= availableWidth) {
      setVisibleNavCount(visibleNavItems.length);
      return;
    }
    let usedWidth = TOP_NAV_OVERFLOW_TRIGGER_WIDTH;
    let count = 0;
    for (const width of itemWidths) {
      if (usedWidth + width > availableWidth) break;
      usedWidth += width;
      count += 1;
    }
    setVisibleNavCount(count);
  }, [visibleNavItems]);
  useLayoutEffect(() => {
    fitNavItems();
  });
  useEffect(() => {
    const nav = navLinksRef.current;
    if (!nav) return;
    const observer = new ResizeObserver(() => fitNavItems());
    observer.observe(nav);
    void document.fonts.ready.then(() => {
      navItemWidthsRef.current.clear();
      fitNavItems();
    });
    return () => observer.disconnect();
  }, [fitNavItems]);
  const shownNavItems = visibleNavItems.slice(0, visibleNavCount);
  const overflowNavItems = visibleNavItems.slice(visibleNavCount);
  const overflowOpen = openDropdown === "nav-overflow";
  return (
    <header className="top-navigation">
      <div className="top-navigation-left">
        <button className="icon-button menu-button" title="Toggle sidebar" aria-label="Toggle sidebar" aria-expanded={sidebarExpanded} onClick={onMenu}>
          <SidebarToggleIcon expanded={sidebarExpanded} />
        </button>
        <FleetLogo />
      </div>
      <nav ref={navLinksRef} className="top-navigation-links" aria-label="Primary navigation" onMouseLeave={() => setOpenDropdown(null)}>
        {shownNavItems.map((item) => {
          const expandable = Boolean(sidebarFlyouts[item]);
          return (
            <div className="top-navigation-menu" key={item} data-nav-item={item}>
              <button
                className={`top-navigation-link ${activeNav === item ? "active" : ""}`}
                aria-expanded={expandable ? openMenu === item : undefined}
                data-dropdown-trigger={expandable ? "true" : undefined}
                onClick={() => {
                  setActiveNav(item);
                  setOpenDropdown(expandable && openMenu !== item ? `top:${item}` : null);
                  onNavigate(item);
                }}
              >
                {item}
                {expandable && <span className="top-navigation-chevron" aria-hidden="true" />}
              </button>
              {expandable && openMenu === item && <SidebarFlyout label={item} className="top-navigation-flyout" onSelect={() => setOpenDropdown(null)} onNavigate={onNavigate} onSignOut={onSignOut} profileName={profileName} isAdmin={isAdmin} />}
            </div>
          );
        })}
        {overflowNavItems.length > 0 && (
          <div className="top-navigation-overflow">
            <button
              type="button"
              className={`top-navigation-overflow-trigger ${overflowOpen || overflowNavItems.includes(activeNav) ? "active" : ""}`}
              title={`${overflowNavItems.length} more pages`}
              aria-label={`Show ${overflowNavItems.length} more pages`}
              aria-expanded={overflowOpen}
              data-dropdown-trigger="true"
              onClick={() => setOpenDropdown(overflowOpen ? null : "nav-overflow")}
            >
              <ChevronRight size={18} />
            </button>
            {overflowOpen && (
              <div className="top-navigation-overflow-menu" data-dropdown-surface="true" role="menu" aria-label="More pages">
                {overflowNavItems.map((item) => (
                  <button
                    type="button"
                    role="menuitem"
                    key={item}
                    className={`top-navigation-overflow-item ${activeNav === item ? "active" : ""}`}
                    onClick={() => {
                      setActiveNav(item);
                      setOpenDropdown(null);
                      onNavigate(item);
                    }}
                  >
                    {item}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </nav>
      <div className="top-navigation-actions">
        <HeaderSearch features={searchableFeatures} onOpenFeature={setActiveNav} />
        <>
          <button type="button" className={`icon-button notifications-trigger ${notificationsOpen ? "active" : ""}`} title="Notifications" aria-label={`Notifications${unreadNotificationCount ? `, ${unreadNotificationCount} unread` : ""}`} aria-expanded={notificationsOpen} data-dropdown-trigger="true" onClick={() => {
            if (!notificationsOpen) setNotificationTab("unseen");
            setOpenDropdown(notificationsOpen ? null : "notifications");
          }}>
            <Bell size={20} />
            {unreadNotificationCount > 0 && <span className="notification-count">{unreadNotificationCount > 99 ? "99+" : unreadNotificationCount}</span>}
          </button>
          {openDropdown === "notifications" && <div className="notification-sheet" data-dropdown-surface="true" role="dialog" aria-label="Notifications">
            <div className="notification-sheet-heading"><strong>Notifications</strong><span>{arrivalNotifications.length + dueTaskReminders.length + idleAlerts.length}</span></div>
            {isAdmin && pushState === "prompt" && <button type="button" className="notification-push-enable" onClick={onEnablePush}>Get alerts on this device</button>}
            {isAdmin && pushState === "blocked" && <p className="notification-push-note">Alerts are blocked in browser settings.</p>}
            <div className="notification-tabs" role="tablist" aria-label="Notification status">
              <button type="button" role="tab" aria-selected={showingUnseen} className={`notification-tab ${showingUnseen ? "active" : ""}`} onClick={() => setNotificationTab("unseen")}>Unseen<span>{unreadNotificationCount}</span></button>
              <button type="button" role="tab" aria-selected={!showingUnseen} className={`notification-tab ${showingUnseen ? "" : "active"}`} onClick={() => { setSeenPage(0); setNotificationTab("seen"); }}>Seen<span>{seenNotificationCount}</span></button>
            </div>
            <div className="notification-scroll">{visibleIdleAlerts.length > 0 && <div className="notification-list">{visibleIdleAlerts.map((idleAlert) => <button type="button" className="notification-item unread" key={idleAlert.id} onClick={() => onIdleAlertClick(idleAlert)}>
              <span className="notification-item-icon"><AlertCircle size={16} /></span>
              <span className="notification-item-copy"><strong>{idleAlert.vehicleNumber || "Vehicle"} idle for over 60 minutes</strong><small>Trip {idleAlert.tripId} · {idleAlert.round > 1 ? "Final reason needed" : "Reason needed"}</small><small>Idle since {formatAlertDateTime(idleAlert.idleSinceMillis)}</small></span>
              <span className="notification-item-unread" aria-label="Unread" />
            </button>)}</div>}
            {visibleAnsweredIdleAlerts.length > 0 && <div className="notification-list">{visibleAnsweredIdleAlerts.map((idleAlert) => <button type="button" className="notification-item" key={idleAlert.id} onClick={() => { navigate(`/jobs?jobId=${encodeURIComponent(idleAlert.jobId)}`); setOpenDropdown(null); }}>
              <span className="notification-item-icon"><AlertCircle size={16} /></span>
              <span className="notification-item-copy"><strong>{idleAlert.vehicleNumber || "Vehicle"} idle for over 60 minutes</strong><small>Trip {idleAlert.tripId} · Reason submitted</small><small>Idle since {formatAlertDateTime(idleAlert.idleSinceMillis)}</small></span>
            </button>)}</div>}
            {visibleReminders.length > 0 && <div className="notification-list">{visibleReminders.map((reminder) => <button type="button" className={`notification-item ${isTaskReminderUnread(reminder) ? "unread" : ""}`} key={reminder.id} onClick={() => { onMarkTaskRemindersRead(reminder.dueAt); navigate("/sales-calls/filters"); setOpenDropdown(null); }}>
              <span className="notification-item-icon"><Clock size={16} /></span>
              <span className="notification-item-copy"><strong>Follow-up reminder{reminder.note ? `: ${reminder.note}` : ""}</strong><small>Assignee {reminder.assignee || "Me"} · Due {new Date(reminder.dueAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}</small></span>
              {isTaskReminderUnread(reminder) && <span className="notification-item-unread" aria-label="Unread" />}
            </button>)}</div>}
            {visibleArrivals.length > 0 && <div className="notification-list">{visibleArrivals.map((notification) => <button type="button" className={`notification-item ${arrivalReadAt !== null && notification.createdAtMillis > arrivalReadAt ? "unread" : ""}`} key={notification.id} onClick={() => onArrivalNotificationClick(notification)}>
              <span className={`notification-item-icon ${notification.phase}`}><MapPin size={16} /></span>
              <span className="notification-item-copy"><strong>{notification.vehicleNumber || "Vehicle"} reached {notification.phase === "loading" ? "loading" : "unloading"} point</strong><small>Trip {notification.tripId}{notification.location ? ` · ${notification.location}` : ""}</small><small>{notification.createdAt ? new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(notification.createdAt)) : "Just now"}</small></span>
              {arrivalReadAt !== null && notification.createdAtMillis > arrivalReadAt && <span className="notification-item-unread" aria-label="Unread" />}
            </button>)}</div>}
            {visibleNotificationCount === 0 && <p className="notification-empty">{showingUnseen ? "No unseen notifications" : "No seen notifications"}</p>}</div>
            {!showingUnseen && seenPageCount > 1 && <div className="notification-pagination">
              <button type="button" disabled={currentSeenPage === 0} onClick={() => setSeenPage(currentSeenPage - 1)}>Previous</button>
              <span>Page {currentSeenPage + 1} of {seenPageCount}</span>
              <button type="button" disabled={currentSeenPage >= seenPageCount - 1} onClick={() => setSeenPage(currentSeenPage + 1)}>Next</button>
            </div>}
          </div>}
        </>
        <button
          className={`icon-button profile-trigger ${profileOpen ? "active" : ""}`}
          title="Profile"
          aria-label="Open profile menu"
          aria-expanded={profileOpen}
          data-dropdown-trigger="true"
          onClick={() => setOpenDropdown(profileOpen ? null : "profile")}
        >
          <UserCircle size={20} />
        </button>
        {profileOpen && (
          <div className="profile-sheet" data-dropdown-surface="true" role="menu" aria-label="Profile menu">
            <div className="profile-sheet-heading">
              <span className="profile-sheet-avatar"><UserCircle size={22} /></span>
              <span><strong>{profileName}</strong><small>{isAdmin ? "Fleet Administrator" : "Fleet Manager"}</small></span>
            </div>
            <div className="profile-sheet-divider" />
            <button role="menuitem" onClick={onSignOut}><LogOut size={15} /> Sign Out</button>
          </div>
        )}
      </div>
    </header>
  );
}

function SidebarFlyout({
  label,
  onSelect,
  onNavigate,
  onSignOut,
  profileName,
  isAdmin,
  style,
  className,
}: {
  label: string;
  onSelect: () => void;
  onNavigate: (item: string) => void;
  onSignOut?: () => void;
  profileName?: string;
  isAdmin?: boolean;
  style?: React.CSSProperties;
  className?: string;
}) {
  const items = (sidebarFlyouts[label] ?? []).filter((item) =>
    (!item.allowedUserIds || item.allowedUserIds.includes(auth.currentUser?.uid ?? ""))
    && (!item.adminOnly || isAdmin));
  const displayName = profileName?.trim() || auth.currentUser?.displayName?.trim() || auth.currentUser?.email?.split("@")[0] || "Fleet User";
  const [activeTheme, setActiveTheme] = useState<ThemeId>(getStoredTheme);
  return (
    <div className={`sidebar-flyout ${label === "Account" ? "profile-sidebar-flyout" : ""} ${className ?? ""}`} style={style} data-dropdown-surface="true" role="menu" aria-label={`${label} menu`}>
      {label === "Account" ? <>
        <div className="profile-sheet-heading">
          <span className="profile-sheet-avatar"><UserCircle size={22} /></span>
          <span><strong>{displayName}</strong><small>{isAdmin ? "Fleet Administrator" : "Fleet Manager"}</small></span>
        </div>
        <div className="profile-sheet-divider" />
        <div className="theme-picker">
          <div className="theme-picker-heading"><strong>Themes</strong><span>{THEMES.find((theme) => theme.id === activeTheme)?.description}</span></div>
          <div className="theme-picker-grid" role="radiogroup" aria-label="Theme">
            {THEMES.map((theme) => <button key={theme.id} type="button" role="radio" aria-checked={activeTheme === theme.id} title={theme.description} className={activeTheme === theme.id ? "theme-option-active" : ""} onClick={() => { applyTheme(theme.id); setActiveTheme(theme.id); }}>
              <span className="theme-swatch" style={{ background: theme.soft }}><i style={{ background: theme.accent }} /></span>
              <span>{theme.label}</span>
            </button>)}
          </div>
        </div>
        <div className="profile-sheet-divider" />
        <button role="menuitem" onClick={() => { onSelect(); onSignOut?.(); }}><LogOut size={15} /> Sign Out</button>
      </> : <>
        <div className="sidebar-flyout-heading">
          <strong>{label}</strong>
          <span>Quick access</span>
        </div>
        <div className="sidebar-flyout-grid">
          {items.map(({ label: itemLabel, icon: Icon }) => (
            <button key={itemLabel} role="menuitem" onClick={() => { onSelect(); onNavigate(itemLabel); if (itemLabel === "Sign Out") onSignOut?.(); }}>
              <Icon size={14} strokeWidth={1.7} />
              <span>{itemLabel}</span>
            </button>
          ))}
        </div>
      </>}
    </div>
  );
}

function Sidebar({
  collapsed,
  mobileOpen,
  activeNav,
  setActiveNav,
  openDropdown,
  setOpenDropdown,
  onItemSelect,
  onNavigate,
  onSignOut,
  profileName,
  isAdmin,
  menuAccess,
  jobsCount,
}: {
  collapsed: boolean;
  mobileOpen: boolean;
  activeNav: string;
  setActiveNav: (item: string) => void;
  openDropdown: string | null;
  setOpenDropdown: (dropdown: string | null) => void;
  onItemSelect: () => void;
  onNavigate: (item: string) => void;
  onSignOut: () => void;
  profileName?: string;
  isAdmin: boolean;
  menuAccess: UserProfile["menuAccess"];
  jobsCount: number | null;
}) {
  const sidebarRef = useRef<HTMLElement>(null);
  const openFlyout = openDropdown?.startsWith("sidebar:") ? openDropdown.slice(8) : null;
  const [hoverFlyoutTop, setHoverFlyoutTop] = useState(0);
  const renderFlyout = (label: string, className?: string, style?: React.CSSProperties) => sidebarFlyouts[label] && (
    <SidebarFlyout
      label={label}
      className={className}
      style={style}
      onSelect={() => {
        setOpenDropdown(null);
        onItemSelect();
      }}
      onNavigate={onNavigate}
      onSignOut={onSignOut}
      profileName={profileName}
      isAdmin={isAdmin}
    />
  );
  const handleItemEnter = (event: React.MouseEvent<HTMLDivElement>, label: string, expandable?: boolean) => {
    if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
    if (!expandable) {
      setOpenDropdown(null);
      return;
    }
    const sidebarBounds = sidebarRef.current?.getBoundingClientRect();
    if (sidebarBounds) {
      const itemTop = event.currentTarget.getBoundingClientRect().top - sidebarBounds.top;
      const flyoutHeight = label === "Account" ? 126 : (sidebarFlyouts[label]?.length ?? 0) * 34 + 18;
      const maxTop = sidebarBounds.height - flyoutHeight - 8;
      setHoverFlyoutTop(Math.max(8, Math.min(itemTop, maxTop)));
    }
    setOpenDropdown(`sidebar:${label}`);
  };
  return (
    <aside
      ref={sidebarRef}
      className={`sidebar ${collapsed ? "sidebar-collapsed" : ""} ${mobileOpen ? "sidebar-open" : ""}`}
      onMouseLeave={() => setOpenDropdown(null)}
    >
      <div className="sidebar-items">
        {navItems.filter((item) => !item.sidebarHidden && isNavItemVisible(item, isAdmin, menuAccess)).map(({ label, icon: Icon, expandable }) => (
          <div
            className={`sidebar-item-wrap${label === "Account" ? " sidebar-account-item" : ""}`}
            key={label}
            onMouseEnter={(event) => handleItemEnter(event, label, expandable)}
          >
            <button
              title={collapsed ? label : undefined}
              className={`sidebar-item ${activeNav === label ? "active" : ""} ${openFlyout === label ? "menu-open" : ""}`}
              onClick={() => {
                setActiveNav(label);
                if (expandable) setOpenDropdown(openFlyout === label ? null : `sidebar:${label}`);
                else setOpenDropdown(null);
                if (label !== "Account") onNavigate(label);
                if (!expandable) onItemSelect();
              }}
              aria-expanded={expandable ? openFlyout === label : undefined}
              aria-haspopup={expandable ? "menu" : undefined}
              data-dropdown-trigger={expandable ? "true" : undefined}
            >
              <Icon size={18} strokeWidth={activeNav === label ? 2.3 : 1.8} />
              <span className="sidebar-label">{label}</span>
              {expandable && <ChevronDown className="sidebar-chevron" size={15} />}
            </button>
            {collapsed && !expandable && <span className="sidebar-hover-label">{label}</span>}
            {mobileOpen && openFlyout === label && renderFlyout(label, "sidebar-flyout-inline")}
          </div>
        ))}
      </div>
      <div className="sidebar-version" aria-label="Application version">
        <span>VERSION</span>
        <strong>v1.0.0</strong>
      </div>
      {!mobileOpen && openFlyout && renderFlyout(openFlyout, undefined, { top: hoverFlyoutTop })}
    </aside>
  );
}

function RealtimeStats({ data, jobs, jobsByVehicle, jobsLoaded, activeStatusFilter, onStatusSelect }: { data: FleetXLiveData | null; jobs: TripJobRecord[]; jobsByVehicle: Map<string, TripJobRecord>; jobsLoaded: boolean; activeStatusFilter: VehicleStatus | null; onStatusSelect: (status: VehicleStatus | null, label: string) => void }) {
  const [expanded, setExpanded] = useState(true);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearHoverTimer = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };
  const scheduleExpansion = () => {
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => setExpanded(true), 320);
  };
  const scheduleCollapse = () => {
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => setExpanded(false), 180);
  };
  useEffect(() => clearHoverTimer, []);
  const vehicles = data?.totalVehicles ?? 0;
  const running = data?.runningVehicles ?? 0;
  const parked = data?.parkedVehicles ?? 0;
  const discharged = data?.batteryDischargedVehicles ?? 0;
  const onJob = data?.vehicles.filter((vehicle) => jobsByVehicle.has(normalizeVehicleNumber(vehicle.vehicleNumber))).length ?? 0;
  const late = data?.vehicles.filter((vehicle) => liveVehicleStatus(vehicle.status) === "late").length ?? 0;
  const notOnJob = Math.max(0, vehicles - onJob);
  const onJobValue = jobsLoaded ? String(onJob) : "—";
  const notOnJobValue = jobsLoaded ? String(notOnJob) : "—";
  const jobPhaseCount = (phase: string) => (jobsLoaded ? String(Array.from(jobsByVehicle.values()).filter((job) => job.phase === phase).length) : "—");
  const scheduledValue = jobsLoaded ? String(jobs.filter((job) => job.status === "queued").length) : "—";
  const compactStats = [
    { value: String(vehicles), label: "Vehicles", filterKey: null },
    { value: String(running), label: "Running", tone: "green", filterKey: "running" as VehicleStatus },
    { value: notOnJobValue, label: "Not On Job", filterKey: "not-on-job" as VehicleStatus },
    { value: onJobValue, label: "On Job", filterKey: "on-job" as VehicleStatus },
    { value: String(late), label: "Late", filterKey: "late" as VehicleStatus },
  ];
  const idle = Math.max(0, parked - discharged);
  const detailColumns = [
    [
      { value: String(vehicles), label: "Vehicles", filterKey: null },
      { value: String(idle), label: "Idle", tone: "yellow", filterKey: "not-on-job" as VehicleStatus },
      { value: String(Math.round(idle * 0.2)), label: "2<Parked<4 Hr", filterKey: "not-on-job" as VehicleStatus },
      { value: String(Math.round(idle * 0.35)), label: "Parked>5 Hr", filterKey: "not-on-job" as VehicleStatus },
      { value: "0", label: "Not Online", tone: "red", filterKey: "not-on-job" as VehicleStatus },
    ],
    [
      { value: String(running), label: "Running", tone: "green", filterKey: "running" as VehicleStatus },
      { value: String(parked), label: "Parked", filterKey: "not-on-job" as VehicleStatus },
      { value: String(Math.round(idle * 0.45)), label: "4<Parked<5 Hr", filterKey: "not-on-job" as VehicleStatus },
      { value: String(discharged), label: "Discharged", tone: "red", filterKey: "not-on-job" as VehicleStatus },
    ],
    [
      { value: notOnJobValue, label: "Not On Job", filterKey: "not-on-job" as VehicleStatus },
      { value: jobPhaseCount("to_loading"), label: "Waiting To Load" },
      { value: jobPhaseCount("in_transit"), label: "Loaded" },
      { value: jobPhaseCount("unloading"), label: "Unloading" },
      { value: scheduledValue, label: "Scheduled" },
    ],
    [
      { value: onJobValue, label: "On Job", filterKey: "on-job" as VehicleStatus },
      { value: jobPhaseCount("loading"), label: "Loading" },
      { value: "—", label: "Waiting To Unload" },
      { value: "—", label: "Waiting In Garage" },
      { value: "—", label: "In Garage" },
      { value: "—", label: "Empty" },
      { value: jobPhaseCount("completed"), label: "Unloading Completed" },
    ],
    [
      { value: String(late), label: "Late", filterKey: "late" as VehicleStatus },
      { value: "—", label: "On Time" },
      { value: "—", label: "Early" },
    ],
  ];
  return (
    <section
      className={`realtime-stats ${expanded ? "expanded" : ""}`}
      aria-label="Fleet statistics"
      onMouseEnter={scheduleExpansion}
      onMouseLeave={scheduleCollapse}
    >
      {expanded ? (
        <div className="expanded-stats-grid">
          {detailColumns.map((column, index) => (
            <div className="expanded-stats-column" key={index}>
              {column.map((stat) => (
                <button className="expanded-stat" type="button" key={stat.label} onClick={() => onStatusSelect(stat.filterKey, stat.label)}>
                  <strong className={stat.tone}>{stat.value}</strong>
                  <span>{stat.label}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div className="stats-list">
          {compactStats.map((stat) => (
            <button className="stat" type="button" key={stat.label} onClick={() => onStatusSelect(stat.filterKey, stat.label)}>
              <strong className={stat.tone}>{stat.value}</strong>
              <span>{stat.label}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function FilterPanel({
  filters,
  setFilters,
  onClose,
  data,
  jobsByVehicle,
  jobsLoaded,
}: {
  filters: Record<string, boolean>;
  setFilters: (next: Record<string, boolean>) => void;
  onClose: () => void;
  data: FleetXLiveData | null;
  jobsByVehicle: Map<string, TripJobRecord>;
  jobsLoaded: boolean;
}) {
  const liveVehicles = data?.vehicles ?? [];
  const onJobCount = liveVehicles.filter((vehicle) => jobsByVehicle.has(normalizeVehicleNumber(vehicle.vehicleNumber))).length;
  const jobCountsLabel = jobsLoaded ? "vehicles" : "checking jobs";
  const options = [
    ["running", "Running", `${data?.runningVehicles ?? 0} vehicles`],
    ["on-job", "On Job", `${jobsLoaded ? onJobCount : "—"} ${jobCountsLabel}`],
    ["not-on-job", "Not On Job", `${jobsLoaded ? Math.max(0, (data?.totalVehicles ?? 0) - onJobCount) : "—"} ${jobCountsLabel}`],
    ["late", "Late", `${liveVehicles.filter((vehicle) => liveVehicleStatus(vehicle.status) === "late").length} vehicles`],
    ["insurance", "Insurance", "Unavailable"],
  ];
  return (
    <div className="filter-panel" data-dropdown-surface="true">
      <div className="filter-panel-header">
        <div><strong>Filter vehicles</strong><span>Choose vehicle status</span></div>
        <button className="icon-button" onClick={onClose} title="Close filters"><X size={16} /></button>
      </div>
      <div className="filter-options">
        {options.map(([value, label, count]) => (
          <label className="filter-option" key={value}>
            <input
              type="checkbox"
              checked={Boolean(filters[value])}
              onChange={(event) => setFilters({ ...filters, [value]: event.target.checked })}
            />
            <span className="custom-checkbox">{filters[value] && <Check size={12} />}</span>
            <span className="filter-option-label">{label}</span>
            <small>{count}</small>
          </label>
        ))}
      </div>
      <button className="filter-clear" onClick={() => setFilters({})}>Clear all filters</button>
    </div>
  );
}

function VehicleSearch({
  search,
  setSearch,
  tab,
  setTab,
  locationSearch,
  setLocationSearch,
  selectedPlace,
  onSelectPlace,
  locationRadius,
  setLocationRadius,
  onApplyLocation,
}: {
  search: string;
  setSearch: (value: string) => void;
  tab: Tab;
  setTab: (tab: Tab) => void;
  locationSearch: string;
  setLocationSearch: (value: string) => void;
  selectedPlace: PlaceSelection | null;
  onSelectPlace: (place: PlaceSelection) => void;
  locationRadius: string;
  setLocationRadius: (value: string) => void;
  onApplyLocation: () => void;
}) {
  const locationInputRef = useRef<HTMLInputElement>(null);
  const onSelectPlaceRef = useRef(onSelectPlace);
  onSelectPlaceRef.current = onSelectPlace;

  useEffect(() => {
    if (tab !== "location" || !locationInputRef.current) return;
    if (!googleMapsOptionsConfigured) {
      setOptions({ key: GOOGLE_MAPS_API_KEY, v: "weekly" });
      googleMapsOptionsConfigured = true;
    }
    let active = true;
    let listener: google.maps.MapsEventListener | null = null;
    let autocomplete: google.maps.places.Autocomplete | null = null;
    void importLibrary("places").then((placesLibrary) => {
      if (!active || !locationInputRef.current) return;
      autocomplete = new placesLibrary.Autocomplete(locationInputRef.current, { fields: ["formatted_address", "geometry", "name"] });
      listener = autocomplete.addListener("place_changed", () => {
        const place = autocomplete?.getPlace();
        const position = place?.geometry?.location;
        const label = place?.formatted_address || place?.name;
        if (!position || !label) return;
        const selection = { label, lat: position.lat(), lng: position.lng() };
        setLocationSearch(label);
        onSelectPlaceRef.current(selection);
      });
    });
    return () => {
      active = false;
      listener?.remove();
    };
  }, [tab]);

  const clearSelectedLocation = () => setLocationSearch("");

  return (
    <div className={`vehicle-search${tab === "location" ? " location-search" : ""}`}>
      <div className="search-row">
        {tab === "location" ? (
          <div className="location-search-control">
            <div className="search-field">
              <MapPin size={16} />
              <input
                ref={locationInputRef}
                value={locationSearch}
                onChange={(event) => setLocationSearch(event.target.value)}
                onFocus={(event) => { if (selectedPlace) event.currentTarget.select(); }}
                placeholder="Search for locations"
                aria-label="Search Google Maps places"
              />
              {selectedPlace ? (
                <button type="button" onClick={clearSelectedLocation} title="Clear selected location" aria-label="Clear selected location"><X size={14} /></button>
              ) : (
                <button type="button" className="location-search-chevron" onClick={() => locationInputRef.current?.focus()} aria-label="Search Google Maps places"><ChevronDown size={15} /></button>
              )}
            </div>
          </div>
        ) : (
          <label className="search-field">
            <Search size={16} />
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search vehicles / groups" />
            {search && <button type="button" onClick={() => setSearch("")} title="Clear search"><X size={14} /></button>}
          </label>
        )}
        <div className="vehicle-tabs" role="tablist" aria-label="Vehicle views">
          <button className={tab === "vehicles" ? "active" : ""} onClick={() => setTab("vehicles")} role="tab" aria-selected={tab === "vehicles"}>Vehicles</button>
          <button className={tab === "location" ? "active" : ""} onClick={() => setTab("location")} role="tab" aria-selected={tab === "location"}>Location</button>
        </div>
      </div>
      {tab === "location" && <div className="location-radius-row">
        <label><span>KM Radius for</span><span>Search Location/Nearby (KM)</span></label>
        <input aria-label="KM radius" type="number" min="1" max="10000" value={locationRadius} onChange={(event) => setLocationRadius(event.target.value)} />
        <button type="button" onClick={onApplyLocation} disabled={!selectedPlace}>Apply</button>
      </div>}
    </div>
  );
}

function StatusBadge({ status }: { status: VehicleStatus }) {
  const label = status === "running" ? "Running" : status === "on-job" ? "On Job" : status === "late" ? "Late" : "Not On Job";
  return <span className={`status-badge ${status}`}><span />{label}</span>;
}

function VehicleCard({ vehicle, selected, onSelect, onHover, associatedJob, jobsLoaded, onOpenJob, onOpenFuelGraph, onOpenHistory, onOpenOverview }: { vehicle: Vehicle; selected: boolean; onSelect: () => void; onHover: () => void; associatedJob?: TripJobRecord; jobsLoaded: boolean; onOpenJob: (jobId: string) => void; onOpenFuelGraph: (vehicle: Vehicle) => void; onOpenHistory: (vehicle: Vehicle) => void; onOpenOverview: (vehicle: Vehicle) => void }) {
  const locationLabels = useLocationLabels([vehicle.location]);

  return (
    <article className={`vehicle-card ${selected ? "selected" : ""}`} style={{ "--vehicle-accent": vehicleStatusColors[vehicle.status] } as CSSProperties} tabIndex={0} onClick={onSelect} onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onSelect(); } }} onMouseEnter={onHover} onFocus={onHover}>
      <div className="vehicle-card-content">
        <div className="vehicle-card-header">
          <div className="vehicle-name"><strong>{vehicle.id}</strong><span>{vehicle.plate}</span></div>
          <div className="vehicle-card-badges">
            {vehicle.insurance && <span className="insurance-badge">Insurance</span>}
          </div>
        </div>
        <div className="vehicle-subline"><span>Group: {vehicle.group}</span><span className="subline-divider">|</span><span>Driver: {vehicle.driver}</span></div>
        <div className="vehicle-fuel-row">
          <span className="data-label"><Fuel size={16} />Fuel:</span>
          <strong>{formatNumericPrecision(vehicle.fuel)}, {vehicle.fuelPercent}%</strong>
          <span className="fuel-track"><span style={{ width: `${vehicle.fuelPercent}%` }} /></span>
          <button type="button" className="fuel-graph-link" title={`View fuel graph for ${vehicle.plate}`} aria-label={`View fuel graph for ${vehicle.plate}`} onClick={(event) => { event.stopPropagation(); onOpenFuelGraph(vehicle); }}><ExternalLink size={16} /></button>
        </div>
        <div className="vehicle-metrics">
          <span>Speed: {formatSpeed(vehicle.speed)}</span><i />
          <span>Odometer: <strong>{formatNumericPrecision(vehicle.odometer)}</strong></span>
        </div>
        <div className="vehicle-location"><strong>{displayLocation(vehicle.location, locationLabels)}</strong></div>
        <div className="vehicle-job-status" style={{ color: vehicleStatusColors[associatedJob ? "on-job" : "not-on-job"] }}>
          <strong>{associatedJob ? "On Job" : jobsLoaded ? "Not On Job" : "Checking job…"}</strong>
          {associatedJob && <button type="button" className="vehicle-job-link" onClick={(event) => { event.stopPropagation(); onOpenJob(associatedJob.id); }}>View Job {associatedJob.tripId}</button>}
        </div>
        <div className="vehicle-since">Since: {vehicle.since}</div>
        <div className="vehicle-comment">
          <div className="vehicle-comment-header"><strong>Comment:</strong></div>
          <div className="vehicle-comment-author">No live comment available</div>
        </div>
        <div className="vehicle-card-footer">
          <button type="button" onClick={(event) => { event.stopPropagation(); onOpenHistory(vehicle); }}>History</button><button type="button" onClick={(event) => { event.stopPropagation(); onOpenOverview(vehicle); }}>Overview</button><button type="button" onClick={(event) => { event.stopPropagation(); onSelect(); }}>Details</button><button>Add Tag</button>
          <button>Historical Location</button><button>View Comments</button>
        </div>
      </div>
    </article>
  );
}

function VehicleList({ vehicles: visibleVehicles, selectedId, onSelect, onHover, tab, locationSearch, jobsByVehicle, jobsLoaded, onOpenJob, onOpenFuelGraph, onOpenHistory, onOpenOverview }: { vehicles: Vehicle[]; selectedId: string; onSelect: (id: string) => void; onHover: (vehicle: Vehicle) => void; tab: Tab; locationSearch: string; jobsByVehicle: Map<string, TripJobRecord>; jobsLoaded: boolean; onOpenJob: (jobId: string) => void; onOpenFuelGraph: (vehicle: Vehicle) => void; onOpenHistory: (vehicle: Vehicle) => void; onOpenOverview: (vehicle: Vehicle) => void }) {
  const hasLocationSearch = Boolean(locationSearch.trim());
  return (
    <div className="vehicle-list">
      {(tab === "vehicles" || hasLocationSearch) && visibleVehicles.map((vehicle) => (
        <VehicleCard key={vehicle.id} vehicle={vehicle} selected={vehicle.id === selectedId} onSelect={() => onSelect(vehicle.id)} onHover={() => onHover(vehicle)} associatedJob={jobsByVehicle.get(normalizeVehicleNumber(vehicle.plate))} jobsLoaded={jobsLoaded} onOpenJob={onOpenJob} onOpenFuelGraph={onOpenFuelGraph} onOpenHistory={onOpenHistory} onOpenOverview={onOpenOverview} />
      ))}
      {(tab === "vehicles" || hasLocationSearch) && !visibleVehicles.length && <div className="empty-list"><Search size={22} /><strong>{tab === "location" ? "No nearby vehicles found" : "No vehicles found"}</strong><span>{tab === "location" ? "Try a different location or radius." : "Try a different registration, driver, or group."}</span></div>}
    </div>
  );
}

function VehicleOverviewPanel({ vehicle, onBack, onOpenHistory }: { vehicle: Vehicle; onBack: () => void; onOpenHistory: (vehicle: Vehicle) => void }) {
  const locationLabels = useLocationLabels([vehicle.location]);
  const rows: [string, ReactNode][] = [
    ["Status", <StatusBadge status={vehicle.status} />],
    ["Current Location", displayLocation(vehicle.location, locationLabels)],
    ["Driver", vehicle.driver],
    ["Group", vehicle.group],
    ["Speed", formatSpeed(vehicle.speed)],
    ["Fuel", `${formatNumericPrecision(vehicle.fuel)}, ${vehicle.fuelPercent}%`],
    ["Odometer", formatNumericPrecision(vehicle.odometer)],
    ["Distance", vehicle.distance],
    ["Time", vehicle.duration],
    ["Since", vehicle.since],
  ];
  return (
    <div className="vo-panel">
      <header className="vo-header">
        <button type="button" className="vo-back" onClick={onBack}>Back to vehicles</button>
        <h2>Latest - {vehicle.id} <span>({vehicle.plate})</span></h2>
      </header>
      <div className="vo-actions">
        <button type="button" onClick={() => onOpenHistory(vehicle)}>History</button>
      </div>
      <dl className="vo-rows">
        {rows.map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
        ))}
      </dl>
    </div>
  );
}

function tripDurationMinutes(trip: FleetXTripHistoryRecord) {
  const start = new Date(trip.startTime).getTime();
  const end = new Date(trip.endTime).getTime();
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.round((end - start) / 60_000)) : 0;
}

function formatTripTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatTripDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString([], { day: "2-digit", month: "2-digit", year: "2-digit" });
}

const PLAYBACK_KMH_BY_SPEED: Record<number, number> = { 10: 100, 20: 200, 50: 500, 100: 1000, 200: 2000 };
const ROUTE_ARROW_SPACING_PX = 0.9 * (96 / 2.54);
const ROUTE_PLAYBACK_COLOR = "#2563eb";
const ROUTE_REMAINING_COLOR = "#8a969e";
const PLAYBACK_ZOOM = 17;

type IdleStop = { index: number; endIndex: number; status: HistoryRouteStatus; startTime: string; endTime: string };

function idleStopIcon(status: HistoryRouteStatus, stopNumber: number) {
  const label = String(stopNumber);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 26 26"><circle cx="13" cy="13" r="11" fill="${historyRouteColors[status]}" stroke="#ffffff" stroke-width="2"/><text x="13" y="17.5" text-anchor="middle" font-family="Arial, sans-serif" font-size="13" font-weight="700" fill="#ffffff">${label}</text></svg>`;
  return { url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`, anchor: new google.maps.Point(13, 13) };
}

function idleStopInfoContent(stop: IdleStop, location: string) {
  const label = stop.status === "parked" ? "Parked" : "Idle";
  const minutes = Math.max(0, Math.round((new Date(stop.endTime).getTime() - new Date(stop.startTime).getTime()) / 60_000));
  return `<div class="fleet-map-info-window"><div class="fleet-map-info-status"><i style="background:${historyRouteColors[stop.status]}"></i>${label}<span>${escapeHtml(formatTripTime(stop.startTime))} to ${escapeHtml(formatTripTime(stop.endTime))}</span></div><div class="fleet-map-info-grid"><span>Duration</span><strong>${minutes} min</strong></div><div class="fleet-map-info-location"><span>Location</span><strong>${escapeHtml(location)}</strong></div></div>`;
}

function interpolateRoutePosition(points: FleetXRoutePoint[], position: number) {
  const index = Math.floor(position);
  const from = points[index];
  const to = points[Math.min(index + 1, points.length - 1)];
  const t = position - index;
  return { lat: from.latitude + (to.latitude - from.latitude) * t, lng: from.longitude + (to.longitude - from.longitude) * t };
}

function routeDistanceAtIndex(cumulative: number[], position: number) {
  const index = Math.floor(position);
  const from = cumulative[index];
  const to = cumulative[Math.min(index + 1, cumulative.length - 1)];
  return from + (to - from) * (position - index);
}

function routeIndexAtDistance(cumulative: number[], distance: number) {
  let low = 0;
  let high = cumulative.length - 1;
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (cumulative[mid] <= distance) low = mid;
    else high = mid;
  }
  return low + (distance - cumulative[low]) / (cumulative[high] - cumulative[low]);
}

function routePathUpTo(points: FleetXRoutePoint[], position: number) {
  const index = Math.floor(position);
  const path = points.slice(0, index + 1).map((point) => ({ lat: point.latitude, lng: point.longitude }));
  path.push(interpolateRoutePosition(points, position));
  return path;
}

const markerGlideFrames = new WeakMap<google.maps.Marker, number>();

function glideMarker(marker: google.maps.Marker, target: google.maps.LatLngLiteral, durationMs = 1000) {
  const from = marker.getPosition();
  const pending = markerGlideFrames.get(marker);
  if (pending !== undefined) cancelAnimationFrame(pending);
  if (!from || (from.lat() === target.lat && from.lng() === target.lng)) {
    marker.setPosition(target);
    return;
  }
  const startLat = from.lat();
  const startLng = from.lng();
  const start = performance.now();
  const step = (now: number) => {
    const t = Math.min(1, Math.max(0, (now - start) / durationMs));
    marker.setPosition({ lat: startLat + (target.lat - startLat) * t, lng: startLng + (target.lng - startLng) * t });
    if (t < 1) markerGlideFrames.set(marker, requestAnimationFrame(step));
    else markerGlideFrames.delete(marker);
  };
  markerGlideFrames.set(marker, requestAnimationFrame(step));
}

export type HistoryRouteStatus = "running" | "idle" | "parked";

export function historyRouteStatus(point: FleetXRoutePoint): HistoryRouteStatus {
  const status = point.status?.toLowerCase() ?? "";
  if (status.includes("park") || status.includes("stop")) return "parked";
  if (status.includes("idle") || (status.includes("ignition") && status.includes("on"))) return "idle";
  if (status.includes("running") || status.includes("moving")) return "running";
  return point.speed <= 1 ? "parked" : "running";
}

const historyRouteColors: Record<HistoryRouteStatus, string> = {
  running: "#218b2b",
  idle: "#d3a51d",
  parked: "#c82328",
};

function buildHistoryRouteSegments(points: FleetXRoutePoint[]) {
  const segments: { status: HistoryRouteStatus; path: google.maps.LatLngLiteral[] }[] = [];
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const point = points[index];
    const status = historyRouteStatus(point);
    const lastSegment = segments[segments.length - 1];
    if (lastSegment?.status === status) lastSegment.path.push({ lat: point.latitude, lng: point.longitude });
    else segments.push({ status, path: [{ lat: previous.latitude, lng: previous.longitude }, { lat: point.latitude, lng: point.longitude }] });
  }
  return segments;
}

type GeoPoint = { latitude: number; longitude: number };

function routeBearing(from: GeoPoint, to: GeoPoint) {
  const fromLat = (from.latitude * Math.PI) / 180;
  const toLat = (to.latitude * Math.PI) / 180;
  const deltaLng = ((to.longitude - from.longitude) * Math.PI) / 180;
  const y = Math.sin(deltaLng) * Math.cos(toLat);
  const x = Math.cos(fromLat) * Math.sin(toLat) - Math.sin(fromLat) * Math.cos(toLat) * Math.cos(deltaLng);
  return (Math.atan2(y, x) * 180) / Math.PI;
}

type VehicleFix = GeoPoint & { heading: number };

const VEHICLE_HEADING_MIN_MOVE_METERS = 8;

function metersBetween(from: GeoPoint, to: GeoPoint) {
  const dLat = (to.latitude - from.latitude) * 111_320;
  const dLng = (to.longitude - from.longitude) * 111_320 * Math.cos((from.latitude * Math.PI) / 180);
  return Math.hypot(dLat, dLng);
}

function updateVehicleFix(previous: VehicleFix | undefined, position: google.maps.LatLngLiteral): VehicleFix {
  const next = { latitude: position.lat, longitude: position.lng };
  if (!previous) return { ...next, heading: 90 };
  if (metersBetween(previous, next) < VEHICLE_HEADING_MIN_MOVE_METERS) return previous;
  return { ...next, heading: routeBearing(previous, next) };
}

function historyDateRange(preset: string, now = new Date()): DateRange {
  const end = new Date(now);
  const start = new Date(now);
  if (preset === "Today") start.setHours(0, 0, 0, 0);
  else if (preset === "Last 8 hours") start.setTime(end.getTime() - 8 * 60 * 60 * 1000);
  else if (preset === "Last 12 hours") start.setTime(end.getTime() - 12 * 60 * 60 * 1000);
  else if (preset === "Last 24 hours") start.setTime(end.getTime() - 24 * 60 * 60 * 1000);
  else if (preset === "Yesterday") { start.setDate(start.getDate() - 1); start.setHours(0, 0, 0, 0); end.setDate(end.getDate() - 1); end.setHours(23, 59, 59, 999); }
  else if (preset === "Last 7 days" || preset === "Last 15 days" || preset === "Last 30 days") { start.setDate(start.getDate() - (preset === "Last 7 days" ? 6 : preset === "Last 15 days" ? 14 : 29)); start.setHours(0, 0, 0, 0); }
  else if (preset === "This week" || preset === "Last week") {
    const mondayOffset = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - mondayOffset - (preset === "Last week" ? 7 : 0));
    start.setHours(0, 0, 0, 0);
    if (preset === "Last week") { end.setTime(start.getTime()); end.setDate(end.getDate() + 6); end.setHours(23, 59, 59, 999); }
  } else if (preset === "This month") start.setDate(1), start.setHours(0, 0, 0, 0);
  else if (preset === "All dates") { start.setDate(start.getDate() - 29); start.setHours(0, 0, 0, 0); }
  return { start, end };
}

export type HistoryTimelineEvent = { tripId: string; kind: HistoryRouteStatus; startIndex: number; startTime: string; endTime: string; durationMinutes: number; distanceKm: number; pointCount: number };

export function getHistoryTimeline(trips: FleetXTripHistoryRecord[]): HistoryTimelineEvent[] {
  const events: HistoryTimelineEvent[] = [];
  trips.forEach((trip) => {
    const points = trip.routePoints;
    if (points.length < 2) {
      events.push({ tripId: trip.tripId, kind: points[0] ? historyRouteStatus(points[0]) : "running", startIndex: 0, startTime: trip.startTime, endTime: trip.endTime, durationMinutes: tripDurationMinutes(trip), distanceKm: trip.distanceKm, pointCount: points.length });
      return;
    }
    let event: HistoryTimelineEvent | null = null;
    for (let index = 1; index < points.length; index += 1) {
      const previous = points[index - 1];
      const point = points[index];
      const kind = historyRouteStatus(point);
      const duration = Math.max(0, (Date.parse(point.timeStamp) - Date.parse(previous.timeStamp)) / 60_000);
      const latitudeDelta = (point.latitude - previous.latitude) * Math.PI / 180;
      const longitudeDelta = (point.longitude - previous.longitude) * Math.PI / 180;
      const haversine = Math.sin(latitudeDelta / 2) ** 2 + Math.cos(previous.latitude * Math.PI / 180) * Math.cos(point.latitude * Math.PI / 180) * Math.sin(longitudeDelta / 2) ** 2;
      const distanceKm = 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
      if (!event || event.kind !== kind) {
        if (event) events.push(event);
        event = { tripId: trip.tripId, kind, startIndex: index - 1, startTime: previous.timeStamp, endTime: point.timeStamp, durationMinutes: duration, distanceKm: kind === "running" ? distanceKm : 0, pointCount: 2 };
      } else {
        event.endTime = point.timeStamp;
        event.durationMinutes += duration;
        event.distanceKm += kind === "running" ? distanceKm : 0;
        event.pointCount += 1;
      }
    }
    if (event) events.push(event);
  });
  return events.sort((first, second) => Date.parse(first.startTime) - Date.parse(second.startTime));
}

type HistoryReportTab = "history" | "timeline" | "stoppages";

function formatDuration(minutes: number) {
  return minutes < 60 ? `${Math.round(minutes)}m` : `${Math.floor(minutes / 60)}h ${Math.round(minutes % 60)}m`;
}

function downloadTripReport(plate: string, trips: FleetXTripHistoryRecord[]) {
  const quote = (value: string | number) => `"${String(value).replace(/"/g, '""')}"`;
  const rows = [["Vehicle", "Trip", "Start", "End", "Distance km", "GPS points"], ...trips.map((trip) => [plate, trip.tripId, trip.startTime, trip.endTime, trip.distanceKm, trip.routePoints.length])];
  const csv = rows.map((row) => row.map(quote).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${plate}-trip-report.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

function historyDailyTotals(trips: FleetXTripHistoryRecord[]) {
  const days = new Map<string, { label: string; km: number; hours: number }>();
  trips.forEach((trip) => {
    const date = new Date(trip.startTime);
    if (Number.isNaN(date.getTime())) return;
    const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    const day = days.get(key) ?? { label: date.toLocaleDateString([], { day: "2-digit", month: "short" }), km: 0, hours: 0 };
    day.km += trip.distanceKm;
    day.hours += tripDurationMinutes(trip) / 60;
    days.set(key, day);
  });
  return [...days.values()];
}

function historyPointLocation(point: FleetXRoutePoint | undefined) {
  return point ? `${point.latitude},${point.longitude}` : "";
}

function HistoryBarChart({ title, unit, values }: { title: string; unit: string; values: { label: string; value: number }[] }) {
  const max = Math.max(0, ...values.map((item) => item.value));
  return <section className="vh-chart">
    <header><h3>{title}</h3><span>{unit}</span></header>
    {values.length === 0 ? <p className="vh-chart-empty">No data for this period</p> : <div className="vh-chart-plot">
      {values.map((item, index) => <div className="vh-chart-column" key={`${item.label}-${index}`} title={`${item.label}: ${item.value.toFixed(1)} ${unit}`}>
        <span className="vh-chart-value">{item.value.toFixed(1)}</span>
        <i style={{ height: `${max > 0 ? Math.max(3, (item.value / max) * 100) : 0}%` }} />
        <small>{item.label}</small>
      </div>)}
    </div>}
  </section>;
}

function VehicleHistoryReport({ vehicle, vehicles, historyData, historyLoading, historyError, onLoadHistory, onSelectVehicle, onOpenPlayback, onClose }: { vehicle: Vehicle; vehicles: Vehicle[]; historyData: FleetXTripHistory | null; historyLoading: boolean; historyError: string; onLoadHistory: (vehicle: Vehicle, from: Date, to: Date) => void; onSelectVehicle: (vehicle: Vehicle) => void; onOpenPlayback: (tripId: string, startIndex: number) => void; onClose: () => void }) {
  const [tab, setTab] = useState<HistoryReportTab>("history");
  const [activeDateFilter, setActiveDateFilter] = useState("Today");
  const [customRange, setCustomRange] = useState<DateRange | null>(null);
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const [reportsOpen, setReportsOpen] = useState(false);
  const trips = historyData?.trips ?? [];
  const timeline = getHistoryTimeline(trips);
  const stoppages = timeline.filter((event) => event.kind !== "running");
  const runnings = timeline.filter((event) => event.kind === "running");
  const totalMinutes = trips.reduce((sum, trip) => sum + tripDurationMinutes(trip), 0);
  const dailyTotals = historyDailyTotals(trips);
  const locationLabels = useLocationLabels(trips.flatMap((trip) => [historyPointLocation(trip.routePoints[0]), historyPointLocation(trip.routePoints[trip.routePoints.length - 1])]));
  const applyRange = (range: DateRange, preset: string, custom: DateRange | null = null) => {
    setActiveDateFilter(preset);
    setCustomRange(custom);
    setDatePickerOpen(false);
    onLoadHistory(vehicle, range.start, range.end);
  };
  const eventRows = tab === "stoppages" ? stoppages : timeline;
  return (
    <section className="vh-report" aria-label="Vehicle history">
      <div className="vh-toolbar">
        <label className="vh-select"><span>Vehicle</span>
          <select value={vehicle.id} onChange={(event) => { const next = vehicles.find((item) => item.id === event.target.value); if (next) onSelectVehicle(next); }}>
            {vehicles.map((item) => <option key={item.id} value={item.id}>{item.plate}</option>)}
          </select>
        </label>
        <DateRangeFilter activeFilter={activeDateFilter} customRange={customRange} isOpen={datePickerOpen} onToggle={() => setDatePickerOpen((open) => !open)} onClose={() => setDatePickerOpen(false)} onQuickRange={(preset) => { const rangePreset = preset === "All dates" ? "Last 30 days" : preset; applyRange(historyDateRange(rangePreset), rangePreset); }} onApplyCustom={(range) => applyRange(range, "Custom range", range)} />
        <div className="history-reports-wrap"><button type="button" className="history-reports-button" aria-expanded={reportsOpen} onClick={() => setReportsOpen((open) => !open)}><Download size={15} />Reports<ChevronDown size={15} /></button>{reportsOpen && <div className="history-reports-menu"><button type="button" onClick={() => { downloadTripReport(vehicle.plate, trips); setReportsOpen(false); }}>Download trip report</button></div>}</div>
        <button type="button" className="vh-close" onClick={onClose}><X size={15} />Back to realtime</button>
      </div>

      <div className="vh-grid">
        <section className="vh-card">
          <h2>Account Summary</h2>
          <div className="vh-stats">
            <div><strong>{runnings.length}</strong><span>Runnings</span></div>
            <div><strong>{(historyData?.totalKm ?? 0).toFixed(1)} km</strong><span>Total Km</span></div>
            <div><strong>{formatDuration(totalMinutes)}</strong><span>Total Duration</span></div>
            <div><strong>—</strong><span>Alarms</span></div>
          </div>
        </section>
        <section className="vh-card">
          <h2>Fuel Summary (Diesel)</h2>
          <p>Fuel data is not included in this history.</p>
        </section>
      </div>

      <div className="vh-charts">
        <HistoryBarChart title="Daily KM's" unit="km" values={dailyTotals.map((day) => ({ label: day.label, value: day.km }))} />
        <HistoryBarChart title="Daily Fleet Duration" unit="hrs" values={dailyTotals.map((day) => ({ label: day.label, value: day.hours }))} />
      </div>

      {historyError && <div className="vh-message error" role="alert">{historyError}</div>}
      {historyLoading && <div className="vh-message">Loading saved vehicle history…</div>}
      {!historyLoading && !historyError && historyData && trips.length === 0 && <div className="vh-message">No saved GPS history for this date range.</div>}

      <div className="vh-tabs" role="tablist" aria-label="History views">
        {([["history", "History"], ["timeline", "Timeline"], ["stoppages", "Stoppages"]] as const).map(([value, label]) => <button key={value} type="button" role="tab" aria-selected={tab === value} className={tab === value ? "active" : ""} onClick={() => setTab(value)}>{label}</button>)}
      </div>

      {tab === "history" ? <div className="vh-table-wrap"><table className="vh-table">
        <thead><tr><th>Vehicle</th><th>Start Time</th><th>End Time</th><th>Start Location</th><th>End Location</th><th>Distance</th><th>Duration</th><th>Mileage</th><th>Fuel</th><th /></tr></thead>
        <tbody>{trips.map((trip) => {
          const first = trip.routePoints[0];
          const last = trip.routePoints[trip.routePoints.length - 1];
          return <tr key={trip.tripId}>
            <td><strong>{vehicle.plate}</strong><small>{vehicle.driver}</small></td>
            <td>{formatTripDate(trip.startTime)}<small>{formatTripTime(trip.startTime)}</small></td>
            <td>{formatTripDate(trip.endTime)}<small>{formatTripTime(trip.endTime)}</small></td>
            <td>{first ? displayLocation(historyPointLocation(first), locationLabels) : "—"}</td>
            <td>{last ? displayLocation(historyPointLocation(last), locationLabels) : "—"}</td>
            <td>{trip.distanceKm.toFixed(1)} km</td>
            <td>{formatDuration(tripDurationMinutes(trip))}</td>
            <td>—</td>
            <td>—</td>
            <td><button type="button" onClick={() => onOpenPlayback(trip.tripId, 0)}>Playback</button></td>
          </tr>;
        })}</tbody>
      </table></div> : <div className="vh-table-wrap"><table className="vh-table">
        <thead><tr><th>Status</th><th>Start Time</th><th>End Time</th><th>Duration</th><th>Distance</th><th /></tr></thead>
        <tbody>{eventRows.length === 0 ? <tr><td colSpan={6} className="vh-empty">No {tab} in this period.</td></tr> : eventRows.map((event, index) => <tr key={`${event.tripId}-${index}`}>
          <td><span className={event.kind === "running" ? "vh-badge running" : "vh-badge stop"}>{event.kind === "running" ? "Moving" : "Stop"}</span></td>
          <td>{formatTripDate(event.startTime)}<small>{formatTripTime(event.startTime)}</small></td>
          <td>{formatTripDate(event.endTime)}<small>{formatTripTime(event.endTime)}</small></td>
          <td>{formatDuration(event.durationMinutes)}</td>
          <td>{event.distanceKm.toFixed(1)} km</td>
          <td><button type="button" onClick={() => onOpenPlayback(event.tripId, event.startIndex)}>Playback</button></td>
        </tr>)}</tbody>
      </table></div>}
    </section>
  );
}

function TripHistoryPanel({ vehicle, historyData, historyLoading, historyError, onLoadHistory, onSelectTrip, onCloseHistory, selectedTripId }: { vehicle: Vehicle; historyData: FleetXTripHistory | null; historyLoading: boolean; historyError: string; onLoadHistory: (vehicle: Vehicle, from: Date, to: Date) => void; onSelectTrip: (tripId: string, startIndex: number) => void; onCloseHistory: () => void; selectedTripId: string }) {
  const [activeTab, setActiveTab] = useState<"trips" | "tolls">("trips");
  const [activeDateFilter, setActiveDateFilter] = useState("Today");
  const [customRange, setCustomRange] = useState<DateRange | null>(null);
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const [reportsOpen, setReportsOpen] = useState(false);
  const trips = historyData?.trips ?? [];
  const timeline = getHistoryTimeline(trips);
  const stoppages = timeline.filter((event) => event.kind !== "running");
  const runnings = timeline.filter((event) => event.kind === "running");
  const stoppageMinutes = stoppages.reduce((sum, event) => sum + event.durationMinutes, 0);
  const applyRange = (range: DateRange, preset: string, custom: DateRange | null = null) => {
    setActiveDateFilter(preset);
    setCustomRange(custom);
    setDatePickerOpen(false);
    onLoadHistory(vehicle, range.start, range.end);
  };
  const downloadReport = () => {
    downloadTripReport(vehicle.plate, trips);
    setReportsOpen(false);
  };
  return (
    <aside className="history-details-panel">
      <div className="history-playback-toolbar">
        <DateRangeFilter activeFilter={activeDateFilter} customRange={customRange} isOpen={datePickerOpen} onToggle={() => setDatePickerOpen((open) => !open)} onClose={() => setDatePickerOpen(false)} onQuickRange={(preset) => { const rangePreset = preset === "All dates" ? "Last 30 days" : preset; applyRange(historyDateRange(rangePreset), rangePreset); }} onApplyCustom={(range) => applyRange(range, "Custom range", range)} />
        <div className="history-reports-wrap"><button type="button" className="history-reports-button" aria-expanded={reportsOpen} onClick={() => setReportsOpen((open) => !open)}><Download size={15} />Reports<ChevronDown size={15} /></button>{reportsOpen && <div className="history-reports-menu"><button type="button" onClick={downloadReport}>Download trip report</button></div>}</div>
        <button type="button" className="history-close-button" onClick={onCloseHistory} aria-label="Close playback"><X size={21} /></button>
      </div>
      <h2 className="history-summary-title">Summary - {vehicle.plate}</h2>
      <div className="history-summary-grid"><div><strong>{stoppages.length}</strong><span>Total Stoppages</span></div><div><strong>{formatDuration(stoppageMinutes)}</strong><span>Total Stoppages Time</span></div><div><strong>{runnings.length}</strong><span>Total Runnings</span></div><div><strong>{(historyData?.totalKm ?? 0).toFixed(1)}</strong><span>Total Kms</span></div></div>
      <div className="history-details-tabs"><button type="button" className={activeTab === "trips" ? "active" : ""} onClick={() => setActiveTab("trips")}>Trips</button><button type="button" className={activeTab === "tolls" ? "active" : ""} onClick={() => setActiveTab("tolls")}>Tolls</button></div>
      {historyError && <div className="history-details-message error" role="alert">{historyError}</div>}
      {historyLoading && <div className="history-details-message">Loading saved vehicle playback…</div>}
      {!historyLoading && !historyError && historyData && activeTab === "trips" && trips.length === 0 && <div className="history-details-message">No saved playback points for this date range. GPS collection starts after the scheduled collector is deployed.</div>}
      {activeTab === "trips" && <div className="history-trip-list">{timeline.map((event, index) => <button type="button" key={`${event.tripId}-${index}`} className={`history-trip-row ${event.kind === "running" ? "running" : "parked"}${event.tripId === selectedTripId ? " active" : ""}`} onClick={() => onSelectTrip(event.tripId, event.startIndex)}><span className="history-trip-time">{formatTripTime(event.startTime)}<small>{formatTripDate(event.startTime)}</small></span><i /><div><strong>{event.kind === "running" ? "Moving" : "Stop"}</strong><span>{formatDuration(event.durationMinutes)}{event.kind === "running" ? ` • ${event.distanceKm.toFixed(1)} km` : ""}</span><small>{event.kind !== "running" ? `${event.pointCount - 1} Stop Point${event.pointCount === 2 ? "" : "s"}` : `${formatTripTime(event.startTime)} – ${formatTripTime(event.endTime)}`}</small></div></button>)}</div>}
      {activeTab === "tolls" && <div className="history-details-message">Toll details are not included in this trip-history response.</div>}
    </aside>
  );
}

function MapControls({
  zoom,
  setZoom,
  onFullscreen,
  mapType,
  onMapTypeChange,
  trafficEnabled,
  onToggleTraffic,
  onShowAll,
  onShowIdle,
  showIdleActive,
  onRecenter,
}: {
  zoom: number;
  setZoom: (zoom: number) => void;
  onFullscreen: () => void;
  mapType: "roadmap" | "satellite";
  onMapTypeChange: (type: "roadmap" | "satellite") => void;
  trafficEnabled: boolean;
  onToggleTraffic: () => void;
  onShowAll?: () => void;
  onShowIdle?: () => void;
  showIdleActive: boolean;
  onRecenter: () => void;
}) {
  return (
    <>
      <div className="map-style-controls">
        <div className="map-style-toggle">
          <button className={`map-style-option${mapType === "roadmap" ? " active" : ""}`} onClick={() => onMapTypeChange("roadmap")}><span className="default-thumb" /><span>Default</span></button>
          <button className={`map-style-option${mapType === "satellite" ? " active" : ""}`} onClick={() => onMapTypeChange("satellite")}><span className="satellite-thumb" /><span>Satellite</span></button>
        </div>
        <button className={`traffic-button${trafficEnabled ? " active" : ""}`} onClick={onToggleTraffic}><TrafficCone size={13} /> Traffic</button>
      </div>
      <div className="map-action-controls">
        <button><MapPin size={12} /> Show Address</button>
        <button onClick={onFullscreen}><Maximize2 size={12} /> Fullscreen</button>
        {onShowAll && <button onClick={onShowAll}><Grid2X2 size={12} /> Show All</button>}
        {onShowIdle && <button onClick={onShowIdle}><Grid2X2 size={12} /> {showIdleActive ? "Hide Idling" : "Show Idle"}</button>}
      </div>
      <div className="map-zoom-controls">
        <button onClick={() => setZoom(Math.min(18, zoom + 1))} title="Zoom in"><Plus size={17} /></button>
        <button onClick={() => setZoom(Math.max(3, zoom - 1))} title="Zoom out"><Minus size={17} /></button>
      </div>
      <button className="map-compass" title="Recenter map" onClick={onRecenter}><Navigation size={17} /></button>
    </>
  );
}

function MapArtwork() {
  return (
    <svg className="map-artwork" viewBox="0 0 1000 700" preserveAspectRatio="none" aria-hidden="true">
      <rect width="1000" height="700" fill="#f3f0e9" />
      <path d="M70 0 C105 130 86 188 150 248 C190 286 178 342 220 391 C265 442 254 506 330 548 C385 579 405 634 452 700" fill="none" stroke="#dce6ef" strokeWidth="45" opacity=".9" />
      <path d="M70 0 C105 130 86 188 150 248 C190 286 178 342 220 391 C265 442 254 506 330 548 C385 579 405 634 452 700" fill="none" stroke="#9db9ca" strokeWidth="30" opacity=".75" />
      <path d="M70 0 C105 130 86 188 150 248 C190 286 178 342 220 391 C265 442 254 506 330 548 C385 579 405 634 452 700" fill="none" stroke="#8ca9bc" strokeWidth="24" opacity=".9" />
      <path d="M0 500 C130 450 176 481 300 426 C424 371 504 416 610 364 C726 307 790 282 1000 298" fill="none" stroke="#d5dce0" strokeWidth="32" />
      <path d="M0 500 C130 450 176 481 300 426 C424 371 504 416 610 364 C726 307 790 282 1000 298" fill="none" stroke="#f6f8f7" strokeWidth="20" />
      <path d="M0 500 C130 450 176 481 300 426 C424 371 504 416 610 364 C726 307 790 282 1000 298" fill="none" stroke="#88a9c1" strokeWidth="12" />
      <path d="M-30 118 C130 160 214 138 324 180 C472 236 584 186 690 136 C798 86 882 112 1030 72" fill="none" stroke="#d9dedc" strokeWidth="18" />
      <path d="M-30 118 C130 160 214 138 324 180 C472 236 584 186 690 136 C798 86 882 112 1030 72" fill="none" stroke="#fffefa" strokeWidth="10" />
      <path d="M405 -20 C407 88 390 173 432 251 C471 324 450 381 492 458 C532 532 513 604 557 731" fill="none" stroke="#d2d9d8" strokeWidth="13" />
      <path d="M405 -20 C407 88 390 173 432 251 C471 324 450 381 492 458 C532 532 513 604 557 731" fill="none" stroke="#fffefa" strokeWidth="7" />
      <path d="M760 0 C706 86 715 150 773 218 C824 278 798 339 838 391 C886 452 872 553 943 710" fill="none" stroke="#d2d8d9" strokeWidth="11" />
      <path d="M760 0 C706 86 715 150 773 218 C824 278 798 339 838 391 C886 452 872 553 943 710" fill="none" stroke="#fffefa" strokeWidth="6" />
      <path d="M0 632 C124 585 205 609 300 576 C408 538 474 579 564 552 C666 521 745 560 1015 472" fill="none" stroke="#d5dbda" strokeWidth="8" />
      <path d="M120 288 L292 288 L368 346 L510 325 L598 262 L715 274" fill="none" stroke="#dadfdd" strokeWidth="6" />
      <path d="M210 72 L291 163 L289 288 M598 262 L628 351 L701 432 M510 325 L571 406 L581 548" fill="none" stroke="#dce1df" strokeWidth="5" />
      <path d="M0 402 C126 390 184 356 262 370 C352 385 409 352 472 319 M645 497 C735 469 782 477 1000 418" fill="none" stroke="#e0e4e1" strokeWidth="4" />
      <path d="M676 110 C692 127 715 140 747 143 C775 146 790 134 804 117 C821 97 839 88 863 96 C887 104 896 127 916 142" fill="none" stroke="#b9d4e2" strokeWidth="10" opacity=".8" />
      <path d="M689 109 C708 127 723 132 748 135 C773 138 790 120 807 104 C823 89 841 84 859 90 C883 97 894 121 910 136" fill="none" stroke="#83bad2" strokeWidth="7" opacity=".8" />
      <g fill="#65747e" fontFamily="Inter, Arial, sans-serif" fontSize="13">
        <text x="711" y="175">NYAYAMPUDI LAKE</text><text x="88" y="202">Nakkapalli</text><text x="118" y="538">Kasimkota</text><text x="814" y="249">MANU HOME</text><text x="525" y="215">KANDERAPALLI</text><text x="742" y="438">Anakapalli</text><text x="320" y="121">DURGARAO</text><text x="845" y="592">Narsipatnam Road</text><text x="393" y="462">Nakkapalli Ramalayam</text>
      </g>
      <g fill="#74858d" fontFamily="Inter, Arial, sans-serif" fontSize="10">
        <text x="708" y="194">lake &amp; reservoir</text><text x="800" y="265">residential area</text><text x="270" y="305">NH 16</text><text x="646" y="302">Pendurthi</text><text x="98" y="568">Rajupeta</text><text x="493" y="610">Tuni Road</text>
      </g>
      <g fill="#f08c43" stroke="#fff" strokeWidth="3">
        <circle cx="676" cy="397" r="9" /><circle cx="759" cy="430" r="9" /><circle cx="579" cy="449" r="9" /><circle cx="823" cy="513" r="9" /><circle cx="296" cy="418" r="9" />
      </g>
      <g fill="#fff" fontFamily="Arial" fontSize="10" textAnchor="middle"><text x="676" y="401">★</text><text x="759" y="434">★</text><text x="579" y="453">★</text><text x="823" y="517">★</text><text x="296" y="422">★</text></g>
      <g fill="#566a75" fontFamily="Inter, Arial, sans-serif" fontSize="11"><text x="642" y="415">Sri Kanakadurga Hotel</text><text x="728" y="452">GEM CHURCH</text><text x="548" y="474">Cafe &amp; Dhaba</text><text x="802" y="536">Roadside Restaurant</text><text x="235" y="441">Nakkapalli Market</text></g>
      <g fill="#9ba9ad" stroke="#fff" strokeWidth="2"><circle cx="616" cy="226" r="8" /><circle cx="735" cy="216" r="8" /><circle cx="488" cy="516" r="8" /><circle cx="374" cy="270" r="8" /><circle cx="148" cy="396" r="8" /></g>
      <g fill="#62737c" fontFamily="Inter, Arial, sans-serif" fontSize="9"><text x="609" y="212">KANDERAPALLI</text><text x="728" y="201">DURGARAOPETA</text><text x="478" y="537">Gajuwaka</text><text x="358" y="290">Sabbavaram</text><text x="125" y="416">Koduru</text></g>
      <g stroke="#fff" strokeWidth="4" opacity=".8"><path d="M42 234 l8 8 M50 234 l-8 8" /><path d="M915 358 l8 8 M923 358 l-8 8" /><path d="M383 580 l8 8 M391 580 l-8 8" /></g>
    </svg>
  );
}

function MapPanel({ vehicles, selected, selectedId, focusedVehicle, onSelect, onFullscreen, locationFocus, locationRadiusKm, historyVehicle, historyData, selectedTripId, historySeekRequest }: { vehicles: Vehicle[]; selected: Vehicle; selectedId: string; focusedVehicle: Vehicle | null; onSelect: (id: string) => void; onFullscreen: () => void; locationFocus: PlaceSelection | null; locationRadiusKm: number; historyVehicle: Vehicle | null; historyData: FleetXTripHistory | null; selectedTripId: string; historySeekRequest: { index: number } | null }) {
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<google.maps.Map | null>(null);
  const locationCircleRef = useRef<google.maps.Circle | null>(null);
  const locationMarkerRef = useRef<google.maps.Marker | null>(null);
  const mapsLibraryRef = useRef<google.maps.MapsLibrary | null>(null);
  const markerLibraryRef = useRef<google.maps.MarkerLibrary | null>(null);
  const trafficLayerRef = useRef<google.maps.TrafficLayer | null>(null);
  const infoWindowRef = useRef<google.maps.InfoWindow | null>(null);
  const markersRef = useRef(new Map<string, google.maps.Marker>());
  const vehicleFixesRef = useRef(new Map<string, VehicleFix>());
  const clusterMarkersRef = useRef(new Map<string, google.maps.Marker>());
  const historyPolylinesRef = useRef<google.maps.Polyline[]>([]);
  const traveledPolylineRef = useRef<google.maps.Polyline | null>(null);
  const historyMarkerRef = useRef<google.maps.Marker | null>(null);
  const idleMarkersRef = useRef<google.maps.Marker[]>([]);
  const idleInfoStopRef = useRef<number | null>(null);
  const [playbackIndex, setPlaybackIndex] = useState(0);
  const [playbackSpeed, setPlaybackSpeed] = useState(10);
  const [isPlaying, setIsPlaying] = useState(false);
  const [showIdlePoints, setShowIdlePoints] = useState(false);
  const playheadRef = useRef(0);
  const seekPlayhead = useCallback((position: number) => {
    playheadRef.current = position;
    setPlaybackIndex(Math.floor(position));
  }, []);
  const historyTrips = historyData?.trips ?? [];
  const activeTrip = historyTrips.find((trip) => trip.tripId === selectedTripId) ?? historyTrips[0];
  const routePoints = activeTrip?.routePoints ?? [];
  const playbackPoint = routePoints[playbackIndex];
  const playbackStarted = isPlaying || playbackIndex > 0;
  const routeHeadings = useMemo(() => {
    let heading = 90;
    return routePoints.map((point, index) => {
      const previous = routePoints[index - 1];
      if (previous && (previous.latitude !== point.latitude || previous.longitude !== point.longitude)) {
        heading = routeBearing(previous, point);
      }
      return heading;
    });
  }, [routePoints]);
  const idleStops = useMemo(() => {
    const stops: IdleStop[] = [];
    routePoints.forEach((point, index) => {
      const status = historyRouteStatus(point);
      if (status === "running") return;
      const last = stops[stops.length - 1];
      if (last && last.endIndex === index - 1 && last.status === status) {
        last.endIndex = index;
        last.endTime = point.timeStamp;
      } else {
        stops.push({ index, endIndex: index, status, startTime: point.timeStamp, endTime: point.timeStamp });
      }
    });
    return stops;
  }, [routePoints]);
  const playbackDurationMinutes = activeTrip ? tripDurationMinutes(activeTrip) : 0;
  const playbackStatusSegments: { status: HistoryRouteStatus; count: number }[] = [];
  routePoints.slice(1).forEach((point) => {
    const status = historyRouteStatus(point);
    const lastSegment = playbackStatusSegments[playbackStatusSegments.length - 1];
    if (lastSegment?.status === status) lastSegment.count += 1;
    else playbackStatusSegments.push({ status, count: 1 });
  });
  const [zoom, setZoom] = useState(GOOGLE_MAP_ZOOM);
  const [mapType, setMapType] = useState<"roadmap" | "satellite">("roadmap");
  const [trafficEnabled, setTrafficEnabled] = useState(false);
  const [mapStatus, setMapStatus] = useState<"loading" | "ready" | "error">("loading");

  const handleZoom = (nextZoom: number) => {
    const boundedZoom = Math.min(18, Math.max(3, nextZoom));
    setZoom(boundedZoom);
    mapRef.current?.setZoom(boundedZoom);
  };

  const handleMapTypeChange = (nextType: "roadmap" | "satellite") => {
    setMapType(nextType);
    mapRef.current?.setMapTypeId(nextType);
  };

  const handleToggleTraffic = () => {
    const nextEnabled = !trafficEnabled;
    setTrafficEnabled(nextEnabled);
    if (!trafficLayerRef.current && mapsLibraryRef.current) {
      trafficLayerRef.current = new mapsLibraryRef.current.TrafficLayer();
    }
    trafficLayerRef.current?.setMap(nextEnabled ? mapRef.current : null);
  };

  const handleShowAll = () => {
    onSelect("");
    const map = mapRef.current;
    if (!map || !vehicles.length) return;
    const bounds = new google.maps.LatLngBounds();
    vehicles.forEach((vehicle) => bounds.extend(vehiclePosition(vehicle)));
    map.fitBounds(bounds, 32);
    google.maps.event.addListenerOnce(map, "idle", () => {
      map.setZoom(Math.min(map.getZoom() ?? GOOGLE_MAP_ZOOM, 12));
    });
  };

  const handleShowIdle = () => {
    const map = mapRef.current;
    const idlePoints = routePoints.filter((point) => historyRouteStatus(point) !== "running");
    if (!map || !idlePoints.length) return;
    const bounds = new google.maps.LatLngBounds();
    idlePoints.forEach((point) => bounds.extend({ lat: point.latitude, lng: point.longitude }));
    map.fitBounds(bounds, 48);
    google.maps.event.addListenerOnce(map, "idle", () => {
      map.setZoom(Math.min(map.getZoom() ?? GOOGLE_MAP_ZOOM, 16));
    });
  };

  const handleToggleIdle = () => {
    if (showIdlePoints) {
      setShowIdlePoints(false);
      infoWindowRef.current?.close();
      return;
    }
    setShowIdlePoints(true);
    handleShowIdle();
  };

  const handleRecenter = () => {
    mapRef.current?.panTo(GOOGLE_MAP_CENTER);
    handleZoom(GOOGLE_MAP_ZOOM);
  };

  useEffect(() => {
    if (!GOOGLE_MAPS_API_KEY) {
      setMapStatus("error");
      return;
    }

    let active = true;
    if (!googleMapsOptionsConfigured) {
      setOptions({ key: GOOGLE_MAPS_API_KEY, v: "weekly" });
      googleMapsOptionsConfigured = true;
    }
    Promise.all([importLibrary("maps"), importLibrary("marker")])
      .then(([mapsLibrary, markerLibrary]) => {
        if (!active || !mapContainerRef.current) return;
        const map = new (mapsLibrary as google.maps.MapsLibrary).Map(mapContainerRef.current, {
          center: GOOGLE_MAP_CENTER,
          zoom: GOOGLE_MAP_ZOOM,
          mapTypeId: "roadmap",
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: false,
          clickableIcons: false,
        });
        mapRef.current = map;
        mapsLibraryRef.current = mapsLibrary as google.maps.MapsLibrary;
        markerLibraryRef.current = markerLibrary as google.maps.MarkerLibrary;
        infoWindowRef.current = new google.maps.InfoWindow();
        map.addListener("zoom_changed", () => setZoom(map.getZoom() ?? GOOGLE_MAP_ZOOM));
        setMapStatus("ready");
      })
      .catch(() => {
        if (active) setMapStatus("error");
      });

    return () => {
      active = false;
      markersRef.current.forEach((marker) => marker.setMap(null));
      markersRef.current.clear();
      clusterMarkersRef.current.forEach((marker) => marker.setMap(null));
      clusterMarkersRef.current.clear();
      historyPolylinesRef.current.forEach((polyline) => polyline.setMap(null));
      historyPolylinesRef.current = [];
      historyMarkerRef.current?.setMap(null);
      historyMarkerRef.current = null;
      trafficLayerRef.current?.setMap(null);
      trafficLayerRef.current = null;
      infoWindowRef.current?.close();
      infoWindowRef.current = null;
      locationCircleRef.current?.setMap(null);
      locationCircleRef.current = null;
      locationMarkerRef.current?.setMap(null);
      locationMarkerRef.current = null;
      mapRef.current = null;
      mapsLibraryRef.current = null;
      markerLibraryRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (mapStatus !== "ready" || !map) return;
    if (!locationFocus) {
      locationCircleRef.current?.setMap(null);
      locationCircleRef.current = null;
      locationMarkerRef.current?.setMap(null);
      locationMarkerRef.current = null;
      return;
    }
    const markerLibrary = markerLibraryRef.current;
    if (!markerLibrary) return;
    const position = { lat: locationFocus.lat, lng: locationFocus.lng };
    const marker = locationMarkerRef.current ?? new markerLibrary.Marker({ map, position, title: locationFocus.label });
    marker.setMap(map);
    marker.setPosition(position);
    marker.setTitle(locationFocus.label);
    marker.setZIndex(google.maps.Marker.MAX_ZINDEX + 1);
    locationMarkerRef.current = marker;
    const circle = locationCircleRef.current ?? new google.maps.Circle({ map });
    circle.setOptions({
      map,
      center: { lat: locationFocus.lat, lng: locationFocus.lng },
      radius: locationRadiusKm * 1000,
      fillColor: "#168dcc",
      fillOpacity: 0.08,
      strokeColor: "#168dcc",
      strokeOpacity: 0.7,
      strokeWeight: 1.5,
      clickable: false,
    });
    locationCircleRef.current = circle;
    const bounds = circle.getBounds();
    if (bounds) map.fitBounds(bounds, 32);
  }, [locationFocus, locationRadiusKm, mapStatus]);

  useEffect(() => {
    const map = mapRef.current;
    const markerLibrary = markerLibraryRef.current;
    if (mapStatus !== "ready" || !map || !markerLibrary) return;

    const currentZoom = map.getZoom() ?? zoom;
    const shouldCluster = currentZoom < 14;
    const visibleMarkers = new Set<string>();
    const visibleClusters = new Set<string>();
    const clusters = new Map<string, Vehicle[]>();
    const cellSize = Math.max(0.05, 2.4 / Math.pow(2, currentZoom - 5));
    const visibleVehicles = historyVehicle ? [] : vehicles;

    visibleVehicles.forEach((vehicle) => {
      const position = vehiclePosition(vehicle);
      const key = shouldCluster ? `${Math.floor(position.lat / cellSize)}:${Math.floor(position.lng / cellSize)}` : vehicle.id;
      const group = clusters.get(key) ?? [];
      group.push(vehicle);
      clusters.set(key, group);
    });

    clusters.forEach((clusterVehicles, key) => {
      if (shouldCluster && clusterVehicles.length > 1) {
        visibleClusters.add(key);
        const center = clusterVehicles.reduce((sum, vehicle) => {
          const position = vehiclePosition(vehicle);
          return { lat: sum.lat + position.lat, lng: sum.lng + position.lng };
        }, { lat: 0, lng: 0 });
        const clusterMarker = clusterMarkersRef.current.get(key) ?? new markerLibrary.Marker({ map, clickable: true });
        clusterMarker.setMap(map);
        glideMarker(clusterMarker, { lat: center.lat / clusterVehicles.length, lng: center.lng / clusterVehicles.length });
        clusterMarker.setIcon(vehicleClusterIcon(clusterVehicles));
        clusterMarker.setTitle(`${clusterVehicles.length} vehicles nearby`);
        if (!clusterMarkersRef.current.has(key)) {
          clusterMarker.addListener("click", () => {
            map.panTo(clusterMarker.getPosition() ?? map.getCenter());
            handleZoom(Math.min(18, (map.getZoom() ?? currentZoom) + 2));
          });
          clusterMarkersRef.current.set(key, clusterMarker);
        }
        return;
      }

      clusterVehicles.forEach((vehicle) => {
        visibleMarkers.add(vehicle.id);
        const isSelected = Boolean(selectedId) && vehicle.id === selected.id;
        const marker = markersRef.current.get(vehicle.id) ?? new markerLibrary.Marker({
          map,
          position: vehiclePosition(vehicle),
          title: `${vehicle.id} · ${vehicle.plate}`,
          clickable: true,
        });
        marker.setMap(map);
        const fix = updateVehicleFix(vehicleFixesRef.current.get(vehicle.id), vehiclePosition(vehicle));
        vehicleFixesRef.current.set(vehicle.id, fix);
        glideMarker(marker, vehiclePosition(vehicle));
        marker.setIcon(vehicleMarkerIcon(vehicle, isSelected, undefined, vehicle.plate, fix.heading));
        if (!markersRef.current.has(vehicle.id)) {
          marker.addListener("click", () => onSelect(vehicle.id));
          markersRef.current.set(vehicle.id, marker);
        }
      });
    });

    markersRef.current.forEach((marker, id) => {
      if (!visibleMarkers.has(id)) marker.setMap(null);
    });
    clusterMarkersRef.current.forEach((marker, key) => {
      if (!visibleClusters.has(key)) marker.setMap(null);
    });
  }, [historyVehicle, mapStatus, onSelect, selected.id, selectedId, vehicles, zoom]);

  useEffect(() => {
    setIsPlaying(false);
    seekPlayhead(0);
  }, [historyData, activeTrip, seekPlayhead]);

  const vehicleIconKeyRef = useRef("");
  const routeCumulativeMeters = useMemo(() => {
    const cumulative = [0];
    for (let index = 1; index < routePoints.length; index += 1) cumulative.push(cumulative[index - 1] + metersBetween(routePoints[index - 1], routePoints[index]));
    return cumulative;
  }, [routePoints]);

  useEffect(() => {
    if (!isPlaying || routePoints.length < 2) return;
    const lastIndex = routePoints.length - 1;
    const totalMeters = routeCumulativeMeters[lastIndex];
    const metersPerMs = PLAYBACK_KMH_BY_SPEED[playbackSpeed] / 3600;
    let distance = routeDistanceAtIndex(routeCumulativeMeters, playheadRef.current);
    let frame = 0;
    let last: number | undefined;
    const step = (now: number) => {
      const elapsed = last === undefined ? 0 : Math.max(0, now - last);
      distance = Math.min(totalMeters, distance + elapsed * metersPerMs);
      const next = distance >= totalMeters ? lastIndex : routeIndexAtDistance(routeCumulativeMeters, distance);
      last = now;
      seekPlayhead(next);
      const position = interpolateRoutePosition(routePoints, next);
      historyMarkerRef.current?.setPosition(position);
      traveledPolylineRef.current?.setPath(routePathUpTo(routePoints, next));
      mapRef.current?.setCenter(position);
      if (next >= lastIndex) {
        setIsPlaying(false);
        return;
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [isPlaying, playbackSpeed, routePoints, routeCumulativeMeters, seekPlayhead]);

  useEffect(() => {
    const map = mapRef.current;
    if (mapStatus !== "ready" || !map) return;
    historyPolylinesRef.current.forEach((polyline) => polyline.setMap(null));
    historyPolylinesRef.current = [];
    traveledPolylineRef.current = null;
    if (!historyVehicle || routePoints.length < 2) return;
    if (playbackStarted) {
      const remaining = new google.maps.Polyline({
        map,
        path: routePoints.map((point) => ({ lat: point.latitude, lng: point.longitude })),
        strokeColor: ROUTE_REMAINING_COLOR,
        strokeOpacity: 1,
        strokeWeight: 6,
        zIndex: 19,
      });
      const traveled = new google.maps.Polyline({
        map,
        path: routePathUpTo(routePoints, playheadRef.current),
        strokeColor: ROUTE_PLAYBACK_COLOR,
        strokeOpacity: 1,
        strokeWeight: 6,
        zIndex: 20,
        icons: [{
          icon: {
            path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW,
            scale: 2.5,
            fillColor: ROUTE_PLAYBACK_COLOR,
            fillOpacity: 1,
            strokeColor: ROUTE_PLAYBACK_COLOR,
            strokeWeight: 1,
          },
          offset: "0",
          repeat: `${ROUTE_ARROW_SPACING_PX.toFixed(1)}px`,
        }],
      });
      traveledPolylineRef.current = traveled;
      historyPolylinesRef.current = [remaining, traveled];
      return;
    }
    historyPolylinesRef.current = buildHistoryRouteSegments(routePoints).map(({ status, path }) => new google.maps.Polyline({
      map,
      path,
      strokeColor: historyRouteColors[status],
      strokeOpacity: 0.95,
      strokeWeight: 5,
      zIndex: 20,
    }));
  }, [historyVehicle, mapStatus, playbackStarted, routePoints]);

  useEffect(() => {
    const map = mapRef.current;
    if (mapStatus !== "ready" || !map) return;
    if (!historyVehicle || routePoints.length < 2) {
      historyMarkerRef.current?.setMap(null);
      historyMarkerRef.current = null;
      return;
    }
    const markerLibrary = markerLibraryRef.current;
    if (!markerLibrary) return;
    const point = routePoints[0];
    const marker = historyMarkerRef.current ?? new markerLibrary.Marker({ map, zIndex: google.maps.Marker.MAX_ZINDEX + 2 });
    marker.setMap(map);
    marker.setPosition({ lat: point.latitude, lng: point.longitude });
    marker.setTitle(`${historyVehicle.plate} · ${point.speed} km/h`);
    vehicleIconKeyRef.current = "";
    marker.setIcon(vehicleMarkerIcon(historyVehicle, true, historyRouteColors[historyRouteStatus(point)], undefined, routeHeadings[0]));
    historyMarkerRef.current = marker;
    const bounds = new google.maps.LatLngBounds();
    routePoints.forEach(({ latitude, longitude }) => bounds.extend({ lat: latitude, lng: longitude }));
    map.fitBounds(bounds, 48);
  }, [historyVehicle, mapStatus, routePoints, routeHeadings]);

  useEffect(() => {
    const marker = historyMarkerRef.current;
    if (!marker || !playbackPoint || !historyVehicle) return;
    marker.setPosition(interpolateRoutePosition(routePoints, playheadRef.current));
    traveledPolylineRef.current?.setPath(routePathUpTo(routePoints, playheadRef.current));
    marker.setTitle(`${historyVehicle.plate} · ${playbackPoint.speed} km/h`);
    const color = historyRouteColors[historyRouteStatus(playbackPoint)];
    const heading = Math.round((routeHeadings[playbackIndex] ?? 0) / 5) * 5;
    const iconKey = `${historyVehicle.id}|${color}|${heading}`;
    if (vehicleIconKeyRef.current === iconKey) return;
    vehicleIconKeyRef.current = iconKey;
    marker.setIcon(vehicleMarkerIcon(historyVehicle, true, color, undefined, heading));
  }, [historyVehicle, playbackIndex, playbackPoint, routeHeadings]);

  useEffect(() => {
    const map = mapRef.current;
    if (mapStatus !== "ready" || !map || !isPlaying) return;
    map.setZoom(Math.max(map.getZoom() ?? 0, PLAYBACK_ZOOM));
  }, [isPlaying, mapStatus]);

  useEffect(() => {
    setShowIdlePoints(false);
  }, [historyVehicle?.id]);

  useEffect(() => {
    const map = mapRef.current;
    const markerLibrary = markerLibraryRef.current;
    idleMarkersRef.current.forEach((marker) => marker.setMap(null));
    idleMarkersRef.current = [];
    if (mapStatus !== "ready" || !map || !markerLibrary || !showIdlePoints) return;
    const openIdleStopInfo = (marker: google.maps.Marker, stop: IdleStop, point: FleetXRoutePoint) => {
      const infoWindow = infoWindowRef.current;
      if (!infoWindow) return;
      idleInfoStopRef.current = stop.index;
      infoWindow.setContent(idleStopInfoContent(stop, "Locating..."));
      infoWindow.open({ map, anchor: marker });
      resolveLocationLabel(`${point.latitude},${point.longitude}`).then((location) => {
        if (idleInfoStopRef.current === stop.index) infoWindow.setContent(idleStopInfoContent(stop, location));
      });
    };
    idleMarkersRef.current = idleStops.map((stop, stopIndex) => {
      const point = routePoints[stop.index];
      const marker = new markerLibrary.Marker({
        map,
        position: { lat: point.latitude, lng: point.longitude },
        icon: idleStopIcon(stop.status, stopIndex + 1),
        title: `${stop.status === "parked" ? "Parked" : "Idle"} · ${formatTripTime(stop.startTime)}`,
        zIndex: 22,
      });
      marker.addListener("click", () => openIdleStopInfo(marker, stop, point));
      return marker;
    });
  }, [idleStops, mapStatus, routePoints, showIdlePoints]);

  useEffect(() => {
    if (!historySeekRequest) return;
    const point = routePoints[historySeekRequest.index];
    if (!point) return;
    setIsPlaying(false);
    seekPlayhead(historySeekRequest.index);
    mapRef.current?.panTo({ lat: point.latitude, lng: point.longitude });
  }, [historySeekRequest, routePoints, seekPlayhead]);

  useEffect(() => {
    const map = mapRef.current;
    const infoWindow = infoWindowRef.current;
    if (mapStatus !== "ready" || !map || !infoWindow) return;
    if (!focusedVehicle) {
      infoWindow.close();
      return;
    }

    map.panTo(vehiclePosition(focusedVehicle));
    map.setZoom(Math.max(map.getZoom() ?? GOOGLE_MAP_ZOOM, 14));
    const marker = markersRef.current.get(focusedVehicle.id);
    if (!marker) return;
    infoWindow.setContent(vehicleInfoWindowContent(focusedVehicle));
    infoWindow.open({ map, anchor: marker });
  }, [focusedVehicle, mapStatus, zoom]);

  return (
    <section className="map-panel">
      <div className="map-viewport google-map-viewport">
        <div ref={mapContainerRef} className="google-map" aria-label="Realtime fleet map" />
        {mapStatus === "loading" && <div className="map-status"><span className="map-status-spinner" />Loading realtime map</div>}
        {mapStatus === "error" && <div className="map-status map-status-error"><strong>Map unavailable</strong><span>Check the Google Maps API key and allowed domains.</span></div>}
        {mapStatus === "ready" && <MapControls zoom={zoom} setZoom={handleZoom} onFullscreen={onFullscreen} mapType={mapType} onMapTypeChange={handleMapTypeChange} trafficEnabled={trafficEnabled} onToggleTraffic={handleToggleTraffic} onShowAll={historyVehicle ? undefined : handleShowAll} onShowIdle={historyVehicle ? handleToggleIdle : undefined} showIdleActive={showIdlePoints} onRecenter={handleRecenter} />}
        {historyVehicle && <div className="history-playback-dock">
          <div className="history-dock-controls">
            <strong>PLAYHEAD TIME</strong>
            <div>
              <button type="button" onClick={() => { setIsPlaying(false); seekPlayhead(0); }} disabled={routePoints.length < 2} aria-label="Stop playback"><Square size={14} fill="currentColor" /></button>
              <button type="button" onClick={() => { if (playbackIndex >= routePoints.length - 1) seekPlayhead(0); setIsPlaying((playing) => !playing); }} disabled={routePoints.length < 2} aria-label={isPlaying ? "Pause playback" : "Play playback"}>{isPlaying ? <Pause size={16} /> : <Play size={16} />}</button>
            </div>
          </div>
          <div className="history-dock-main">
            <div className="history-dock-scrubber">
              <div className="history-status-track" aria-label="Route status">{playbackStatusSegments.map((segment, index) => <span key={`${segment.status}-${index}`} className={segment.status} style={{ flexGrow: segment.count }} title={segment.status[0].toUpperCase() + segment.status.slice(1)} />)}</div>
              <input className="history-playback-range" aria-label="Playback position" type="range" min={0} max={Math.max(routePoints.length - 1, 0)} value={playbackIndex} onChange={(event) => { seekPlayhead(Number(event.target.value)); setIsPlaying(false); }} disabled={routePoints.length < 2} />
            </div>
            <div className="history-dock-status-row">
              <span>{playbackPoint ? formatTripTime(playbackPoint.timeStamp) : "—"}</span>
              <strong className={playbackPoint ? historyRouteStatus(playbackPoint) : "parked"}>{playbackPoint ? historyRouteStatus(playbackPoint).toUpperCase() : "—"}</strong>
              <div className="history-dock-speeds" aria-label="Playback speed">
                {[10, 20, 50, 100, 200].map((speed) => <button type="button" key={speed} className={playbackSpeed === speed ? "active" : ""} onClick={() => setPlaybackSpeed(speed)} aria-pressed={playbackSpeed === speed}>{speed}x</button>)}
              </div>
            </div>
            <div className="history-dock-info-row">
              <span>{playbackPoint ? formatTripDate(playbackPoint.timeStamp) : "—"}</span>
              <span>Speed: <strong>{formatSpeed(playbackPoint?.speed ?? 0)} km/h</strong></span>
              <span>Distance: <strong>{(activeTrip?.distanceKm ?? 0).toFixed(1)} km</strong></span>
              <span>Duration: <strong>{Math.floor(playbackDurationMinutes / 60)}h {playbackDurationMinutes % 60}m</strong></span>
            </div>
          </div>
        </div>}
        {/* <div className="map-legend" aria-label="Vehicle status legend">
          {(Object.entries(vehicleStatusColors) as [VehicleStatus, string][]).map(([status, color]) => (
            <span key={status}><i style={{ background: color }} />{status === "on-job" ? "On job" : status === "not-on-job" ? "Not on job" : status[0].toUpperCase() + status.slice(1)}</span>
          ))}
        </div> */}
        <div className="map-attribution">Google Maps · {selected.plate} selected</div>
      </div>
    </section>
  );
}

function IssueNotificationBanner({ isAdmin, dismissedIds, onDismiss }: { isAdmin: boolean; dismissedIds: string[]; onDismiss: (issueId: string) => void }) {
  const navigate = useNavigate();
  const [issues, setIssues] = useState<IssueRecord[]>([]);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => subscribeToIssues(isAdmin, setIssues, setError), [isAdmin]);

  const notification = issues.find((issue) => issue.status === "open" && !dismissedIds.includes(issue.id));
  if (!notification || error) return null;

  return (
    <div className={`issue-notification-banner ${notification.status === "closed" ? "resolved" : ""}`} role="status">
      <button type="button" className="issue-notification-content" onClick={() => navigate(`/issues?issue=${notification.id}`)}>
        <strong>{notification.status === "closed" ? "Issue resolved" : "New issue ticket"}</strong>
        <span>{notification.status === "closed" ? `${notification.title} was closed by ${notification.closedByName || "an administrator"}.` : `${notification.title} was raised by ${notification.createdByName}.`}</span>
        <u>View issue</u>
      </button>
      <button type="button" className="issue-notification-dismiss" onClick={() => onDismiss(notification.id)} aria-label="Dismiss issue notification"><X size={14} /></button>
    </div>
  );
}

function EnquiryNotificationBanner({ isAdmin, dismissedIds, onDismiss }: { isAdmin: boolean; dismissedIds: string[]; onDismiss: (enquiryId: string) => void }) {
  const navigate = useNavigate();
  const [enquiries, setEnquiries] = useState<ManagedEnquiry[]>([]);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => subscribeToEnquiryNotifications(isAdmin, setEnquiries, setError), [isAdmin]);

  const notification = enquiries.find((enquiry) => enquiry.status !== "noted" && !dismissedIds.includes(enquiry.id));
  if (!notification || error) return null;

  const isReferred = Boolean(notification.referral && notification.referralCodeOwnerId);
  return (
    <div className="issue-notification-banner enquiry-notification-banner" role="status">
      <button type="button" className="issue-notification-content" onClick={() => navigate(`/enquiries?enquiry=${notification.id}`)}>
        <strong>{isReferred ? "New referred enquiry" : "New unassigned enquiry"}</strong>
        <span>{isReferred ? `${notification.name || "A customer"} used referral code ${notification.referral}.` : `${notification.name || "A customer"} submitted an enquiry without a referral code.`}</span>
        <u>View enquiry</u>
      </button>
      <button type="button" className="issue-notification-dismiss" onClick={() => onDismiss(notification.id)} aria-label="Dismiss enquiry notification"><X size={14} /></button>
    </div>
  );
}

export type FleetLayoutContext = {
  openDropdown: string | null;
  setOpenDropdown: (dropdown: string | null) => void;
  dismissEnquiryBanner: (enquiryId: string) => void;
};

function readStoredIds(storage: Storage, storageKey: string) {
  try {
    const stored = JSON.parse(storage.getItem(storageKey) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function readDismissedEnquiryIds(storageKey: string) {
  return readStoredIds(sessionStorage, storageKey);
}

export function FleetLayout({
  onSignOut,
  activeNav: initialActiveNav,
  fullscreen = false,
  profileName,
  children,
}: {
  onSignOut: () => void;
  activeNav: string;
  fullscreen?: boolean;
  profileName?: string;
  children: ReactNode | ((context: FleetLayoutContext) => ReactNode);
}) {
  const navigate = useNavigate();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [activeNav, setActiveNav] = useState(initialActiveNav);
  const [openDropdown, setOpenDropdown] = useState<string | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | undefined>(getCachedUserProfile);
  const [jobsCount, setJobsCount] = useState<number | null>(null);
  const [dismissedIssueIds, setDismissedIssueIds] = useState<string[]>([]);
  const enquiryDismissalStorageKey = `vasudev-fleet:dismissed-enquiries:${auth.currentUser?.uid ?? "unknown"}`;
  const [dismissedEnquiryIds, setDismissedEnquiryIds] = useState<string[]>(() => readDismissedEnquiryIds(enquiryDismissalStorageKey));
  const currentUserId = auth.currentUser?.uid ?? null;
  const [arrivalNotifications, setArrivalNotifications] = useState<JobArrivalNotification[]>([]);
  const [arrivalReadAt, setArrivalReadAt] = useState<number | null>(null);
  const [arrivalPushState, setArrivalPushState] = useState<ArrivalPushState>(getArrivalPushState);
  const [taskReminders, setTaskReminders] = useState<LeadTaskReminder[]>([]);
  const [taskRemindersReadAt, setTaskRemindersReadAt] = useState<number | null>(null);
  const taskRemindersReadKey = `vasudev-fleet:task-reminders-read-at:${currentUserId ?? "unknown"}`;
  const compactViewport = typeof window !== "undefined" && window.matchMedia("(max-width: 960px)").matches;

  useEffect(() => {
    setActiveNav(initialActiveNav);
  }, [initialActiveNav]);

  useEffect(() => {
    sessionStorage.setItem(enquiryDismissalStorageKey, JSON.stringify(dismissedEnquiryIds));
  }, [dismissedEnquiryIds, enquiryDismissalStorageKey]);

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void subscribeTripJobs((jobs) => {
      if (active) setJobsCount(jobs.length);
    }, () => {
      if (active) setJobsCount(0);
    }).then((stop) => {
      if (active) unsubscribe = stop;
      else stop();
    }).catch(() => {
      if (active) setJobsCount(0);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    const userId = auth.currentUser?.uid;
    if (!userId || userId === cachedProfileUserId) return;

    let active = true;
    void getCurrentUserProfile().then((profile) => {
      cachedProfileUserId = userId;
      cachedUserProfile = profile;
      if (active) setUserProfile(profile);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!sidebarOpen || !compactViewport) return;

    const closeSidebar = (event: KeyboardEvent | PointerEvent) => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
      } else {
        const target = event.target;
        if (target instanceof Element && (target.closest(".sidebar") || target.closest(".menu-button"))) return;
      }
      setSidebarOpen(false);
      setOpenDropdown(null);
    };
    document.addEventListener("keydown", closeSidebar);
    document.addEventListener("pointerdown", closeSidebar, true);
    return () => {
      document.removeEventListener("keydown", closeSidebar);
      document.removeEventListener("pointerdown", closeSidebar, true);
    };
  }, [compactViewport, sidebarOpen]);

  useEffect(() => {
    const closeDropdown = (event: KeyboardEvent | PointerEvent) => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
      } else {
        const target = event.target;
        if (target instanceof Element && (target.closest("[data-dropdown-trigger]") || target.closest("[data-dropdown-surface]"))) return;
      }
      setOpenDropdown(null);
    };
    document.addEventListener("keydown", closeDropdown);
    document.addEventListener("pointerdown", closeDropdown, true);
    return () => {
      document.removeEventListener("keydown", closeDropdown);
      document.removeEventListener("pointerdown", closeDropdown, true);
    };
  }, []);

  const navigationPaths: Record<string, string> = {
    Trips: "/trips",
    "Vehicle Idle Monitoring": "/vehicle-idle",
    "Running Trips": "/trips/running",
    Customers: "/customers",
    "Fuel Graph": "/fuel-graph",
    "Audit Logs": "/audit-logs",
    Enquiries: "/enquiries",
    Realtime: "/realtime",
    Overview: "/overview",
    Vehicles: "/vehicles",
    Drivers: "/drivers",
    Jobs: "/jobs",
    "Job Reports": "/jobs/reports",
    "Job Requests": "/job-requests",
    "Job Applications": "/job-applications",
    Issues: "/issues",
    "Sales Calls": "/sales-calls",
    Leaderboard: "/sales-calls",
    Filters: "/sales-calls/filters",
    "Report Download": "/sales-calls/reports",
    Users: "/users",
    Alarms: "/alarms",
    Reports: "/reports",
    Account: "/account",
  };
  const handleNavigate = (item: string) => {
    const path = navigationPaths[item];
    if (path) navigate(path);
  };
  const handleSidebarItemSelect = () => {
    if (compactViewport) {
      setSidebarOpen(false);
      setOpenDropdown(null);
    }
  };
  const sidebarExpanded = compactViewport ? sidebarOpen : !sidebarCollapsed;
  const toggleSidebar = () => {
    if (compactViewport) {
      setSidebarOpen((open) => !open);
      setSidebarCollapsed(false);
    } else {
      setSidebarCollapsed((collapsed) => !collapsed);
      setSidebarOpen(false);
    }
    setOpenDropdown(null);
  };
  const resolvedProfileName = userProfile?.assigneeName?.trim() || profileName;
  const resolvedIsAdmin = userProfile?.isAdmin === true || userProfile?.role === "admin";
  const idleAlerts = useJobIdleAlerts(resolvedIsAdmin, currentUserId);
  const openIdleAlerts = idleAlerts.filter((idleAlert) => idleAlert.status === "open");
  const answeredIdleAlerts = idleAlerts.filter((idleAlert) => idleAlert.status !== "open" && idleAlert.responses.length > 0);
  const [dismissedIdleAlertIds, setDismissedIdleAlertIds] = useState<string[]>([]);
  const [requestedIdleAlertId, setRequestedIdleAlertId] = useState<string | null>(null);
  const idleSnoozeStorageKey = `idleAlertSnoozeUntil:${currentUserId ?? "anonymous"}`;
  const readIdleSnoozeUntil = () => {
    try {
      const stored = Number(window.localStorage.getItem(idleSnoozeStorageKey));
      return Number.isFinite(stored) && stored > Date.now() ? stored : 0;
    } catch {
      return 0;
    }
  };
  const [idleSnoozeUntil, setIdleSnoozeUntil] = useState(readIdleSnoozeUntil);
  useEffect(() => {
    setIdleSnoozeUntil(readIdleSnoozeUntil());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idleSnoozeStorageKey]);
  useEffect(() => {
    if (!idleSnoozeUntil) return;
    const timer = window.setTimeout(() => setIdleSnoozeUntil(0), Math.max(0, idleSnoozeUntil - Date.now()));
    return () => window.clearTimeout(timer);
  }, [idleSnoozeUntil]);
  const idleDialogAlert = openIdleAlerts.find((idleAlert) => idleAlert.id === requestedIdleAlertId)
    ?? (idleSnoozeUntil > Date.now() ? null : openIdleAlerts.find((idleAlert) => !dismissedIdleAlertIds.includes(idleAlert.id)))
    ?? null;
  const closeIdleDialog = () => {
    if (idleDialogAlert) setDismissedIdleAlertIds((current) => [...current, idleDialogAlert.id]);
    setRequestedIdleAlertId(null);
  };
  const snoozeIdleDialog = () => {
    const until = Date.now() + 60 * 60 * 1000;
    try {
      window.localStorage.setItem(idleSnoozeStorageKey, String(until));
    } catch {}
    setIdleSnoozeUntil(until);
    closeIdleDialog();
  };
  const handleIdleAlertClick = (idleAlert: JobIdleAlert) => {
    setRequestedIdleAlertId(idleAlert.id);
    setOpenDropdown(null);
  };
  const isArrivalUnread = (notification: JobArrivalNotification) => arrivalReadAt !== null && notification.createdAtMillis > arrivalReadAt;
  const unreadArrivalCount = arrivalNotifications.filter(isArrivalUnread).length;
  const handleMarkArrivalNotificationsRead = () => {
    if (currentUserId) void markArrivalNotificationsRead(currentUserId);
  };
  const handleMarkTaskRemindersRead = (upToMillis = Date.now()) => {
    const readAt = Math.max(taskRemindersReadAt ?? 0, upToMillis);
    window.localStorage.setItem(taskRemindersReadKey, String(readAt));
    setTaskRemindersReadAt(readAt);
  };
  const handleArrivalNotificationClick = (notification: JobArrivalNotification) => {
    if (currentUserId) void markArrivalNotificationsRead(currentUserId, Math.max(arrivalReadAt ?? 0, notification.createdAtMillis));
    navigate(`/jobs?jobId=${encodeURIComponent(notification.jobId)}&phase=${notification.phase}`);
    setOpenDropdown(null);
  };

  useEffect(() => {
    if (!resolvedIsAdmin || !currentUserId) {
      setTaskReminders([]);
      setTaskRemindersReadAt(null);
      return;
    }
    const storedReadAt = Number(window.localStorage.getItem(taskRemindersReadKey));
    setTaskRemindersReadAt(Number.isFinite(storedReadAt) && storedReadAt > 0 ? storedReadAt : null);
    return subscribeToTaskReminders(setTaskReminders, () => setTaskReminders([]));
  }, [currentUserId, resolvedIsAdmin]);

  useEffect(() => {
    if (!resolvedIsAdmin || !currentUserId) {
      setArrivalNotifications([]);
      setArrivalReadAt(null);
      return;
    }
    let active = true;
    const unsubscribeNotifications = subscribeToJobArrivalNotifications((notifications) => {
      if (active) setArrivalNotifications(notifications);
    }, () => {
      if (active) setArrivalNotifications([]);
    });
    const unsubscribeReadAt = subscribeToArrivalReadAt(currentUserId, (readAt) => {
      if (!active) return;
      setArrivalReadAt(readAt);
      if (readAt === null) void markArrivalNotificationsRead(currentUserId);
    }, () => {
      if (active) setArrivalReadAt(null);
    });
    return () => {
      active = false;
      unsubscribeNotifications();
      unsubscribeReadAt();
    };
  }, [currentUserId, resolvedIsAdmin]);

  useEffect(() => {
    if (!resolvedIsAdmin || !currentUserId || arrivalPushState !== "enabled") return;
    void enableArrivalPush(currentUserId).then(setArrivalPushState).catch(() => setArrivalPushState("unavailable"));
  }, [arrivalPushState, currentUserId, resolvedIsAdmin]);

  useEffect(() => {
    if (!("setAppBadge" in navigator)) return;
    if (unreadArrivalCount > 0) void navigator.setAppBadge(unreadArrivalCount);
    else void navigator.clearAppBadge();
  }, [unreadArrivalCount]);

  const dismissEnquiryBanner = (enquiryId: string) => setDismissedEnquiryIds((current) => current.includes(enquiryId) ? current : [...current, enquiryId]);

  return (
    <div className={`fleet-app ${fullscreen ? "map-fullscreen" : ""}`}>
      <IssueNotificationBanner isAdmin={resolvedIsAdmin} dismissedIds={dismissedIssueIds} onDismiss={(issueId) => setDismissedIssueIds((current) => current.includes(issueId) ? current : [...current, issueId])} />
      <EnquiryNotificationBanner isAdmin={resolvedIsAdmin} dismissedIds={dismissedEnquiryIds} onDismiss={dismissEnquiryBanner} />
      <TopNavigation idleAlerts={openIdleAlerts} answeredIdleAlerts={answeredIdleAlerts} onIdleAlertClick={handleIdleAlertClick} taskReminders={taskReminders} taskRemindersReadAt={taskRemindersReadAt} onMarkTaskRemindersRead={handleMarkTaskRemindersRead} onMenu={toggleSidebar} onSignOut={onSignOut} onNavigate={handleNavigate} activeNav={activeNav} setActiveNav={setActiveNav} sidebarExpanded={sidebarExpanded} openDropdown={openDropdown} setOpenDropdown={setOpenDropdown} profileName={resolvedProfileName} isAdmin={resolvedIsAdmin} menuAccess={userProfile?.menuAccess} jobsCount={jobsCount} arrivalNotifications={arrivalNotifications} unreadArrivalCount={unreadArrivalCount} arrivalReadAt={arrivalReadAt} pushState={arrivalPushState} onEnablePush={() => { if (currentUserId) void enableArrivalPush(currentUserId).then(setArrivalPushState).catch(() => setArrivalPushState("unavailable")); }} onMarkArrivalNotificationsRead={handleMarkArrivalNotificationsRead} onArrivalNotificationClick={handleArrivalNotificationClick} />
      <JobIdleAlertDialog alert={idleDialogAlert} onClose={closeIdleDialog} onSnooze={snoozeIdleDialog} />
      <div className="fleet-body">
        {compactViewport && sidebarOpen && <button className="sidebar-mobile-backdrop" type="button" aria-label="Close navigation menu" onClick={() => { setSidebarOpen(false); setOpenDropdown(null); }} />}
        <Sidebar collapsed={sidebarCollapsed} mobileOpen={sidebarOpen} activeNav={activeNav} setActiveNav={setActiveNav} openDropdown={openDropdown} setOpenDropdown={setOpenDropdown} onItemSelect={handleSidebarItemSelect} onNavigate={handleNavigate} onSignOut={onSignOut} profileName={resolvedProfileName} isAdmin={resolvedIsAdmin} menuAccess={userProfile?.menuAccess} jobsCount={jobsCount} />
        <main className="main-view">{typeof children === "function" ? children({ openDropdown, setOpenDropdown, dismissEnquiryBanner }) : children}</main>
      </div>
    </div>
  );
}

export default function Index({ onSignOut }: { onSignOut: () => void }) {
  const navigate = useNavigate();
  useEffect(() => applyTheme(getStoredTheme()), []);
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState<Tab>("vehicles");
  const [locationSearch, setLocationSearch] = useState("");
  const [selectedPlace, setSelectedPlace] = useState<PlaceSelection | null>(null);
  const [appliedLocation, setAppliedLocation] = useState<PlaceSelection | null>(null);
  const [locationRadius, setLocationRadius] = useState("50");
  const [appliedLocationRadius, setAppliedLocationRadius] = useState(50);
  const [locationFilterApplied, setLocationFilterApplied] = useState(false);
  const [liveData, setLiveData] = useState<FleetXLiveData | null>(null);
  const [liveVehicles, setLiveVehicles] = useState<Vehicle[]>([]);
  const [jobs, setJobs] = useState<TripJobRecord[]>([]);
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const [liveLoading, setLiveLoading] = useState(true);
  const [liveError, setLiveError] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [focusedVehicle, setFocusedVehicle] = useState<Vehicle | null>(null);
  const [historyVehicle, setHistoryVehicle] = useState<Vehicle | null>(null);
  const [historyData, setHistoryData] = useState<FleetXTripHistory | null>(null);
  const [historyTripId, setHistoryTripId] = useState("");
  const [historySeekRequest, setHistorySeekRequest] = useState<{ index: number } | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [historyMapOpen, setHistoryMapOpen] = useState(false);
  const [overviewVehicleId, setOverviewVehicleId] = useState("");
  const historyRequestRef = useRef(0);
  const [filters, setFilters] = useState<Record<string, boolean>>({});
  const [activeStatusFilter, setActiveStatusFilter] = useState<VehicleStatus | null>(null);
  const [mapFullscreen, setMapFullscreen] = useState(false);
  const [vehiclePanelWidth, setVehiclePanelWidth] = useState(DEFAULT_VEHICLE_PANEL_WIDTH);
  const [isResizingVehiclePanel, setIsResizingVehiclePanel] = useState(false);
  const vehiclePanelResize = useRef({ active: false, startX: 0, startWidth: DEFAULT_VEHICLE_PANEL_WIDTH });

  const loadLiveData = async () => {
    setLiveError("");
    try {
      const nextData = await getFleetXLiveVehicles("realtime");
      const nextVehicles = nextData.vehicles.map((vehicle) => mapLiveVehicle(vehicle, nextData.fetchedAt));
      setLiveData(nextData);
      setLiveVehicles(nextVehicles);
      setSelectedId((current) => nextVehicles.some((vehicle) => vehicle.id === current) ? current : nextVehicles[0]?.id ?? "");
    } catch (caughtError) {
      setLiveError(caughtError instanceof Error ? caughtError.message : "Live vehicle data is unavailable.");
    } finally {
      setLiveLoading(false);
    }
  };

  useEffect(() => {
    void loadLiveData();
    const interval = window.setInterval(() => void loadLiveData(), 60_000);
    return () => window.clearInterval(interval);
  }, []);

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void subscribeTripJobs((nextJobs) => {
      if (!active) return;
      setJobs(nextJobs);
      setJobsLoaded(true);
    }, () => {
      if (active) setJobsLoaded(true);
    }).then((stop) => {
      if (active) unsubscribe = stop;
      else stop();
    }).catch(() => {
      if (active) setJobsLoaded(true);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  const jobsByVehicle = useMemo(() => {
    const activeJobs = new Map<string, TripJobRecord>();
    for (const job of jobs) {
      const isInProgress = ["ongoing", "delayed", "idle"].includes(job.status) || ["loading", "in_transit", "unloading", "completed"].includes(job.phase);
      if (!isInProgress) continue;
      const vehicleNumber = normalizeVehicleNumber(job.vehicleNumber);
      if (vehicleNumber && !activeJobs.has(vehicleNumber)) activeJobs.set(vehicleNumber, job);
    }
    return activeJobs;
  }, [jobs]);
  const setClampedVehiclePanelWidth = (width: number) => {
    setVehiclePanelWidth(Math.min(MAX_VEHICLE_PANEL_WIDTH, Math.max(MIN_VEHICLE_PANEL_WIDTH, width)));
  };

  const handleVehiclePanelResizeStart = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    vehiclePanelResize.current = { active: true, startX: event.clientX, startWidth: vehiclePanelWidth };
    setIsResizingVehiclePanel(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleVehiclePanelResizeMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!vehiclePanelResize.current.active) return;
    setClampedVehiclePanelWidth(vehiclePanelResize.current.startWidth + event.clientX - vehiclePanelResize.current.startX);
  };

  const handleVehiclePanelResizeEnd = () => {
    vehiclePanelResize.current.active = false;
    setIsResizingVehiclePanel(false);
  };

  const handleVehiclePanelResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const adjustment = event.key === "ArrowLeft" ? -20 : event.key === "ArrowRight" ? 20 : 0;
    if (!adjustment) return;
    event.preventDefault();
    setClampedVehiclePanelWidth(vehiclePanelWidth + adjustment);
  };

  const filteredVehicles = useMemo(() => {
    const query = search.trim().toLowerCase();
    const selectedFilters = Object.entries(filters).filter(([, checked]) => checked).map(([key]) => key);
    const matchesOtherFilters = (vehicle: Vehicle) => {
      const matchesSearch = !query || [vehicle.plate, vehicle.id, vehicle.driver, vehicle.group, vehicle.location].some((value) => value.toLowerCase().includes(query));
      const assignedJob = jobsByVehicle.has(normalizeVehicleNumber(vehicle.plate));
      const matchesFilters = !selectedFilters.length || selectedFilters.some((filter) => filter === "insurance" ? vehicle.insurance : filter === "on-job" ? assignedJob : filter === "not-on-job" ? !assignedJob : vehicle.status === filter);
      const matchesActiveStatus = !activeStatusFilter || (activeStatusFilter === "on-job" ? assignedJob : activeStatusFilter === "not-on-job" ? !assignedJob : vehicle.status === activeStatusFilter);
      return matchesSearch && matchesFilters && matchesActiveStatus;
    };
    const candidates = liveVehicles.filter(matchesOtherFilters);
    if (!locationFilterApplied || !appliedLocation) return candidates;
    return candidates
      .map((vehicle) => ({ vehicle, distance: distanceInKm(appliedLocation, vehicle) }))
      .filter(({ distance }) => distance <= appliedLocationRadius)
      .sort((left, right) => left.distance - right.distance)
      .map(({ vehicle }) => vehicle);
  }, [liveVehicles, search, appliedLocation, appliedLocationRadius, locationFilterApplied, filters, activeStatusFilter, jobsByVehicle]);

  useEffect(() => {
    if (locationFilterApplied && filteredVehicles.length && !filteredVehicles.some((vehicle) => vehicle.id === selectedId)) {
      setSelectedId(filteredVehicles[0].id);
    }
  }, [filteredVehicles, locationFilterApplied, selectedId]);

  const selectedVehicle = liveVehicles.find((vehicle) => vehicle.id === selectedId) ?? liveVehicles[0];
  const handleOpenJob = (jobId: string) => navigate(`/jobs?jobId=${encodeURIComponent(jobId)}`);
  const overviewVehicle = liveVehicles.find((vehicle) => vehicle.id === overviewVehicleId) ?? null;
  const handleOpenOverview = (vehicle: Vehicle) => {
    focusVehicle(vehicle.id);
    setOverviewVehicleId(vehicle.id);
  };
  const handleOpenFuelGraph = (vehicle: Vehicle) => navigate(`/fuel-graph?vehicleId=${encodeURIComponent(vehicle.id)}&vehicleNumber=${encodeURIComponent(vehicle.plate)}&tab=vehicle`);
  const handleOpenHistory = (vehicle: Vehicle) => {
    setHistoryMapOpen(false);
    setSelectedId(vehicle.id);
    setFocusedVehicle(null);
    const now = new Date();
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    void handleLoadHistory(vehicle, start, now);
  };
  const handleLoadHistory = async (vehicle: Vehicle, fromDate: Date, toDate: Date) => {
    const from = fromDate.getTime();
    const to = toDate.getTime();
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 31 * 24 * 60 * 60 * 1000) {
      setHistoryError("Choose a valid date range of up to 31 days.");
      return;
    }
    const requestId = ++historyRequestRef.current;
    setHistoryVehicle(vehicle);
    setHistoryLoading(true);
    setHistoryData(null);
    setHistoryTripId("");
    setHistorySeekRequest(null);
    setHistoryError("");
    try {
      const data = await getVehiclePlaybackHistory(vehicle.id, from, to);
      if (requestId === historyRequestRef.current) {
        setHistoryData(data);
        setHistoryTripId(data.trips[0]?.tripId ?? "");
      }
    } catch (caughtError) {
      if (requestId === historyRequestRef.current) setHistoryError(caughtError instanceof Error ? caughtError.message : "Saved vehicle playback is unavailable.");
    } finally {
      if (requestId === historyRequestRef.current) setHistoryLoading(false);
    }
  };
  const handleCloseHistory = () => {
    historyRequestRef.current += 1;
    setHistoryMapOpen(false);
    setHistoryVehicle(null);
    setHistoryData(null);
    setHistoryTripId("");
    setHistorySeekRequest(null);
    setHistoryError("");
    setHistoryLoading(false);
  };
  const focusVehicle = (vehicleId: string) => {
    if (historyVehicle) return;
    if (!vehicleId) {
      setSelectedId("");
      setFocusedVehicle(null);
      return;
    }
    const vehicle = liveVehicles.find((candidate) => candidate.id === vehicleId);
    if (!vehicle || focusedVehicle?.id === vehicle.id) return;
    setSelectedId(vehicle.id);
    setFocusedVehicle({ ...vehicle });
  };
  return (
    <FleetLayout onSignOut={onSignOut} activeNav="Realtime" fullscreen={mapFullscreen}>
      {({ openDropdown, setOpenDropdown }) => (
        <>
          {!historyVehicle && <div className="stats-wrap">
            <RealtimeStats data={liveData} jobs={jobs} jobsByVehicle={jobsByVehicle} jobsLoaded={jobsLoaded} activeStatusFilter={activeStatusFilter} onStatusSelect={(status, label) => { if (label === "Idle") { navigate("/vehicles?view=idle"); return; } setActiveStatusFilter((current) => current === status ? null : status); }} />
            {openDropdown === "filter" && <FilterPanel filters={filters} setFilters={setFilters} onClose={() => setOpenDropdown(null)} data={liveData} jobsByVehicle={jobsByVehicle} jobsLoaded={jobsLoaded} />}
          </div>}
          {liveLoading && <div className="fleetx-loading trips-card">Loading live vehicle data…</div>}
          {liveError && !liveLoading && <div className="trips-error"><span>{liveError}</span><button type="button" onClick={() => { setLiveLoading(true); void loadLiveData(); }}>Try again</button></div>}
          {historyVehicle && !historyMapOpen && <VehicleHistoryReport vehicle={historyVehicle} vehicles={liveVehicles} historyData={historyData} historyLoading={historyLoading} historyError={historyError} onLoadHistory={handleLoadHistory} onSelectVehicle={handleOpenHistory} onOpenPlayback={(tripId, startIndex) => { setHistoryTripId(tripId); setHistorySeekRequest({ index: startIndex }); setHistoryMapOpen(true); }} onClose={handleCloseHistory} />}
          {selectedVehicle && (!historyVehicle || historyMapOpen) && <div className={`realtime-workspace${isResizingVehiclePanel ? " resizing" : ""}${historyVehicle ? " playback-open" : ""}`}>
            <section className="vehicle-panel" style={{ "--vehicle-panel-width": `${vehiclePanelWidth}px` } as CSSProperties}>
              {overviewVehicle ? (
                <VehicleOverviewPanel vehicle={overviewVehicle} onBack={() => setOverviewVehicleId("")} onOpenHistory={handleOpenHistory} />
              ) : (
                <>
                  <VehicleSearch search={search} setSearch={setSearch} tab={tab} setTab={setTab} locationSearch={locationSearch} setLocationSearch={(value) => { setLocationSearch(value); setSelectedPlace(null); if (!value) { setAppliedLocation(null); setLocationFilterApplied(false); } }} selectedPlace={selectedPlace} onSelectPlace={setSelectedPlace} locationRadius={locationRadius} setLocationRadius={setLocationRadius} onApplyLocation={() => { if (!selectedPlace) return; setAppliedLocation(selectedPlace); setAppliedLocationRadius(Math.min(10000, Math.max(1, Number(locationRadius) || 50))); setLocationFilterApplied(true); setFocusedVehicle(null); }} />
                  <VehicleList vehicles={filteredVehicles} selectedId={selectedId} onSelect={focusVehicle} onHover={(vehicle) => focusVehicle(vehicle.id)} tab={tab} locationSearch={tab === "location" && locationFilterApplied ? appliedLocation?.label ?? "" : ""} jobsByVehicle={jobsByVehicle} jobsLoaded={jobsLoaded} onOpenJob={handleOpenJob} onOpenFuelGraph={handleOpenFuelGraph} onOpenHistory={handleOpenHistory} onOpenOverview={handleOpenOverview} />
                </>
              )}
            </section>
            {historyVehicle && historyMapOpen && <TripHistoryPanel vehicle={historyVehicle} historyData={historyData} historyLoading={historyLoading} historyError={historyError} onLoadHistory={handleLoadHistory} selectedTripId={historyTripId} onSelectTrip={(tripId, startIndex) => {
                setHistoryTripId(tripId);
                setHistorySeekRequest({ index: startIndex });
              }} onCloseHistory={() => setHistoryMapOpen(false)} />}
            <div
              className="vehicle-panel-resize-handle"
              role="separator"
              aria-label="Resize vehicle panel"
              aria-orientation="vertical"
              aria-valuemin={MIN_VEHICLE_PANEL_WIDTH}
              aria-valuemax={MAX_VEHICLE_PANEL_WIDTH}
              aria-valuenow={vehiclePanelWidth}
              tabIndex={0}
              onPointerDown={handleVehiclePanelResizeStart}
              onPointerMove={handleVehiclePanelResizeMove}
              onPointerUp={handleVehiclePanelResizeEnd}
              onPointerCancel={handleVehiclePanelResizeEnd}
              onKeyDown={handleVehiclePanelResizeKeyDown}
            />
            <MapPanel vehicles={tab === "location" && locationFilterApplied ? filteredVehicles : liveVehicles} selected={selectedVehicle} selectedId={selectedId} focusedVehicle={focusedVehicle} onSelect={focusVehicle} onFullscreen={() => setMapFullscreen((open) => !open)} locationFocus={tab === "location" && locationFilterApplied ? appliedLocation : null} locationRadiusKm={appliedLocationRadius} historyVehicle={historyVehicle} historyData={historyData} selectedTripId={historyTripId} historySeekRequest={historySeekRequest} />
          </div>}
        </>
      )}
    </FleetLayout>
  );
}
