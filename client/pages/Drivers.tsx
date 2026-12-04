import { FirebaseError } from "firebase/app";
import { ChevronDown, History, IdCard, Plus, Search, X } from "lucide-react";
import { useEffect, useState } from "react";
import { assignDriverVehicle, createDriver, getDriverAssignments, setDriverStatus, subscribeToDrivers, type DriverAssignmentRecord, type DriverRecord, type DriverVehicle } from "@/firebase";
import { getFleetXLiveVehicles } from "@/fleetxApi";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { FleetXVehicle } from "@shared/api";
import { FleetLayout } from "./Index";

type DriversPageProps = { onSignOut: () => void };

const PHONE_PATTERN = /^\+?[0-9 ()-]{7,20}$/;

function formatDateTime(value: string) {
  if (!value) return "Just now";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown date";
  return date.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function driverErrorMessage(error: unknown) {
  if (error instanceof FirebaseError && error.code === "permission-denied") return "You do not have permission to manage drivers.";
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}

function describeAssignment(assignment: DriverAssignmentRecord) {
  if (assignment.action === "assigned") return `Assigned to ${assignment.vehicleNumber}`;
  if (assignment.action === "unassigned") return `Unassigned from ${assignment.previousVehicleNumber}`;
  return `Moved from ${assignment.previousVehicleNumber} to ${assignment.vehicleNumber}`;
}

export default function DriversPage({ onSignOut }: DriversPageProps) {
  const [drivers, setDrivers] = useState<DriverRecord[]>([]);
  const [driversLoading, setDriversLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [vehicles, setVehicles] = useState<FleetXVehicle[]>([]);
  const [vehiclesError, setVehiclesError] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [vehicleId, setVehicleId] = useState("");
  const [saving, setSaving] = useState(false);
  const [assigningId, setAssigningId] = useState("");
  const [statusSavingId, setStatusSavingId] = useState("");
  const [feedback, setFeedback] = useState("");
  const [historyDriverId, setHistoryDriverId] = useState("");
  const [historyRows, setHistoryRows] = useState<DriverAssignmentRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [pickerDriverId, setPickerDriverId] = useState("");
  const [pickerSearch, setPickerSearch] = useState("");
  const [driverSearch, setDriverSearch] = useState("");

  const vehicleChoices: DriverVehicle[] = vehicles.map((vehicle) => ({ vehicleId: vehicle.vehicleId, vehicleNumber: vehicle.vehicleNumber }));
  const findVehicle = (id: string) => vehicleChoices.find((vehicle) => vehicle.vehicleId === id) ?? null;
  const vehicleHolders = new Map(drivers.filter((driver) => driver.assignedVehicleId).map((driver) => [driver.assignedVehicleId, driver]));
  const renderVehicleOption = (vehicle: DriverVehicle, currentDriverId?: string) => {
    const holder = vehicleHolders.get(vehicle.vehicleId);
    const takenByOther = Boolean(holder && holder.id !== currentDriverId);
    return <option key={vehicle.vehicleId} value={vehicle.vehicleId} disabled={takenByOther}>{takenByOther ? `${vehicle.vehicleNumber} (assigned to ${holder?.name})` : vehicle.vehicleNumber}</option>;
  };
  const normalizedPickerSearch = pickerSearch.replace(/\s+/g, "").toLowerCase();
  const closePicker = () => {
    setPickerDriverId("");
    setPickerSearch("");
  };
  const driverQuery = driverSearch.trim().toLowerCase();
  const driverQueryDigits = driverQuery.replace(/\D/g, "");
  const visibleDrivers = driverQuery
    ? drivers.filter((driver) => driver.name.toLowerCase().includes(driverQuery) || (Boolean(driverQueryDigits) && driver.phone.replace(/\D/g, "").includes(driverQueryDigits)))
    : drivers;

  useEffect(() => {
    return subscribeToDrivers(
      (nextDrivers) => {
        setDrivers(nextDrivers);
        setLoadError("");
        setDriversLoading(false);
      },
      (error) => {
        setLoadError(driverErrorMessage(error));
        setDriversLoading(false);
      },
    );
  }, []);

  useEffect(() => {
    let active = true;
    getFleetXLiveVehicles("vehicles")
      .then((data) => {
        if (active) setVehicles([...data.vehicles].sort((left, right) => left.vehicleNumber.localeCompare(right.vehicleNumber)));
      })
      .catch((error: unknown) => {
        if (active) setVehiclesError(error instanceof Error ? error.message : "Vehicles could not be loaded.");
      });
    return () => { active = false; };
  }, []);

  async function handleCreate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedName = name.trim();
    const trimmedPhone = phone.trim();
    if (!trimmedName || saving) return;
    if (!PHONE_PATTERN.test(trimmedPhone)) {
      setFeedback("Enter a valid phone number.");
      return;
    }
    setSaving(true);
    setFeedback("");
    try {
      await createDriver({ name: trimmedName, phone: trimmedPhone, vehicle: findVehicle(vehicleId) });
      setName("");
      setPhone("");
      setVehicleId("");
      setShowForm(false);
      setFeedback(`${trimmedName} was added.`);
    } catch (caughtError) {
      setFeedback(driverErrorMessage(caughtError));
    } finally {
      setSaving(false);
    }
  }

  async function handleAssign(driver: DriverRecord, nextVehicleId: string) {
    if (assigningId) return;
    const vehicle = nextVehicleId ? findVehicle(nextVehicleId) : null;
    if (nextVehicleId && !vehicle) {
      setFeedback("That vehicle is no longer available. Refresh and try again.");
      return;
    }
    setAssigningId(driver.id);
    setFeedback("");
    try {
      await assignDriverVehicle(driver, vehicle);
      if (historyDriverId === driver.id) setHistoryRows(await getDriverAssignments(driver.id));
    } catch (caughtError) {
      setFeedback(driverErrorMessage(caughtError));
    } finally {
      setAssigningId("");
    }
  }

  async function handleStatusToggle(driver: DriverRecord) {
    if (statusSavingId) return;
    setStatusSavingId(driver.id);
    setFeedback("");
    try {
      await setDriverStatus(driver, driver.status === "active" ? "inactive" : "active");
    } catch (caughtError) {
      setFeedback(driverErrorMessage(caughtError));
    } finally {
      setStatusSavingId("");
    }
  }

  async function toggleHistory(driverId: string) {
    if (historyDriverId === driverId) {
      setHistoryDriverId("");
      return;
    }
    setHistoryDriverId(driverId);
    setHistoryRows([]);
    setHistoryLoading(true);
    try {
      setHistoryRows(await getDriverAssignments(driverId));
    } catch (caughtError) {
      setFeedback(driverErrorMessage(caughtError));
      setHistoryDriverId("");
    } finally {
      setHistoryLoading(false);
    }
  }

  const renderDriver = (driver: DriverRecord) => {
    const vehicleOptions = driver.assignedVehicleId && !findVehicle(driver.assignedVehicleId)
      ? [{ vehicleId: driver.assignedVehicleId, vehicleNumber: driver.assignedVehicleNumber }, ...vehicleChoices]
      : vehicleChoices;
    const historyOpen = historyDriverId === driver.id;
    const inactive = driver.status === "inactive";
    return (
      <article className={`issue-ticket ${inactive ? "opacity-50" : ""}`} key={driver.id}>
        <div className="issue-ticket-heading">
          <div>
            <h2>{driver.name}</h2>
            <span>{driver.phone}</span>
          </div>
          <span className="issue-category">{driver.assignedVehicleNumber || "Unassigned"}</span>
        </div>
        <div className="issue-ticket-meta">
          <span><strong>Assigned since</strong> {driver.assignedAt ? formatDateTime(driver.assignedAt) : "—"}</span>
          <span><strong>Added</strong> {formatDateTime(driver.createdAt)}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Popover open={pickerDriverId === driver.id} onOpenChange={(open) => (open ? setPickerDriverId(driver.id) : closePicker())}>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label={`Assigned vehicle for ${driver.name}`}
                className="inline-flex min-w-[180px] items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-sm disabled:opacity-50"
                disabled={inactive || !vehicleChoices.length || assigningId === driver.id}
              >
                <span>{driver.assignedVehicleNumber || "Unassigned"}</span>
                <ChevronDown size={14} />
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 p-2">
              <div className="relative mb-2">
                <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" aria-hidden="true" />
                <input
                  autoFocus
                  type="search"
                  value={pickerSearch}
                  onChange={(event) => setPickerSearch(event.target.value)}
                  placeholder="Search vehicle number"
                  aria-label={`Search vehicle number for ${driver.name}`}
                  className="w-full rounded-md border py-1.5 pl-8 pr-2 text-sm"
                />
              </div>
              <div className="max-h-64 overflow-y-auto">
                {!normalizedPickerSearch && (
                  <button type="button" className="flex w-full rounded px-2 py-1.5 text-left text-sm hover:bg-gray-100" onClick={() => { closePicker(); void handleAssign(driver, ""); }}>
                    Unassigned
                  </button>
                )}
                {vehicleOptions
                  .filter((vehicle) => vehicle.vehicleNumber.replace(/\s+/g, "").toLowerCase().includes(normalizedPickerSearch))
                  .map((vehicle) => {
                    const holder = vehicleHolders.get(vehicle.vehicleId);
                    const takenByOther = Boolean(holder && holder.id !== driver.id);
                    return (
                      <button
                        key={vehicle.vehicleId}
                        type="button"
                        disabled={takenByOther}
                        className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-gray-100 disabled:opacity-50 ${vehicle.vehicleId === driver.assignedVehicleId ? "font-semibold" : ""}`}
                        onClick={() => { closePicker(); void handleAssign(driver, vehicle.vehicleId); }}
                      >
                        <span>{vehicle.vehicleNumber}</span>
                        {takenByOther && <span className="text-xs text-gray-500">{holder?.name}</span>}
                      </button>
                    );
                  })}
                {normalizedPickerSearch && !vehicleOptions.some((vehicle) => vehicle.vehicleNumber.replace(/\s+/g, "").toLowerCase().includes(normalizedPickerSearch)) && (
                  <p className="px-2 py-1.5 text-sm text-gray-500">No vehicles match</p>
                )}
              </div>
            </PopoverContent>
          </Popover>
          <button type="button" className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1.5 text-sm" disabled={inactive} onClick={() => void toggleHistory(driver.id)}>
            <History size={14} /> {historyOpen ? "Hide history" : "Assignment history"}
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={!inactive}
            aria-label={`Driver status for ${driver.name}`}
            className="ml-auto inline-flex items-center gap-2 text-sm disabled:opacity-50"
            disabled={statusSavingId === driver.id}
            onClick={() => void handleStatusToggle(driver)}
          >
            <span className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${inactive ? "bg-gray-300" : "bg-green-500"}`} aria-hidden="true">
              <span className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${inactive ? "translate-x-0.5" : "translate-x-[18px]"}`} />
            </span>
            {inactive ? "Inactive" : "Active"}
          </button>
        </div>
        {historyOpen && (
          <div className="mt-3 border-t pt-3 text-sm">
            {historyLoading && <span>Loading history…</span>}
            {!historyLoading && !historyRows.length && <span>No assignment changes recorded yet.</span>}
            {!historyLoading && historyRows.length > 0 && (
              <ol className="space-y-2">
                {historyRows.map((row) => (
                  <li key={row.id}>
                    <strong>{describeAssignment(row)}</strong>
                    <span> · {formatDateTime(row.changedAt)} · by {row.changedByName || "Fleet user"}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}
      </article>
    );
  };

  return (
    <FleetLayout onSignOut={onSignOut} activeNav="Drivers">
      <div className="issues-page trips-page">
        <div className="trips-page-header issues-page-header">
          <div>
            <div className="trips-breadcrumb"><span>Fleet Management</span><span>→</span><strong>Drivers</strong></div>
            <h1>Drivers <span className="trips-count">({drivers.length})</span></h1>
            <p>Add drivers and assign them to fleet vehicles. Every change is recorded with the time and the person who made it.</p>
          </div>
          <button className="trips-primary-button" type="button" onClick={() => setShowForm((open) => !open)}><Plus size={15} /> Add driver</button>
        </div>

        {feedback && <div className="issues-feedback" role="status"><span>{feedback}</span><button type="button" onClick={() => setFeedback("")} aria-label="Dismiss message"><X size={15} /></button></div>}

        {showForm && <form className="issue-form trips-card" onSubmit={handleCreate}>
          <div className="issue-form-heading">
            <div><strong>Add a driver</strong><span>Assign a vehicle now or leave it unassigned.</span></div>
            <button type="button" className="icon-button" onClick={() => setShowForm(false)} aria-label="Close driver form"><X size={16} /></button>
          </div>
          <div className="issue-form-grid">
            <label><span>Driver name</span><input value={name} onChange={(event) => setName(event.target.value)} maxLength={120} required placeholder="Full name" /></label>
            <label><span>Phone number</span><input value={phone} onChange={(event) => setPhone(event.target.value)} maxLength={20} required placeholder="e.g. +91 98765 43210" /></label>
            <label className="issue-form-wide"><span>Assigned vehicle</span>
              <select value={vehicleId} onChange={(event) => setVehicleId(event.target.value)} disabled={!vehicleChoices.length}>
                <option value="">Unassigned</option>
                {vehicleChoices.map((vehicle) => renderVehicleOption(vehicle))}
              </select>
            </label>
          </div>
          <div className="issue-form-actions"><button className="trips-primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save driver"}</button></div>
        </form>}

        <section className="issues-list-card trips-card">
          <div className="issues-list-heading"><div><strong>All drivers</strong><span>Vehicle assignments and their change history.</span></div></div>
          {drivers.length > 0 && (
            <div className="relative mx-4 mb-4">
              <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" aria-hidden="true" />
              <input type="search" value={driverSearch} onChange={(event) => setDriverSearch(event.target.value)} placeholder="Search by driver name or phone number" aria-label="Search drivers by name or phone number" className="w-full rounded-md border py-1.5 pl-8 pr-2 text-sm" />
            </div>
          )}
          {vehiclesError && <div className="trips-error"><span>Vehicles could not be loaded: {vehiclesError}</span></div>}
          {loadError && <div className="trips-error"><span>{loadError}</span></div>}
          {driversLoading && <div className="issues-empty"><span className="trips-spinner" />Loading drivers…</div>}
          {!driversLoading && !loadError && !drivers.length && <div className="issues-empty"><IdCard size={28} /><strong>No drivers yet</strong><span>Add a driver to start assigning vehicles.</span></div>}
          {!loadError && drivers.length > 0 && !visibleDrivers.length && <div className="issues-empty"><Search size={28} /><strong>No matching drivers</strong><span>Try a different name or phone number.</span></div>}
          {!loadError && visibleDrivers.length > 0 && <div className="issues-ticket-list">{visibleDrivers.map(renderDriver)}</div>}
        </section>
      </div>
    </FleetLayout>
  );
}
