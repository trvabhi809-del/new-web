import { Fragment, useEffect, useMemo, useState } from "react";
import { FirebaseError } from "firebase/app";
import { Activity, ArrowRight, ChevronDown, ChevronLeft, ChevronRight, Copy, Download, FileText, Link as LinkIcon, MessageSquare, Pencil, Plus, RefreshCw, Search, Users, X } from "lucide-react";
import { DateRangeFilter, matchesDateFilter, type DateRange } from "@/components/DateRangeFilter";
import { TripCommentsDialog } from "@/components/TripCommentsDialog";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { auth, getCurrentUserProfile, getTripJobLocationStatuses, getTrips, subscribeTripJobs, type TripJobRecord, type TripRecord, updateTripFields } from "@/firebase";
import { getFleetXLiveVehicles } from "@/fleetxApi";
import { auditLogService } from "@/auditLogService";
import { downloadPdf, generateLrPdf, generateTripPdf } from "@/tripPdf";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FleetLayout } from "./Index";

type TripsPageProps = {
  onSignOut: () => void;
  view?: "running";
};

const TRIPS_PER_PAGE = 20;
const TRIPS_EXPORT_LIMIT = 1000;
const RUNNING_JOB_PHASES = ["to_loading", "loading", "in_transit", "unloading"];
const RUNNING_JOB_PHASE_LABELS: Record<string, string> = {
  to_loading: "In Transit to Loading Point",
  loading: "Loading Point",
  in_transit: "In Transit to Unloading Point",
  unloading: "Unloading Point",
};
const RUNNING_JOB_PHASE_TAG_CLASSES: Record<string, string> = {
  to_loading: "bg-amber-100 text-amber-800",
  loading: "bg-blue-100 text-blue-800",
  in_transit: "bg-violet-100 text-violet-800",
  unloading: "bg-emerald-100 text-emerald-800",
};

type LrFormValues = {
  lrNumber: string;
  date: string;
  eWayBillNumber: string;
  vehicleNumber: string;
  fromLocation: string;
  toLocation: string;
  consignorName: string;
  consignorAddress?: string;
  consignorGstin?: string;
  placeOfDispatch?: string;
  consigneeName: string;
  consigneeAddress?: string;
  consigneeGstin?: string;
  placeOfDelivery?: string;
  freightPayer?: "Consignor" | "Consignee";
  packages?: string;
  materialDescription: string;
  actualWeight?: string;
  chargedWeight?: string;
  weight: string;
  rate?: string;
  freightAmount: string;
  mazdoorHireCharges?: string;
  handlingCharges?: string;
  riskDetentionCharges?: string;
  totalFreightAmount?: string;
  thirdPartyName: string;
  insuranceStatus?: "not-insured" | "insured";
  insuranceCompany?: string;
  policyNumber?: string;
  riskAmount?: string;
};

const normalizeVehicleNumber = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");

function tripField(trip: TripRecord, key: keyof TripRecord) {
  const value = trip[key];
  return typeof value === "string" && value.trim() ? value : "—";
}

function tripDateValue(value: unknown) {
  if (!value) return null;
  if (typeof value === "object" && value !== null && "toDate" in value && typeof value.toDate === "function") return value.toDate() as Date;
  if (typeof value === "object" && value !== null && "seconds" in value && typeof value.seconds === "number") return new Date(value.seconds * 1000);
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatTripDate(value: unknown) {
  const date = tripDateValue(value);
  return date ? date.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "2-digit" }) : "—";
}

function formatTripDateTime(value: unknown) {
  const date = tripDateValue(value);
  if (!date) return "—";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

function tripDateInputValue(value: unknown) {
  const date = tripDateValue(value);
  return date ? date.toISOString().slice(0, 10) : "";
}

function getLocationLink(location: string) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(location.trim())}`;
}

function getRouteLink(from: string, to: string) {
  return `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(from.trim())}&destination=${encodeURIComponent(to.trim())}`;
}

function getInitialLrForm(trip: TripRecord): LrFormValues {
  return {
    lrNumber: trip.id,
    date: tripDateInputValue(trip.createdAt),
    eWayBillNumber: "",
    vehicleNumber: trip.vehicleNumber,
    fromLocation: trip.fromLocation,
    toLocation: trip.toLocation,
    consignorName: trip.customerCompanyName,
    consignorAddress: "",
    consignorGstin: "",
    placeOfDispatch: trip.fromLocation,
    consigneeName: trip.contactPerson,
    consigneeAddress: "",
    consigneeGstin: "",
    placeOfDelivery: trip.toLocation,
    freightPayer: "Consignor",
    packages: "1",
    materialDescription: trip.materialDimensions,
    actualWeight: trip.weight,
    chargedWeight: trip.weight,
    weight: trip.weight,
    rate: trip.isFreightPerKm && trip.distanceKm ? trip.freightPerKmRate || "" : "",
    freightAmount: trip.freightAmount,
    mazdoorHireCharges: "",
    handlingCharges: "",
    riskDetentionCharges: "",
    totalFreightAmount: trip.freightAmount,
    thirdPartyName: trip.transporterName,
    insuranceStatus: "not-insured",
    insuranceCompany: "",
    policyNumber: "",
    riskAmount: "",
  };
}

function normalizeTripStatus(status: string) {
  return status.trim().toLowerCase().replace(/_/g, "-").replace(/\s+/g, "-");
}

function capitalizeName(name: string) {
  return name.trim().toLowerCase().split(/\s+/).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

function formatStatusLabel(status: string) {
  return normalizeTripStatus(status).split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

function formatBillType(billType: string) {
  const value = billType.trim();
  if (!value) return "—";
  const normalized = value.toUpperCase();
  if (normalized.startsWith("TRV")) return "TRV";
  if (normalized.startsWith("SAS")) return "SAS";
  return value;
}

function formatTrvSubtype(trip: Pick<TripRecord, "billType" | "trvSubtype">) {
  const storedSubtype = trip.trvSubtype?.trim();
  const legacySubtype = trip.billType.split(":").pop()?.trim();
  const subtype = (storedSubtype || legacySubtype || "").toUpperCase();
  return subtype === "FCM" || subtype === "RCM" ? subtype : "—";
}

function csvCell(value: unknown) {
  return `"${String(value ?? "").replace(/"/g, '""')}"`;
}

function downloadTripsCsv(trips: TripRecord[]) {
  const headers = ["Trip ID", "Created At", "Vehicle Number", "Vehicle Type", "Bill Type", "Assignee Name", "Customer Company Name", "Contact Person", "Contact Number", "From Location", "To Location", "Material & Dimensions", "Weight", "Weight Unit", "Freight Amount", "Status", "Created By"];
  const rows = trips.map((trip) => [trip.id, formatTripDateTime(trip.createdAt), trip.vehicleNumber, trip.vehicleType, trip.billType, trip.assigneeName, trip.customerCompanyName, trip.contactPerson, trip.contactNumber, trip.fromLocation, trip.toLocation, trip.materialDimensions, trip.weight, trip.weightUnit, trip.freightAmount, formatStatusLabel(trip.status || "Confirmed"), trip.createdBy]);
  const csv = [headers, ...rows].map((cells) => cells.map(csvCell).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `trips_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function TripStatus({ status }: { status: string }) {
  const label = formatStatusLabel(status || "confirmed");
  return <span className={`trip-status ${normalizeTripStatus(status || "confirmed")}`}><i />{label}</span>;
}

export default function TripsPage({ onSignOut, view }: TripsPageProps) {
  const navigate = useNavigate();
  const [trips, setTrips] = useState<TripRecord[]>([]);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("All Statuses");
  const [dateFilter, setDateFilter] = useState("All dates");
  const [customDateRange, setCustomDateRange] = useState<DateRange | null>(null);
  const [dateMenuOpen, setDateMenuOpen] = useState(false);
  const [userFilter, setUserFilter] = useState("All Users");
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [isAdmin, setIsAdmin] = useState(false);
  const [error, setError] = useState("");
  const [currentPage, setCurrentPage] = useState(1);
  const [expandedTripId, setExpandedTripId] = useState<string | null>(null);
  const [selectedTrip, setSelectedTrip] = useState<TripRecord | null>(null);
  const [commentsTrip, setCommentsTrip] = useState<TripRecord | null>(null);
  const [tripPdfContactNumber, setTripPdfContactNumber] = useState("");
  const [tripPdfRemarks, setTripPdfRemarks] = useState("");
  const [includeCompanyName, setIncludeCompanyName] = useState(true);
  const [tripPdfSaving, setTripPdfSaving] = useState(false);
  const [lrTrip, setLrTrip] = useState<TripRecord | null>(null);
  const [lrForm, setLrForm] = useState<LrFormValues | null>(null);
  const [jobs, setJobs] = useState<TripJobRecord[]>([]);
  const [fleetxVehicleKeys, setFleetxVehicleKeys] = useState<Set<string>>(new Set());
  const [jobLocationStatuses, setJobLocationStatuses] = useState<Record<string, boolean> | null>(null);
  const [exportLimitExceeded, setExportLimitExceeded] = useState<number | null>(null);
  const [exporting, setExporting] = useState(false);

  const handleViewTrip = (trip: TripRecord) => {
    setSelectedTrip(trip);
    setTripPdfContactNumber(trip.contactNumber || "");
    setTripPdfRemarks(trip.description || trip.financialDescription || "");
    setIncludeCompanyName(true);
  };
  const handleOpenLrForm = (trip: TripRecord) => {
    setLrTrip(trip);
    setLrForm(getInitialLrForm(trip));
  };
  const updateLrForm = (field: keyof LrFormValues, value: string) => setLrForm((current) => current ? { ...current, [field]: value } : current);
  const copyTripPdfLink = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      toast.success("Link copied to clipboard.");
    } catch {
      toast.error("Could not copy the link.");
    }
  };
  const handleSaveTripPdfFields = async () => {
    if (!selectedTrip?.documentId) return;
    const contactNumber = tripPdfContactNumber.trim();
    const remarks = tripPdfRemarks.trim();
    setTripPdfSaving(true);
    try {
      await updateTripFields(selectedTrip.documentId, {
        contactNumber,
        description: remarks,
        financialDescription: remarks,
      });
      try {
        const auditTripId = selectedTrip.documentId || selectedTrip.id;
        await Promise.all([
          auditLogService.logTripUpdate(auditTripId, "Contact Number", selectedTrip.contactNumber, contactNumber),
          auditLogService.logTripUpdate(auditTripId, "Financial Description", selectedTrip.description || selectedTrip.financialDescription, remarks),
        ]);
      } catch (auditError) {
        console.error("Trip document audit logging failed:", auditError);
      }
      setSelectedTrip((current) => current ? { ...current, contactNumber, description: remarks, financialDescription: remarks } : current);
      setTrips((current) => current.map((trip) => trip.documentId === selectedTrip.documentId ? { ...trip, contactNumber, description: remarks, financialDescription: remarks } : trip));
      toast.success("Trip document details saved.");
    } catch (caughtError) {
      toast.error(caughtError instanceof Error ? caughtError.message : "Trip document details could not be saved.");
    } finally {
      setTripPdfSaving(false);
    }
  };
  const handleDownloadTripPdf = async () => {
    if (!selectedTrip) return;
    const result = await generateTripPdf(selectedTrip, tripPdfRemarks, tripPdfContactNumber, includeCompanyName);
    downloadPdf(result.blob, result.fileName);
  };
  const handleDownloadLrPdf = async () => {
    if (!lrForm) return;
    const result = await generateLrPdf(lrForm);
    downloadPdf(result.blob, result.fileName);
  };

  const loadTrips = async () => {
    setLoading(true);
    setError("");
    try {
      setTrips(await getTrips());
    } catch (caughtError) {
      if (caughtError instanceof FirebaseError && caughtError.code === "permission-denied") {
        setError("Firestore denied access to trips. Deploy the latest Firestore rules and verify your user profile has the expected role and ownership fields are set on trips.");
      } else {
        setError("Trips could not be loaded. Please check your connection and try again.");
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    void getCurrentUserProfile().then((profile) => {
      if (active) setIsAdmin(profile?.isAdmin === true || profile?.role === "admin");
    });
    void loadTrips();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    setStatusFilter("All Statuses");
  }, [view]);

  useEffect(() => {
    if (view !== "running") return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void subscribeTripJobs(setJobs, () => setJobs([])).then((stop) => {
      if (active) unsubscribe = stop;
      else stop();
    });
    void getFleetXLiveVehicles()
      .then(({ vehicles }) => {
        if (active) setFleetxVehicleKeys(new Set(vehicles.map((vehicle) => normalizeVehicleNumber(vehicle.vehicleNumber))));
      })
      .catch(() => {
        if (active) setFleetxVehicleKeys(new Set());
      });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [view]);

  const runningJobIdsKey = useMemo(
    () => jobs.filter((job) => RUNNING_JOB_PHASES.includes(job.phase)).map((job) => job.id).join(","),
    [jobs],
  );
  useEffect(() => {
    if (view !== "running" || !runningJobIdsKey) return;
    let active = true;
    const loadLocationStatuses = () => {
      getTripJobLocationStatuses(runningJobIdsKey.split(","))
        .then(({ statuses }) => {
          if (active) setJobLocationStatuses(statuses);
        })
        .catch(() => {
          if (active) setJobLocationStatuses(null);
        });
    };
    loadLocationStatuses();
    const interval = window.setInterval(loadLocationStatuses, 60_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [runningJobIdsKey, view]);

  const activeRunningJobs = useMemo(() => jobs.filter((job) => {
    if (!RUNNING_JOB_PHASES.includes(job.phase)) return false;
    if (!fleetxVehicleKeys.has(normalizeVehicleNumber(job.vehicleNumber))) return false;
    if (!jobLocationStatuses) return job.status === "ongoing" || job.status === "delayed";
    return jobLocationStatuses[job.id] === true && ["ongoing", "delayed", "idle"].includes(job.status);
  }), [fleetxVehicleKeys, jobLocationStatuses, jobs]);

  const runningJobByTripKey = useMemo(() => {
    const map = new Map<string, TripJobRecord>();
    for (const job of activeRunningJobs) {
      for (const key of [job.tripDocumentId, job.tripId]) if (key) map.set(key, job);
    }
    return map;
  }, [activeRunningJobs]);
  const findRunningJob = (trip: TripRecord) => [trip.documentId, trip.id].reduce<TripJobRecord | undefined>(
    (found, key) => found ?? (key ? runningJobByTripKey.get(key) : undefined),
    undefined,
  );
  const tableColumnCount = view === "running" ? 10 : 9;
  const activeRunningPhase = view === "running" && RUNNING_JOB_PHASES.includes(statusFilter) ? statusFilter : null;
  const runningPhaseCounts = useMemo(() => {
    const counts: Record<string, number> = Object.fromEntries(RUNNING_JOB_PHASES.map((phase) => [phase, 0]));
    for (const job of activeRunningJobs) counts[job.phase] += 1;
    return counts;
  }, [activeRunningJobs]);
  const runningTotal = RUNNING_JOB_PHASES.reduce((sum, phase) => sum + runningPhaseCounts[phase], 0);

  const userOptions = useMemo(() => {
    const users = new Map<string, string>();
    trips.forEach((trip) => {
      if (trip.userId) users.set(trip.userId, trip.assigneeName || trip.userId);
    });
    return Array.from(users.entries()).sort(([, firstName], [, secondName]) => firstName.localeCompare(secondName));
  }, [trips]);
  const profileAssigneeName = useMemo(() => {
    const currentUserId = auth.currentUser?.uid;
    if (!currentUserId) return undefined;
    return trips.find((trip) => trip.assigneeName.trim() && (trip.createdBy === currentUserId || trip.userId === currentUserId))?.assigneeName.trim();
  }, [trips]);

  const filteredTrips = useMemo(() => {
    const query = search.trim().toLowerCase();
    return trips.filter((trip) => {
      const matchesSearch = !query || [trip.id, trip.vehicleNumber, trip.customerCompanyName, trip.fromLocation, trip.toLocation, trip.assigneeName, trip.userName]
        .some((value) => String(value ?? "").toLowerCase().includes(query));
      const runningJob = view === "running" ? findRunningJob(trip) : undefined;
      const tripStatus = normalizeTripStatus(trip.status || "Confirmed");
      const selectedStatus = normalizeTripStatus(statusFilter);
      const matchesStatus = view === "running" ? !activeRunningPhase || runningJob?.phase === activeRunningPhase : statusFilter === "All Statuses" || tripStatus === selectedStatus;
      const matchesRunning = view !== "running" || Boolean(runningJob);
      const matchesUser = userFilter === "All Users" || trip.userId === userFilter;
      return matchesSearch && matchesStatus && matchesRunning && matchesUser && matchesDateFilter(trip.createdAt, dateFilter, customDateRange);
    }).sort((first, second) => (tripDateValue(second.createdAt)?.getTime() ?? 0) - (tripDateValue(first.createdAt)?.getTime() ?? 0));
  }, [activeRunningPhase, customDateRange, dateFilter, search, statusFilter, trips, userFilter, view, runningJobByTripKey]);

  const pageCount = Math.max(1, Math.ceil(filteredTrips.length / TRIPS_PER_PAGE));
  const paginatedTrips = filteredTrips.slice((currentPage - 1) * TRIPS_PER_PAGE, currentPage * TRIPS_PER_PAGE);
  const firstVisibleTrip = filteredTrips.length ? (currentPage - 1) * TRIPS_PER_PAGE + 1 : 0;
  const lastVisibleTrip = Math.min(currentPage * TRIPS_PER_PAGE, filteredTrips.length);

  const handleDownloadTripsCsv = () => {
    if (!filteredTrips.length) {
      toast.error("No trips match the current filters.");
      return;
    }
    if (filteredTrips.length > TRIPS_EXPORT_LIMIT) {
      setExportLimitExceeded(filteredTrips.length);
      return;
    }
    setExporting(true);
    window.setTimeout(() => {
      try {
        downloadTripsCsv(filteredTrips);
      } finally {
        setExporting(false);
      }
    }, 2000);
  };

  useEffect(() => {
    setCurrentPage(1);
  }, [customDateRange, dateFilter, search, statusFilter, userFilter]);

  useEffect(() => {
    if (!dateMenuOpen && !userMenuOpen && !statusMenuOpen) return;
    const closeFilterMenus = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("[data-date-filter], [data-user-filter], [data-status-filter]")) return;
      setDateMenuOpen(false);
      setUserMenuOpen(false);
      setStatusMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeFilterMenus, true);
    return () => document.removeEventListener("pointerdown", closeFilterMenus, true);
  }, [dateMenuOpen, statusMenuOpen, userMenuOpen]);

  useEffect(() => {
    setCurrentPage((page) => Math.min(page, pageCount));
  }, [pageCount]);

  return (
    <FleetLayout onSignOut={onSignOut} activeNav="Trips" profileName={profileAssigneeName}>
      <div className="trips-page">
        <div className="trips-page-header">
          <div>
            <div className="trips-breadcrumb"><span>Fleet Management</span><ArrowRight size={13} /><strong>{view === "running" ? "Running Trips" : "Trips"}</strong></div>
            <h1>{view === "running" ? "Running Trips" : "Trips"} <span className="trips-count">({filteredTrips.length})</span></h1>
            <p>{view === "running" ? "Trips with jobs loading, in transit or unloading" : "Manage and track all transportation trips"}</p>
          </div>
          <div className="trips-page-header-actions">
            {isAdmin && <button className="trips-refresh-button" onClick={() => navigate("/vehicle-idle")}><Activity size={15} /> Vehicle Idle Monitoring</button>}
            {view !== "running" && <button className="trips-primary-button" onClick={() => navigate("/trips/create")}><Plus size={17} /> Create Trip</button>}
          </div>
        </div>

        <section className="trips-card">
          <div className="trips-toolbar">
            <label className="trips-search-field">
              <Search size={16} />
              <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search by trip, vehicle, or customer" />
            </label>
            <DateRangeFilter activeFilter={dateFilter} customRange={customDateRange} isOpen={dateMenuOpen} onToggle={() => { setDateMenuOpen((open) => !open); setUserMenuOpen(false); setStatusMenuOpen(false); }} onClose={() => setDateMenuOpen(false)} onQuickRange={(value) => { setDateFilter(value); setCustomDateRange(null); setDateMenuOpen(false); }} onApplyCustom={(range) => { setCustomDateRange(range); setDateFilter("Custom range"); setDateMenuOpen(false); }} />
            {view !== "running" && <div className="trips-select-field trips-status-filter" data-status-filter>
              <button type="button" className="trips-user-filter-trigger" aria-expanded={statusMenuOpen} onClick={() => { setStatusMenuOpen((open) => !open); setUserMenuOpen(false); setDateMenuOpen(false); }}>
                <span>{statusFilter === "All Statuses" ? "Filter by Status" : formatStatusLabel(statusFilter)}</span>
                <ChevronDown size={14} />
              </button>
              {statusMenuOpen && <div className="trips-filter-menu" role="listbox" aria-label="Filter by status">
                <button type="button" className={statusFilter === "All Statuses" ? "active" : ""} onClick={() => { setStatusFilter("All Statuses"); setStatusMenuOpen(false); }}>Filter by Status</button>
                <button type="button" role="option" aria-selected={statusFilter === "Confirmed"} className={statusFilter === "Confirmed" ? "active" : ""} onClick={() => { setStatusFilter("Confirmed"); setStatusMenuOpen(false); }}>Confirmed</button>
                <button type="button" role="option" aria-selected={statusFilter === "Cancelled"} className={statusFilter === "Cancelled" ? "active" : ""} onClick={() => { setStatusFilter("Cancelled"); setStatusMenuOpen(false); }}>Cancelled</button>
              </div>}
            </div>}
            {view === "running" && <div className="trips-select-field trips-status-filter" data-status-filter>
              <button type="button" className="trips-user-filter-trigger" aria-expanded={statusMenuOpen} onClick={() => { setStatusMenuOpen((open) => !open); setUserMenuOpen(false); setDateMenuOpen(false); }}>
                <span>{activeRunningPhase ? `${RUNNING_JOB_PHASE_LABELS[activeRunningPhase]} (${runningPhaseCounts[activeRunningPhase]})` : `All Running Jobs (${runningTotal})`}</span>
                <ChevronDown size={14} />
              </button>
              {statusMenuOpen && <div className="trips-filter-menu" role="listbox" aria-label="Filter by job phase">
                <button type="button" className={!activeRunningPhase ? "active" : ""} onClick={() => { setStatusFilter("All Statuses"); setStatusMenuOpen(false); }}>All Running Jobs ({runningTotal})</button>
                {RUNNING_JOB_PHASES.map((phase) => <button type="button" role="option" aria-selected={activeRunningPhase === phase} className={activeRunningPhase === phase ? "active" : ""} key={phase} onClick={() => { setStatusFilter(phase); setStatusMenuOpen(false); }}>{RUNNING_JOB_PHASE_LABELS[phase]} ({runningPhaseCounts[phase]})</button>)}
              </div>}
            </div>}
            {isAdmin && <div className="trips-select-field trips-user-filter" data-user-filter>
              <Users size={15} />
              <button type="button" className="trips-user-filter-trigger" aria-expanded={userMenuOpen} onClick={() => { setUserMenuOpen((open) => !open); setStatusMenuOpen(false); setDateMenuOpen(false); }}>
                <span>{userFilter === "All Users" ? "Filter by User" : capitalizeName(userOptions.find(([userId]) => userId === userFilter)?.[1] ?? "") || "Filter by User"}</span>
                <ChevronDown size={14} />
              </button>
              {userMenuOpen && <div className="trips-filter-menu" role="listbox" aria-label="Filter by user">
                <button type="button" className={userFilter === "All Users" ? "active" : ""} onClick={() => { setUserFilter("All Users"); setUserMenuOpen(false); }}>Filter by User</button>
                {userOptions.map(([userId, userName]) => <button type="button" role="option" aria-selected={userFilter === userId} className={userFilter === userId ? "active" : ""} key={userId} onClick={() => { setUserFilter(userId); setUserMenuOpen(false); }}>{capitalizeName(userName)}</button>)}
              </div>}
            </div>}
            {view !== "running" && <button type="button" className="trips-export-button" onClick={handleDownloadTripsCsv} title="Download filtered trips as CSV"><Download size={15} /> Download</button>}
            <button className="trips-refresh-button" onClick={() => void loadTrips()} title="Refresh trips"><RefreshCw size={15} /></button>
          </div>

          {error && <div className="trips-error"><span>{error}</span><button onClick={() => void loadTrips()}>Try again</button></div>}
          <div className="trips-table-wrap">
            <table className="trips-table">
              <thead>
                <tr><th className="trip-expand-column" aria-label="Expand trip" /><th>Trip ID</th><th>Vehicle</th><th>Customer</th><th>From → To</th><th>Assignee</th><th>Date</th><th>Status</th><th>Actions</th></tr>
              </thead>
              <tbody>
                {loading && <tr><td colSpan={9} className="trips-empty"><span className="trips-spinner" />Loading trips…</td></tr>}
                {!loading && !filteredTrips.length && <tr><td colSpan={9} className="trips-empty"><FileText size={25} /><strong>{trips.length ? "No trips match your filters" : "No trips found"}</strong><span>{trips.length ? "Try changing the search or filters." : "Create your first transportation trip to see it here."}</span></td></tr>}
                {!loading && paginatedTrips.map((trip, index) => {
                  const tripKey = trip.documentId ?? trip.id;
                  const isExpanded = expandedTripId === tripKey;
                  const runningJob = view === "running" ? findRunningJob(trip) : undefined;
                  const otherPaymentDescriptions = trip.otherPayments.map((payment) => payment.description).filter(Boolean).join(", ") || "—";
                  const otherPaymentAmounts = trip.otherPayments.map((payment) => payment.amount).filter(Boolean).join(", ") || "—";
                  const details = [
                    ["Created At", formatTripDateTime(trip.createdAt)],
                    ["Trip ID", tripField(trip, "id")],
                    ["Vehicle Number", tripField(trip, "vehicleNumber")],
                    ["Vehicle Type", tripField(trip, "vehicleType")],
                    ["Bill Type", formatBillType(trip.billType)],
                    ...(trip.billType.trim().toUpperCase().startsWith("TRV") ? [["TRV Subtype", formatTrvSubtype(trip)]] : []),
                    ["Assignee Name", tripField(trip, "assigneeName")],
                    ["Reference Name", tripField(trip, "referenceName")],
                    ["Customer Company Name", tripField(trip, "customerCompanyName")],
                    ["Contact Person", tripField(trip, "contactPerson")],
                    ["Contact Number", tripField(trip, "contactNumber")],
                    ["From Location", tripField(trip, "fromLocation")],
                    ["To Location", tripField(trip, "toLocation")],
                    ["Material & Dimensions", `${tripField(trip, "materialDimensions")} · ${tripField(trip, "weight")} ${trip.weightUnit || "tons"}`],
                    ["Freight Amount", tripField(trip, "freightAmount")],
                    ["Commission", tripField(trip, "commission")],
                    ["Freight per Kilometer", tripField(trip, "freightPerKilometer")],
                    ["Advance Payment Received", tripField(trip, "advancePaymentReceived")],
                    ["Description", tripField(trip, "description")],
                    ["3rd Party Description", tripField(trip, "thirdPartyDescription")],
                    ["3rd Party Transporter Name", tripField(trip, "transporterName")],
                    ["3rd Party Transportation Phone", tripField(trip, "transporterPhone")],
                    ["3rd Party Freight Amount", tripField(trip, "thirdPartyFreightAmount")],
                    ["3rd Party Booking Freight", tripField(trip, "bookingFreight")],
                    ["3rd Party Advance Payment", tripField(trip, "thirdPartyAdvancePayment")],
                    ["Other Payments Description", otherPaymentDescriptions],
                    ["Other Payments Amount", otherPaymentAmounts],
                    ["Order Status", formatStatusLabel(trip.status || "Confirmed")],
                    ["Created By", tripField(trip, "createdBy")],
                  ];
                  return <Fragment key={tripKey}>
                    <tr className={`trip-summary-row ${isExpanded ? "expanded" : ""}`} onClick={() => setExpandedTripId((current) => current === tripKey ? null : tripKey)}>
                      <td className="trip-expand-cell"><button type="button" className={`trip-expand-button ${isExpanded ? "expanded" : ""}`} aria-label={`${isExpanded ? "Collapse" : "Expand"} trip ${trip.id}`} aria-expanded={isExpanded} aria-controls={`trip-details-${tripKey}`} onClick={(event) => { event.stopPropagation(); setExpandedTripId((current) => current === tripKey ? null : tripKey); }}><ChevronDown size={15} /></button></td>
                      <td>
                        <strong className="trip-id">{trip.id.slice(0, 8).toUpperCase() || `TRP-${index + 1}`}</strong>
                        {runningJob && <div className="mt-1 flex items-center gap-1.5"><span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${RUNNING_JOB_PHASE_TAG_CLASSES[runningJob.phase] ?? "bg-slate-100 text-slate-700"}`}>{RUNNING_JOB_PHASE_LABELS[runningJob.phase] ?? runningJob.phase}</span><button type="button" title="Open job" aria-label={`Open job for trip ${trip.id}`} className="text-blue-700 hover:text-blue-900" onClick={(event) => { event.stopPropagation(); navigate(`/jobs?jobId=${encodeURIComponent(runningJob.id)}`); }}><LinkIcon size={14} /></button></div>}
                      </td>
                      <td><strong>{tripField(trip, "vehicleNumber")}</strong><small>{tripField(trip, "vehicleType")}</small></td>
                      <td>{tripField(trip, "customerCompanyName")}<small>{tripField(trip, "contactPerson")}</small></td>
                      <td><span className="trip-route"><b>{tripField(trip, "fromLocation")}</b><ArrowRight size={13} /><b>{tripField(trip, "toLocation")}</b></span><small>{tripField(trip, "materialDimensions")} · {tripField(trip, "weight")} {trip.weightUnit || "tons"}</small></td>
                      <td>{tripField(trip, "assigneeName")}</td>
                      <td>{formatTripDate(trip.createdAt)}</td>
                      <td><TripStatus status={trip.status || "Confirmed"} /></td>
                      <td><div className="trip-row-actions" onClick={(event) => event.stopPropagation()}><button type="button" title="Trip comments" aria-label={`View comments for trip ${trip.id}`} onClick={() => setCommentsTrip(trip)}><MessageSquare size={15} /></button><button type="button" title="Edit trip" aria-label={`Edit trip ${trip.id}`} onClick={() => trip.documentId && navigate(`/trips/${encodeURIComponent(trip.documentId)}/edit`)}><Pencil size={15} /></button><button type="button" className="trip-document-button trip-document-button-red" title="Open trip document" aria-label={`Open trip document for ${trip.id}`} onClick={() => handleViewTrip(trip)}><FileText size={16} /></button><button type="button" className="trip-document-button trip-document-button-green" title="Open trip receipt" aria-label={`Open trip receipt for ${trip.id}`} onClick={() => handleOpenLrForm(trip)}><FileText size={16} /></button></div></td>
                    </tr>
                    {isExpanded && <tr id={`trip-details-${tripKey}`} className="trip-details-row"><td colSpan={9}><div className="trip-details-grid">{details.map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div></td></tr>}
                  </Fragment>;
                })}
              </tbody>
            </table>
          </div>
          <div className="trips-pagination" aria-label="Trips pagination">
            <span>Showing {firstVisibleTrip}–{lastVisibleTrip} of {filteredTrips.length} trips</span>
            <div className="trips-pagination-controls">
              <button type="button" aria-label="Previous page" onClick={() => setCurrentPage((page) => Math.max(1, page - 1))} disabled={currentPage === 1 || !filteredTrips.length}><ChevronLeft size={16} /></button>
              <span>Page {currentPage} of {pageCount}</span>
              <button type="button" aria-label="Next page" onClick={() => setCurrentPage((page) => Math.min(pageCount, page + 1))} disabled={currentPage === pageCount || !filteredTrips.length}><ChevronRight size={16} /></button>
            </div>
          </div>
          <div className="trips-pagination-meta"><span>Data synced from Firestore</span></div>
        </section>
        <Dialog open={Boolean(selectedTrip)} onOpenChange={(open) => { if (!open) setSelectedTrip(null); }}>
          <DialogContent className="trips-pdf-dialog">
            <DialogHeader>
              <DialogTitle>{selectedTrip ? `Trip ${selectedTrip.id}` : "Trip Details"}</DialogTitle>
              <DialogDescription>Review the trip information or download a PDF copy.</DialogDescription>
            </DialogHeader>
            {selectedTrip && <>
              <div className="trip-document-summary">
                <div className="trip-document-heading"><strong>Trip {selectedTrip.id}</strong><span>{selectedTrip.customerCompanyName || "—"}</span></div>
                <div className="trip-document-grid">
                  <div className="trip-document-field"><span>From Location</span><strong>{selectedTrip.fromLocation || "—"}</strong><div className="trip-document-link"><a href={getLocationLink(selectedTrip.fromLocation)} target="_blank" rel="noreferrer">{getLocationLink(selectedTrip.fromLocation)}</a><button type="button" aria-label="Copy from location link" onClick={() => void copyTripPdfLink(getLocationLink(selectedTrip.fromLocation))}><Copy size={14} /></button></div></div>
                  <div className="trip-document-field"><span>To Location</span><strong>{selectedTrip.toLocation || "—"}</strong><div className="trip-document-link"><a href={getLocationLink(selectedTrip.toLocation)} target="_blank" rel="noreferrer">{getLocationLink(selectedTrip.toLocation)}</a><button type="button" aria-label="Copy to location link" onClick={() => void copyTripPdfLink(getLocationLink(selectedTrip.toLocation))}><Copy size={14} /></button></div></div>
                  <div className="trip-document-field"><span>Material / Dimensions</span><strong>{selectedTrip.materialDimensions || "—"}</strong></div>
                  <div className="trip-document-field"><span>Weight</span><strong>{selectedTrip.weight || "—"} {selectedTrip.weightUnit || "tons"}</strong></div>
                  <div className="trip-document-field"><span>Trip ID</span><strong>{selectedTrip.id}</strong></div>
                  <div className="trip-document-field"><span>Customer / Company</span><strong>{selectedTrip.customerCompanyName || "—"}</strong><label className="trip-document-checkbox"><input type="checkbox" checked={includeCompanyName} onChange={(event) => setIncludeCompanyName(event.target.checked)} /><span>Include company name in PDF</span></label></div>
                  <div className="trip-document-field"><span>Date</span><strong>{formatTripDateTime(selectedTrip.createdAt)}</strong></div>
                  <div className="trip-document-field"><span>Vehicle No.</span><strong>{selectedTrip.vehicleNumber || "—"}</strong></div>
                </div>
                <div className="trip-document-field trip-document-route"><span>Trip Route Link</span><div className="trip-document-link"><a href={getRouteLink(selectedTrip.fromLocation, selectedTrip.toLocation)} target="_blank" rel="noreferrer">{getRouteLink(selectedTrip.fromLocation, selectedTrip.toLocation)}</a><button type="button" aria-label="Copy trip route link" onClick={() => void copyTripPdfLink(getRouteLink(selectedTrip.fromLocation, selectedTrip.toLocation))}><Copy size={14} /></button></div></div>
                <div className="trips-pdf-edit-grid trip-document-edit-grid">
                  <label><span>Remarks</span><textarea value={tripPdfRemarks} onChange={(event) => setTripPdfRemarks(event.target.value)} placeholder="Enter remarks here..." /></label>
                  <label><span>Contact Number</span><input value={tripPdfContactNumber} onChange={(event) => setTripPdfContactNumber(event.target.value)} placeholder="Enter contact number" /></label>
                </div>
              </div>
              <DialogFooter className="trip-document-actions">
                <button type="button" className="trips-pdf-download-button" onClick={() => void handleDownloadTripPdf()}><Download size={15} /> Download PDF</button>
                <button type="button" className="trip-document-save-button" onClick={() => void handleSaveTripPdfFields()} disabled={tripPdfSaving || !selectedTrip.documentId}>{tripPdfSaving ? "Saving…" : "Save Changes"}</button>
              </DialogFooter>
            </>}
          </DialogContent>
        </Dialog>
        {commentsTrip?.documentId && <TripCommentsDialog
          open={Boolean(commentsTrip)}
          tripDocumentId={commentsTrip.documentId}
          tripId={commentsTrip.id}
          vehicleNumber={commentsTrip.vehicleNumber}
          onClose={() => setCommentsTrip(null)}
        />}
        <Dialog open={Boolean(lrForm)} onOpenChange={(open) => { if (!open) { setLrTrip(null); setLrForm(null); } }}>
          <DialogContent className="trips-pdf-dialog trips-lr-dialog">
            <DialogHeader>
              <DialogTitle>Create LR PDF</DialogTitle>
              <DialogDescription>Enter the LR details for trip {lrTrip?.id || "—"} before downloading the receipt.</DialogDescription>
            </DialogHeader>
            {lrForm && <>
              <div className="trips-lr-section">
                <h3>Receipt details</h3>
                <div className="trips-lr-grid">
                  {([
                    ["lrNumber", "LR / Receipt Number", "text"],
                    ["date", "Date", "date"],
                    ["eWayBillNumber", "E-Way Bill Number", "text"],
                    ["vehicleNumber", "Truck / Vehicle Number", "text"],
                    ["fromLocation", "From", "text"],
                    ["toLocation", "To", "text"],
                  ] as Array<[keyof LrFormValues, string, string]>).map(([field, label, type]) => <label className="trips-lr-field" key={field}><span>{label}</span><input type={type} value={lrForm[field] ?? ""} onChange={(event) => updateLrForm(field, event.target.value)} /></label>)}
                </div>
              </div>

              <div className="trips-lr-section">
                <h3>Consignor (bill from / dispatch)</h3>
                <div className="trips-lr-grid">
                  {([
                    ["consignorName", "Name", "text"],
                    ["consignorGstin", "GSTIN", "text"],
                    ["consignorAddress", "Address", "textarea"],
                    ["placeOfDispatch", "Place of Dispatch", "text"],
                  ] as Array<[keyof LrFormValues, string, string]>).map(([field, label, type]) => <label className={`trips-lr-field ${type === "textarea" ? "trips-lr-field-wide" : ""}`} key={field}><span>{label}</span>{type === "textarea" ? <textarea value={lrForm[field] ?? ""} onChange={(event) => updateLrForm(field, event.target.value)} /> : <input type={type} value={lrForm[field] ?? ""} onChange={(event) => updateLrForm(field, event.target.value)} />}</label>)}
                </div>
              </div>

              <div className="trips-lr-section">
                <h3>Consignee (bill to / delivery)</h3>
                <div className="trips-lr-grid">
                  {([
                    ["consigneeName", "Name", "text"],
                    ["consigneeGstin", "GSTIN", "text"],
                    ["consigneeAddress", "Address", "textarea"],
                    ["placeOfDelivery", "Place of Delivery", "text"],
                  ] as Array<[keyof LrFormValues, string, string]>).map(([field, label, type]) => <label className={`trips-lr-field ${type === "textarea" ? "trips-lr-field-wide" : ""}`} key={field}><span>{label}</span>{type === "textarea" ? <textarea value={lrForm[field] ?? ""} onChange={(event) => updateLrForm(field, event.target.value)} /> : <input type={type} value={lrForm[field] ?? ""} onChange={(event) => updateLrForm(field, event.target.value)} />}</label>)}
                </div>
              </div>

              <div className="trips-lr-section">
                <h3>Billing party</h3>
                <div className="trips-lr-grid trips-lr-grid-single">
                  <label className="trips-lr-field"><span>Freight paid by</span><select value={lrForm.freightPayer ?? "Consignor"} onChange={(event) => updateLrForm("freightPayer", event.target.value)}><option value="Consignor">Consignor</option><option value="Consignee">Consignee</option></select></label>
                </div>
              </div>

              <div className="trips-lr-section">
                <h3>Consignment and freight</h3>
                <div className="trips-lr-grid">
                  {([
                    ["packages", "Packages", "text"],
                    ["actualWeight", "Actual Weight", "text"],
                    ["chargedWeight", "Charged Weight", "text"],
                    ["rate", "Rate (Rs.)", "text"],
                    ["freightAmount", "Freight Charges (Rs.)", "text"],
                    ["mazdoorHireCharges", "Mazdoor Hire Charges (Rs.)", "text"],
                    ["handlingCharges", "Stationary / Handling (Rs.)", "text"],
                    ["riskDetentionCharges", "Risk & Detention (Rs.)", "text"],
                    ["totalFreightAmount", "Total Freight Amount (Rs.)", "text"],
                    ["thirdPartyName", "Third Party", "text"],
                  ] as Array<[keyof LrFormValues, string, string]>).map(([field, label, type]) => <label className="trips-lr-field" key={field}><span>{label}</span><input type={type} value={lrForm[field] ?? ""} onChange={(event) => updateLrForm(field, event.target.value)} /></label>)}
                  <label className="trips-lr-field trips-lr-field-wide"><span>Description (said to contain)</span><textarea value={lrForm.materialDescription} onChange={(event) => updateLrForm("materialDescription", event.target.value)} /></label>
                </div>
              </div>

              <div className="trips-lr-section">
                <h3>Insurance declaration</h3>
                <div className="trips-lr-grid">
                  <label className="trips-lr-field"><span>Insurance status</span><select value={lrForm.insuranceStatus ?? "not-insured"} onChange={(event) => updateLrForm("insuranceStatus", event.target.value)}><option value="not-insured">Consignment Not Insured</option><option value="insured">Consignment Insured</option></select></label>
                  {([
                    ["insuranceCompany", "Company Name"],
                    ["policyNumber", "Policy Number"],
                    ["riskAmount", "Risk Amount (Rs.)"],
                  ] as Array<[keyof LrFormValues, string]>).map(([field, label]) => <label className="trips-lr-field" key={field}><span>{label}</span><input value={lrForm[field] ?? ""} onChange={(event) => updateLrForm(field, event.target.value)} /></label>)}
                </div>
              </div>

              <DialogFooter><button type="button" className="create-cancel-button" onClick={() => { setLrTrip(null); setLrForm(null); }}>Cancel</button><button type="button" className="trips-pdf-download-button trips-pdf-download-button-green" onClick={handleDownloadLrPdf}><Download size={15} /> Download LR PDF</button></DialogFooter>
            </>}
          </DialogContent>
        </Dialog>
        {exporting && <div className="fixed inset-0 z-[100] flex cursor-wait flex-col items-center justify-center gap-3 bg-slate-900/20" role="status" aria-live="polite"><span className="trips-spinner" /><span className="rounded-md bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow">Preparing CSV download…</span></div>}
        <Dialog open={exportLimitExceeded !== null} onOpenChange={(open) => { if (!open) setExportLimitExceeded(null); }}>
          <DialogContent className="trips-pdf-dialog">
            <DialogHeader>
              <DialogTitle>Too many trips to download</DialogTitle>
              <DialogDescription>The current filters match {exportLimitExceeded} trips, but downloads are limited to {TRIPS_EXPORT_LIMIT.toLocaleString("en-IN")} trips at once. Narrow the date range or add filters, then download again.</DialogDescription>
            </DialogHeader>
            <DialogFooter><button type="button" className="trips-pdf-download-button" onClick={() => setExportLimitExceeded(null)}>Got it</button></DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </FleetLayout>
  );
}