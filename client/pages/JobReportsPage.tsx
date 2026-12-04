import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, FileBarChart, Search, Users } from "lucide-react";
import { DateRangeFilter, matchesDateFilter, type DateRange } from "@/components/DateRangeFilter";
import { FleetLayout } from "./Index";
import { getCurrentUserProfile, getFuelHistoryReadings, getFuelHistoryVehicles, getTrips, subscribeTripJobs, type FuelHistoryVehicle, type TripJobRecord, type TripRecord } from "@/firebase";

type JobReportsPageProps = { onSignOut: () => void };

const REPORTS_PER_PAGE = 10;

type FuelSummary = { start: number; end: number } | null;

type JobReportRow = {
  job: TripJobRecord;
  startFuel: number | null;
  endFuel: number | null;
  estimatedCost: number | null;
  managerCost: number | null;
  driverCost: number | null;
  actualCost: number | null;
  freight: number | null;
  profitLoss: number | null;
};

const normalizeVehicleNumber = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
const toNumber = (value: string | number | null | undefined) => Number(value) || 0;
const sumAmounts = (values: (string | undefined)[]) => values.reduce((total, value) => total + toNumber(value), 0);
const formatMoney = (value: number | null) => value === null ? "—" : `₹${value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const formatLitres = (value: number | null) => value === null ? "—" : `${value.toFixed(2)} L`;
const resultColor = (value: number) => value > 0 ? "job-result-profit" : value < 0 ? "job-result-loss" : "job-result-even";
const isCompletedJob = (job: TripJobRecord) => job.status === "completed" || job.phase === "completed" || job.status === "closed";
const completedAtOf = (job: TripJobRecord) => job.completedAt || job.closedAt;
const capitalizeName = (name: string) => name.trim().toLowerCase().split(/\s+/).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");

async function loadJobFuel(job: TripJobRecord, vehicles: FuelHistoryVehicle[]): Promise<FuelSummary> {
  const vehicle = vehicles.find((item) => normalizeVehicleNumber(item.vehicleNumber) === normalizeVehicleNumber(job.vehicleNumber));
  const from = Date.parse(job.activatedAt);
  const to = Date.parse(completedAtOf(job));
  if (!vehicle || !Number.isFinite(from) || !Number.isFinite(to)) return null;
  const readings = await getFuelHistoryReadings(vehicle.vehicleId, from, to);
  const first = readings[0];
  const last = readings[readings.length - 1];
  if (!first || !last) return null;
  return { start: first.fuelLitres, end: last.fuelLitres };
}

function buildRow(job: TripJobRecord, trip: TripRecord | null, fuel: FuelSummary | undefined): JobReportRow {
  const startFuel = fuel?.start ?? null;
  const endFuel = fuel?.end ?? null;
  if (!trip) {
    return { job, startFuel, endFuel, estimatedCost: null, managerCost: null, driverCost: null, actualCost: null, freight: null, profitLoss: null };
  }
  const managerCost = toNumber(trip.fuelQuantityLitres) * toNumber(trip.fuelPricePerLitre)
    + toNumber(trip.tollAmount)
    + sumAmounts((trip.otherTripExpenses ?? []).map((expense) => expense.amount));
  const driverCost = sumAmounts((trip.dieselFills ?? []).map((fill) => fill.cost))
    + sumAmounts((trip.driverOtherExpenses ?? []).map((expense) => expense.amount));
  const actualCost = managerCost + driverCost;
  const estimatedCost = toNumber(trip.estimatedDieselLitres) * toNumber(trip.fuelPricePerLitre)
    + (trip.tollEstimate?.total ?? toNumber(trip.tollAmount));
  const freight = toNumber(trip.freightAmount);
  return { job, startFuel, endFuel, estimatedCost, managerCost, driverCost, actualCost, freight, profitLoss: freight - actualCost };
}

export default function JobReportsPage({ onSignOut }: JobReportsPageProps) {
  const [jobs, setJobs] = useState<TripJobRecord[] | null>(null);
  const [trips, setTrips] = useState<TripRecord[] | null>(null);
  const [fuelVehicles, setFuelVehicles] = useState<FuelHistoryVehicle[] | null>(null);
  const [fuelByJob, setFuelByJob] = useState<Record<string, FuelSummary>>({});
  const [currentPage, setCurrentPage] = useState(1);
  const [error, setError] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [userFilter, setUserFilter] = useState("All Users");
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [dateFilter, setDateFilter] = useState("All dates");
  const [customDateRange, setCustomDateRange] = useState<DateRange | null>(null);
  const [dateMenuOpen, setDateMenuOpen] = useState(false);
  const [search, setSearch] = useState("");
  const fuelRequests = useRef(new Map<string, Promise<FuelSummary>>());

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void subscribeTripJobs(
      (nextJobs) => { if (active) setJobs(nextJobs); },
      (caughtError) => { if (active) setError(caughtError.message); },
    ).then((stop) => {
      if (active) unsubscribe = stop;
      else stop();
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([getTrips(), getFuelHistoryVehicles()])
      .then(([nextTrips, nextVehicles]) => {
        if (!active) return;
        setTrips(nextTrips);
        setFuelVehicles(nextVehicles);
      })
      .catch((caughtError: unknown) => {
        if (active) setError(caughtError instanceof Error ? caughtError.message : "Job reports could not be loaded.");
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    void getCurrentUserProfile().then((profile) => {
      if (active) setIsAdmin(profile?.isAdmin === true || profile?.role === "admin");
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!userMenuOpen && !dateMenuOpen) return;
    const closeFilterMenus = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-user-filter], [data-date-filter]")) return;
      setUserMenuOpen(false);
      setDateMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeFilterMenus, true);
    return () => document.removeEventListener("pointerdown", closeFilterMenus, true);
  }, [userMenuOpen, dateMenuOpen]);

  const completedJobs = useMemo(
    () => (jobs ?? []).filter(isCompletedJob).sort((first, second) => Date.parse(completedAtOf(second)) - Date.parse(completedAtOf(first))),
    [jobs],
  );

  useEffect(() => {
    if (!fuelVehicles) return;
    let active = true;
    completedJobs.forEach((job) => {
      if (!fuelRequests.current.has(job.id)) {
        fuelRequests.current.set(job.id, loadJobFuel(job, fuelVehicles).catch(() => null));
      }
      void fuelRequests.current.get(job.id)?.then((summary) => {
        if (active) setFuelByJob((current) => ({ ...current, [job.id]: summary }));
      });
    });
    return () => { active = false; };
  }, [completedJobs, fuelVehicles]);

  const userOptions = useMemo(() => {
    const users = new Map<string, string>();
    (trips ?? []).forEach((trip) => {
      if (trip.userId) users.set(trip.userId, trip.assigneeName || trip.userId);
    });
    return Array.from(users.entries()).sort(([, firstName], [, secondName]) => firstName.localeCompare(secondName));
  }, [trips]);

  const query = search.trim().toLowerCase();
  const vehicleQuery = normalizeVehicleNumber(query);

  const rows = useMemo(() => {
    if (!trips) return [];
    const tripsByDocumentId = new Map(trips.map((trip) => [trip.documentId ?? trip.id, trip]));
    return completedJobs
      .map((job) => ({ job, trip: tripsByDocumentId.get(job.tripDocumentId) ?? null }))
      .filter(({ trip }) => userFilter === "All Users" || trip?.userId === userFilter)
      .filter(({ job }) => dateFilter === "All dates" || matchesDateFilter(completedAtOf(job), dateFilter, customDateRange))
      .filter(({ job }) => !query || job.tripId.toLowerCase().includes(query) || (vehicleQuery !== "" && normalizeVehicleNumber(job.vehicleNumber).includes(vehicleQuery)))
      .map(({ job, trip }) => buildRow(job, trip, fuelByJob[job.id]));
  }, [trips, completedJobs, fuelByJob, userFilter, dateFilter, customDateRange, query, vehicleQuery]);

  const pageCount = Math.max(1, Math.ceil(rows.length / REPORTS_PER_PAGE));
  const paginatedRows = rows.slice((currentPage - 1) * REPORTS_PER_PAGE, currentPage * REPORTS_PER_PAGE);
  const firstVisibleRow = rows.length ? (currentPage - 1) * REPORTS_PER_PAGE + 1 : 0;
  const lastVisibleRow = Math.min(currentPage * REPORTS_PER_PAGE, rows.length);

  useEffect(() => {
    setCurrentPage((page) => Math.min(page, pageCount));
  }, [pageCount]);

  useEffect(() => {
    setCurrentPage(1);
  }, [userFilter, dateFilter, customDateRange, search]);

  const totals = useMemo(() => rows.reduce((summary, row) => ({
    freight: summary.freight + (row.freight ?? 0),
    actualCost: summary.actualCost + (row.actualCost ?? 0),
    profitLoss: summary.profitLoss + (row.profitLoss ?? 0),
  }), { freight: 0, actualCost: 0, profitLoss: 0 }), [rows]);

  const loaded = jobs !== null && trips !== null && fuelVehicles !== null;

  return (
    <FleetLayout onSignOut={onSignOut} activeNav="Jobs">
      <div className="trips-page">
        <div className="trips-page-header">
          <div>
            <div className="trips-breadcrumb"><span>Fleet Management</span><span>→</span><span>Jobs</span><span>→</span><strong>Job Reports</strong></div>
            <h1>Job Reports <span className="trips-count">({rows.length})</span></h1>
            <p>Completed trips with fuel, estimated and actual costs compared against freight.</p>
          </div>
        </div>

        {error && <div className="trips-error"><span>{error}</span></div>}

        {loaded && <section className="trips-card job-reports-toolbar">
          <div className="trips-toolbar">
            <label className="trips-search-field">
              <Search size={16} />
              <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search by trip ID or vehicle no" aria-label="Search by trip ID or vehicle number" />
            </label>
            <DateRangeFilter activeFilter={dateFilter} customRange={customDateRange} isOpen={dateMenuOpen} onToggle={() => { setDateMenuOpen((open) => !open); setUserMenuOpen(false); }} onClose={() => setDateMenuOpen(false)} onQuickRange={(value) => { setDateFilter(value); setCustomDateRange(null); setDateMenuOpen(false); }} onApplyCustom={(range) => { setCustomDateRange(range); setDateFilter("Custom range"); setDateMenuOpen(false); }} />
            {isAdmin && <div className="trips-select-field trips-user-filter" data-user-filter>
              <Users size={15} />
              <button type="button" className="trips-user-filter-trigger" aria-expanded={userMenuOpen} onClick={() => { setUserMenuOpen((open) => !open); setDateMenuOpen(false); }}>
                <span>{userFilter === "All Users" ? "Filter by User" : capitalizeName(userOptions.find(([userId]) => userId === userFilter)?.[1] ?? "") || "Filter by User"}</span>
                <ChevronDown size={14} />
              </button>
              {userMenuOpen && <div className="trips-filter-menu" role="listbox" aria-label="Filter by user">
                <button type="button" className={userFilter === "All Users" ? "active" : ""} onClick={() => { setUserFilter("All Users"); setUserMenuOpen(false); }}>Filter by User</button>
                {userOptions.map(([userId, userName]) => <button type="button" role="option" aria-selected={userFilter === userId} className={userFilter === userId ? "active" : ""} key={userId} onClick={() => { setUserFilter(userId); setUserMenuOpen(false); }}>{capitalizeName(userName)}</button>)}
              </div>}
            </div>}
          </div>
        </section>}

        {loaded && rows.length > 0 && <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
          <div className="rounded-lg border bg-white p-4"><span className="text-xs text-gray-500">Freight</span><strong className="block text-lg">{formatMoney(totals.freight)}</strong></div>
          <div className="rounded-lg border bg-white p-4"><span className="text-xs text-gray-500">Actual cost</span><strong className="block text-lg">{formatMoney(totals.actualCost)}</strong></div>
          <div className="rounded-lg border bg-white p-4"><span className="text-xs text-gray-500">Net result</span><strong className={`block text-lg ${resultColor(totals.profitLoss)}`}>{totals.profitLoss >= 0 ? "Profit" : "Loss"} {formatMoney(Math.abs(totals.profitLoss))}</strong></div>
          <div className="rounded-lg border bg-white p-4"><span className="text-xs text-gray-500">Completed trips</span><strong className="block text-lg">{rows.length}</strong></div>
        </div>}

        {!loaded && !error && <div className="trips-empty"><strong>Loading job reports…</strong></div>}
        {loaded && rows.length === 0 && (dateFilter !== "All dates" || userFilter !== "All Users" || query) && <div className="trips-empty"><FileBarChart size={25} /><strong>No trips match these filters</strong><span>Try a different user or date range.</span></div>}
        {loaded && rows.length === 0 && dateFilter === "All dates" && userFilter === "All Users" && !query && <div className="trips-empty"><FileBarChart size={25} /><strong>No completed trips yet</strong><span>Completed jobs appear here with their cost and profit or loss.</span></div>}

        {rows.length > 0 && <div className="trips-table-wrap">
          <table className="trips-table">
            <thead>
              <tr>
                <th>Trip ID</th>
                <th>Vehicle</th>
                <th>Start fuel</th>
                <th>End fuel</th>
                <th>Estimated cost</th>
                <th>Manager Cost</th>
                <th>Driver Cost</th>
                <th>Freight</th>
                <th>Profit / Loss</th>
              </tr>
            </thead>
            <tbody>
              {paginatedRows.map((row) => (
                <tr key={row.job.id}>
                  <td>{row.job.tripId}</td>
                  <td>{row.job.vehicleNumber || "—"}</td>
                  <td>{formatLitres(row.startFuel)}</td>
                  <td>{formatLitres(row.endFuel)}</td>
                  <td>{formatMoney(row.estimatedCost)}</td>
                  <td>{formatMoney(row.managerCost)}</td>
                  <td>{formatMoney(row.driverCost)}</td>
                  <td>{formatMoney(row.freight)}</td>
                  <td className={row.profitLoss === null ? "" : `font-semibold ${resultColor(row.profitLoss)}`}>
                    {row.profitLoss === null ? "—" : `${row.profitLoss >= 0 ? "Profit" : "Loss"} ${formatMoney(Math.abs(row.profitLoss))}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="trips-pagination" aria-label="Job reports pagination">
            <span>Showing {firstVisibleRow}–{lastVisibleRow} of {rows.length} trips</span>
            <div className="trips-pagination-controls">
              <button type="button" aria-label="Previous page" onClick={() => setCurrentPage((page) => Math.max(1, page - 1))} disabled={currentPage === 1}><ChevronLeft size={16} /></button>
              <span>Page {currentPage} of {pageCount}</span>
              <button type="button" aria-label="Next page" onClick={() => setCurrentPage((page) => Math.min(pageCount, page + 1))} disabled={currentPage === pageCount}><ChevronRight size={16} /></button>
            </div>
          </div>
        </div>}
      </div>
    </FleetLayout>
  );
}
