import { useEffect, useRef, useState } from "react";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Clock3, X } from "lucide-react";

export type DateRange = {
  start: Date;
  end: Date;
};

const QUICK_DATE_RANGES = [
  { label: "All dates", value: "All dates" },
  { label: "Last 8 Hours", value: "Last 8 hours" },
  { label: "Last 12 Hours", value: "Last 12 hours" },
  { label: "Last 24 Hours", value: "Last 24 hours" },
  { label: "Today", value: "Today" },
  { label: "Yesterday", value: "Yesterday" },
  { label: "Last 7 Days", value: "Last 7 days" },
  { label: "This Week", value: "This week" },
  { label: "Last Week", value: "Last week" },
  { label: "Last 15 Days", value: "Last 15 days" },
  { label: "Last 30 Days", value: "Last 30 days" },
  { label: "This Month", value: "This month" },
  { label: "This Year", value: "This year" },
];

function startOfDay(date: Date) {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  return result;
}

function startOfWeek(date: Date) {
  const result = startOfDay(date);
  const daysFromMonday = result.getDay() === 0 ? 6 : result.getDay() - 1;
  result.setDate(result.getDate() - daysFromMonday);
  return result;
}

function dateValue(value: unknown) {
  if (!value) return null;
  if (typeof value === "object" && value !== null && "toDate" in value && typeof value.toDate === "function") return value.toDate() as Date;
  if (typeof value === "object" && value !== null && "seconds" in value && typeof value.seconds === "number") return new Date(value.seconds * 1000);
  if (typeof value === "number") return new Date(value);
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function matchesDateFilter(value: unknown, filter: string, customRange: DateRange | null) {
  const date = dateValue(value);
  if (!date) return false;
  if (filter === "All dates") return true;
  if (filter === "Custom range") return date >= (customRange?.start ?? date) && date <= (customRange?.end ?? date);

  const now = new Date();
  const today = startOfDay(now);
  const time = date.getTime();
  const todayTime = today.getTime();
  const nowTime = now.getTime();
  if (filter === "Last 8 hours") return time >= nowTime - 8 * 3600000 && time <= nowTime;
  if (filter === "Last 12 hours") return time >= nowTime - 12 * 3600000 && time <= nowTime;
  if (filter === "Last 24 hours") return time >= nowTime - 24 * 3600000 && time <= nowTime;
  if (filter === "Today") return time >= todayTime && time <= nowTime;
  if (filter === "Yesterday") return time >= todayTime - 86400000 && time < todayTime;
  if (filter === "Last 7 days") return time >= todayTime - 6 * 86400000 && time <= nowTime;
  if (filter === "This week") return time >= startOfWeek(now).getTime() && time <= nowTime;
  if (filter === "Last week") {
    const thisWeek = startOfWeek(now);
    const lastWeek = new Date(thisWeek);
    lastWeek.setDate(lastWeek.getDate() - 7);
    return time >= lastWeek.getTime() && time < thisWeek.getTime();
  }
  if (filter === "Last 15 days") return time >= todayTime - 14 * 86400000 && time <= nowTime;
  if (filter === "Last 30 days") return time >= todayTime - 29 * 86400000 && time <= nowTime;
  if (filter === "This month") return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth();
  if (filter === "This year") return date.getFullYear() === now.getFullYear();
  return true;
}

function formatPickerDate(date: Date | null) {
  return date ? date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "Select date";
}

function isSameDay(first: Date | null, second: Date) {
  return Boolean(first && first.toDateString() === second.toDateString());
}

function dateWithTime(date: Date, time: string) {
  const [hours, minutes] = time.split(":").map(Number);
  const result = new Date(date);
  result.setHours(hours, minutes, 0, 0);
  return result;
}

function getTimeParts(time: string) {
  const [rawHours, minutes] = time.split(":").map(Number);
  const period = rawHours >= 12 ? "PM" : "AM";
  return { hour: String(rawHours % 12 || 12).padStart(2, "0"), minute: String(minutes).padStart(2, "0"), period };
}

function updateTime(time: string, part: "hour" | "minute" | "period", value: string) {
  const current = getTimeParts(time);
  const hour = part === "hour" ? Number(value) : Number(current.hour);
  const minute = part === "minute" ? Number(value) : Number(current.minute);
  const period = part === "period" ? value : current.period;
  const hours24 = period === "PM" ? (hour === 12 ? 12 : hour + 12) : hour === 12 ? 0 : hour;
  return `${String(hours24).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function TimeSelect({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const parts = getTimeParts(value);
  return <div className="date-picker-time-selects">
    <select value={parts.hour} onChange={(event) => onChange(updateTime(value, "hour", event.target.value))} aria-label="Hour">{Array.from({ length: 12 }, (_, index) => { const hour = String(index + 1).padStart(2, "0"); return <option key={hour}>{hour}</option>; })}</select>
    <span>:</span>
    <select value={parts.minute} onChange={(event) => onChange(updateTime(value, "minute", event.target.value))} aria-label="Minute">{Array.from({ length: 60 }, (_, index) => { const minute = String(index).padStart(2, "0"); return <option key={minute}>{minute}</option>; })}</select>
    <select value={parts.period} onChange={(event) => onChange(updateTime(value, "period", event.target.value))} aria-label="AM or PM"><option>AM</option><option>PM</option></select>
  </div>;
}

function DateCalendar({ month, start, end, onSelect }: { month: Date; start: Date | null; end: Date | null; onSelect: (date: Date) => void }) {
  const firstDay = new Date(month.getFullYear(), month.getMonth(), 1);
  const calendarStart = new Date(firstDay);
  calendarStart.setDate(firstDay.getDate() - firstDay.getDay());
  const days = Array.from({ length: 42 }, (_, index) => {
    const day = new Date(calendarStart);
    day.setDate(calendarStart.getDate() + index);
    return day;
  });
  return <div className="date-picker-calendar">
    <div className="date-picker-weekdays">{["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((day) => <span key={day}>{day}</span>)}</div>
    <div className="date-picker-days">{days.map((day) => {
      const currentMonth = day.getMonth() === month.getMonth();
      const selected = isSameDay(start, day) || isSameDay(end, day);
      const inRange = Boolean(start && end && day > start && day < end);
      return <button type="button" key={day.toISOString()} className={`${currentMonth ? "" : "muted"} ${selected ? "selected" : ""} ${inRange ? "in-range" : ""}`} onClick={() => onSelect(day)}>{day.getDate()}</button>;
    })}</div>
  </div>;
}

function DateFilterMenu({ activeFilter, customRange, onQuickRange, onApplyCustom, onClose }: { activeFilter: string; customRange: DateRange | null; onQuickRange: (value: string) => void; onApplyCustom: (range: DateRange) => void; onClose: () => void }) {
  const now = new Date();
  const [start, setStart] = useState<Date | null>(() => customRange?.start ?? startOfDay(now));
  const [end, setEnd] = useState<Date | null>(() => customRange?.end ?? now);
  const [startTime, setStartTime] = useState(() => customRange ? `${String(customRange.start.getHours()).padStart(2, "0")}:${String(customRange.start.getMinutes()).padStart(2, "0")}` : "00:00");
  const [endTime, setEndTime] = useState(() => customRange ? `${String(customRange.end.getHours()).padStart(2, "0")}:${String(customRange.end.getMinutes()).padStart(2, "0")}` : `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`);
  const [calendarMonth, setCalendarMonth] = useState(() => new Date((customRange?.start ?? now).getFullYear(), (customRange?.start ?? now).getMonth(), 1));

  const selectDate = (date: Date) => {
    if (!start || end) {
      setStart(date);
      setEnd(null);
      return;
    }
    if (date < start) {
      setStart(date);
      setEnd(start);
    } else {
      setEnd(date);
    }
  };
  const applyCustomRange = () => {
    if (!start || !end) return;
    const first = dateWithTime(start, startTime);
    const last = dateWithTime(end, endTime);
    onApplyCustom(first <= last ? { start: first, end: last } : { start: last, end: first });
  };
  const previousMonth = () => setCalendarMonth((month) => new Date(month.getFullYear(), month.getMonth() - 1, 1));
  const nextMonth = () => setCalendarMonth((month) => new Date(month.getFullYear(), month.getMonth() + 1, 1));
  const nextCalendarMonth = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + 1, 1);
  const isCurrentMonth = calendarMonth.getFullYear() === now.getFullYear() && calendarMonth.getMonth() === now.getMonth();

  return <div className="date-filter-menu" data-date-filter>
    <div className="date-picker-main">
      <div className="date-picker-header">
        <strong>{formatPickerDate(start)} — {formatPickerDate(end)}</strong>
        <button type="button" onClick={onClose} aria-label="Close date filter"><X size={16} /></button>
      </div>
      <div className="date-picker-time-row">
        <label><span><Clock3 size={14} />Start time</span><TimeSelect value={startTime} onChange={setStartTime} /></label>
        <label><span><Clock3 size={14} />End time</span><TimeSelect value={endTime} onChange={setEndTime} /></label>
      </div>
      <div className="date-picker-months">
        <button type="button" className="date-picker-month-arrow" onClick={previousMonth} aria-label="Previous month"><ChevronLeft size={16} /></button>
        <div><strong>{calendarMonth.toLocaleDateString("en-US", { month: "long", year: "numeric" })}</strong><DateCalendar month={calendarMonth} start={start} end={end} onSelect={selectDate} /></div>
        <div><strong>{nextCalendarMonth.toLocaleDateString("en-US", { month: "long", year: "numeric" })}</strong><DateCalendar month={nextCalendarMonth} start={start} end={end} onSelect={selectDate} /></div>
        {!isCurrentMonth && <button type="button" className="date-picker-month-arrow" onClick={nextMonth} aria-label="Next month"><ChevronRight size={16} /></button>}
      </div>
      <div className="date-picker-actions"><button type="button" className="date-picker-clear" onClick={() => { setStart(null); setEnd(null); }}>Clear</button><button type="button" className="date-picker-apply" disabled={!start || !end} onClick={applyCustomRange}>Apply</button></div>
    </div>
    <div className="date-picker-quick-ranges"><span>Quick ranges</span>{QUICK_DATE_RANGES.map((range) => <button type="button" key={range.value} className={activeFilter === range.value ? "active" : ""} onClick={() => onQuickRange(range.value)}>{range.label}</button>)}</div>
  </div>;
}

export function DateRangeFilter({ activeFilter, customRange, isOpen, onToggle, onClose, onQuickRange, onApplyCustom }: { activeFilter: string; customRange: DateRange | null; isOpen: boolean; onToggle: () => void; onClose: () => void; onQuickRange: (value: string) => void; onApplyCustom: (range: DateRange) => void }) {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      onClose();
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer, true);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer, true);
  }, [isOpen, onClose]);

  const label = activeFilter === "All dates"
    ? "Filter by Date"
    : activeFilter === "Custom range" && customRange
      ? `${formatPickerDate(customRange.start)} — ${formatPickerDate(customRange.end)}`
      : QUICK_DATE_RANGES.find((range) => range.value === activeFilter)?.label ?? "Filter by Date";

  return <div ref={rootRef} className="trips-select-field trips-date-filter" data-date-filter>
    <CalendarDays size={15} />
    <button type="button" className="trips-user-filter-trigger" aria-expanded={isOpen} onClick={onToggle}>
      <span>{label}</span>
      <ChevronDown size={14} />
    </button>
    {isOpen && <DateFilterMenu activeFilter={activeFilter} customRange={customRange} onClose={onClose} onQuickRange={onQuickRange} onApplyCustom={onApplyCustom} />}
  </div>;
}
