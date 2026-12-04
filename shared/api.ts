/**
 * Shared code between client and server
 * Useful to share types between both sides of the application.
 */

export interface DemoResponse {
  message: string;
}

export interface FleetXVehicle {
  vehicleId: string;
  vehicleNumber: string;
  speed: number;
  latitude: number | null;
  longitude: number | null;
  status: string;
  totalOdometer: number | string | null;
  driverName: string;
  otherAttributes: Record<string, string | number | boolean | null>;
}

export interface FleetXLiveData {
  totalVehicles: number;
  runningVehicles: number;
  parkedVehicles: number;
  batteryDischargedVehicles: number;
  vehicles: FleetXVehicle[];
  fetchedAt: string;
}

export interface FleetXRoutePoint {
  latitude: number;
  longitude: number;
  timeStamp: string;
  speed: number;
  course: number;
  status?: string;
}

export interface FleetXTripHistoryRecord {
  tripId: string;
  vehicleNumber: string;
  startTime: string;
  endTime: string;
  distanceKm: number;
  routePoints: FleetXRoutePoint[];
}

export interface FleetXTripHistory {
  trips: FleetXTripHistoryRecord[];
  totalKm: number;
}

export interface FleetXFuelSummary {
  fillCount: number;
  fillVolume: number;
  theftCount: number;
  theftVolume: number;
  pilferageCount: number;
  pilferageVolume: number;
  inflowCount: number;
  inflowVolume: number;
  outflowCount: number;
  outflowVolume: number;
}

export interface FleetXVehicleFuelAnalytics {
  vehicleId: string;
  totalOdometer: number;
  totalFuelConsumption: number;
  mileage: number;
  wasteFuel: number;
  idleDuration: number;
  durationEngineOn: number;
  durationConstructionMachineryOn: number;
  loadedDistance: number;
  unloadedDistance: number;
  loadedFuelConsumption: number;
  unloadedFuelConsumption: number;
  loadedMileage: number;
  unloadedMileage: number;
  instantFuelConsumption: number;
  instantFuelMileage: number;
}

export interface FleetXFuelAnalytics {
  summary: FleetXFuelSummary;
  vehicles: FleetXVehicleFuelAnalytics[];
}

export type AuditAction = "create" | "update" | "delete" | "approve" | "cancel";

export interface AuditLog {
  id: string;
  timestamp: string;
  tripId: string;
  action: AuditAction;
  fieldChanged: string;
  oldValue: string | null;
  newValue: string | null;
  updatedBy: string;
  comments: string;
  status: "success" | "failed";
  point?: "loading" | "unloading";
  documentUrl?: string;
}

export interface VehicleNavigationPoint {
  lat: number;
  lng: number;
}

export interface VehicleNavigationRoute {
  distanceMeters: number;
  distanceKm: number;
  durationSeconds: number;
  etaAt: string;
  encodedPolyline: string;
  origin: VehicleNavigationPoint;
  waypoints: VehicleNavigationPoint[];
  destination: VehicleNavigationPoint;
}

export interface VehicleNavigationTrip {
  jobId: string;
  tripId: string;
  status: string;
  phase: string;
  loadingLocation: string;
  unloadingLocation: string;
}

export interface VehicleNavigationData {
  status: "ready" | "no_active_trip" | "missing_unloading" | "missing_loading" | "no_gps" | "no_route";
  message: string | null;
  trip: VehicleNavigationTrip | null;
  gps: { latitude: number; longitude: number; speed: number; fetchedAt: string } | null;
  route: VehicleNavigationRoute | null;
}
