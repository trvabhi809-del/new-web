import { Bell, Calendar, Check, CheckSquare, ChevronDown, ChevronLeft, ChevronRight, Clock, GripVertical, MessageCircle, MessageSquare, Pencil, Phone, PhoneIncoming, PhoneOutgoing, Plus, RefreshCw, Search, SlidersHorizontal, Star, StickyNote, Trash2, Truck, UserRound, X, Flag, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { DateRangeFilter, matchesDateFilter, type DateRange } from "@/components/DateRangeFilter";

function toDatetimeLocalValue(date: Date) {
  const offsetMs = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
}

const FOLLOWUP_DELAY_MS: Record<string, number> = { "5 min": 5 * 60000, "15 min": 15 * 60000, "1 hr": 60 * 60000 };

function formatTaskDay(date: Date) {
  const day = date.getDate();
  const suffix = day % 10 === 1 && day !== 11 ? "st" : day % 10 === 2 && day !== 12 ? "nd" : day % 10 === 3 && day !== 13 ? "rd" : "th";
  return `${day}${suffix} ${date.toLocaleDateString("en-GB", { month: "short", year: "2-digit" })}`;
}

function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).map((part) => part[0]).join("").slice(0, 2).toUpperCase() || "?";
}

function currentUserName() {
  const user = auth.currentUser;
  return user?.displayName?.trim() || user?.email?.split("@")[0] || "Fleet user";
}

function taskPersonName(name: string) {
  return name === "Me" || !name ? currentUserName() : name;
}

function formatTaskDateTime(date: Date) {
  return `${date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })} ${date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "2-digit" })}`;
}

function TaskDetailRow({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-[#eef1f3] pb-3">
      <span className="flex items-center gap-2 text-[#5f6b73]"><Icon size={16} />{label}</span>
      <span className="text-right text-[#2e3a42]">{children}</span>
    </div>
  );
}
import { auth, addLeadNote, addLeadTask, deleteLeadTask, findTripDocumentIdByTripId, getDeviceNames, leadPhoneKey, saveLeadProfileField, subscribeToLeadNotes, subscribeToLeadProfileFields, subscribeToLeadTasks, subscribeToLeadTripEvents, updateLeadTask, type LeadNote, type LeadTask, type LeadTripEvent } from "@/firebase";
import { DEFAULT_LEAD_STATUS, findStageColor, useLeadStageGroups } from "@/lib/leadStages";
import { FleetLayout } from "./Index";
import { toast } from "sonner";
import {
  CALL_DIRECTION_FIELD_PATTERN,
  CALLER_FIELD_CANDIDATES,
  DURATION_FIELD_PATTERN,
  PHONE_FIELD_CANDIDATES,
  RECORDING_FIELD_CANDIDATES,
  findFieldByCandidates,
  findFieldKey,
  findLogDateField,
  formatDateTime,
  formatLogValue,
  loadCallLogs,
  toMillis,
  type CallLog,
} from "./SalesCallsPage";

const SAVED_FILTERS = [
  "All Active Leads",
  "All Leads",
  "Leads Assigned To Me",
  "My Leads",
  "Leaderboard DAY Connected Calls",
  "3 rd party filter list",
  "PAYMENT FOLLOWUP LIST",
  "quotations sent list",
];

const LEAD_COLUMN_LABELS = [
  "Name",
  "Status",
  "Rating",
  "Assignee",
  "Created On",
  "Alternate Phone",
  "Area Names",
  "Bill type",
  "City Name",
  "Company Name",
  "Customer Type",
  "Email",
  "From service states",
  "Invoice Amount",
  "Modified On",
  "Other Details",
  "Pending Amount",
  "Phone",
  "Reference",
  "Service cities",
  "State Name",
  "To service states",
  "TRIP ID",
  "Unique Lead ID",
  "Vehicle Location",
  "Vehicle Type",
];
const DEFAULT_LEAD_COLUMNS = ["Name", "Status", "Assignee", "Created On"];
const MAX_LEAD_COLUMNS = 12;
const PROFILE_VISIBLE_FIELDS = 8;
const PROFILE_FIELD_LABELS = ["Customer Type", "Vehicle Type", "Vehicle Location", "Company Name", "Alternate Phone", "Invoice Amount", "Pending Amount", "Email", "City Name", "Area Names", "Reference", "Unique Lead ID", "Modified On"];
const PROFILE_ACTION_CLASS = "flex flex-col items-center gap-1.5 hover:text-[#3b6fd0]";
const LEAD_PAGE_SIZE = 20;
const ACTIVITY_PAGE_SIZE = 20;

type LeadColumn = { key: string; label: string; render: (lead: Lead) => ReactNode };
function statusBadgeStyle(color: string): CSSProperties {
  return { backgroundColor: `${color}1a`, color };
}

type Lead = {
  key: string;
  name: string;
  phone: string;
  deviceId: string;
  calls: CallLog[];
  firstMs: number;
  lastMs: number;
};

type CallFields = {
  callerField: string | null;
  phoneField: string | null;
  dateField: string | null;
  durationField: string | null;
  directionField: string | null;
  recordingField: string | null;
};

type LeadsFiltersPageProps = {
  onSignOut: () => void;
};

function findCallFields(logs: CallLog[]): CallFields {
  return {
    callerField: findFieldByCandidates(logs, CALLER_FIELD_CANDIDATES),
    phoneField: findFieldByCandidates(logs, PHONE_FIELD_CANDIDATES),
    dateField: findLogDateField(logs),
    durationField: findFieldKey(logs, DURATION_FIELD_PATTERN),
    directionField: findFieldKey(logs, CALL_DIRECTION_FIELD_PATTERN),
    recordingField: findFieldByCandidates(logs, RECORDING_FIELD_CANDIDATES),
  };
}

function logMillis(log: CallLog, dateField: string | null) {
  return dateField && log.data[dateField] ? toMillis(log.data[dateField]) || 0 : 0;
}

function clean(value: string) {
  return value === "—" ? "" : value;
}

function buildLeads(logs: CallLog[], fields: CallFields) {
  const sorted = [...logs].sort((first, second) => logMillis(second, fields.dateField) - logMillis(first, fields.dateField));
  const groups = new Map<string, Lead>();

  for (const log of sorted) {
    const phone = clean(fields.phoneField ? formatLogValue(log.data[fields.phoneField]) : "");
    const name = clean(fields.callerField ? formatLogValue(log.data[fields.callerField]) : "");
    const key = phone.replace(/\D/g, "") || name || `${log.deviceId}/${log.id}`;
    const millis = logMillis(log, fields.dateField);
    const existing = groups.get(key);

    if (existing) {
      existing.calls.push(log);
      existing.firstMs = millis;
      existing.name ||= name;
      existing.phone ||= phone;
    } else {
      groups.set(key, { key, name, phone, deviceId: log.deviceId, calls: [log], firstMs: millis, lastMs: millis });
    }
  }

  return [...groups.values()];
}

function timeAgo(millis: number) {
  if (!millis) return "—";
  const minutes = Math.max(0, Date.now() - millis) / 60000;
  if (minutes < 60) return `${Math.floor(minutes)}m ago`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / (60 * 24))}d ago`;
}

function normalizeFieldName(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function callFieldValue(lead: Lead, label: string, dateField: string | null): ReactNode {
  const normalized = normalizeFieldName(label);
  for (const log of lead.calls) {
    const key = Object.keys(log.data).find((candidate) => normalizeFieldName(candidate) === normalized);
    const value = key ? log.data[key] : undefined;
    if (key && value !== undefined && value !== null && value !== "") return formatLogValue(value, key === dateField);
  }
  return "--";
}


type ActivityItem =
  | { kind: "call"; key: string; ms: number; log: CallLog }
  | { kind: "note"; key: string; ms: number; note: LeadNote }
  | { kind: "trip"; key: string; ms: number; event: LeadTripEvent }
  | { kind: "task"; key: string; ms: number; task: LeadTask };

function directionIcon(direction: string) {
  if (/incom|inbound/i.test(direction)) return PhoneIncoming;
  if (/outgo|outbound/i.test(direction)) return PhoneOutgoing;
  return Phone;
}

function useDismissOnOutsidePointer(open: boolean, setOpen: (open: boolean) => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const dismissOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && ref.current?.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", dismissOnOutsidePointer, true);
    return () => document.removeEventListener("pointerdown", dismissOnOutsidePointer, true);
  }, [open, setOpen]);
  return ref;
}

export default function LeadsFiltersPage({ onSignOut }: LeadsFiltersPageProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const [activeFilter, setActiveFilter] = useState("All Leads");
  const [dateFilter, setDateFilter] = useState<string>((location.state as { dateFilter?: string } | null)?.dateFilter ?? "All dates");
  const [customDateRange, setCustomDateRange] = useState<DateRange | null>((location.state as { customDateRange?: DateRange | null } | null)?.customDateRange ?? null);
  const [dateMenuOpen, setDateMenuOpen] = useState(false);
  const [activityDateMenuOpen, setActivityDateMenuOpen] = useState(false);
  const [columnMenuOpen, setColumnMenuOpen] = useState(false);
  const [columnSearch, setColumnSearch] = useState("");
  const [visibleColumnKeys, setVisibleColumnKeys] = useState<string[]>(DEFAULT_LEAD_COLUMNS);
  const [draggedColumnKey, setDraggedColumnKey] = useState<string | null>(null);
  const [assigneeMenuOpen, setAssigneeMenuOpen] = useState(false);
  const [assigneeSearch, setAssigneeSearch] = useState("");
  const [selectedAssignees, setSelectedAssignees] = useState<string[]>(() => {
    const assigneeId = (location.state as { assigneeId?: string } | null)?.assigneeId;
    return assigneeId ? [assigneeId] : [];
  });
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  const [selectedStatuses, setSelectedStatuses] = useState<string[]>(["Payment Followup"]);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [filterSearch, setFilterSearch] = useState("");
  const [leadSearch, setLeadSearch] = useState("");
  const [leadPage, setLeadPage] = useState(1);
  const [selectedLeadKey, setSelectedLeadKey] = useState<string | null>(null);
  const [activityPage, setActivityPage] = useState(1);
  const [showAllProfileFields, setShowAllProfileFields] = useState(false);
  const [leadStatuses, setLeadStatuses] = useState<Record<string, string>>({});
  const [statusPickerOpen, setStatusPickerOpen] = useState(false);
  const stageGroups = useLeadStageGroups();
  const [logs, setLogs] = useState<CallLog[]>([]);
  const [deviceNames, setDeviceNames] = useState<Record<string, string>>({});
  const [deviceIds, setDeviceIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [taskOpen, setTaskOpen] = useState(false);
  const [followupOpen, setFollowupOpen] = useState(false);
  const [followupDelay, setFollowupDelay] = useState<string | null>(null);
  const [followupCustomAt, setFollowupCustomAt] = useState("");
  const [followupNote, setFollowupNote] = useState("");
  const [followupAssignee, setFollowupAssignee] = useState<{ id: string; name: string } | null>(null);
  const [followupAssigneeOpen, setFollowupAssigneeOpen] = useState(false);
  const [followupAssigneeSearch, setFollowupAssigneeSearch] = useState("");
  const [selectedLeadTasks, setSelectedLeadTasks] = useState<LeadTask[]>([]);
  const [taskError, setTaskError] = useState("");
  const [activeTab, setActiveTab] = useState<"history" | "task">("history");
  const [viewingTaskId, setViewingTaskId] = useState<string | null>(null);
  const [confirmingTaskDelete, setConfirmingTaskDelete] = useState(false);
  useEffect(() => setConfirmingTaskDelete(false), [viewingTaskId]);
  const [openTaskSections, setOpenTaskSections] = useState<Record<"late" | "active" | "closed", boolean>>({ late: false, active: true, closed: false });
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteError, setNoteError] = useState("");
  const [leadNotes, setLeadNotes] = useState<LeadNote[]>([]);
  const [leadTripEvents, setLeadTripEvents] = useState<LeadTripEvent[]>([]);
  const [profileFieldOverrides, setProfileFieldOverrides] = useState<Record<string, string>>({});
  const [editingProfileField, setEditingProfileField] = useState<string | null>(null);
  const [profileFieldDraft, setProfileFieldDraft] = useState("");
  const [profileFieldError, setProfileFieldError] = useState("");
  const [tripOpenError, setTripOpenError] = useState("");
  const cancelProfileFieldEditRef = useRef(false);
  const filterMenuRef = useDismissOnOutsidePointer(filterMenuOpen, setFilterMenuOpen);
  const assigneeMenuRef = useDismissOnOutsidePointer(assigneeMenuOpen, setAssigneeMenuOpen);
  const statusMenuRef = useDismissOnOutsidePointer(statusMenuOpen, setStatusMenuOpen);
  const columnMenuRef = useDismissOnOutsidePointer(columnMenuOpen, setColumnMenuOpen);
  const followupAssigneeRef = useDismissOnOutsidePointer(followupAssigneeOpen, setFollowupAssigneeOpen);

  useEffect(() => {
    setTaskOpen(false);
    setFollowupOpen(false);
    setFollowupDelay(null);
    setFollowupCustomAt("");
    setFollowupNote("");
    setFollowupAssignee(null);
    setFollowupAssigneeOpen(false);
    setFollowupAssigneeSearch("");
    setActiveTab("history");
    setViewingTaskId(null);
    setNoteOpen(false);
    setNoteDraft("");
    setNoteError("");
    setLeadNotes([]);
    setLeadTripEvents([]);
    setSelectedLeadTasks([]);
    setTaskError("");
    if (!selectedLeadKey) return;
    const unsubscribeNotes = subscribeToLeadNotes(selectedLeadKey, setLeadNotes, (caughtError) => setNoteError(caughtError.message));
    const phoneKey = leadPhoneKey(selectedLeadKey);
    const unsubscribeTripEvents = phoneKey ? subscribeToLeadTripEvents(phoneKey, setLeadTripEvents, (caughtError) => setNoteError(caughtError.message)) : undefined;
    const unsubscribeTasks = subscribeToLeadTasks(selectedLeadKey, setSelectedLeadTasks, (caughtError) => setTaskError(caughtError.message));
    return () => {
      unsubscribeNotes();
      unsubscribeTripEvents?.();
      unsubscribeTasks();
    };
  }, [selectedLeadKey]);

  useEffect(() => {
    setProfileFieldOverrides({});
    setEditingProfileField(null);
    setProfileFieldError("");
    if (!selectedLeadKey) return;
    return subscribeToLeadProfileFields(selectedLeadKey, setProfileFieldOverrides, (caughtError) => setProfileFieldError(caughtError.message));
  }, [selectedLeadKey]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void Promise.all([loadCallLogs(), getDeviceNames()]).then(([nextLogs, nextDevices]) => {
      if (!active) return;
      setLogs(nextLogs);
      setDeviceNames(nextDevices.names);
      setDeviceIds(nextDevices.deviceIds);
    }).catch((caughtError: unknown) => {
      if (active) setError(caughtError instanceof Error ? caughtError.message : "Could not load call logs.");
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [reloadKey]);

  const fields = useMemo(() => findCallFields(logs), [logs]);
  const leads = useMemo(() => buildLeads(logs, fields), [logs, fields]);

  const visibleFilters = SAVED_FILTERS.filter((name) => name.toLowerCase().includes(filterSearch.trim().toLowerCase()));

  const dateLeads = useMemo(() => {
    if (dateFilter === "All dates") return leads;
    const dateField = fields.dateField;
    if (!dateField) return [];
    return leads.filter((lead) => lead.calls.some((log) => matchesDateFilter(log.data[dateField], dateFilter, customDateRange)));
  }, [customDateRange, dateFilter, fields.dateField, leads]);

  const matchesSelectedDates = (value: unknown) =>
    dateFilter === "All dates" || matchesDateFilter(value, dateFilter, customDateRange);

  const applyQuickDateRange = (value: string) => {
    setDateFilter(value);
    setCustomDateRange(null);
    setDateMenuOpen(false);
    setActivityDateMenuOpen(false);
    setLeadPage(1);
    setActivityPage(1);
  };

  const applyCustomDateRange = (range: DateRange) => {
    setCustomDateRange(range);
    setDateFilter("Custom range");
    setDateMenuOpen(false);
    setActivityDateMenuOpen(false);
    setLeadPage(1);
    setActivityPage(1);
  };

  const assigneeOptions = useMemo(() => {
    const ids = [...new Set([...deviceIds, ...logs.map((log) => log.deviceId)].filter(Boolean))].sort();
    return ids.map((id) => ({ id, name: deviceNames[id] || id }));
  }, [deviceIds, deviceNames, logs]);

  const visibleAssigneeOptions = assigneeOptions.filter((option) =>
    `${option.name} ${option.id}`.toLowerCase().includes(assigneeSearch.trim().toLowerCase()),
  );

  const visibleFollowupAssigneeOptions = assigneeOptions.filter((option) =>
    `${option.name} ${option.id}`.toLowerCase().includes(followupAssigneeSearch.trim().toLowerCase()),
  );

  const filteredLeads = useMemo(() => {
    const query = leadSearch.trim().toLowerCase();
    return dateLeads.filter((lead) => {
      if (selectedAssignees.length && !selectedAssignees.includes(lead.deviceId)) return false;
      if (selectedStatuses.length && !selectedStatuses.includes(leadStatuses[lead.key] ?? DEFAULT_LEAD_STATUS)) return false;
      if (!query) return true;
      return lead.name.toLowerCase().includes(query) || lead.phone.toLowerCase().includes(query);
    });
  }, [dateLeads, leadSearch, leadStatuses, selectedAssignees, selectedStatuses]);

  const toggleAssignee = (id: string) => {
    setSelectedAssignees((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));
    setLeadPage(1);
  };

  const toggleStatus = (label: string) => {
    setSelectedStatuses((current) => (current.includes(label) ? current.filter((value) => value !== label) : [...current, label]));
    setLeadPage(1);
  };

  useEffect(() => {
    const labels = new Set(stageGroups.flatMap((group) => group.stages.map((stage) => stage.label)));
    setLeadStatuses((existing) => {
      const next = Object.fromEntries(Object.entries(existing).filter(([, status]) => labels.has(status)));
      return Object.keys(next).length === Object.keys(existing).length ? existing : next;
    });
    setSelectedStatuses((current) => current.filter((label) => labels.has(label)));
  }, [stageGroups]);

  const pageCount = Math.max(1, Math.ceil(filteredLeads.length / LEAD_PAGE_SIZE));
  const currentPage = Math.min(leadPage, pageCount);
  const pageStart = (currentPage - 1) * LEAD_PAGE_SIZE;
  const pageLeads = filteredLeads.slice(pageStart, pageStart + LEAD_PAGE_SIZE);
  const selectedLead = leads.find((lead) => lead.key === selectedLeadKey) ?? null;
  const selectedIndex = selectedLead ? filteredLeads.findIndex((lead) => lead.key === selectedLead.key) : -1;

  const selectedTasks = selectedLeadTasks;
  const viewingTask = selectedTasks.find((task) => task.id === viewingTaskId) ?? null;

  const updateViewingTask = (patch: Partial<Pick<LeadTask, "note" | "priority" | "dueAt" | "status">>) => {
    if (!selectedLead || !viewingTask) return;
    setTaskError("");
    updateLeadTask(selectedLead.key, viewingTask.id, patch).catch((caughtError: unknown) => {
      setTaskError(caughtError instanceof Error ? caughtError.message : "Could not update task.");
    });
  };
  const followupDueAt = followupDelay === "Custom"
    ? (followupCustomAt ? new Date(followupCustomAt).getTime() : null)
    : followupDelay && FOLLOWUP_DELAY_MS[followupDelay] ? Date.now() + FOLLOWUP_DELAY_MS[followupDelay] : null;
  const canCreateFollowup = followupDueAt !== null && followupDueAt > Date.now();

  const createFollowupTask = async () => {
    if (!selectedLead || followupDueAt === null || !canCreateFollowup) return;
    setTaskError("");
    try {
      await addLeadTask(selectedLead.key, { dueAt: followupDueAt, note: followupNote.trim(), assignee: followupAssignee?.name ?? currentUserName(), creator: currentUserName(), priority: "None", status: "Pending" });
    } catch (caughtError: unknown) {
      setTaskError(caughtError instanceof Error ? caughtError.message : "Could not create task.");
      return;
    }
    setTaskOpen(false);
    setFollowupOpen(false);
    setFollowupDelay(null);
    setFollowupCustomAt("");
    setFollowupNote("");
  };

  const activityItems = useMemo<ActivityItem[]>(() => {
    if (!selectedLead) return [];
    const callItems: ActivityItem[] = selectedLead.calls.map((log) => {
      const ms = fields.dateField ? toMillis(log.data[fields.dateField]) : 0;
      return { kind: "call", key: `${log.deviceId}/${log.id}`, ms: Number.isNaN(ms) ? 0 : ms, log };
    });
    const noteItems: ActivityItem[] = leadNotes.map((note) => ({ kind: "note", key: `note-${note.id}`, ms: note.createdAt, note }));
    const tripItems: ActivityItem[] = leadTripEvents.map((event) => ({ kind: "trip", key: `trip-${event.id}`, ms: event.createdAt, event }));
    const taskItems: ActivityItem[] = selectedTasks.map((task) => ({ kind: "task", key: `task-${task.id}`, ms: task.createdAt, task }));
    return [...noteItems, ...tripItems, ...taskItems, ...callItems].sort((a, b) => b.ms - a.ms);
  }, [selectedLead, leadNotes, leadTripEvents, fields.dateField, selectedTasks]);

  const visibleActivityItems = activityItems.filter((item) => matchesSelectedDates(item.ms));
  const activityPageCount = Math.max(1, Math.ceil(visibleActivityItems.length / ACTIVITY_PAGE_SIZE));
  const currentActivityPage = Math.min(activityPage, activityPageCount);
  const activityStart = (currentActivityPage - 1) * ACTIVITY_PAGE_SIZE;
  const pageActivityItems = visibleActivityItems.slice(activityStart, activityStart + ACTIVITY_PAGE_SIZE);

  const dateFilteredTasks = selectedTasks.filter((task) => matchesSelectedDates(task.createdAt));
  const sortedTasks = [...dateFilteredTasks].sort((a, b) => a.dueAt - b.dueAt);
  const lateTasks = sortedTasks.filter((task) => task.status === "Pending" && task.dueAt < Date.now());
  const activeTasks = sortedTasks.filter((task) => task.status === "Pending" && task.dueAt >= Date.now());
  const closedTasks = sortedTasks.filter((task) => task.status === "Closed");
  const taskGridClass = "grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-3 px-5";

  const renderTaskSection = (sectionKey: "late" | "active" | "closed", label: string, tasks: LeadTask[], tone: string) => {
    const open = openTaskSections[sectionKey];
    return (
      <div className="border-b border-[#eef1f3]">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpenTaskSections((current) => ({ ...current, [sectionKey]: !current[sectionKey] }))}
          className="flex w-full items-center gap-2 px-5 py-3 text-left"
        >
          <ChevronDown size={14} className={`text-[#5f6b73] transition-transform ${open ? "" : "-rotate-90"}`} />
          <span className={`rounded px-2 py-0.5 text-[11px] font-semibold ${tone}`}>{label} ({tasks.length})</span>
        </button>
        {open && tasks.map((task) => (
          <div key={task.id} className={`${taskGridClass} border-t border-[#eef1f3] py-3 text-sm text-[#2e3a42]`}>
            <div className="flex min-w-0 items-center gap-2">
              <Clock size={16} className="shrink-0 text-[#4b3c9a]" />
              <span className="truncate">{task.note || "Follow-up call"}</span>
            </div>
            <span title={taskPersonName(task.assignee)} className="flex h-7 w-7 items-center justify-center rounded-full bg-[#ebe7fb] text-xs font-semibold text-[#4b3c9a]">{initials(taskPersonName(task.assignee))}</span>
            <span className="text-xs text-[#5f6b73]">{formatTaskDateTime(new Date(task.dueAt))}</span>
            <span className="flex items-center gap-1 text-xs text-[#5f6b73]"><Flag size={14} />{task.priority}</span>
            <span className={`text-xs font-semibold ${task.status === "Closed" ? "text-[#15803d]" : "text-[#ca8a04]"}`}>{task.status.toUpperCase()}</span>
            <button type="button" className="text-xs font-medium text-[#4b3c9a] underline underline-offset-2" onClick={() => setViewingTaskId(task.id)}>View task</button>
          </div>
        ))}
      </div>
    );
  };

  useEffect(() => {
    setActivityPage(1);
  }, [selectedLeadKey]);

  const saveLeadNote = async () => {
    if (!selectedLeadKey || !noteDraft.trim()) return;
    setNoteSaving(true);
    setNoteError("");
    try {
      await addLeadNote(selectedLeadKey, noteDraft.trim());
      setNoteDraft("");
      setNoteOpen(false);
    } catch (caughtError: unknown) {
      setNoteError(caughtError instanceof Error ? caughtError.message : "Could not save note.");
    } finally {
      setNoteSaving(false);
    }
  };
  const profileFields = selectedLead
    ? [
        { label: "Phone", value: selectedLead.phone, editable: false },
        ...PROFILE_FIELD_LABELS.map((label) => ({
          label,
          value: label in profileFieldOverrides ? profileFieldOverrides[label] : String(callFieldValue(selectedLead, label, fields.dateField)),
          editable: true,
        })),
      ]
    : [];

  const startEditingProfileField = (label: string, value: string) => {
    cancelProfileFieldEditRef.current = false;
    setProfileFieldError("");
    setProfileFieldDraft(value === "--" ? "" : value);
    setEditingProfileField(label);
  };

  const commitProfileField = async (label: string, initialValue: string) => {
    setEditingProfileField(null);
    const nextValue = profileFieldDraft.trim();
    if (!selectedLeadKey || nextValue === initialValue.trim()) return;
    try {
      await saveLeadProfileField(selectedLeadKey, label, nextValue);
    } catch (caughtError: unknown) {
      setProfileFieldError(caughtError instanceof Error ? caughtError.message : "Could not save field.");
    }
  };

  const leadAssignee = (lead: Lead) => deviceNames[lead.deviceId] || lead.deviceId;

  const renderLeadCell = (lead: Lead, label: string): ReactNode => {
    switch (label) {
      case "Name":
        return <span className="font-medium text-[#3b3b9a]">{lead.name || lead.phone || "--"}</span>;
      case "Status": {
        const status = leadStatuses[lead.key] ?? DEFAULT_LEAD_STATUS;
        return <span className="rounded-md px-2 py-0.5 text-xs font-medium" style={statusBadgeStyle(findStageColor(stageGroups, status))}>{status}</span>;
      }
      case "Rating":
        return <Star size={14} className="text-[#8a969e]" />;
      case "Assignee":
        return leadAssignee(lead);
      case "Created On":
        return timeAgo(lead.firstMs);
      case "Phone":
        return lead.phone || "--";
      default:
        return callFieldValue(lead, label, fields.dateField);
    }
  };

  const leadColumns: LeadColumn[] = LEAD_COLUMN_LABELS.map((label) => ({
    key: label,
    label,
    render: (lead) => renderLeadCell(lead, label),
  }));

  const visibleColumns = visibleColumnKeys
    .map((key) => leadColumns.find((column) => column.key === key))
    .filter((column): column is LeadColumn => Boolean(column));
  const columnSearchQuery = columnSearch.trim().toLowerCase();
  const matchingColumns = leadColumns.filter((column) => column.label.toLowerCase().includes(columnSearchQuery));

  const toggleColumn = (key: string) => {
    setVisibleColumnKeys((current) => {
      if (current.includes(key)) return current.filter((existing) => existing !== key);
      return current.length >= MAX_LEAD_COLUMNS ? current : [...current, key];
    });
  };

  const moveColumn = (targetKey: string) => {
    if (!draggedColumnKey || draggedColumnKey === targetKey) return;
    setVisibleColumnKeys((current) => {
      const from = current.indexOf(draggedColumnKey);
      const to = current.indexOf(targetKey);
      if (from < 0 || to < 0) return current;
      const next = [...current];
      next.splice(from, 1);
      next.splice(to, 0, draggedColumnKey);
      return next;
    });
  };

  return (
    <FleetLayout onSignOut={onSignOut} activeNav="Sales Calls">
      <div className="leads-filters-page flex min-h-0 flex-1 flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <div ref={filterMenuRef} className="relative">
            <button type="button" className="flex items-center gap-2 text-lg font-semibold text-[#2e3a42]" onClick={() => setFilterMenuOpen((open) => !open)}>
              {activeFilter} <ChevronDown size={16} />
            </button>
            {filterMenuOpen && (
              <div className="absolute left-0 top-full z-20 mt-2 w-72 rounded-lg border border-[#e2e7ec] bg-white p-2 shadow-lg">
                <label className="mb-2 flex items-center gap-2 rounded-md border border-[#e2e7ec] px-2 py-1.5">
                  <Search size={14} className="text-[#8a969e]" />
                  <input
                    className="w-full bg-transparent text-sm outline-none"
                    placeholder="Search filter"
                    value={filterSearch}
                    onChange={(event) => setFilterSearch(event.target.value)}
                  />
                </label>
                {visibleFilters.map((name) => (
                  <button
                    key={name}
                    type="button"
                    className={`block w-full rounded-md px-3 py-2 text-left text-sm ${name === activeFilter ? "bg-[#f1f3f5] font-medium" : "text-[#2e3a42] hover:bg-[#f7f8fa]"}`}
                    onClick={() => {
                      setActiveFilter(name);
                      setFilterMenuOpen(false);
                      setFilterSearch("");
                    }}
                  >
                    {name}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button type="button" aria-label="Edit filter" title="Edit filter" className="rounded p-1 text-[#8a969e] hover:bg-[#f1f3f5]"><Pencil size={14} /></button>
          <button type="button" aria-label="Refresh" title="Refresh" className="rounded p-1 text-[#8a969e] hover:bg-[#f1f3f5]" onClick={() => setReloadKey((key) => key + 1)}><RefreshCw size={14} /></button>
          <button type="button" aria-label="Create filter" title="Create filter" className="rounded p-1 text-[#8a969e] hover:bg-[#f1f3f5]"><Plus size={14} /></button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex min-w-[260px] flex-1 items-center gap-2 rounded-md border border-[#e2e7ec] bg-white px-3 py-1.5">
            <span className="text-xs text-[#5f6b73]">Name</span>
            <Search size={14} className="text-[#8a969e]" />
            <input
              className="w-full bg-transparent text-sm outline-none"
              placeholder="Search lead"
              value={leadSearch}
              onChange={(event) => {
                setLeadSearch(event.target.value);
                setLeadPage(1);
              }}
            />
          </label>
          <div ref={assigneeMenuRef} className="relative">
            <button type="button" className="flex items-center gap-2 rounded-md border border-[#e2e7ec] bg-white px-3 py-1.5 text-sm text-[#2e3a42]" onClick={() => setAssigneeMenuOpen((open) => !open)}>
              <UserRound size={14} /> Assignee{selectedAssignees.length ? ` (${selectedAssignees.length})` : ""} <ChevronDown size={14} />
            </button>
            {assigneeMenuOpen && (
              <div className="absolute left-0 top-full z-30 mt-2 w-72 rounded-lg border border-[#e2e7ec] bg-white p-3 shadow-lg">
                <div className="mb-2 flex items-center justify-between text-sm font-semibold text-[#2e3a42]">
                  <span>Assignees ({selectedAssignees.length}/{assigneeOptions.length})</span>
                  {selectedAssignees.length > 0 && (
                    <button type="button" className="text-xs font-normal text-[#3b6fd0]" onClick={() => { setSelectedAssignees([]); setLeadPage(1); }}>Clear</button>
                  )}
                </div>
                <label className="mb-2 flex items-center gap-2 rounded-md border border-[#e2e7ec] px-2 py-1.5">
                  <Search size={14} className="text-[#8a969e]" />
                  <input
                    className="w-full bg-transparent text-sm outline-none"
                    placeholder="Search users by name or ID"
                    value={assigneeSearch}
                    onChange={(event) => setAssigneeSearch(event.target.value)}
                  />
                </label>
                <div className="max-h-72 overflow-y-auto">
                  {visibleAssigneeOptions.map((option) => (
                    <label key={option.id} className="flex items-center gap-2 rounded px-1 py-1.5 text-sm text-[#2e3a42] hover:bg-[#f7f8fa]">
                      <input type="checkbox" checked={selectedAssignees.includes(option.id)} onChange={() => toggleAssignee(option.id)} />
                      <span className="truncate">{option.name}</span>
                      {option.name !== option.id && <span className="ml-auto truncate text-xs text-[#8a969e]">{option.id}</span>}
                    </label>
                  ))}
                  {!visibleAssigneeOptions.length && <p className="px-1 py-2 text-sm text-[#8a969e]">No users found</p>}
                </div>
              </div>
            )}
          </div>
          <div ref={statusMenuRef} className="relative">
            <button type="button" className="flex items-center gap-2 rounded-md border border-[#e2e7ec] bg-white px-3 py-1.5 text-sm text-[#2e3a42]" onClick={() => setStatusMenuOpen((open) => !open)}>
              Status{selectedStatuses.length ? ` (${selectedStatuses.length})` : ""} <ChevronDown size={14} />
            </button>
            {statusMenuOpen && (
              <div className="absolute left-0 top-full z-30 mt-2 max-h-96 w-72 overflow-y-auto rounded-lg border border-[#e2e7ec] bg-white p-3 shadow-lg">
                <div className="mb-2 flex items-center justify-between text-sm font-semibold text-[#2e3a42]">
                  <span>Lead stages</span>
                  {selectedStatuses.length > 0 && (
                    <button type="button" className="text-xs font-normal text-[#3b6fd0]" onClick={() => { setSelectedStatuses([]); setLeadPage(1); }}>Clear</button>
                  )}
                </div>
                {stageGroups.map((group) => (
                  <div key={group.title} className="mb-2">
                    <div className="px-1 pb-1 text-xs font-semibold uppercase text-[#8a969e]">{group.title}</div>
                    {group.stages.map((stage) => (
                      <label key={stage.label} className="flex items-center gap-2 rounded px-1 py-1.5 text-sm text-[#2e3a42] hover:bg-[#f7f8fa]">
                        <input type="checkbox" checked={selectedStatuses.includes(stage.label)} onChange={() => toggleStatus(stage.label)} />
                        <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: stage.color }} />
                        {stage.label}
                      </label>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>
          <DateRangeFilter
            activeFilter={dateFilter}
            customRange={customDateRange}
            isOpen={dateMenuOpen}
            onToggle={() => setDateMenuOpen((open) => !open)}
            onClose={() => setDateMenuOpen(false)}
            onQuickRange={applyQuickDateRange}
            onApplyCustom={applyCustomDateRange}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-3 text-sm text-[#5f6b73]">
          <span>{filteredLeads.length ? `${pageStart + 1}-${Math.min(pageStart + LEAD_PAGE_SIZE, filteredLeads.length)} of ${filteredLeads.length}` : "0 of 0"}</span>
          <button type="button" aria-label="Previous page" className="rounded p-1 hover:bg-[#f1f3f5] disabled:opacity-40" disabled={currentPage <= 1} onClick={() => setLeadPage(currentPage - 1)}><ChevronLeft size={14} /></button>
          <button type="button" aria-label="Next page" className="rounded p-1 hover:bg-[#f1f3f5] disabled:opacity-40" disabled={currentPage >= pageCount} onClick={() => setLeadPage(currentPage + 1)}><ChevronRight size={14} /></button>
          <div ref={columnMenuRef} className="relative">
            <button type="button" className="flex items-center gap-2 rounded-md border border-[#e2e7ec] bg-white px-3 py-1.5 text-sm text-[#2e3a42]" onClick={() => setColumnMenuOpen((open) => !open)}>
              <SlidersHorizontal size={14} /> Column
            </button>
            {columnMenuOpen && (
              <div className="absolute left-0 top-full z-30 mt-2 w-72 rounded-lg border border-[#e2e7ec] bg-white p-3 shadow-lg">
                <div className="text-sm font-semibold text-[#2e3a42]">Customise view ({visibleColumnKeys.length}/{MAX_LEAD_COLUMNS})</div>
                <p className="mb-2 text-xs text-[#8a969e]">Select at max {MAX_LEAD_COLUMNS} fields</p>
                <label className="mb-2 flex items-center gap-2 rounded-md border border-[#e2e7ec] px-2 py-1.5">
                  <Search size={14} className="text-[#8a969e]" />
                  <input
                    className="w-full bg-transparent text-sm outline-none"
                    placeholder="Search field"
                    value={columnSearch}
                    onChange={(event) => setColumnSearch(event.target.value)}
                  />
                </label>
                <div className="max-h-80 overflow-y-auto">
                  {matchingColumns.map((column) => {
                    const checked = visibleColumnKeys.includes(column.key);
                    const disabled = !checked && visibleColumnKeys.length >= MAX_LEAD_COLUMNS;
                    return (
                      <label
                        key={column.key}
                        draggable={checked}
                        onDragStart={() => setDraggedColumnKey(column.key)}
                        onDragOver={(event) => {
                          if (checked) event.preventDefault();
                        }}
                        onDrop={(event) => {
                          event.preventDefault();
                          moveColumn(column.key);
                        }}
                        onDragEnd={() => setDraggedColumnKey(null)}
                        className={`flex items-center gap-2 rounded px-1 py-1.5 text-sm ${disabled ? "text-[#b5bec5]" : "text-[#2e3a42]"}`}
                      >
                        <GripVertical size={14} className={checked ? "cursor-grab text-[#8a969e]" : "invisible"} />
                        <input type="checkbox" checked={checked} disabled={disabled} onChange={() => toggleColumn(column.key)} />
                        {column.label}
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
          </div>
        </div>

        {error && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}

        <div className="trips-table-wrap rounded-lg border border-[#e2e7ec] bg-white">
          <table className="trips-table lead-table">
            <thead>
              <tr>
                {visibleColumns.map((column) => (
                  <th key={column.key} style={{ width: `${100 / visibleColumns.length}%` }}>{column.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pageLeads.map((lead) => (
                <tr
                  key={lead.key}
                  className="cursor-pointer hover:bg-[#f7f8fa]"
                  onClick={() => setSelectedLeadKey(lead.key)}
                >
                  {visibleColumns.map((column) => (
                    <td key={column.key}>{column.render(lead)}</td>
                  ))}
                </tr>
              ))}
              {!pageLeads.length && (
                <tr>
                  <td colSpan={visibleColumns.length} className="px-4 py-10 text-center text-sm text-[#8a969e]">
                    {loading ? "Loading leads…" : "No leads found from call logs."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {selectedLead && viewingTask && (
        <>
          <div className="fixed inset-0 z-40 bg-[#1b2327]/20 backdrop-blur-[2px]" onClick={() => setSelectedLeadKey(null)} />
          <aside className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[560px] flex-col overflow-y-auto bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-[#e2e7ec] px-4 py-3 text-sm text-[#2e3a42]">
              <div className="flex min-w-0 items-center gap-2">
                <button type="button" aria-label="Back to profile" className="rounded p-1 hover:bg-[#f1f3f5]" onClick={() => setViewingTaskId(null)}><ChevronLeft size={18} /></button>
                <UserRound size={16} className="shrink-0 text-[#5f6b73]" />
                <h2 className="truncate text-base font-semibold">{selectedLead.name || selectedLead.phone || "Unknown"}</h2>
              </div>
              <button type="button" aria-label="Close profile" className="rounded p-1 text-[#8a969e] hover:bg-[#f1f3f5]" onClick={() => setSelectedLeadKey(null)}><X size={18} /></button>
            </div>
            <div className="flex gap-6 border-b border-[#e2e7ec] px-5 text-sm">
              <span className="border-b-2 border-[#2e3a42] pb-2 pt-3 font-semibold text-[#2e3a42]">Overview</span>
            </div>
            <div className="flex flex-col gap-3 px-5 py-4 text-sm">
              <TaskDetailRow icon={UserRound} label="Assignee">{taskPersonName(viewingTask.assignee)}</TaskDetailRow>
              <TaskDetailRow icon={Calendar} label="Due Date">{formatTaskDateTime(new Date(viewingTask.dueAt))}</TaskDetailRow>
              <TaskDetailRow icon={CheckSquare} label="Status">
                <div className="flex items-center gap-3">
                  <span className={`text-xs font-semibold ${viewingTask.status === "Closed" ? "text-[#15803d]" : "text-[#ca8a04]"}`}>{viewingTask.status.toUpperCase()}</span>
                  <button type="button" className="text-xs font-medium text-[#4b3c9a] underline underline-offset-2" onClick={() => updateViewingTask({ status: viewingTask.status === "Closed" ? "Pending" : "Closed" })}>{viewingTask.status === "Closed" ? "Reopen task" : "Close task"}</button>
                </div>
              </TaskDetailRow>
              {taskError && <p className="text-xs text-[#b4173f]">{taskError}</p>}
              <TaskDetailRow icon={UserRound} label="Creator">{taskPersonName(viewingTask.creator)}</TaskDetailRow>
              <TaskDetailRow icon={Clock} label="Created on">{formatTaskDateTime(new Date(viewingTask.createdAt))}</TaskDetailRow>
              <TaskDetailRow icon={Bell} label="Reminders">
                <input
                  key={viewingTask.dueAt}
                  type="datetime-local"
                  aria-label="Task reminder"
                  min={toDatetimeLocalValue(new Date())}
                  defaultValue={toDatetimeLocalValue(new Date(viewingTask.dueAt))}
                  onBlur={(event) => {
                    const nextDueAt = event.target.value ? new Date(event.target.value).getTime() : null;
                    if (nextDueAt === null || nextDueAt <= Date.now()) {
                      event.target.value = toDatetimeLocalValue(new Date(viewingTask.dueAt));
                      setTaskError("Reminder must be in the future.");
                      return;
                    }
                    if (nextDueAt !== viewingTask.dueAt) updateViewingTask({ dueAt: nextDueAt });
                  }}
                  className="rounded-md border border-[#e2e7ec] bg-white px-2 py-1 text-sm text-[#2e3a42] outline-none focus:border-[#4b3c9a]"
                />
              </TaskDetailRow>
            </div>
            <div className="flex flex-col gap-2 px-5 pb-6 text-sm">
              <span className="text-[#5f6b73]">Notes</span>
              <textarea
                key={viewingTask.id}
                aria-label="Task notes"
                defaultValue={viewingTask.note}
                onBlur={(event) => {
                  if (event.target.value.trim() !== viewingTask.note) updateViewingTask({ note: event.target.value.trim() });
                }}
                placeholder="Add a note"
                className="min-h-[120px] w-full rounded-md border border-[#e2e7ec] bg-white px-3 py-2 text-sm text-[#2e3a42] outline-none placeholder:text-[#a6b0b7] focus:border-[#4b3c9a] focus:ring-2 focus:ring-[#eee9fb]"
              />
            </div>
            <div className="px-5 pb-6">
              <button
                type="button"
                onClick={() => setConfirmingTaskDelete(true)}
                className="flex items-center gap-2 rounded-md px-2 py-1 text-sm font-medium text-[#c2410c] hover:bg-[#fff1ec]"
              >
                <Trash2 size={16} />
                Delete task
              </button>
            </div>
          </aside>
          {confirmingTaskDelete && (
            <div className="fixed inset-0 z-[60] flex items-center justify-center bg-[#1b2327]/30 px-4" onClick={() => setConfirmingTaskDelete(false)}>
              <div
                role="alertdialog"
                aria-modal="true"
                aria-label="Confirm delete task"
                onClick={(event) => event.stopPropagation()}
                className="flex w-full max-w-sm flex-col gap-4 rounded-xl bg-white p-5 text-sm text-[#2e3a42] shadow-xl"
              >
                <div className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#fff1ec] text-[#c2410c]">
                    <Trash2 size={18} />
                  </div>
                  <div className="flex flex-col gap-1">
                    <p className="text-base font-semibold">Delete this task?</p>
                    <p className="text-[#5f6b73]">This follow-up task and its reminder will be removed. This cannot be undone.</p>
                  </div>
                </div>
                <div className="flex justify-end gap-2">
                  <button type="button" className="rounded-md border border-[#e2e7ec] bg-white px-3 py-1.5 text-sm font-medium text-[#2e3a42] hover:bg-[#f7f8fa]" onClick={() => setConfirmingTaskDelete(false)}>Cancel</button>
                  <button
                    type="button"
                    className="rounded-md bg-[#c2410c] px-3 py-1.5 text-sm font-medium text-white hover:bg-[#a83a0a]"
                    onClick={() => {
                      const taskId = viewingTask.id;
                      setConfirmingTaskDelete(false);
                      setViewingTaskId(null);
                      deleteLeadTask(selectedLead.key, taskId)
                        .then(() => toast.success("Task deleted"))
                        .catch((caughtError: unknown) => {
                          setTaskError(caughtError instanceof Error ? caughtError.message : "Could not delete task.");
                        });
                    }}
                  >
                    Delete
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {selectedLead && !viewingTask && (
        <>
          <div className="fixed inset-0 z-40 bg-[#1b2327]/20 backdrop-blur-[2px]" onClick={() => setSelectedLeadKey(null)} />
          <aside className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[560px] flex-col overflow-y-auto bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-[#e2e7ec] px-4 py-2 text-sm text-[#2e3a42]">
              <div className="flex items-center gap-2">
                <button type="button" className="flex items-center gap-1 rounded px-2 py-1 hover:bg-[#f1f3f5] disabled:opacity-40" disabled={selectedIndex <= 0} onClick={() => setSelectedLeadKey(filteredLeads[selectedIndex - 1].key)}><ChevronLeft size={14} /> Prev</button>
                <span className="text-xs text-[#8a969e]">{selectedIndex + 1} of {filteredLeads.length}</span>
                <button type="button" className="flex items-center gap-1 rounded px-2 py-1 hover:bg-[#f1f3f5] disabled:opacity-40" disabled={selectedIndex < 0 || selectedIndex >= filteredLeads.length - 1} onClick={() => setSelectedLeadKey(filteredLeads[selectedIndex + 1].key)}>Next <ChevronRight size={14} /></button>
              </div>
              <button type="button" aria-label="Close profile" className="rounded p-1 text-[#8a969e] hover:bg-[#f1f3f5]" onClick={() => setSelectedLeadKey(null)}><X size={18} /></button>
            </div>

            <div className="flex items-start justify-between gap-4 px-5 pt-5">
              <div className="min-w-0">
                <h2 className="truncate text-xl font-semibold text-[#2e3a42]">{selectedLead.name || selectedLead.phone || "Unknown"}</h2>
                <div className="relative mt-2 inline-flex">
                  <button
                    type="button"
                    aria-haspopup="listbox"
                    aria-expanded={statusPickerOpen}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium shadow-sm ring-1 ring-transparent transition hover:ring-[#e2e7ec]"
                    style={statusBadgeStyle(findStageColor(stageGroups, leadStatuses[selectedLead.key] ?? DEFAULT_LEAD_STATUS))}
                    onClick={() => setStatusPickerOpen((open) => !open)}
                  >
                    {leadStatuses[selectedLead.key] ?? DEFAULT_LEAD_STATUS}
                    <ChevronDown size={12} className={`transition-transform ${statusPickerOpen ? "rotate-180" : ""}`} />
                  </button>
                  {statusPickerOpen && (
                    <>
                      <div className="fixed inset-0 z-[60]" onClick={() => setStatusPickerOpen(false)} />
                      <div role="listbox" aria-label={`Status for ${selectedLead.name || selectedLead.phone}`} className="absolute left-0 top-full z-[70] mt-2 max-h-96 w-60 overflow-y-auto rounded-xl border border-[#e2e7ec] bg-white p-1.5 shadow-xl">
                        {stageGroups.map((group) => (
                          <div key={group.title} className="flex flex-col">
                            <span className="px-2.5 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-[#8a969e]">{group.title}</span>
                            {group.stages.map((stage) => {
                              const current = (leadStatuses[selectedLead.key] ?? DEFAULT_LEAD_STATUS) === stage.label;
                              return (
                                <button
                                  key={stage.label}
                                  type="button"
                                  role="option"
                                  aria-selected={current}
                                  className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors ${current ? "bg-[#f1eefc] font-medium text-[#2e3a42]" : "text-[#4b5963] hover:bg-[#f7f8fa]"}`}
                                  onClick={() => {
                                    setLeadStatuses((existing) => ({ ...existing, [selectedLead.key]: stage.label }));
                                    setStatusPickerOpen(false);
                                  }}
                                >
                                  <span className="flex items-center gap-2.5">
                                    <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: stage.color }} />
                                    {stage.label}
                                  </span>
                                  {current && <Check size={14} className="text-[#5b4bc4]" />}
                                </button>
                              );
                            })}
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2 text-sm text-[#2e3a42]">
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[#ece9fb] text-xs font-semibold text-[#5b4bc4]">
                  {leadAssignee(selectedLead).split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]).join("").toUpperCase() || "?"}
                </span>
                <span className="max-w-[160px] truncate">{leadAssignee(selectedLead)}</span>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-x-10 gap-y-5 px-5 py-5">
              {(showAllProfileFields ? profileFields : profileFields.slice(0, PROFILE_VISIBLE_FIELDS)).map(({ label, value, editable }) => (
                <div key={label} className="min-w-0">
                  <div className="text-xs text-[#5f6b73]">{label}</div>
                  {editable && editingProfileField === label ? (
                    <input
                      autoFocus
                      value={profileFieldDraft}
                      onChange={(event) => setProfileFieldDraft(event.target.value)}
                      onBlur={() => {
                        if (cancelProfileFieldEditRef.current) {
                          cancelProfileFieldEditRef.current = false;
                          setEditingProfileField(null);
                          return;
                        }
                        void commitProfileField(label, value);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") event.currentTarget.blur();
                        if (event.key === "Escape") {
                          cancelProfileFieldEditRef.current = true;
                          event.currentTarget.blur();
                        }
                      }}
                      className="mt-1 w-full rounded-md border border-[#c9c2f0] px-2 py-1 text-sm text-[#2e3a42] outline-none focus:border-[#5b4bc4]"
                    />
                  ) : (
                    <button
                      type="button"
                      disabled={!editable}
                      onClick={() => startEditingProfileField(label, value)}
                      className={`mt-1 block w-full truncate text-left text-sm ${value && value !== "--" ? "text-[#2e3a42]" : "text-[#8a969e]"} ${editable ? "hover:text-[#3b3b9a]" : "cursor-default"}`}
                    >
                      {value && value !== "--" ? value : "Empty"}
                    </button>
                  )}
                </div>
              ))}
            </div>
            {profileFieldError && <p className="px-5 pb-2 text-xs text-red-600">{profileFieldError}</p>}
            {tripOpenError && <p className="px-5 pb-2 text-xs text-red-600">{tripOpenError}</p>}
            <div className="flex justify-center pb-4">
              <button type="button" className="rounded-full border border-[#e2e7ec] px-4 py-1 text-xs text-[#5f6b73] hover:bg-[#f7f8fa]" onClick={() => setShowAllProfileFields((open) => !open)}>
                {showAllProfileFields ? "Show less" : "Show more"}
              </button>
            </div>

            <div className="grid grid-cols-5 border-y border-[#e2e7ec] py-3 text-center text-[10px] font-semibold uppercase tracking-wide text-[#2e3a42]">
              <a href={selectedLead.phone ? `tel:${selectedLead.phone}` : undefined} className={PROFILE_ACTION_CLASS}><Phone size={16} />Call</a>
              <button type="button" className={PROFILE_ACTION_CLASS} aria-expanded={taskOpen} onClick={() => setTaskOpen((open) => !open)}><CheckSquare size={16} />Task</button>
              <button type="button" className={PROFILE_ACTION_CLASS}><MessageCircle size={16} />WhatsApp</button>
              <button type="button" className={PROFILE_ACTION_CLASS}><MessageSquare size={16} />SMS</button>
              <button type="button" className={PROFILE_ACTION_CLASS} onClick={() => setNoteOpen((open) => !open)}><StickyNote size={16} />Add note</button>
            </div>

            {taskOpen && !followupOpen && <div className="flex flex-col gap-2 border-b border-[#e2e7ec] px-5 py-4">
              <button type="button" className="flex items-center gap-3 rounded-md px-2 py-2 text-left text-sm text-[#2e3a42] hover:bg-[#f7f8fa]" onClick={() => setFollowupOpen(true)}><Clock size={16} className="text-[#4b3c9a]" />Call Followups</button>
              <div className="flex justify-end"><button type="button" className="rounded-md border border-[#e2e7ec] px-3 py-1.5 text-sm text-[#5f6b73] hover:bg-[#f7f8fa]" onClick={() => setTaskOpen(false)}>Cancel</button></div>
            </div>}
            {taskOpen && followupOpen && <div className="flex flex-col gap-4 border-b border-[#e2e7ec] px-5 py-4 text-sm text-[#2e3a42]">
              <div ref={followupAssigneeRef} className="relative">
                <button type="button" className="flex items-center gap-2 text-left" aria-expanded={followupAssigneeOpen} onClick={() => setFollowupAssigneeOpen((open) => !open)}>
                  <span className="text-[#a6b0b7]">Create Followup for:</span>
                  <span className="font-medium text-[#4b3c9a]">{followupAssignee?.name ?? currentUserName()}</span>
                  <ChevronDown size={14} className="text-[#4b3c9a]" />
                </button>
                {followupAssigneeOpen && <div className="absolute left-0 top-full z-30 mt-2 w-72 rounded-lg border border-[#e2e7ec] bg-white p-3 shadow-lg">
                  <label className="mb-2 flex items-center gap-2 rounded-md border border-[#e2e7ec] px-2 py-1.5">
                    <Search size={14} className="text-[#8a969e]" />
                    <input
                      className="w-full bg-transparent text-sm outline-none"
                      placeholder="Search users by name or ID"
                      value={followupAssigneeSearch}
                      onChange={(event) => setFollowupAssigneeSearch(event.target.value)}
                    />
                  </label>
                  <div className="max-h-64 overflow-y-auto">
                    {visibleFollowupAssigneeOptions.map((option) => {
                      const selected = followupAssignee?.id === option.id;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          className={`flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-[#f7f8fa] ${selected ? "bg-[#f1f3f5]" : ""}`}
                          onClick={() => {
                            setFollowupAssignee(option);
                            setFollowupAssigneeOpen(false);
                            setFollowupAssigneeSearch("");
                          }}
                        >
                          <Check size={14} className={selected ? "text-[#4b3c9a]" : "text-transparent"} />
                          <span className="flex flex-col">
                            <span className="text-sm text-[#2e3a42]">{option.name}</span>
                            <span className="text-xs text-[#8a969e]">{option.id}</span>
                          </span>
                        </button>
                      );
                    })}
                    {visibleFollowupAssigneeOptions.length === 0 && <div className="px-2 py-2 text-sm text-[#8a969e]">No users found</div>}
                  </div>
                </div>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[#a6b0b7]">In</span>
                {["5 min", "15 min", "1 hr", "Custom"].map((label) => (
                  <button
                    key={label}
                    type="button"
                    aria-pressed={followupDelay === label}
                    className={`rounded-md border px-3 py-1.5 ${followupDelay === label ? "border-[#4b3c9a] bg-[#eee9fb] text-[#4b3c9a]" : "border-[#c9d1d8] hover:bg-[#f7f8fa]"}`}
                    onClick={() => setFollowupDelay(label)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {followupDelay === "Custom" && <input
                type="datetime-local"
                min={toDatetimeLocalValue(new Date())}
                value={followupCustomAt}
                onChange={(event) => setFollowupCustomAt(event.target.value)}
                aria-label="Followup date and time"
                className="w-full rounded-md border border-[#c9d1d8] bg-white px-3 py-2 text-sm text-[#2e3a42] outline-none focus:border-[#4b3c9a] focus:ring-2 focus:ring-[#eee9fb]"
              />}
              {followupDelay && <textarea
                placeholder="Reminder Note (Optional)"
                value={followupNote}
                onChange={(event) => setFollowupNote(event.target.value)}
                className="min-h-[96px] w-full rounded-md border border-[#c9d1d8] bg-white px-3 py-2 text-sm text-[#2e3a42] outline-none placeholder:text-[#8a959d] focus:border-[#4b3c9a] focus:ring-2 focus:ring-[#eee9fb]"
              />}
              <div className="flex items-center gap-4">
                <button type="button" disabled={!canCreateFollowup} className="rounded-md bg-[#4b3c9a] px-4 py-1.5 text-sm text-white disabled:opacity-50" onClick={() => void createFollowupTask()}>Create</button>
                <button type="button" className="text-[#5f6b73] underline underline-offset-2 hover:text-[#2e3a42]" onClick={() => setFollowupOpen(false)}>Cancel</button>
              </div>
              {taskError && <p className="text-xs text-[#b4173f]">{taskError}</p>}
            </div>}
            {noteOpen && <div className="flex flex-col gap-3 border-b border-[#e2e7ec] px-5 py-4">
              <textarea
                className="min-h-[120px] w-full rounded-md border border-[#e2e7ec] bg-white px-3 py-2 text-sm text-[#2e3a42] outline-none placeholder:text-[#a6b0b7] focus:border-[#4b3c9a] focus:ring-2 focus:ring-[#eee9fb]"
                placeholder="Enter note text"
                aria-label={`Note for ${selectedLead.name || selectedLead.phone}`}
                value={noteDraft}
                onChange={(event) => setNoteDraft(event.target.value)}
              />
              {noteError && <p className="text-xs text-[#b4173f]">{noteError}</p>}
              <div className="flex justify-end gap-2">
                <button type="button" className="rounded-md border border-[#e2e7ec] px-3 py-1.5 text-sm text-[#5f6b73] hover:bg-[#f7f8fa]" onClick={() => { setNoteOpen(false); setNoteDraft(""); setNoteError(""); }}>Cancel</button>
                <button type="button" className="rounded-md bg-[#4b3c9a] px-3 py-1.5 text-sm text-white disabled:opacity-50" disabled={!noteDraft.trim() || noteSaving} onClick={() => void saveLeadNote()}>{noteSaving ? "Saving…" : "Save"}</button>
              </div>
            </div>}

            <div className="flex items-center justify-between px-5 pt-4">
              <div className="flex gap-5 text-sm">
                <button type="button" className={`pb-2 ${activeTab === "history" ? "border-b-2 border-[#2e3a42] font-semibold text-[#2e3a42]" : "text-[#8a969e]"}`} onClick={() => setActiveTab("history")}>Activity History</button>
                <button type="button" className={`flex items-center gap-1 pb-2 ${activeTab === "task" ? "border-b-2 border-[#2e3a42] font-semibold text-[#2e3a42]" : "text-[#8a969e]"}`} onClick={() => setActiveTab("task")}>Task {dateFilteredTasks.length > 0 && <span className="rounded-full bg-[#4b3c9a] px-1.5 text-[10px] font-semibold text-white">{dateFilteredTasks.length}</span>}</button>
              </div>
            </div>
            <div className="border-b border-[#eef1f3] px-5 py-2 text-xs">
              <div className="lead-drawer-date-filter">
                <DateRangeFilter
                  activeFilter={dateFilter}
                  customRange={customDateRange}
                  isOpen={activityDateMenuOpen}
                  onToggle={() => setActivityDateMenuOpen((open) => !open)}
                  onClose={() => setActivityDateMenuOpen(false)}
                  onQuickRange={applyQuickDateRange}
                  onApplyCustom={applyCustomDateRange}
                />
              </div>
            </div>

          {activeTab === "task" ? (
          <div className="flex flex-col">
            <div className={`${taskGridClass} border-b border-[#eef1f3] py-2 text-xs font-medium text-[#8a969e]`}>
              <span>Task</span>
              <span>Assignee</span>
              <span>Due Date</span>
              <span>Priority</span>
              <span>Status</span>
              <span>Actions</span>
            </div>
            {taskError && <p className="px-5 pt-2 text-xs text-[#b4173f]">{taskError}</p>}
            {renderTaskSection("late", "LATE", lateTasks, "bg-[#fee2e2] text-[#dc2626]")}
            {renderTaskSection("active", "ACTIVE", activeTasks, "bg-[#ebe7fb] text-[#4b3c9a]")}
            {renderTaskSection("closed", "CLOSED", closedTasks, "bg-[#dcfce7] text-[#15803d]")}
          </div>
          ) : (
          <>
          <div className="flex flex-col">
            {pageActivityItems.map((item) => {
              if (item.kind === "note") {
                return (
                  <div key={item.key} className="flex flex-col gap-2 border-b border-[#eef1f3] px-4 py-3">
                    <div className="flex items-center gap-3">
                      <StickyNote size={16} className="shrink-0 text-[#4b3c9a]" />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium text-[#2e3a42]">Note</div>
                        <div className="truncate text-xs text-[#8a969e]">{item.note.createdByName}</div>
                      </div>
                      <span className="shrink-0 text-xs text-[#5f6b73]">{formatDateTime(new Date(item.ms))}</span>
                    </div>
                    <p className="whitespace-pre-wrap text-sm text-[#2e3a42]">{item.note.text}</p>
                  </div>
                );
              }
              if (item.kind === "trip") {
                const openTrip = async () => {
                  setTripOpenError("");
                  try {
                    const tripDocumentId = item.event.tripDocumentId || (await findTripDocumentIdByTripId(item.event.tripId));
                    if (!tripDocumentId) {
                      setTripOpenError(`Trip ${item.event.tripId} was not found.`);
                      return;
                    }
                    navigate(`/trips/${encodeURIComponent(tripDocumentId)}/edit`);
                  } catch (caughtError) {
                    setTripOpenError(caughtError instanceof Error ? caughtError.message : "Could not open trip.");
                  }
                };
                return (
                  <div
                    key={item.key}
                    className="flex cursor-pointer flex-col gap-2 border-b border-[#eef1f3] px-4 py-3 hover:bg-[#f7f8fa]"
                    onClick={() => void openTrip()}
                  >
                    <div className="flex items-center gap-3">
                      <Truck size={16} className="shrink-0 text-[#0f766e]" />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium text-[#2e3a42]">{item.event.type === "contact-updated" ? "Trip contact updated" : "Trip created"}</div>
                        <div className="truncate text-xs text-[#8a969e]">{item.event.createdByName}</div>
                      </div>
                      <span className="shrink-0 text-xs text-[#5f6b73]">{formatDateTime(new Date(item.ms))}</span>
                    </div>
                    <p className="text-sm text-[#2e3a42]">Trip {item.event.tripId}{item.event.customerCompanyName ? ` for ${item.event.customerCompanyName}` : ""}</p>
                  </div>
                );
              }
              if (item.kind === "task") {
                return (
                  <div key={item.key} className="flex items-center gap-3 border-b border-[#eef1f3] px-4 py-3">
                    <Clock size={16} className="shrink-0 text-[#4b3c9a]" />
                    <p className="min-w-0 flex-1 text-sm text-[#2e3a42]">Call Reminder of {formatTaskDay(new Date(item.task.dueAt))} is created for {taskPersonName(item.task.assignee)}</p>
                    <button type="button" className="shrink-0 text-xs font-medium text-[#4b3c9a] underline underline-offset-2" onClick={() => setViewingTaskId(item.task.id)}>View task</button>
                  </div>
                );
              }
              const { log } = item;
              const direction = fields.directionField ? formatLogValue(log.data[fields.directionField]) : "Call";
              const Icon = directionIcon(direction);
              const duration = fields.durationField ? Number(log.data[fields.durationField]) || 0 : 0;
              const recordingUrl = fields.recordingField ? log.data[fields.recordingField] : null;
              return (
                <div key={item.key} className="flex flex-col gap-2 border-b border-[#eef1f3] px-4 py-3">
                  <div className="flex items-center gap-3">
                    <Icon size={16} className="shrink-0 text-[#5f6b73]" />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-[#2e3a42]">{direction}</div>
                      <div className="truncate text-xs text-[#8a969e]">{duration ? `${duration} sec` : "No duration"} · {deviceNames[log.deviceId] || log.deviceId}</div>
                    </div>
                    <span className="shrink-0 text-xs text-[#5f6b73]">{fields.dateField ? formatLogValue(log.data[fields.dateField], true) : "—"}</span>
                  </div>
                  {typeof recordingUrl === "string" && recordingUrl && <audio controls preload="none" src={recordingUrl} className="w-full" />}
                </div>
              );
            })}
          </div>
          {visibleActivityItems.length > 0 && (
            <div className="flex items-center justify-end gap-3 px-4 py-3 text-xs text-[#5f6b73]">
              <span>{`${activityStart + 1}-${Math.min(activityStart + ACTIVITY_PAGE_SIZE, visibleActivityItems.length)} of ${visibleActivityItems.length}`}</span>
              <button type="button" aria-label="Previous activity page" className="rounded p-1 hover:bg-[#f1f3f5] disabled:opacity-40" disabled={currentActivityPage <= 1} onClick={() => setActivityPage(currentActivityPage - 1)}><ChevronLeft size={14} /></button>
              <button type="button" aria-label="Next activity page" className="rounded p-1 hover:bg-[#f1f3f5] disabled:opacity-40" disabled={currentActivityPage >= activityPageCount} onClick={() => setActivityPage(currentActivityPage + 1)}><ChevronRight size={14} /></button>
            </div>
          )}
          </>
          )}
          </aside>
        </>
      )}
    </FleetLayout>
  );
}
