import { FirebaseError } from "firebase/app";
import { Timestamp, collectionGroup, getDocs, type DocumentData } from "firebase/firestore";
import { listAll, ref } from "firebase/storage";
import { ChevronLeft, ChevronRight, Clock, Download, Phone, PhoneCall, PhoneIncoming, PhoneMissed, PhoneOutgoing, Play, Plus, RefreshCw, Calendar, Search, Smartphone, Trash2, Users, X, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { DateRangeFilter, matchesDateFilter, type DateRange } from "@/components/DateRangeFilter";
import { db, getDeviceNames, loadLeadTasks, storage, updateDeviceName, type LeadTask } from "@/firebase";
import { DEFAULT_LEAD_STATUS, addLeadStage, deleteLeadStage, useLeadStageGroups } from "@/lib/leadStages";
import { FleetLayout } from "./Index";

type SalesCallsPageProps = {
  onSignOut: () => void;
  view?: "leaderboard" | "reports" | "whatsapp";
};

type CallRecording = {
  path: string;
  deviceId: string;
  fileName: string;
  recordedAt: Date | null;
};

export type CallLog = {
  id: string;
  deviceId: string;
  data: DocumentData;
};

type CallLogGroup = {
  key: string;
  caller: string;
  phone: string;
  logs: CallLog[];
};

type Playback = {
  fileName: string;
  url: string;
};

type DeviceRow = {
  deviceId: string;
  calls: number;
  durationSeconds: number;
  sales: number;
  firstCall: number | null;
  lastCall: number | null;
  recordingCount: number;
};

const RECORDING_NAME_PATTERN = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\./;
const WHATSAPP_CALL_TYPE = "WhatsApp";
const LOG_DATE_FIELD_PATTERN = /(time|date|at|stamp)$/i;
export const DURATION_FIELD_PATTERN = /duration/i;
const SALE_FIELD_PATTERN = /sale/i;
export const CALL_DIRECTION_FIELD_PATTERN = /direction|type/i;
const CALL_TABLE_PAGE_SIZE = 20;

function parseRecordingDate(fileName: string) {
  const match = RECORDING_NAME_PATTERN.exec(fileName);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  return new Date(year, month - 1, day, hour, minute, second);
}

export function formatDateTime(date: Date) {
  return date.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatTime(value: number) {
  return new Date(value).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
}

function isTimestampLike(value: unknown): value is Timestamp | { seconds: number } {
  return value instanceof Timestamp || (typeof value === "object" && value !== null && "seconds" in value && typeof value.seconds === "number");
}

function isDateLike(value: unknown) {
  return isTimestampLike(value) || typeof value === "number" || (typeof value === "string" && !Number.isNaN(Date.parse(value)));
}

function toDate(value: unknown) {
  if (value instanceof Timestamp) return value.toDate();
  if (isTimestampLike(value)) return new Date(value.seconds * 1000);
  if (typeof value === "number") return new Date(value);
  return new Date(String(value));
}

export function toMillis(value: unknown) {
  return toDate(value).getTime();
}

export function recordingFileName(url: string) {
  const match = /\/o\/([^?]+)/.exec(url);
  if (!match) return url;
  return decodeURIComponent(match[1]).split("/").pop() || url;
}

export function formatLogValue(value: unknown, isDate = false) {
  if (value === null || value === undefined || value === "") return "—";
  if (isTimestampLike(value) || (isDate && isDateLike(value))) return formatDateTime(toDate(value));
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

async function loadRecordings(): Promise<CallRecording[]> {
  const root = await listAll(ref(storage, "call_recordings"));
  const folders = await Promise.all(root.prefixes.map(async (folder) => ({ deviceId: folder.name, result: await listAll(folder) })));
  return folders
    .flatMap(({ deviceId, result }) => result.items.map((item) => ({
      path: item.fullPath,
      deviceId,
      fileName: item.name,
      recordedAt: parseRecordingDate(item.name),
    })))
    .sort((first, second) => (second.recordedAt?.getTime() ?? 0) - (first.recordedAt?.getTime() ?? 0));
}

export async function loadCallLogs(): Promise<CallLog[]> {
  const snapshot = await getDocs(collectionGroup(db, "call_logs"));
  return snapshot.docs.map((document) => ({
    id: document.id,
    deviceId: document.ref.parent.parent?.id ?? "",
    data: document.data(),
  }));
}

async function loadWhatsappMessages(): Promise<CallLog[]> {
  const snapshot = await getDocs(collectionGroup(db, "whatsapp_messages"));
  return snapshot.docs.map((document) => {
    const data = document.data();
    return {
      id: document.id,
      deviceId: document.ref.parent.parent?.id ?? "",
      data: {
        callType: WHATSAPP_CALL_TYPE,
        callerName: data.chatName || (String(data.direction).startsWith("INCOMING") ? data.senderName : "") || "Unknown chat",
        timestamp: data.timestamp,
        direction: data.direction,
        messageText: data.messageText,
      },
    };
  });
}

export function findLogDateField(logs: CallLog[]) {
  const callTimeField = findFieldByCandidates(logs, CALL_TIME_FIELD_CANDIDATES);
  if (callTimeField) return callTimeField;
  for (const log of logs) {
    for (const [key, value] of Object.entries(log.data)) {
      if (LOG_DATE_FIELD_PATTERN.test(key) && !/sync/i.test(key) && isDateLike(value)) return key;
    }
  }
  return null;
}

export const CALLER_FIELD_CANDIDATES = ["callerName", "caller_name", "caller", "contactName", "contact_name", "name"];
const CALL_TIME_FIELD_CANDIDATES = ["timestamp", "callTime", "call_time", "callAt", "call_at", "startedAt", "started_at"];
export const PHONE_FIELD_CANDIDATES = ["phoneNumber", "phone_number", "phone", "contactNumber", "contact_number"];
export const RECORDING_FIELD_CANDIDATES = ["recordingUrl", "recording_url"];

function groupLogsByCustomer(logs: CallLog[], callerField: string | null, phoneField: string | null) {
  const groups = new Map<string, CallLogGroup>();
  for (const log of logs) {
    const caller = callerField ? formatLogValue(log.data[callerField]) : "—";
    const phone = phoneField ? formatLogValue(log.data[phoneField]) : "—";
    const key = phone.replace(/\D/g, "") || caller;
    const group = groups.get(key) ?? { key, caller: caller === "—" ? "" : caller, phone: phone === "—" ? "" : phone, logs: [] };
    group.logs.push(log);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function findFieldByCandidates(logs: CallLog[], candidates: string[]) {
  const keysByLowerCase = new Map<string, string>();
  logs.forEach((log) => Object.keys(log.data).forEach((key) => keysByLowerCase.set(key.toLowerCase(), key)));
  for (const candidate of candidates) {
    const key = keysByLowerCase.get(candidate.toLowerCase());
    if (key) return key;
  }
  return null;
}

export function findFieldKey(logs: CallLog[], pattern: RegExp) {
  for (const log of logs) {
    const key = Object.keys(log.data).find((candidate) => pattern.test(candidate));
    if (key) return key;
  }
  return null;
}

function isSaleValue(value: unknown) {
  return Boolean(value) && !(["0", "false", "no"].includes(String(value).toLowerCase()));
}

function formatDuration(seconds: number) {
  return `${Math.round(seconds / 60)}m`;
}

function initialsFor(text: string) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[1][0]}`.toUpperCase();
}

function TablePagination({ label, page, pageCount, total, onPageChange }: { label: string; page: number; pageCount: number; total: number; onPageChange: (page: number) => void }) {
  const first = (page - 1) * CALL_TABLE_PAGE_SIZE + 1;
  const last = Math.min(page * CALL_TABLE_PAGE_SIZE, total);
  return (
    <div className="trips-pagination" aria-label={`${label} pagination`}>
      <span>Showing {first}–{last} of {total} {label}</span>
      <div className="trips-pagination-controls">
        <button type="button" aria-label={`Previous ${label} page`} onClick={() => onPageChange(Math.max(1, page - 1))} disabled={page === 1}><ChevronLeft size={16} /></button>
        <span>Page {page} of {pageCount}</span>
        <button type="button" aria-label={`Next ${label} page`} onClick={() => onPageChange(Math.min(pageCount, page + 1))} disabled={page === pageCount}><ChevronRight size={16} /></button>
      </div>
    </div>
  );
}

type CallCategory = "all" | "incoming" | "outgoing" | "missed" | "connected" | "attempted";

const CALL_CATEGORY_LABELS: Record<CallCategory, string> = {
  all: "All Calls",
  incoming: "Incoming Calls",
  outgoing: "Outgoing Calls",
  missed: "Missed Calls",
  connected: "Connected Calls",
  attempted: "Attempted Calls",
};

function IncomingWhatsAppIcon({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M4 15a8 8 0 0 1 16 0" />
      <path d="M4 15v2a2 2 0 0 0 2 2h1v-4H5" />
      <path d="M20 15v2a2 2 0 0 1-2 2h-1v-4h2" />
      <path d="M15 19l4 3" />
      <path d="M19 19v3h-3" />
    </svg>
  );
}

function WhatsAppIcon({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 21l1.65-3.8a9 9 0 1 1 3.4 2.9L3 21" />
      <path transform="translate(6 6) scale(0.5)" d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
    </svg>
  );
}

function LeadStageSection() {
  const stageGroups = useLeadStageGroups();
  const [newLabel, setNewLabel] = useState("");
  const [error, setError] = useState("");

  const submit = async () => {
    try {
      await addLeadStage(newLabel);
      setNewLabel("");
      setError("");
    } catch (caughtError: unknown) {
      setError(caughtError instanceof Error ? caughtError.message : "Could not add status.");
    }
  };

  const remove = (label: string) => {
    deleteLeadStage(label).catch((caughtError: unknown) => {
      setError(caughtError instanceof Error ? caughtError.message : "Could not delete status.");
    });
  };

  return (
    <section className="flex flex-col rounded-lg border border-[#e2e7ec] bg-white">
      <h3 className="px-4 pt-4 text-sm font-semibold text-[#2e3a42]">Lead Stage</h3>
      {stageGroups.map((group) => (
        <div key={group.title} className="flex flex-col">
          <span className="border-t border-[#e2e7ec] px-4 pt-3 text-xs text-[#8a969e]">{group.title}</span>
          {group.stages.map((stage) => (
            <div key={stage.label} className="flex flex-col">
              <div className="flex items-center justify-between gap-4 px-4 py-3 text-sm">
                <span className="flex items-center gap-3 text-[#4b5963]">
                  <span className="h-3 w-3 rounded-sm" style={{ backgroundColor: stage.color }} />
                  {stage.label}
                </span>
                <span className="flex items-center gap-2">
                  <strong className="text-[#2e3a42]">0</strong>
                  {stage.label !== DEFAULT_LEAD_STATUS && (
                    <button
                      type="button"
                      aria-label={`Delete ${stage.label}`}
                      title="Delete status"
                      className="rounded p-1 text-[#8a969e] hover:bg-[#fdecef] hover:text-[#b4173f]"
                      onClick={() => remove(stage.label)}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                  <ChevronRight size={16} className="text-[#8a969e]" />
                </span>
              </div>
              {stage.reasons?.map((reason) => (
                <div key={reason} className="flex items-center justify-between gap-4 py-2 pl-10 pr-4 text-sm">
                  <span className="text-[#4b5963]">{reason}</span>
                  <span className="flex items-center gap-2">
                    <strong className="text-[#2e3a42]">0</strong>
                    <ChevronRight size={16} className="text-[#8a969e]" />
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      ))}
      <div className="border-t border-[#e2e7ec] px-4 py-3">
        <div className="flex items-center gap-2">
          <input
            className="min-w-0 flex-1 rounded-md border border-[#e2e7ec] px-2 py-1.5 text-sm text-[#2e3a42] outline-none focus:border-[#4b3c9a]"
            placeholder="Add status"
            aria-label="New status name"
            value={newLabel}
            onChange={(event) => {
              setNewLabel(event.target.value);
              setError("");
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <button
            type="button"
            aria-label="Add status"
            className="rounded-md bg-[#4b3c9a] p-1.5 text-white disabled:opacity-50"
            disabled={!newLabel.trim()}
            onClick={() => void submit()}
          >
            <Plus size={14} />
          </button>
        </div>
        {error && <p className="mt-1 text-xs text-[#b4173f]">{error}</p>}
      </div>
    </section>
  );
}

function LeaderboardRow({ icon: Icon, iconClassName = "text-[#4b3c9a]", label, value, secondary, onToggle, expanded = false, chevron = false }: { icon: LucideIcon | typeof WhatsAppIcon; iconClassName?: string; label: ReactNode; value: string; secondary?: string; onToggle?: () => void; expanded?: boolean; chevron?: boolean }) {
  const content = (
    <>
      <span className="flex items-center gap-3 text-[#4b5963]"><Icon size={16} className={iconClassName} />{label}</span>
      <span className="flex items-center gap-2"><strong className="text-[#2e3a42]">{value}</strong>{secondary && <span className="flex items-center gap-1 text-[#6f7e88]">(<Users size={12} />{secondary})</span>}{(onToggle || chevron) && <ChevronRight size={16} className={`text-[#8a969e] transition ${expanded ? "rotate-90" : ""}`} />}</span>
    </>
  );
  if (!onToggle) return <div className="flex items-center justify-between gap-4 border-t border-[#e2e7ec] px-4 py-3 text-sm">{content}</div>;
  return <button type="button" aria-expanded={expanded} onClick={onToggle} className="flex w-full items-center justify-between gap-4 border-t border-[#e2e7ec] px-4 py-3 text-left text-sm transition hover:bg-[#f7f9fb]">{content}</button>;
}

function LeaderboardStat({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex flex-col items-center gap-1 px-2">
      <strong className="text-xl font-semibold text-[#4b3c9a]">{value}</strong>
      <span className="text-[11px] text-[#8a969e]">{label}</span>
    </div>
  );
}

function downloadCsv(fileName: string, rows: (string | number)[][]) {
  const csv = rows.map((cells) => cells.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

function errorMessage(error: unknown) {
  if (error instanceof FirebaseError && (error.code === "permission-denied" || error.code === "storage/unauthorized")) return "You do not have permission to view sales calls.";
  return error instanceof Error ? error.message : "Sales calls could not be loaded.";
}

const SALES_CALL_PERIODS = [
  { label: "Day", filter: "Today" },
  { label: "Week", filter: "This week" },
  { label: "Month", filter: "This month" },
  { label: "Year", filter: "This year" },
];

export default function SalesCallsPage({ onSignOut, view = "leaderboard" }: SalesCallsPageProps) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [dateFilter, setDateFilter] = useState("Today");
  const [customDateRange, setCustomDateRange] = useState<DateRange | null>(null);
  const [dateMenuOpen, setDateMenuOpen] = useState(false);
  const [recordings, setRecordings] = useState<CallRecording[]>([]);
  const [logs, setLogs] = useState<CallLog[]>([]);
  const [whatsappLogs, setWhatsappLogs] = useState<CallLog[]>([]);
  const [leadTasks, setLeadTasks] = useState<LeadTask[]>([]);
  const [registeredDeviceIds, setRegisteredDeviceIds] = useState<string[]>([]);
  const [savedDeviceNames, setSavedDeviceNames] = useState<Record<string, string>>({});
  const [deviceNames, setDeviceNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [playback, setPlayback] = useState<Playback | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [deviceSearch, setDeviceSearch] = useState("");
  const [savingDeviceId, setSavingDeviceId] = useState<string | null>(null);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(() => searchParams.get("device"));
  const [logPage, setLogPage] = useState(1);
  const [callCategory, setCallCategory] = useState<CallCategory | null>(null);
  const [selectedCustomerKey, setSelectedCustomerKey] = useState<string | null>(null);
  const [expandedWhatsappGroups, setExpandedWhatsappGroups] = useState<Set<string>>(new Set());

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void Promise.all([loadRecordings(), loadCallLogs(), loadWhatsappMessages(), getDeviceNames(), loadLeadTasks().catch((): LeadTask[] => [])]).then(([nextRecordings, nextLogs, nextWhatsappLogs, nextDevices, nextTasks]) => {
      if (!active) return;
      setRecordings(nextRecordings);
      setLogs(nextLogs);
      setWhatsappLogs(nextWhatsappLogs);
      setLeadTasks(nextTasks);
      setRegisteredDeviceIds(nextDevices.deviceIds);
      setSavedDeviceNames(nextDevices.names);
      setDeviceNames(nextDevices.names);
    }).catch((caughtError) => {
      if (active) setError(errorMessage(caughtError));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [reloadKey]);

  useEffect(() => {
    if (!playback) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPlayback(null);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [playback]);

  const matchesSelectedDates = (value: unknown) => dateFilter === "All dates" || matchesDateFilter(value, dateFilter, customDateRange);

  const allLogs = useMemo(() => [...logs, ...whatsappLogs], [logs, whatsappLogs]);

  const logDateField = useMemo(() => findLogDateField(allLogs), [allLogs]);

  const logColumns = useMemo(() => {
    const keys = new Set<string>();
    allLogs.forEach((log) => Object.keys(log.data).forEach((key) => keys.add(key)));
    const columns = [...keys];
    if (logDateField && columns.includes(logDateField)) return [logDateField, ...columns.filter((key) => key !== logDateField)];
    return columns;
  }, [allLogs, logDateField]);

  const callerField = useMemo(() => findFieldByCandidates(allLogs, CALLER_FIELD_CANDIDATES), [allLogs]);
  const phoneField = useMemo(() => findFieldByCandidates(allLogs, PHONE_FIELD_CANDIDATES), [allLogs]);

  const recordingField = useMemo(() => findFieldByCandidates(allLogs, RECORDING_FIELD_CANDIDATES), [allLogs]);


  const dateScopedLogs = useMemo(
    () => logs.filter((log) => dateFilter === "All dates" || (logDateField !== null && matchesSelectedDates(log.data[logDateField]))),
    [customDateRange, dateFilter, logDateField, logs],
  );

  const dateScopedWhatsappLogs = useMemo(
    () => whatsappLogs.filter((log) => matchesSelectedDates(log.data.timestamp)),
    [customDateRange, dateFilter, whatsappLogs],
  );

  const durationField = useMemo(() => findFieldKey(logs, DURATION_FIELD_PATTERN), [logs]);
  const saleField = useMemo(() => findFieldKey(logs, SALE_FIELD_PATTERN), [logs]);
  const callDirectionField = useMemo(() => findFieldKey(logs, CALL_DIRECTION_FIELD_PATTERN), [logs]);

  const allDeviceIds = useMemo(
    () => [...new Set([...registeredDeviceIds, ...logs.map((log) => log.deviceId), ...recordings.map((recording) => recording.deviceId)])]
      .filter(Boolean)
      .sort(),
    [logs, recordings, registeredDeviceIds],
  );

  const deviceRows = useMemo<DeviceRow[]>(() => allDeviceIds.map((deviceId) => {
    const deviceLogs = dateScopedLogs.filter((log) => log.deviceId === deviceId);
    const times = logDateField ? deviceLogs.map((log) => toMillis(log.data[logDateField])).filter(Number.isFinite) : [];
    return {
      deviceId,
      calls: deviceLogs.length,
      durationSeconds: durationField ? deviceLogs.reduce((total, log) => total + (Number(log.data[durationField]) || 0), 0) : 0,
      sales: saleField ? deviceLogs.filter((log) => isSaleValue(log.data[saleField])).length : 0,
      firstCall: times.length ? Math.min(...times) : null,
      lastCall: times.length ? Math.max(...times) : null,
      recordingCount: recordings.filter((recording) => recording.deviceId === deviceId && matchesSelectedDates(recording.recordedAt?.toISOString() ?? null)).length,
    };
  }).sort((first, second) => second.calls - first.calls || first.deviceId.localeCompare(second.deviceId)),
  [allDeviceIds, customDateRange, dateFilter, dateScopedLogs, durationField, logDateField, recordings, saleField]);

  const downloadLeaderboard = () => {
    const header = ["Rank", "Device Name", "Device ID", "Calls", "Duration (min)", "Sales", "First Call", "Last Call"];
    const rows = deviceRows.map((row, index) => [
      index + 1,
      deviceNames[row.deviceId] ?? "",
      row.deviceId,
      row.calls,
      Math.round(row.durationSeconds / 60),
      row.sales,
      row.firstCall === null ? "" : formatDateTime(new Date(row.firstCall)),
      row.lastCall === null ? "" : formatDateTime(new Date(row.lastCall)),
    ]);
    downloadCsv(`sales-calls-leaderboard-${new Date().toISOString().slice(0, 10)}.csv`, [header, ...rows]);
  };

  const deviceLogs = (deviceId: string) => {
    const matched = [...dateScopedLogs, ...dateScopedWhatsappLogs].filter((log) => log.deviceId === deviceId);
    if (!logDateField) return matched;
    return [...matched].sort((first, second) => toMillis(second.data[logDateField]) - toMillis(first.data[logDateField]));
  };

  const downloadDeviceReport = (deviceId: string) => {
    const name = deviceNames[deviceId] || deviceId;
    const header = ["Device Name", "Device ID", ...logColumns];
    const rows = deviceLogs(deviceId).map((log) => [
      deviceNames[deviceId] ?? "",
      deviceId,
      ...logColumns.map((column) => formatLogValue(log.data[column], LOG_DATE_FIELD_PATTERN.test(column))),
    ]);
    downloadCsv(`call-report-${name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${new Date().toISOString().slice(0, 10)}.csv`, [header, ...rows]);
  };

  const saveDeviceName = async (deviceId: string) => {
    const name = (deviceNames[deviceId] ?? "").trim();
    if (name === (savedDeviceNames[deviceId] ?? "")) return;
    setSavingDeviceId(deviceId);
    setError("");
    try {
      await updateDeviceName(deviceId, name);
      setSavedDeviceNames((current) => ({ ...current, [deviceId]: name }));
      setDeviceNames((current) => ({ ...current, [deviceId]: name }));
    } catch (caughtError) {
      setError(caughtError instanceof FirebaseError && caughtError.code === "permission-denied"
        ? "You do not have permission to save device names."
        : "The device name could not be saved. Please try again.");
    } finally {
      setSavingDeviceId(null);
    }
  };

  const visibleDeviceRows = useMemo(() => {
    const query = deviceSearch.trim().toLowerCase();
    if (!query) return deviceRows;
    return deviceRows.filter((row) => [row.deviceId, deviceNames[row.deviceId] ?? ""].some((value) => value.toLowerCase().includes(query)));
  }, [deviceNames, deviceRows, deviceSearch]);

  const deviceTotals = useMemo(() => deviceRows.reduce(
    (totals, row) => ({
      calls: totals.calls + row.calls,
      durationSeconds: totals.durationSeconds + row.durationSeconds,
      sales: totals.sales + row.sales,
    }),
    { calls: 0, durationSeconds: 0, sales: 0 },
  ), [deviceRows]);

  const selectedRow = useMemo(
    () => deviceRows.find((row) => row.deviceId === selectedDeviceId) ?? (view === "leaderboard" ? deviceRows[0] : undefined) ?? null,
    [deviceRows, selectedDeviceId, view],
  );

  const selectedNameChanged = selectedRow
    ? (deviceNames[selectedRow.deviceId] ?? "").trim() !== (savedDeviceNames[selectedRow.deviceId] ?? "")
    : false;

  const profileLogs = selectedRow ? deviceLogs(selectedRow.deviceId).filter((log) => log.data.callType !== WHATSAPP_CALL_TYPE) : [];
  const profileLogGroups = groupLogsByCustomer(profileLogs, callerField, phoneField);
  const profileWhatsappLogs = selectedRow ? dateScopedWhatsappLogs.filter((log) => log.deviceId === selectedRow.deviceId) : [];
  const profileWhatsappGroups = groupLogsByCustomer(profileWhatsappLogs, callerField, phoneField);
  const callsWithDirection = (pattern: RegExp) => callDirectionField ? profileLogs.filter((log) => pattern.test(String(log.data[callDirectionField] ?? ""))) : [];
  const incomingCalls = callsWithDirection(/incom|inbound/i);
  const outgoingCalls = callsWithDirection(/outgo|outbound/i);
  const missedCalls = callsWithDirection(/miss/i);
  const connectedCalls = durationField ? profileLogs.filter((log) => (Number(log.data[durationField]) || 0) >= 1) : [];
  const contactCount = (logs: CallLog[]) => groupLogsByCustomer(logs, callerField, phoneField).length;
  const incomingWhatsappCount = profileWhatsappLogs.filter((log) => String(log.data.direction).startsWith("INCOMING")).length;
  const outgoingWhatsappCount = profileWhatsappLogs.length - incomingWhatsappCount;

  const categoryLogs = callCategory === "incoming" ? incomingCalls
    : callCategory === "outgoing" ? outgoingCalls
    : callCategory === "missed" ? missedCalls
    : callCategory === "connected" ? connectedCalls
    : profileLogs;
  const categoryGroups = groupLogsByCustomer(categoryLogs, callerField, phoneField);
  const selectedCustomer = categoryGroups.find((group) => group.key === selectedCustomerKey) ?? null;
  const logPageCount = Math.max(1, Math.ceil(categoryGroups.length / CALL_TABLE_PAGE_SIZE));
  const paginatedLogGroups = categoryGroups.slice((logPage - 1) * CALL_TABLE_PAGE_SIZE, logPage * CALL_TABLE_PAGE_SIZE);

  useEffect(() => {
    setLogPage(1);
    setCallCategory(null);
    setSelectedCustomerKey(null);
    setExpandedWhatsappGroups(new Set());
  }, [selectedDeviceId, dateFilter, customDateRange]);

  useEffect(() => { setLogPage((page) => Math.min(page, logPageCount)); }, [logPageCount]);

  const dateNavigationState = { dateFilter, customDateRange };
  const openFilterPage = () => navigate("/sales-calls/filters", { state: dateNavigationState });

  const taskAssigneeName = selectedRow ? savedDeviceNames[selectedRow.deviceId] || selectedRow.deviceId : "";
  const deviceTasks = selectedRow ? leadTasks.filter((task) => task.assignee === taskAssigneeName && matchesSelectedDates(task.createdAt)) : [];
  const taskCounts = {
    late: deviceTasks.filter((task) => task.status === "Pending" && task.dueAt < Date.now()).length,
    pending: deviceTasks.filter((task) => task.status === "Pending" && task.dueAt >= Date.now()).length,
    done: deviceTasks.filter((task) => task.status === "Closed").length,
    created: deviceTasks.length,
  };
  const openTasksPage = () => navigate("/sales-calls/filters", { state: { ...dateNavigationState, assigneeId: selectedRow?.deviceId } });

  const toggleWhatsappGroup = (key: string) => setExpandedWhatsappGroups((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const renderChat = (messages: CallLog[]) => <div className="flex flex-col gap-2 bg-[#f5f7f4] p-3">
    {[...messages].sort((first, second) => toMillis(first.data.timestamp) - toMillis(second.data.timestamp)).map((message) => {
      const outgoing = !String(message.data.direction).startsWith("INCOMING");
      return <div key={`${message.deviceId}/${message.id}`} className={`flex ${outgoing ? "justify-end" : "justify-start"}`}>
        <div className={`max-w-[70%] rounded-lg px-3 py-2 text-sm shadow-sm ${outgoing ? "bg-[#dcf8c6]" : "bg-white"} text-[#2e3a42]`}>
          <p className="whitespace-pre-wrap break-words">{formatLogValue(message.data.messageText)}</p>
          <span className="mt-1 block text-right text-[10px] text-[#8a969e]">{formatLogValue(message.data.timestamp, true)}</span>
        </div>
      </div>;
    })}
  </div>;

  const renderActivityRow = (log: CallLog) => {
    const recordingUrl = recordingField ? log.data[recordingField] : null;
    const duration = durationField ? Number(log.data[durationField]) || 0 : 0;
    return <div key={`${log.deviceId}/${log.id}`} className="flex items-center gap-3 border-t border-[#e2e7ec] px-4 py-3 text-sm">
      <Phone size={16} className="flex-none text-[#4b3c9a]" />
      <div className="min-w-0 flex-1">
        <div className="truncate font-semibold text-[#2e3a42]">{callDirectionField ? formatLogValue(log.data[callDirectionField]) : "Call"}</div>
        <div className="text-xs text-[#6f7e88]">{duration ? `${duration} sec` : "No duration"}</div>
      </div>
      <span className="flex-none text-xs text-[#6f7e88]">{logDateField ? formatLogValue(log.data[logDateField], true) : "—"}</span>
      {typeof recordingUrl === "string" && recordingUrl && <button type="button" className="trips-user-filter-trigger" onClick={() => setPlayback({ fileName: recordingFileName(recordingUrl), url: recordingUrl })} aria-label={`Play recording ${recordingFileName(recordingUrl)}`}><Play size={14} /> Play</button>}
    </div>;
  };

  if (loading) {
    return (
      <FleetLayout onSignOut={onSignOut} activeNav="Sales Calls">
        <div className="sales-calls-page trips-page sales-calls-loading">
          <span className="trips-spinner" />
          <strong>Loading sales calls…</strong>
          <span>Fetching calls, devices and tasks.</span>
        </div>
      </FleetLayout>
    );
  }

  return (
    <FleetLayout onSignOut={onSignOut} activeNav="Sales Calls">
      <div className={`sales-calls-page trips-page ${view === "leaderboard" ? "sales-calls-leaderboard" : ""} ${view === "leaderboard" && callCategory ? "sales-calls-category-open" : ""}`}>
        <div className="trips-page-header">
          <div>
            <div className="trips-breadcrumb"><span>Fleet Management</span><span>→</span><strong>Sales Calls</strong>{view === "reports" && <><span>→</span><strong>Report Download</strong></>}{view === "whatsapp" && <><span>→</span><strong>WhatsApp Chats</strong></>}</div>
            <h1>{view === "reports" ? "Call Reports" : view === "whatsapp" ? "WhatsApp Chats" : "Leaderboard"}{view !== "reports" && view !== "whatsapp" ? null : <span className="trips-count">({deviceRows.length})</span>}<button type="button" aria-label="Refresh" title="Refresh" className="ml-2 inline-flex align-middle text-[#4b3c9a] disabled:opacity-50" onClick={() => setReloadKey((key) => key + 1)} disabled={loading}><RefreshCw size={18} className={loading ? "animate-spin" : undefined} /></button></h1>
            <p>{view === "reports" ? "Call report for each device, with its ID and a download link." : view === "whatsapp" ? "WhatsApp chats for the selected device, grouped by chat." : "Call activity for each device. Select a device to view its calls, and enter a name to identify it."}</p>
          </div>
          <div className="sales-calls-header-actions">
            {view === "reports" && <button className="trips-primary-button" type="button" onClick={downloadLeaderboard} disabled={loading || !deviceRows.length}>
              <Download size={15} /> Leaderboard CSV
            </button>}
          </div>
        </div>

        <section className="trips-card">
          <div className="sales-calls-period-tabs" role="tablist" aria-label="Period">
            {SALES_CALL_PERIODS.map(({ label, filter }) => (
              <button
                key={label}
                type="button"
                role="tab"
                aria-selected={dateFilter === filter}
                className={dateFilter === filter ? "active" : ""}
                onClick={() => { setDateFilter(filter); setCustomDateRange(null); setDateMenuOpen(false); }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="trips-toolbar sales-calls-toolbar">
            <DateRangeFilter
              activeFilter={dateFilter}
              customRange={customDateRange}
              isOpen={dateMenuOpen}
              onToggle={() => setDateMenuOpen((open) => !open)}
              onClose={() => setDateMenuOpen(false)}
              onQuickRange={(value) => { setDateFilter(value); setCustomDateRange(null); setDateMenuOpen(false); }}
              onApplyCustom={(range) => { setCustomDateRange(range); setDateFilter("Custom range"); setDateMenuOpen(false); }}
            />
          </div>

          {error && <div className="trips-error"><span>{error}</span><button type="button" onClick={() => setReloadKey((key) => key + 1)}>Try again</button></div>}

          {view === "whatsapp" ? <div className="flex min-w-0 flex-col gap-4 p-4">
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className="trips-user-filter-trigger" onClick={() => navigate("/sales-calls")}><ChevronLeft size={14} /> Back to leaderboard</button>
              {selectedRow && <strong className="min-w-0 truncate text-sm text-[#2e3a42]">{deviceNames[selectedRow.deviceId] || selectedRow.deviceId}</strong>}
            </div>
            {selectedRow ? <section className="flex flex-col rounded-lg border border-[#e2e7ec] bg-white">
              <h3 className="px-4 pt-4 text-sm font-semibold text-[#2e3a42]">WhatsApp chats ({profileWhatsappGroups.length})</h3>
              {!profileWhatsappGroups.length && <div className="trips-empty"><WhatsAppIcon size={25} /><strong>No WhatsApp activity</strong><span>No WhatsApp calls or messages for this device in the selected date range.</span></div>}
              {profileWhatsappGroups.map((group) => {
                const open = expandedWhatsappGroups.has(group.key);
                return <div key={group.key} className="border-t border-[#e2e7ec]">
                  <button type="button" aria-expanded={open} onClick={() => toggleWhatsappGroup(group.key)} className="flex w-full items-center gap-3 px-4 py-3 text-left text-sm transition hover:bg-[#f7f9fb]">
                    <ChevronRight size={14} className={`text-[#8a969e] transition ${open ? "rotate-90" : ""}`} />
                    <strong className="min-w-0 truncate text-[#2e3a42]">{group.caller || group.phone || "Unknown chat"}</strong>
                    <span className="ml-auto flex-none text-xs text-[#6f7e88]">{group.logs.length} {group.logs.length === 1 ? "item" : "items"}</span>
                  </button>
                  {open && renderChat(group.logs)}
                </div>;
              })}
            </section> : <div className="trips-empty"><WhatsAppIcon size={25} /><strong>No device selected</strong><span>Open a device from the leaderboard to view its WhatsApp chats.</span></div>}
          </div> : view === "reports" ? <div className="flex flex-col gap-4 p-4">
            <label className="sales-calls-search">
              <Search size={16} />
              <input value={deviceSearch} onChange={(event) => setDeviceSearch(event.target.value)} placeholder="Search by device name or ID" />
            </label>
            <div className="grid grid-cols-3 divide-x divide-[#e2e7ec] rounded-lg border border-[#e2e7ec] bg-white py-4">
              <LeaderboardStat value={String(deviceTotals.calls)} label="Calls" />
              <LeaderboardStat value={durationField ? formatDuration(deviceTotals.durationSeconds) : "—"} label="Duration" />
              <LeaderboardStat value={saleField ? String(deviceTotals.sales) : "0"} label="Sales" />
            </div>
            {!visibleDeviceRows.length && <div className="trips-empty"><Smartphone size={25} /><strong>{deviceRows.length ? "No devices match your search" : "No devices yet"}</strong><span>{deviceRows.length ? "Try a different name or ID." : "Devices appear here once they are registered or have call logs."}</span></div>}
            <div className="trips-table-wrap">
              <table className="trips-table">
                <thead>
                  <tr><th>Rank</th><th>Device Name</th><th>Device ID</th><th>Calls</th><th>Duration</th><th>Sales</th><th>Call Report</th></tr>
                </thead>
                <tbody>
                  {visibleDeviceRows.map((row) => <tr key={row.deviceId}>
                    <td>#{deviceRows.indexOf(row) + 1}</td>
                    <td><strong>{deviceNames[row.deviceId] || "—"}</strong></td>
                    <td><code className="font-mono text-xs">{row.deviceId}</code></td>
                    <td>{row.calls}</td>
                    <td>{durationField ? formatDuration(row.durationSeconds) : "—"}</td>
                    <td>{saleField ? row.sales : 0}</td>
                    <td><button type="button" className="sales-calls-report-link" disabled={!row.calls} onClick={() => downloadDeviceReport(row.deviceId)}><Download size={13} /> Download CSV</button></td>
                  </tr>)}
                </tbody>
              </table>
            </div>
          </div> : <div className="sales-calls-body grid grid-cols-1 gap-4 p-4 lg:grid-cols-[340px_minmax(0,1fr)]">
            <div className="sales-calls-left flex min-w-0 flex-col gap-3">
              <section className="flex flex-col gap-3 rounded-lg border border-[#e2e7ec] bg-white p-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-[#2e3a42]">Total Stats</h3>
                  <span className="rounded-full bg-[#eee9fb] px-2.5 py-0.5 text-[11px] font-semibold text-[#4b3c9a]">Team size: {deviceRows.length}</span>
                </div>
                <div className="grid grid-cols-3 divide-x divide-[#e2e7ec]">
                  <LeaderboardStat value={String(deviceTotals.calls)} label="Calls" />
                  <LeaderboardStat value={durationField ? formatDuration(deviceTotals.durationSeconds) : "—"} label="Duration" />
                  <LeaderboardStat value={saleField ? String(deviceTotals.sales) : "0"} label="Sales" />
                </div>
              </section>
              <label className="sales-calls-search">
                <Search size={16} />
                <input value={deviceSearch} onChange={(event) => setDeviceSearch(event.target.value)} placeholder="Search by device name or ID" />
              </label>
              {!visibleDeviceRows.length && <div className="trips-empty"><Smartphone size={25} /><strong>{deviceRows.length ? "No devices match your search" : "No devices yet"}</strong><span>{deviceRows.length ? "Try a different name or ID." : "Devices appear here once they are registered or have call logs."}</span></div>}
              {visibleDeviceRows.map((row) => {
                const rank = deviceRows.indexOf(row) + 1;
                const name = deviceNames[row.deviceId] ?? "";
                const isSelected = selectedRow?.deviceId === row.deviceId;
                return (
                  <div
                    key={row.deviceId}
                    role="button"
                    tabIndex={0}
                    aria-pressed={isSelected}
                    className={`flex cursor-pointer flex-col gap-3 rounded-lg border bg-white p-4 transition hover:border-[#4b3c9a] ${isSelected ? "border-[#4b3c9a] ring-2 ring-[#eee9fb]" : "border-[#e2e7ec]"}`}
                    onClick={() => setSelectedDeviceId(row.deviceId)}
                    onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) setSelectedDeviceId(row.deviceId); }}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <span className="flex h-10 w-10 flex-none items-center justify-center rounded-full bg-[#eee9fb] text-sm font-semibold text-[#4b3c9a]">{initialsFor(name || row.deviceId)}</span>
                        <div className="min-w-0">
                          <strong className="block truncate text-sm text-[#2e3a42]">{name || "Unnamed device"}</strong>
                          <small className="block truncate font-mono text-[11px] text-[#8a969e]">{row.deviceId}</small>
                        </div>
                      </div>
                      <div className="flex-none text-right text-[11px] text-[#6f7e88]">
                        <div>First Call: <span className="text-[#2e3a42]">{row.firstCall === null ? "—" : formatTime(row.firstCall)}</span></div>
                        <div>Last Call: <span className="text-[#2e3a42]">{row.lastCall === null ? "—" : formatTime(row.lastCall)}</span></div>
                      </div>
                    </div>
                    <div className="grid grid-cols-3 divide-x divide-[#e2e7ec]">
                      <LeaderboardStat value={String(row.calls)} label="Calls" />
                      <LeaderboardStat value={durationField ? formatDuration(row.durationSeconds) : "—"} label="Duration" />
                      <LeaderboardStat value={saleField ? String(row.sales) : "0"} label="Sales" />
                    </div>
                    <span className={`self-start rounded px-2 py-0.5 text-[11px] font-semibold ${rank === 1 ? "bg-[#fbe9a6] text-[#8a6d00]" : "bg-[#f1f3f5] text-[#6f7e88]"}`}>#{rank}</span>
                  </div>
                );
              })}
            </div>

            {selectedRow && callCategory ? <div className="sales-calls-right flex min-w-0 flex-col gap-4">
              {selectedCustomer ? <>
                <div className="flex flex-wrap items-center gap-3">
                  <button type="button" className="trips-user-filter-trigger" onClick={() => setSelectedCustomerKey(null)}><ChevronLeft size={14} /> Back to {CALL_CATEGORY_LABELS[callCategory]}</button>
                </div>
                <section className="flex flex-col rounded-lg border border-[#e2e7ec] bg-white">
                  <div className="flex items-center gap-4 p-4">
                    <span className="flex h-12 w-12 flex-none items-center justify-center rounded-full bg-[#eee9fb] text-sm font-semibold text-[#4b3c9a]">{initialsFor(selectedCustomer.caller || selectedCustomer.phone || "?")}</span>
                    <div className="min-w-0">
                      <strong className="block truncate text-sm text-[#2e3a42]">{selectedCustomer.caller || selectedCustomer.phone || "Unknown caller"}</strong>
                      {selectedCustomer.caller && selectedCustomer.phone && <small className="block truncate text-xs text-[#8a969e]">{selectedCustomer.phone}</small>}
                    </div>
                  </div>
                  <h3 className="border-t border-[#e2e7ec] px-4 py-3 text-sm font-semibold text-[#2e3a42]">Activity History ({selectedCustomer.logs.length})</h3>
                  {selectedCustomer.logs.map(renderActivityRow)}
                </section>
              </> : <>
                <div className="flex flex-wrap items-center gap-3">
                  <button type="button" className="trips-user-filter-trigger" onClick={() => setCallCategory(null)}><ChevronLeft size={14} /> Back to leaderboard</button>
                  <strong className="min-w-0 truncate text-sm text-[#2e3a42]">{deviceNames[selectedRow.deviceId] || selectedRow.deviceId}</strong>
                </div>
                <section className="flex flex-col gap-2">
                  <h3 className="text-sm font-semibold text-[#2e3a42]">{CALL_CATEGORY_LABELS[callCategory]} ({categoryLogs.length})</h3>
                  <div className="trips-table-wrap">
                    <table className="trips-table">
                      <thead>
                        <tr><th>Name</th><th>Phone Number</th><th>Calls</th><th>Last Call</th><th>Assignee</th></tr>
                      </thead>
                      <tbody>
                        {!categoryGroups.length && <tr><td colSpan={5} className="trips-empty"><PhoneCall size={25} /><strong>No calls found</strong><span>No calls in this category for this device in the selected date range.</span></td></tr>}
                        {paginatedLogGroups.map((group) => <tr key={group.key} role="button" tabIndex={0} className="cursor-pointer hover:bg-[#f7f9fb]" onClick={() => setSelectedCustomerKey(group.key)} onKeyDown={(event) => { if (event.key === "Enter") setSelectedCustomerKey(group.key); }}>
                          <td className="font-semibold text-[#4b3c9a]">{group.caller || "Unknown caller"}</td>
                          <td>{group.phone || "—"}</td>
                          <td>{group.logs.length}</td>
                          <td>{logDateField ? formatLogValue(group.logs[0].data[logDateField], true) : "—"}</td>
                          <td><span className="flex items-center gap-2"><span className="flex h-6 w-6 flex-none items-center justify-center rounded-full bg-[#eee9fb] text-[10px] font-semibold text-[#4b3c9a]">{initialsFor(deviceNames[selectedRow.deviceId] || selectedRow.deviceId)}</span>{deviceNames[selectedRow.deviceId] || selectedRow.deviceId}</span></td>
                        </tr>)}
                      </tbody>
                    </table>
                  </div>
                  {categoryGroups.length > 0 && <TablePagination label="customers" page={logPage} pageCount={logPageCount} total={categoryGroups.length} onPageChange={setLogPage} />}
                </section>
              </>}
            </div> : selectedRow ? <div className="sales-calls-right flex min-w-0 flex-col gap-4">
            <section className="flex flex-col gap-4 rounded-lg border border-[#e2e7ec] bg-white p-4">
              <div className="flex items-center gap-4">
                <span className="flex h-14 w-14 flex-none items-center justify-center rounded-full bg-[#eee9fb] text-base font-semibold text-[#4b3c9a]">{initialsFor(deviceNames[selectedRow.deviceId] || selectedRow.deviceId)}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      className="min-w-[200px] flex-1 rounded-md border border-[#e2e7ec] bg-white px-3 py-1.5 text-sm text-[#2e3a42] outline-none transition placeholder:text-[#a6b0b7] focus:border-[#4b3c9a] focus:ring-2 focus:ring-[#eee9fb]"
                      value={deviceNames[selectedRow.deviceId] ?? ""}
                      placeholder="Enter device name"
                      aria-label={`Name for device ${selectedRow.deviceId}`}
                      onChange={(event) => setDeviceNames((current) => ({ ...current, [selectedRow.deviceId]: event.target.value }))}
                      onKeyDown={(event) => { if (event.key === "Enter") void saveDeviceName(selectedRow.deviceId); }}
                    />
                    {selectedNameChanged && <button
                      type="button"
                      className="trips-primary-button"
                      onClick={() => void saveDeviceName(selectedRow.deviceId)}
                      disabled={savingDeviceId === selectedRow.deviceId}
                    >
                      {savingDeviceId === selectedRow.deviceId ? "Saving…" : "Save name"}
                    </button>}
                  </div>
                  <small className="mt-1 block truncate font-mono text-xs text-[#8a969e]">{selectedRow.deviceId}</small>
                </div>
              </div>
            </section>
            <section className="flex flex-col rounded-lg border border-[#e2e7ec] bg-white">
              <LeaderboardRow icon={PhoneCall} label="First Call" value={selectedRow.firstCall === null ? "—" : formatDateTime(new Date(selectedRow.firstCall))} />
              <LeaderboardRow icon={PhoneCall} label="Last Call" value={selectedRow.lastCall === null ? "—" : formatDateTime(new Date(selectedRow.lastCall))} />
              <LeaderboardRow icon={Phone} label="All Calls" value={String(selectedRow.calls)} secondary={String(profileLogGroups.length)} onToggle={openFilterPage} />
              <LeaderboardRow icon={PhoneIncoming} label="Incoming Calls" value={String(incomingCalls.length)} onToggle={openFilterPage} />
              <LeaderboardRow icon={PhoneOutgoing} label="Outgoing Calls" value={String(outgoingCalls.length)} onToggle={openFilterPage} />
              <LeaderboardRow icon={PhoneMissed} label="Missed Calls" value={String(missedCalls.length)} secondary={String(contactCount(missedCalls))} onToggle={openFilterPage} />
              <LeaderboardRow icon={PhoneCall} label={<>Connected Calls <small className="text-[#8a969e]">(≥1 sec)</small></>} value={String(connectedCalls.length)} secondary={String(contactCount(connectedCalls))} onToggle={openFilterPage} />
              <LeaderboardRow icon={Phone} label="Attempted Calls" value={String(selectedRow.calls)} secondary={String(contactCount(profileLogs))} onToggle={openFilterPage} />
              <LeaderboardRow icon={Clock} label="Total Duration" value={durationField ? formatDuration(selectedRow.durationSeconds) : "—"} chevron />
            </section>
            <section className="flex flex-col rounded-lg border border-[#e2e7ec] bg-white">
              <h3 className="px-4 pt-4 text-sm font-semibold text-[#2e3a42]">Tasks</h3>
              <LeaderboardRow icon={Clock} iconClassName="text-[#b4173f]" label="Late" value={String(taskCounts.late)} onToggle={openTasksPage} />
              <LeaderboardRow icon={Calendar} label="Pending" value={String(taskCounts.pending)} onToggle={openTasksPage} />
              <LeaderboardRow icon={Calendar} label="Done" value={String(taskCounts.done)} onToggle={openTasksPage} />
              <LeaderboardRow icon={Calendar} label="Created" value={String(taskCounts.created)} onToggle={openTasksPage} />
            </section>
            <section className="flex flex-col rounded-lg border border-[#e2e7ec] bg-white">
              <h3 className="px-4 pt-4 text-sm font-semibold text-[#2e3a42]">WhatsApp</h3>
              <LeaderboardRow icon={IncomingWhatsAppIcon} label="Incoming WhatsApp" value={String(incomingWhatsappCount)} />
              <LeaderboardRow icon={WhatsAppIcon} label="Outgoing WhatsApp" value={String(outgoingWhatsappCount)} />
            </section>
            <LeadStageSection />
          </div> : <div className="trips-empty"><Smartphone size={25} /><strong>Select a device</strong><span>Choose a device to see its calls and recordings.</span></div>}
          </div>}
        </section>

        {playback && <div className="sales-call-modal-backdrop" onClick={() => setPlayback(null)}>
          <div className="sales-call-modal" role="dialog" aria-modal="true" aria-label="Call recording" onClick={(event) => event.stopPropagation()}>
            <div className="sales-call-modal-header">
              <strong>{playback.fileName}</strong>
              <button type="button" aria-label="Close recording" onClick={() => setPlayback(null)}><X size={16} /></button>
            </div>
            <audio controls autoPlay src={playback.url} />
          </div>
        </div>}
      </div>
    </FleetLayout>
  );
}
