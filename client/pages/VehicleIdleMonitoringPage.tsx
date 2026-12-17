import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Activity, AlertTriangle, Clock3, MapPin, MessageSquare, RefreshCw, Truck, X } from "lucide-react";
import { toast } from "sonner";
import {
  auth,
  DEFAULT_VEHICLE_IDLE_CONFIG,
  getCurrentUserProfile,
  getVehicleIdleConfig,
  saveVehicleIdleConfig,
  snoozeVehicleIdleAlert,
  submitVehicleIdleReason,
  subscribeToVehicleIdleAlerts,
  subscribeToVehicleIdleMonitorStates,
  type VehicleIdleAlert,
  type VehicleIdleConfig,
  type VehicleIdleMonitorState,
} from "@/firebase";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TripCommentsDialog } from "@/components/TripCommentsDialog";
import { FleetLayout } from "./Index";

type Props = { onSignOut: () => void };
type AlertFilter = "all" | "active" | "escalated" | "overdue" | "resolved" | "gps_unavailable";
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function formatDateTime(millis: number | null) {
  return millis === null ? "—" : new Intl.DateTimeFormat("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(millis));
}

function toLocalDateTime(millis: number) {
  return new Date(millis - new Date(millis).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function formatDuration(milliseconds: number) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function alertStatusLabel(alert: VehicleIdleAlert) {
  if (alert.gpsStatus === "unavailable") return "GPS unavailable";
  if (alert.alertStatus === "resolved") return "Vehicle resumed";
  if (alert.alertStatus === "overdue") return "Movement overdue";
  if (alert.alertStatus === "escalated") return "Escalated";
  if (alert.reasonSubmitted) return "Reason submitted";
  return "Active";
}

function alertIsActive(alert: VehicleIdleAlert) {
  return alert.alertStatus !== "resolved";
}

function isAlertSnoozed(alert: VehicleIdleAlert, now: number) {
  return alert.snoozedUntilMillis !== null && alert.snoozedUntilMillis > now;
}

function dateKey(millis: number) {
  const date = new Date(millis);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function VehicleIdleReasonDialog({
  alert,
  open,
  onLater,
  onSubmitted,
}: {
  alert: VehicleIdleAlert | null;
  open: boolean;
  onLater: () => void;
  onSubmitted: () => void;
}) {
  const [reason, setReason] = useState("");
  const [expectedMovement, setExpectedMovement] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setReason("");
    setExpectedMovement("");
    setError("");
  }, [alert?.id, open]);

  if (!alert) return null;
  const now = Date.now();
  const idleDuration = Math.max(0, now - alert.idleStartedAtMillis);
  const canSubmit = reason.trim().length >= 3 && expectedMovement.length > 0 && !submitting;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const expectedMovementAtMillis = new Date(expectedMovement).getTime();
    if (!Number.isFinite(expectedMovementAtMillis) || expectedMovementAtMillis <= Date.now()
      || expectedMovementAtMillis > Date.now() + THIRTY_DAYS_MS) {
      setError("Choose a future movement date within the next 30 days.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await submitVehicleIdleReason({
        alertId: alert.id,
        reasonForDelay: reason.trim(),
        expectedMovementAtMillis,
      });
      toast.success("Delay reason saved and added to Trip Comments.");
      onSubmitted();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The delay reason could not be saved.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen && !submitting) onLater(); }}>
      <DialogContent className="vehicle-idle-modal">
        <DialogHeader className="vehicle-idle-modal-header">
          <div className="vehicle-idle-modal-title">
            <span className="vehicle-idle-modal-icon"><AlertTriangle size={21} /></span>
            <div>
              <DialogTitle>Vehicle idle for over 60 minutes</DialogTitle>
              <DialogDescription>Review the latest movement data and record the reason for the delay.</DialogDescription>
            </div>
          </div>
          <button type="button" className="vehicle-idle-close" onClick={onLater} aria-label="Snooze alert" disabled={submitting}><X size={18} /></button>
        </DialogHeader>
        <div className="vehicle-idle-facts">
          <div><span>Vehicle Number</span><strong>{alert.vehicleNumber || "—"}</strong></div>
          <div><span>Trip ID</span><strong>{alert.tripId || "—"}</strong></div>
          <div><span>Last movement</span><strong>{formatDateTime(alert.lastMovementAtMillis)}</strong></div>
          <div><span>Last known location</span><strong><MapPin size={14} />{alert.lastKnownLocation || "GPS location unavailable"}</strong></div>
          <div className="vehicle-idle-duration"><span>Idle duration</span><strong>{formatDuration(idleDuration)}</strong></div>
          {alert.gpsStatus === "unavailable" && <p className="vehicle-idle-gps-warning" role="status">GPS connectivity is unavailable. This is not being counted as confirmed vehicle inactivity.</p>}
        </div>
        <form className="vehicle-idle-reason-form" onSubmit={(event) => void handleSubmit(event)}>
          <label>
            Reason for delay <span>*</span>
            <textarea value={reason} onChange={(event) => setReason(event.target.value)} required minLength={3} maxLength={1000} placeholder="Enter reason for vehicle delay." disabled={submitting} />
          </label>
          <label>
            Date and time the vehicle will move <span>*</span>
            <input
              type="datetime-local"
              min={toLocalDateTime(now + 60_000)}
              max={toLocalDateTime(now + THIRTY_DAYS_MS)}
              value={expectedMovement}
              onChange={(event) => setExpectedMovement(event.target.value)}
              required
              disabled={submitting}
            />
            <small>Choose a time within the next 30 days.</small>
          </label>
          {error && <p className="vehicle-idle-form-error" role="alert">{error}</p>}
          <DialogFooter className="vehicle-idle-modal-actions">
            <button type="button" onClick={onLater} disabled={submitting}>Later</button>
            <button type="submit" disabled={!canSubmit}>{submitting ? "Saving…" : "Submit reason"}</button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default function VehicleIdleMonitoringPage({ onSignOut }: Props) {
  const [isAdmin, setIsAdmin] = useState(false);
  const [permissionChecked, setPermissionChecked] = useState(false);
  const [alerts, setAlerts] = useState<VehicleIdleAlert[]>([]);
  const [monitorStates, setMonitorStates] = useState<VehicleIdleMonitorState[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [now, setNow] = useState(Date.now());
  const [vehicleFilter, setVehicleFilter] = useState("");
  const [tripFilter, setTripFilter] = useState("");
  const [locationFilter, setLocationFilter] = useState("");
  const [dateFilter, setDateFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<AlertFilter>("all");
  const [dialogAlertId, setDialogAlertId] = useState<string | null>(null);
  const [commentsAlert, setCommentsAlert] = useState<VehicleIdleAlert | null>(null);
  const [config, setConfig] = useState<VehicleIdleConfig>(DEFAULT_VEHICLE_IDLE_CONFIG);
  const [configLoading, setConfigLoading] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [snoozeOverrides, setSnoozeOverrides] = useState<Record<string, number>>({});
  const previousAlertStatuses = useRef<Map<string, VehicleIdleAlert["alertStatus"]> | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true;
    void getCurrentUserProfile().then((profile) => {
      if (active) setIsAdmin(profile?.isAdmin === true || profile?.role === "admin");
    }).catch((error) => {
      if (active) setLoadError(error instanceof Error ? error.message : "Your profile could not be verified.");
    }).finally(() => {
      if (active) setPermissionChecked(true);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    setLoading(true);
    const unsubscribeAlerts = subscribeToVehicleIdleAlerts((nextAlerts) => {
      setAlerts(nextAlerts);
      setLoading(false);
      setLoadError("");
    }, (error) => {
      setLoadError(error.message || "Vehicle idle alerts could not be loaded.");
      setLoading(false);
    });
    const unsubscribeStates = subscribeToVehicleIdleMonitorStates(setMonitorStates, (error) => {
      setLoadError(error.message || "GPS monitor status could not be loaded.");
    });
    return () => {
      unsubscribeAlerts();
      unsubscribeStates();
    };
  }, [isAdmin, refreshKey]);

  useEffect(() => {
    if (!alerts.length) return;
    if (previousAlertStatuses.current === null) {
      previousAlertStatuses.current = new Map(alerts.map((alert) => [alert.id, alert.alertStatus]));
      return;
    }
    const previousStatuses = previousAlertStatuses.current;
    for (const alert of alerts) {
      const previousStatus = previousStatuses.get(alert.id);
      if (alert.alertStatus === "overdue" && previousStatus !== "overdue") {
        toast.error(`Expected movement time passed for ${alert.vehicleNumber || "vehicle"} · Trip ${alert.tripId}.`);
      } else if (alert.alertStatus === "escalated" && previousStatus !== "escalated") {
        toast.warning(`Idle alert escalated for ${alert.vehicleNumber || "vehicle"} · Trip ${alert.tripId}.`);
      }
    }
    previousAlertStatuses.current = new Map(alerts.map((alert) => [alert.id, alert.alertStatus]));
  }, [alerts]);

  useEffect(() => {
    if (!isAdmin) return;
    let active = true;
    void getVehicleIdleConfig().then((nextConfig) => {
      if (active) setConfig(nextConfig);
    }).catch((error) => {
      if (active) setLoadError(error instanceof Error ? error.message : "Monitoring settings could not be loaded.");
    }).finally(() => {
      if (active) setConfigLoading(false);
    });
    return () => { active = false; };
  }, [isAdmin]);

  const activeAlerts = useMemo(() => alerts.filter(alertIsActive), [alerts]);
  const visibleAlerts = useMemo(() => alerts.filter((alert) => {
    const matchesVehicle = !vehicleFilter || alert.vehicleNumber.toLowerCase().includes(vehicleFilter.trim().toLowerCase());
    const matchesTrip = !tripFilter || alert.tripId.toLowerCase().includes(tripFilter.trim().toLowerCase());
    const matchesLocation = !locationFilter || alert.lastKnownLocation.toLowerCase().includes(locationFilter.trim().toLowerCase());
    const matchesDate = !dateFilter || dateKey(alert.idleStartedAtMillis) === dateFilter;
    const matchesStatus = statusFilter === "all"
      || (statusFilter === "active" && alert.alertStatus === "active" && !alert.reasonSubmitted)
      || (statusFilter === "escalated" && alert.alertStatus === "escalated")
      || (statusFilter === "overdue" && alert.alertStatus === "overdue")
      || (statusFilter === "resolved" && alert.alertStatus === "resolved")
      || (statusFilter === "gps_unavailable" && alert.gpsStatus === "unavailable");
    return matchesVehicle && matchesTrip && matchesLocation && matchesDate && matchesStatus;
  }), [alerts, dateFilter, locationFilter, statusFilter, tripFilter, vehicleFilter]);

  const dialogAlert = alerts.find((alert) => alert.id === dialogAlertId && alertIsActive(alert)) ?? null;
  useEffect(() => {
    if (dialogAlertId && !dialogAlert) setDialogAlertId(null);
  }, [dialogAlert, dialogAlertId]);

  useEffect(() => {
    if (dialogAlertId) return;
    const nextAlert = activeAlerts.find((alert) => !alert.reasonSubmitted
      && !isAlertSnoozed({
        ...alert,
        snoozedUntilMillis: Math.max(alert.snoozedUntilMillis ?? 0, snoozeOverrides[alert.id] ?? 0) || null,
      }, now));
    if (nextAlert) setDialogAlertId(nextAlert.id);
  }, [activeAlerts, dialogAlertId, now, snoozeOverrides]);

  const openCount = activeAlerts.filter((alert) => alert.alertStatus !== "overdue").length;
  const submittedCount = alerts.filter((alert) => alert.reasonSubmitted).length;
  const overdueCount = activeAlerts.filter((alert) => alert.alertStatus === "overdue").length;
  const resumedCount = alerts.filter((alert) => alert.alertStatus === "resolved" && alert.resolvedReason === "vehicle_moved").length;
  const idleVehicleCount = new Set(activeAlerts.map((alert) => alert.vehicleNumber).filter(Boolean)).size;
  const gpsWarnings = monitorStates.filter((state) => state.monitoringStatus === "active" && state.gpsStatus === "unavailable");

  const handleLater = async () => {
    if (!dialogAlert) return;
    try {
      await snoozeVehicleIdleAlert(dialogAlert.id);
      setSnoozeOverrides((current) => ({ ...current, [dialogAlert.id]: Date.now() + config.reminderIntervalMinutes * 60_000 }));
      setDialogAlertId(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The alert could not be snoozed.");
    }
  };

  const handleSaveConfig = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingConfig(true);
    try {
      await saveVehicleIdleConfig(config);
      toast.success("Vehicle idle monitoring settings saved.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Monitoring settings could not be saved.");
    } finally {
      setSavingConfig(false);
    }
  };

  if (!permissionChecked) {
    return <FleetLayout onSignOut={onSignOut} activeNav="Trips"><div className="vehicle-idle-page"><div className="vehicle-idle-loading"><span className="trips-spinner" />Checking access…</div></div></FleetLayout>;
  }
  if (!auth.currentUser || !isAdmin) {
    return <FleetLayout onSignOut={onSignOut} activeNav="Trips"><div className="vehicle-idle-page"><div className="vehicle-idle-access-denied"><AlertTriangle size={23} /><strong>Administrator access required</strong><span>Vehicle Idle Monitoring is available to fleet administrators.</span></div></div></FleetLayout>;
  }

  return (
    <FleetLayout onSignOut={onSignOut} activeNav="Trips">
      <main className="vehicle-idle-page">
        <header className="vehicle-idle-page-header">
          <div>
            <div className="trips-breadcrumb"><span>Fleet Management</span><span>›</span><strong>Vehicle Idle Monitoring</strong></div>
            <h1>Vehicle Idle Monitoring</h1>
            <p>Server-monitored GPS inactivity, escalation, and trip delay reasons.</p>
          </div>
          <button type="button" className="trips-refresh-button" title="Refresh alert connection" onClick={() => setRefreshKey((current) => current + 1)}><RefreshCw size={15} /> Refresh</button>
        </header>

        {loadError && <p className="vehicle-idle-page-error" role="alert">{loadError}</p>}
        <section className="vehicle-idle-summary" aria-label="Vehicle idle summary">
          <article><span className="vehicle-idle-summary-icon orange"><Truck size={18} /></span><div><small>Total Idle Vehicles</small><strong>{idleVehicleCount}</strong></div></article>
          <article><span className="vehicle-idle-summary-icon blue"><Activity size={18} /></span><div><small>Active Idle Alerts</small><strong>{openCount}</strong></div></article>
          <article><span className="vehicle-idle-summary-icon teal"><MessageSquare size={18} /></span><div><small>Reasons Submitted</small><strong>{submittedCount}</strong></div></article>
          <article><span className="vehicle-idle-summary-icon red"><AlertTriangle size={18} /></span><div><small>Overdue Vehicles</small><strong>{overdueCount}</strong></div></article>
          <article><span className="vehicle-idle-summary-icon green"><Clock3 size={18} /></span><div><small>Vehicles Resumed</small><strong>{resumedCount}</strong></div></article>
        </section>

        {gpsWarnings.length > 0 && <section className="vehicle-idle-gps-panel" role="status">
          <div><AlertTriangle size={18} /><strong>GPS connectivity warnings</strong><span>These missing or stale GPS fixes are not counted as vehicle inactivity.</span></div>
          <ul>{gpsWarnings.map((state) => <li key={state.id}><strong>{state.vehicleNumber || "Unknown vehicle"}</strong><span>Trip {state.tripId || "—"}</span><span>{state.lastKnownLocation || "No valid fix available"}</span></li>)}</ul>
        </section>}

        <section className="vehicle-idle-settings">
          <div><strong>Monitoring settings</strong><span>GPS fixes older than 15 minutes or with reported accuracy outside the limit are not treated as vehicle inactivity.</span></div>
          <form onSubmit={(event) => void handleSaveConfig(event)}>
            <label>Stationary threshold (m)<input type="number" min={50} max={2000} value={config.stationaryDistanceMeters} onChange={(event) => setConfig((current) => ({ ...current, stationaryDistanceMeters: Number(event.target.value) }))} disabled={configLoading || savingConfig} /></label>
            <label>Max GPS accuracy (m)<input type="number" min={10} max={500} value={config.maxGpsAccuracyMeters} onChange={(event) => setConfig((current) => ({ ...current, maxGpsAccuracyMeters: Number(event.target.value) }))} disabled={configLoading || savingConfig} /></label>
            <label>Movement speed (km/h)<input type="number" min={1} max={15} value={config.movingSpeedKmph} onChange={(event) => setConfig((current) => ({ ...current, movingSpeedKmph: Number(event.target.value) }))} disabled={configLoading || savingConfig} /></label>
            <label>Reminder interval (min)<input type="number" min={5} max={240} value={config.reminderIntervalMinutes} onChange={(event) => setConfig((current) => ({ ...current, reminderIntervalMinutes: Number(event.target.value) }))} disabled={configLoading || savingConfig} /></label>
            <button type="submit" disabled={configLoading || savingConfig}>{savingConfig ? "Saving…" : "Save settings"}</button>
          </form>
        </section>

        <section className="vehicle-idle-table-card">
          <div className="vehicle-idle-table-heading"><div><h2>Idle events</h2><span>Previous records are retained when a vehicle resumes or starts a new idle event.</span></div><strong>{visibleAlerts.length} records</strong></div>
          <div className="vehicle-idle-filters">
            <input aria-label="Filter by vehicle number" placeholder="Vehicle number" value={vehicleFilter} onChange={(event) => setVehicleFilter(event.target.value)} />
            <input aria-label="Filter by trip ID" placeholder="Trip ID" value={tripFilter} onChange={(event) => setTripFilter(event.target.value)} />
            <input aria-label="Filter by location" placeholder="Location" value={locationFilter} onChange={(event) => setLocationFilter(event.target.value)} />
            <input aria-label="Filter by date" type="date" value={dateFilter} onChange={(event) => setDateFilter(event.target.value)} />
            <select aria-label="Filter by alert status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as AlertFilter)}>
              <option value="all">All statuses</option>
              <option value="active">Active</option>
              <option value="escalated">Escalated</option>
              <option value="overdue">Overdue</option>
              <option value="gps_unavailable">GPS unavailable</option>
              <option value="resolved">Resolved</option>
            </select>
          </div>
          <div className="vehicle-idle-table-wrap">
            <table className="vehicle-idle-table">
              <thead><tr><th>Vehicle Number</th><th>Trip ID</th><th>Last Location</th><th>Idle Duration</th><th>Delay Reason</th><th>Expected Movement</th><th>Alert Status</th><th>Actions</th></tr></thead>
              <tbody>
                {loading && <tr><td className="vehicle-idle-empty" colSpan={8}><span className="trips-spinner" />Loading idle alerts…</td></tr>}
                {!loading && !visibleAlerts.length && <tr><td className="vehicle-idle-empty" colSpan={8}><Activity size={23} /><strong>No vehicle idle events</strong><span>New alerts will appear here after a confirmed hour without movement.</span></td></tr>}
                {!loading && visibleAlerts.map((alert) => (
                  <tr key={alert.id}>
                    <td><strong>{alert.vehicleNumber || "—"}</strong><small>Last moved {formatDateTime(alert.lastMovementAtMillis)}</small></td>
                    <td>{alert.tripId || "—"}</td>
                    <td><span className="vehicle-idle-location"><MapPin size={13} />{alert.lastKnownLocation || "Location unavailable"}</span></td>
                    <td><span className={alert.alertStatus === "resolved" ? "vehicle-idle-duration-resolved" : "vehicle-idle-duration-live"}>{formatDuration(alert.alertStatus === "resolved" && alert.resolvedAtMillis !== null ? alert.resolvedAtMillis - alert.idleStartedAtMillis : now - alert.idleStartedAtMillis)}</span></td>
                    <td className="vehicle-idle-reason-cell">{alert.reasonForDelay || "—"}</td>
                    <td>{formatDateTime(alert.expectedMovementAtMillis)}</td>
                    <td><span className={`vehicle-idle-status ${alert.alertStatus} ${alert.gpsStatus === "unavailable" ? "gps-unavailable" : ""}`}>{alertStatusLabel(alert)}</span></td>
                    <td><div className="vehicle-idle-row-actions">
                      <button type="button" title="View trip comments" onClick={() => setCommentsAlert(alert)}><MessageSquare size={15} />Comments</button>
                      {alertIsActive(alert) && !alert.reasonSubmitted && <button type="button" title="Submit delay reason" onClick={() => setDialogAlertId(alert.id)}>Reason</button>}
                    </div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </main>
      <VehicleIdleReasonDialog
        alert={dialogAlert}
        open={Boolean(dialogAlert)}
        onLater={() => void handleLater()}
        onSubmitted={() => setDialogAlertId(null)}
      />
      {commentsAlert && <TripCommentsDialog
        open
        tripDocumentId={commentsAlert.tripDocumentId}
        tripId={commentsAlert.tripId}
        vehicleNumber={commentsAlert.vehicleNumber}
        initialLocation={commentsAlert.lastKnownLocation}
        onClose={() => setCommentsAlert(null)}
      />}
    </FleetLayout>
  );
}
