import { CheckCircle2, ClipboardList, XCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { auditLogService } from "@/auditLogService";
import { DateRangeFilter, matchesDateFilter, type DateRange } from "@/components/DateRangeFilter";
import { getFleetUsers, setJobRequestDecision, subscribeJobRequestDecisions, type JobRequestDecision } from "@/firebase";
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

export default function JobRequestsPage({ onSignOut }: JobRequestsPageProps) {
  const [logs, setLogs] = useState<AuditLog[]>([]);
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
    auditLogService.getAllAuditLogs()
      .then((nextLogs) => {
        if (active) setLogs(nextLogs);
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
      <div className="grid gap-4 p-4 md:grid-cols-2 xl:grid-cols-3">
        {loading && <div className="trips-card trips-empty col-span-full"><span className="trips-spinner" />Loading job requests…</div>}
        {!loading && error && <div className="trips-card trips-empty col-span-full">{error}</div>}
        {!loading && !error && !requests.length && <div className="trips-card trips-empty col-span-full"><ClipboardList size={25} /><strong>{dateFilter === "All dates" ? `No ${tab} requests yet` : `No ${tab} requests in this date range`}</strong></div>}
        {!loading && requests.map((log) => {
          const decision = decisionsByLogId.get(log.id);
          const saving = savingId === log.id;
          return <article key={log.id} className="trips-card flex flex-col gap-4 p-4">
            <header className="flex items-center justify-between gap-2">
              <strong className="trip-id">Trip {log.tripId || "—"}</strong>
              <span className="text-xs opacity-70">{formatTimestamp(log.timestamp)}</span>
            </header>
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div><dt className="text-xs opacity-70">Field</dt><dd className="break-words">{log.fieldChanged || "—"}</dd></div>
              <div><dt className="text-xs opacity-70">Updated by</dt><dd className="break-words">{userNames.get(log.updatedBy) || log.updatedBy || "—"}</dd></div>
              <div><dt className="text-xs opacity-70">Old value</dt><dd className="break-words">{displayValue(log.oldValue)}</dd></div>
              <div><dt className="text-xs opacity-70">New value</dt><dd className="break-words">{displayValue(log.newValue)}</dd></div>
              <div className="col-span-2"><dt className="text-xs opacity-70">Reason</dt><dd className="break-words">{displayValue(log.comments)}</dd></div>
            </dl>
            <footer className="flex items-center gap-2">
              {decision ? <span className={decision.status === "approved" ? "rounded-md bg-emerald-100 px-3 py-1 text-sm font-medium text-emerald-800" : "rounded-md bg-red-100 px-3 py-1 text-sm font-medium text-red-800"}>{decision.status === "approved" ? "Approved" : "Rejected"}</span> : <>
                <button type="button" disabled={saving} onClick={() => void decide(log, "approved")} className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"><CheckCircle2 size={14} /> Approve</button>
                <button type="button" disabled={saving} onClick={() => void decide(log, "rejected")} className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"><XCircle size={14} /> Reject</button>
              </>}
            </footer>
          </article>;
        })}
      </div>
    </div>
  </FleetLayout>;
}
