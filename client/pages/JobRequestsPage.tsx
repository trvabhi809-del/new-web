import { ArrowRight, CheckCircle2, ClipboardList, Clock3, MapPin, Truck, UserRound, XCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { auditLogService } from "@/auditLogService";
import { DateRangeFilter, matchesDateFilter, type DateRange } from "@/components/DateRangeFilter";
import { getFleetUsers, getTrips, setJobRequestDecision, subscribeJobRequestDecisions, type JobRequestDecision, type TripRecord } from "@/firebase";
import type { AuditLog } from "@shared/api";
import { FleetLayout } from "./Index";

type JobRequestsPageProps = {
  onSignOut: () => void;
};

type RequestTab = "loading" | "unloading";

const REQUEST_TABS: { value: RequestTab; label: string }[] = [
  { value: "loading", label: "Loading Requests" },
  { value: "unloading", label: "Unloading Requests" },
];

function formatTimestamp(timestamp: string) {
  if (!timestamp) return "—";
  const parsed = new Date(timestamp.replace(" ", "T"));
  if (Number.isNaN(parsed.getTime())) return timestamp;
  return parsed.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function displayValue(value: string | null) {
  return value === null || value === "" ? "—" : value;
}

function formatAmount(value: string | number | undefined) {
  const amount = Number(value);
  return Number.isFinite(amount)
    ? `₹${amount.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`
    : "—";
}

export default function JobRequestsPage({ onSignOut }: JobRequestsPageProps) {
  const navigate = useNavigate();
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [trips, setTrips] = useState<TripRecord[]>([]);
  const [decisions, setDecisions] = useState<JobRequestDecision[]>([]);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [userNames, setUserNames] = useState<Map<string, string>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<RequestTab>("loading");
  const [dateFilter, setDateFilter] = useState("All dates");
  const [customDateRange, setCustomDateRange] = useState<DateRange | null>(null);
  const [dateMenuOpen, setDateMenuOpen] = useState(false);

  useEffect(() => {
    let active = true;
    Promise.all([auditLogService.getAllAuditLogs(), getTrips()])
      .then(([nextLogs, nextTrips]) => {
        if (active) {
          setLogs(nextLogs);
          setTrips(nextTrips);
        }
      })
      .catch((caughtError: unknown) => {
        if (active) setError(caughtError instanceof Error ? caughtError.message : "Job requests could not be loaded.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    getFleetUsers()
      .then((users) => {
        if (active) setUserNames(new Map(users.map((user) => [user.uid, user.displayName || user.email])));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => subscribeJobRequestDecisions(setDecisions, () => setDecisions([])), []);

  const decisionsByLogId = useMemo(() => new Map(decisions.map((decision) => [decision.auditLogId, decision])), [decisions]);
  const requests = useMemo(
    () => logs.filter((log) => log.point === tab && matchesDateFilter(log.timestamp.replace(" ", "T"), dateFilter, customDateRange)),
    [logs, tab, dateFilter, customDateRange],
  );
  const counts = useMemo(() => ({
    loading: logs.filter((log) => log.point === "loading").length,
    unloading: logs.filter((log) => log.point === "unloading").length,
  }), [logs]);
  const tripsByDocumentId = useMemo(() => new Map(trips.map((trip) => [trip.documentId || trip.id, trip])), [trips]);

  async function decide(log: AuditLog, status: JobRequestDecision["status"]) {
    if (!log.point) return;
    setSavingId(log.id);
    try {
      await setJobRequestDecision({ auditLogId: log.id, tripDocumentId: log.tripId, point: log.point, fieldChanged: log.fieldChanged, status });
    } catch (caughtError: unknown) {
      toast.error(caughtError instanceof Error ? caughtError.message : "Decision could not be saved.");
    } finally {
      setSavingId(null);
    }
  }

  return <FleetLayout onSignOut={onSignOut} activeNav="Job Requests">
    <div className="audit-logs-page trips-page">
      <div className="trips-page-header">
        <div>
          <div className="trips-breadcrumb"><span>Fleet Management</span><span>→</span><strong>Job Requests</strong></div>
          <h1>Job Requests</h1>
          <p>Review loading and unloading point changes and approve or reject each one.</p>
        </div>
      </div>
      <div className="job-request-toolbar">
        <div className="job-request-tabs" role="tablist" aria-label="Job request types">
          {REQUEST_TABS.map(({ value, label }) => <button key={value} type="button" role="tab" aria-selected={tab === value} className={tab === value ? "selected" : ""} onClick={() => setTab(value)}>{label} <span>({counts[value]})</span></button>)}
        </div>
        <DateRangeFilter activeFilter={dateFilter} customRange={customDateRange} isOpen={dateMenuOpen} onToggle={() => setDateMenuOpen((open) => !open)} onClose={() => setDateMenuOpen(false)} onQuickRange={(value) => { setDateFilter(value); setCustomDateRange(null); setDateMenuOpen(false); }} onApplyCustom={(range) => { setCustomDateRange(range); setDateFilter("Custom range"); setDateMenuOpen(false); }} />
      </div>
      <div className="job-request-list">
        {loading && <div className="trips-card trips-empty col-span-full"><span className="trips-spinner" />Loading job requests…</div>}
        {!loading && error && <div className="trips-card trips-empty col-span-full">{error}</div>}
        {!loading && !error && !requests.length && <div className="trips-card trips-empty col-span-full"><ClipboardList size={25} /><strong>{dateFilter === "All dates" ? `No ${tab} requests yet` : `No ${tab} requests in this date range`}</strong></div>}
        {!loading && requests.map((log) => {
          const decision = decisionsByLogId.get(log.id);
          const saving = savingId === log.id;
          const trip = tripsByDocumentId.get(log.tripId);
          const tripId = trip?.id || trip?.tripId?.toString() || log.tripId || "—";
          const loadingLocation = trip?.fromLocation || (log.point === "loading" ? displayValue(log.newValue) : displayValue(log.oldValue));
          const unloadingLocation = trip?.toLocation || (log.point === "unloading" ? displayValue(log.newValue) : displayValue(log.oldValue));
          const openTrip = () => {
            if (trip?.documentId) navigate(`/trips/${encodeURIComponent(trip.documentId)}/edit`);
          };
          const status = decision?.status || "pending";
          return <article
            key={log.id}
            className="job-request-card"
            role={trip?.documentId ? "link" : undefined}
            tabIndex={trip?.documentId ? 0 : undefined}
            onClick={openTrip}
            onKeyDown={(event) => {
              if (trip?.documentId && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                openTrip();
              }
            }}
          >
            <div className="job-request-card-main">
              <div className="job-request-card-icon"><Truck size={22} /></div>
              <div className="job-request-card-content">
                <div className="job-request-title-row">
                  <div>
                    <strong className="job-request-trip-id">Trip {tripId}</strong>
                    <div className="job-request-vehicle"><Truck size={15} /><strong>{trip?.vehicleNumber || "Vehicle not assigned"}</strong></div>
                  </div>
                  <span className={`job-request-status ${status}`}>
                    {status === "approved" ? <CheckCircle2 size={14} /> : status === "rejected" ? <XCircle size={14} /> : <Clock3 size={14} />}
                    {status === "approved" ? "Approved" : status === "rejected" ? "Rejected" : "Pending"}
                  </span>
                </div>
                <div className="job-request-booked-by"><UserRound size={14} />Booked by <strong>{trip?.userName || userNames.get(log.updatedBy) || log.updatedBy || "Not available"}</strong></div>
                <div className="job-request-route">
                  <div className="job-request-location"><MapPin size={15} /><span>{loadingLocation}</span></div>
                  <ArrowRight className="job-request-route-arrow" size={17} />
                  <div className="job-request-location"><MapPin size={15} /><span>{unloadingLocation}</span></div>
                </div>
                <div className="job-request-change">
                  <span>{log.fieldChanged || `${tab === "loading" ? "Loading" : "Unloading"} point`}</span>
                  <strong>{displayValue(log.oldValue)}</strong>
                  <ArrowRight size={13} />
                  <strong className="new-value">{displayValue(log.newValue)}</strong>
                </div>
                <div className="job-request-financials">
                  <span>Freight <strong>{formatAmount(trip?.freightAmount)}</strong></span>
                  <span>Trip expense <strong>{formatAmount(trip?.thirdPartyFreightAmount || trip?.bookingFreight)}</strong></span>
                  <span>Weight <strong>{trip?.weight ? `${trip.weight} ${trip.weightUnit || "tons"}` : "—"}</strong></span>
                  <span>Dimensions <strong>{trip?.materialDimensions || "—"}</strong></span>
                  <span>Start <strong>{trip?.deliveryDeadline ? formatTimestamp(trip.deliveryDeadline) : "—"}</strong></span>
                </div>
                <div className="job-request-card-footer">
                  <span>{userNames.get(log.updatedBy) || "1 request"} · {formatTimestamp(log.timestamp)}</span>
                  {!decision && <div className="job-request-actions" onClick={(event) => event.stopPropagation()}>
                    <button type="button" disabled={saving} onClick={() => void decide(log, "approved")} className="job-request-approve"><CheckCircle2 size={15} /> Approve</button>
                    <button type="button" disabled={saving} onClick={() => void decide(log, "rejected")} className="job-request-reject"><XCircle size={15} /> Reject</button>
                  </div>}
                  {decision && <div className="job-request-reason">{displayValue(log.comments)}</div>}
                </div>
              </div>
            </div>
          </article>;
        })}
      </div>
    </div>
  </FleetLayout>;
}
