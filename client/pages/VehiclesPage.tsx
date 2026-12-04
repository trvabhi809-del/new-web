import { Activity, Battery, ChevronLeft, ChevronRight, ExternalLink, Fuel, Gauge, MapPin, RefreshCw, Search, Truck } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { subscribeTripJobs, type TripJobRecord } from "@/firebase";
import { getFleetXLiveVehicles } from "@/fleetxApi";
import type { FleetXLiveData, FleetXVehicle } from "@shared/api";
import { FleetLayout, resolveLocationLabel } from "./Index";

type VehiclesPageProps = { onSignOut: () => void };
const VEHICLES_PER_PAGE = 20;

function formatNumber(value: number | null, suffix = "") {
  return value === null ? "—" : `${value.toLocaleString("en-IN")}${suffix}`;
}

function formatFuelValue(value: unknown) {
  return String(value).replace(/\d+(\.\d+)?/, (number) => Number(number).toFixed(2));
}

function fuelLabel(vehicle: FleetXVehicle) {
  const fuel = vehicle.otherAttributes.fuel;
  const capacity = vehicle.otherAttributes.fuelTankCapacity;
  if (fuel === undefined || fuel === null) return "—";
  return `${formatFuelValue(fuel)}${capacity ? ` / ${formatFuelValue(capacity)}` : ""}`;
}

function lastTripEndedAt(lastTrip: TripJobRecord | undefined) {
  return lastTrip?.completedAt || lastTrip?.unloadingDepartedAt || lastTrip?.closedAt || "";
}

function formatCompletedDate(value: string) {
  const time = Date.parse(value);
  return Number.isNaN(time) ? "" : new Date(time).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

function formatIdleDuration(since: string) {
  const startedAt = Date.parse(since);
  if (!since || Number.isNaN(startedAt)) return "—";
  const totalHours = Math.max(0, Math.floor((Date.now() - startedAt) / 3_600_000));
  return `${Math.floor(totalHours / 24)} days ${totalHours % 24}hrs`;
}

function mapLink(vehicle: FleetXVehicle) {
  if (vehicle.latitude === null || vehicle.longitude === null) return "";
  return `https://www.google.com/maps/search/?api=1&query=${vehicle.latitude},${vehicle.longitude}`;
}

function matchesVehicleSearch(vehicle: FleetXVehicle, term: string) {
  return [vehicle.vehicleNumber, vehicle.driverName, vehicle.status].some((value) => value.toLowerCase().includes(term));
}

function normalizeVehicleNumber(vehicleNumber: string) {
  return vehicleNumber.trim().toUpperCase().replace(/\s+/g, " ");
}

function LocationCell(props: { vehicle: FleetXVehicle }) {
  const vehicle = props.vehicle;
  const location = mapLink(vehicle);
  const coordinates = vehicle.latitude !== null && vehicle.longitude !== null ? vehicle.latitude.toFixed(4) + ", " + vehicle.longitude.toFixed(4) : null;
  const [placeName, setPlaceName] = useState("");
  useEffect(() => {
    if (!coordinates) return;
    let active = true;
    void resolveLocationLabel(coordinates).then((label) => { if (active) setPlaceName(label); });
    return () => { active = false; };
  }, [coordinates]);
  if (!coordinates) return <span className="fleetx-location">Location unavailable</span>;
  return <span className="fleetx-location"><MapPin size={14} /> <span title={coordinates}>{placeName || "Locating..."}</span> {location && <a href={location} target="_blank" rel="noreferrer" aria-label={"Open " + vehicle.vehicleNumber + " location"}><ExternalLink size={13} /></a>}</span>;
}

function VehicleRow({ vehicle }: { vehicle: FleetXVehicle }) {
  return (
    <article className="fleetx-vehicle-row">
      <div className="fleetx-vehicle-identity"><span className="fleetx-vehicle-icon"><Truck size={17} /></span><div><strong>{vehicle.vehicleNumber}</strong><span>{vehicle.driverName}</span></div></div>
      <span className={`fleetx-status fleetx-status-${vehicle.status.toLowerCase().replace(/\s+/g, "-")}`}>{vehicle.status}</span>
      <span>{formatNumber(vehicle.speed, " km/h")}</span>
      <span><Fuel size={14} /> {fuelLabel(vehicle)}</span>
      <span>{formatNumber(typeof vehicle.totalOdometer === "number" ? vehicle.totalOdometer : null, " km") || vehicle.totalOdometer || "—"}</span>
      <LocationCell vehicle={vehicle} />
    </article>
  );
}

function IdleVehicleRow({ vehicle, lastTrip, showIdleDuration }: { vehicle: FleetXVehicle; lastTrip: TripJobRecord | undefined; showIdleDuration: boolean }) {
  return (
    <article className={showIdleDuration ? "fleetx-idle-vehicle-row fleetx-idle-with-duration" : "fleetx-idle-vehicle-row"}>
      <div className="fleetx-vehicle-identity"><span className="fleetx-vehicle-icon"><Truck size={17} /></span><div><strong>{vehicle.vehicleNumber}</strong><span>{vehicle.driverName}</span></div></div>
      <LocationCell vehicle={vehicle} />
      <div className="flex flex-col gap-0.5"><span>{lastTrip?.tripId || "No recorded trip"}</span>{lastTrip && <span className="text-[9px] text-[#7c8c95]">{formatCompletedDate(lastTripEndedAt(lastTrip))}</span>}</div>
      {showIdleDuration && <span>{formatIdleDuration(lastTripEndedAt(lastTrip))}</span>}
      <span><Fuel size={14} /> {fuelLabel(vehicle)}</span>
    </article>
  );
}

export default function VehiclesPage({ onSignOut }: VehiclesPageProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const vehicleQuery = (searchParams.get("q") ?? "").trim();
  const searchTerm = vehicleQuery.toLowerCase();
  const [data, setData] = useState<FleetXLiveData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [currentPage, setCurrentPage] = useState(1);
  const [activeTab, setActiveTab] = useState<"live" | "idle" | "loading" | "unloading">(() => {
    const view = searchParams.get("view");
    return view === "idle" || view === "loading" || view === "unloading" ? view : "live";
  });
  const [jobs, setJobs] = useState<TripJobRecord[]>([]);
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const [jobsError, setJobsError] = useState("");

  const loadVehicles = useCallback(async (initial = false) => {
    if (initial) setLoading(true);
    else setRefreshing(true);
    setError("");
    try {
      setData(await getFleetXLiveVehicles("vehicles"));
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "FleetX live data is unavailable.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadVehicles(true);
    const interval = window.setInterval(() => void loadVehicles(), 60_000);
    return () => window.clearInterval(interval);
  }, [loadVehicles]);

  useEffect(() => {
    let active = true;
    void subscribeTripJobs((nextJobs) => {
      if (!active) return;
      setJobs(nextJobs);
      setJobsLoaded(true);
      setJobsError("");
    }, (caughtError) => {
      if (!active) return;
      setJobsError(caughtError.message || "Job assignments could not be loaded.");
      setJobsLoaded(true);
    }).then((unsubscribe) => {
      if (!active) unsubscribe();
      else return undefined;
    }).catch((caughtError: unknown) => {
      if (!active) return;
      setJobsError(caughtError instanceof Error ? caughtError.message : "Job assignments could not be loaded.");
      setJobsLoaded(true);
    });
    return () => { active = false; };
  }, []);

  const latestTripsByVehicle = useMemo(() => {
    const latestTrips = new Map<string, TripJobRecord>();
    for (const job of jobs) {
      const vehicleNumber = normalizeVehicleNumber(job.vehicleNumber);
      const current = latestTrips.get(vehicleNumber);
      if (!current || Date.parse(job.queueCreatedAt) >= Date.parse(current.queueCreatedAt)) latestTrips.set(vehicleNumber, job);
    }
    return latestTrips;
  }, [jobs]);
  const currentTripsByVehicle = useMemo(() => {
    const currentTrips = new Map<string, TripJobRecord>();
    for (const job of jobs) {
      if ((job.status !== "ongoing" && job.status !== "delayed") || job.phase !== activeTab) continue;
      const vehicleNumber = normalizeVehicleNumber(job.vehicleNumber);
      const current = currentTrips.get(vehicleNumber);
      if (!current || Date.parse(job.queueCreatedAt) >= Date.parse(current.queueCreatedAt)) currentTrips.set(vehicleNumber, job);
    }
    return currentTrips;
  }, [activeTab, jobs]);
  const activeVehicleNumbers = useMemo(() => new Set(jobs.filter((job) => !["completed", "closed", "cancelled"].includes(job.status)).map((job) => normalizeVehicleNumber(job.vehicleNumber))), [jobs]);
  const idleVehicles = useMemo(() => {
    const idleSince = (vehicle: FleetXVehicle) => {
      const time = Date.parse(lastTripEndedAt(latestTripsByVehicle.get(normalizeVehicleNumber(vehicle.vehicleNumber))));
      return Number.isNaN(time) ? Number.MAX_SAFE_INTEGER : time;
    };
    const idle = data?.vehicles.filter((vehicle) => !activeVehicleNumbers.has(normalizeVehicleNumber(vehicle.vehicleNumber))) ?? [];
    return idle.sort((a, b) => idleSince(a) - idleSince(b));
  }, [activeVehicleNumbers, data, latestTripsByVehicle]);
  const phaseVehicles = useMemo(() => {
    const vehicleNumbers = new Set(jobs.filter((job) => (job.status === "ongoing" || job.status === "delayed") && job.phase === activeTab).map((job) => normalizeVehicleNumber(job.vehicleNumber)));
    return data?.vehicles.filter((vehicle) => vehicleNumbers.has(normalizeVehicleNumber(vehicle.vehicleNumber))) ?? [];
  }, [activeTab, data, jobs]);
  const tabVehicles = activeTab === "live" ? data?.vehicles ?? [] : activeTab === "idle" ? idleVehicles : phaseVehicles;
  const listedVehicles = searchTerm ? tabVehicles.filter((vehicle) => matchesVehicleSearch(vehicle, searchTerm)) : tabVehicles;
  const tabTitle = activeTab === "live" ? "FleetX live feed" : activeTab === "idle" ? "Idle vehicles" : activeTab === "loading" ? "Loading vehicles" : "Unloading vehicles";
  const tabDescription = activeTab === "live" ? `Last refreshed ${data ? new Date(data.fetchedAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }) : ""}` : activeTab === "idle" ? "Vehicles without an active job" : `Vehicles at the ${activeTab} point`;
  const vehicleCount = listedVehicles.length;
  const pageCount = Math.max(1, Math.ceil(vehicleCount / VEHICLES_PER_PAGE));
  const paginatedVehicles = listedVehicles.slice((currentPage - 1) * VEHICLES_PER_PAGE, currentPage * VEHICLES_PER_PAGE);
  const firstVisibleVehicle = vehicleCount ? (currentPage - 1) * VEHICLES_PER_PAGE + 1 : 0;
  const lastVisibleVehicle = Math.min(currentPage * VEHICLES_PER_PAGE, vehicleCount);

  useEffect(() => {
    const view = searchParams.get("view");
    setActiveTab(view === "idle" || view === "loading" || view === "unloading" ? view : "live");
  }, [searchParams]);

  const selectTab = (tab: "live" | "idle" | "loading" | "unloading") => {
    setActiveTab(tab);
    const next = new URLSearchParams(searchParams);
    if (tab === "live") next.delete("view");
    else next.set("view", tab);
    setSearchParams(next);
  };

  const updateSearch = (value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set("q", value);
    else next.delete("q");
    setSearchParams(next, { replace: true });
  };

  useEffect(() => {
    setCurrentPage(1);
  }, [activeTab, searchTerm]);

  useEffect(() => {
    setCurrentPage((page) => Math.min(page, pageCount));
  }, [pageCount]);

  return (
    <FleetLayout onSignOut={onSignOut} activeNav="Vehicles">
      <div className="fleetx-page trips-page">
        <div className="trips-page-header"><div><div className="trips-breadcrumb"><span>Fleet Management</span><span>→</span><strong>Vehicles</strong></div><div className="flex items-center gap-3"><h1>Vehicles</h1><button className="trips-primary-button" type="button" aria-label={refreshing ? "Refreshing" : "Refresh"} title={refreshing ? "Refreshing…" : "Refresh"} onClick={() => void loadVehicles()} disabled={loading || refreshing}><RefreshCw size={15} /></button></div><p>FleetX location, status, fuel and odometer data.</p></div></div>
        <div className="fleetx-tabs" role="tablist" aria-label="Vehicle views"><button type="button" role="tab" aria-selected={activeTab === "live"} className={activeTab === "live" ? "active" : ""} onClick={() => selectTab("live")}>Live Feed</button><button type="button" role="tab" aria-selected={activeTab === "idle"} className={activeTab === "idle" ? "active" : ""} onClick={() => selectTab("idle")}>Idle Vehicles</button><button type="button" role="tab" aria-selected={activeTab === "unloading"} className={activeTab === "unloading" ? "active" : ""} onClick={() => selectTab("unloading")}>Unloading</button><button type="button" role="tab" aria-selected={activeTab === "loading"} className={activeTab === "loading" ? "active" : ""} onClick={() => selectTab("loading")}>Loading</button></div>
        <div className="mt-3 mb-3 flex items-center gap-2"><label className="flex h-9 flex-1 items-center gap-2 rounded border border-[#dbe4e9] bg-white px-3 text-[#657782] focus-within:border-[#1286c3]"><Search size={14} aria-hidden="true" /><input type="search" value={searchParams.get("q") ?? ""} onChange={(event) => updateSearch(event.target.value)} placeholder="Search vehicle number, driver or status" aria-label="Search vehicles" className="min-w-0 flex-1 bg-transparent text-[11px] text-[#35444e] outline-none" /></label></div>
        {error && <div className="trips-error"><span>{error}</span><button type="button" onClick={() => void loadVehicles(true)}>Try again</button></div>}
        {loading ? <div className="fleetx-loading trips-card"><span className="trips-spinner" /> Loading live vehicle data…</div> : data && <>
          {activeTab === "live" && <section className="fleetx-summary-grid"><div className="fleetx-summary-card"><Truck size={18} /><span>Total vehicles</span><strong>{data.totalVehicles}</strong></div><div className="fleetx-summary-card"><Activity size={18} /><span>Running</span><strong>{data.runningVehicles}</strong></div><div className="fleetx-summary-card"><Gauge size={18} /><span>Parked</span><strong>{data.parkedVehicles}</strong></div><div className="fleetx-summary-card"><Battery size={18} /><span>Battery alerts</span><strong>{data.batteryDischargedVehicles}</strong></div></section>}
          {activeTab !== "live" && jobsError ? <div className="trips-error"><span>{jobsError}</span></div> : activeTab !== "live" && !jobsLoaded ? <div className="fleetx-loading trips-card"><span className="trips-spinner" /> Loading job assignments…</div> : <section className="fleetx-list trips-card"><div className="fleetx-list-heading"><div><strong>{tabTitle}</strong><span>{tabDescription}</span></div><span>{vehicleCount} vehicles returned</span></div>{activeTab === "live" ? <div className="fleetx-table-head"><span>Vehicle</span><span>Status</span><span>Speed</span><span>Fuel</span><span>Odometer</span><span>Location</span></div> : <div className={activeTab === "idle" ? "fleetx-idle-table-head fleetx-idle-with-duration" : "fleetx-idle-table-head"}><span>Vehicle</span><span>Current location</span><span>{activeTab === "idle" ? "Last trip ID" : "Current trip ID"}</span>{activeTab === "idle" && <span>Idle duration</span>}<span>Fuel level</span></div>}{vehicleCount ? <>{paginatedVehicles.map((vehicle) => activeTab === "live" ? <VehicleRow key={vehicle.vehicleId} vehicle={vehicle} /> : <IdleVehicleRow key={vehicle.vehicleId} vehicle={vehicle} lastTrip={(activeTab === "idle" ? latestTripsByVehicle : currentTripsByVehicle).get(normalizeVehicleNumber(vehicle.vehicleNumber))} showIdleDuration={activeTab === "idle"} />)}<div className="trips-pagination" aria-label="Vehicles pagination"><span>Showing {firstVisibleVehicle}–{lastVisibleVehicle} of {vehicleCount} vehicles</span><div className="trips-pagination-controls"><button type="button" aria-label="Previous page" onClick={() => setCurrentPage((page) => Math.max(1, page - 1))} disabled={currentPage === 1}><ChevronLeft size={16} /></button><span>Page {currentPage} of {pageCount}</span><button type="button" aria-label="Next page" onClick={() => setCurrentPage((page) => Math.min(pageCount, page + 1))} disabled={currentPage === pageCount}><ChevronRight size={16} /></button></div></div></> : <div className="issues-empty"><strong>{activeTab === "live" ? "No vehicles returned" : "No idle vehicles"}</strong><span>{activeTab === "live" ? "FleetX did not return any live vehicles." : "Every live vehicle currently has an active job."}</span></div>}</section>}
        </>}
      </div>
    </FleetLayout>
  );
}
