import { useEffect, useState, type FormEvent } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { submitJobIdleReason, type JobIdleAlert } from "@/firebase";
import { resolveLocationLabel } from "@/pages/Index";

const FINAL_ALERT_ROUND = 2;
const MAX_EXPECTED_MOVE_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;

export function formatAlertDateTime(millis: number) {
  return new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(millis));
}

export function ResolvedLocation({ location }: { location: string }) {
  const [label, setLabel] = useState("");
  useEffect(() => {
    let active = true;
    void resolveLocationLabel(location).then((resolved) => { if (active) setLabel(resolved); });
    return () => { active = false; };
  }, [location]);
  return <>{label || "Locating…"}</>;
}

function toDatetimeLocalValue(millis: number) {
  const offsetMs = new Date(millis).getTimezoneOffset() * 60000;
  return new Date(millis - offsetMs).toISOString().slice(0, 16);
}

export function JobIdleAlertDialog({ alert, onClose, onSnooze }: { alert: JobIdleAlert | null; onClose: () => void; onSnooze: () => void }) {
  if (!alert) return null;
  return <JobIdleAlertForm key={alert.id} alert={alert} onClose={onClose} onSnooze={onSnooze} />;
}

function JobIdleAlertForm({ alert, onClose, onSnooze }: { alert: JobIdleAlert; onClose: () => void; onSnooze: () => void }) {
  const isFinalRound = alert.round >= FINAL_ALERT_ROUND;
  const alertCreatedAt = alert.createdAtMillis || alert.idleSinceMillis;
  const [reason, setReason] = useState("");
  const [expectedMove, setExpectedMove] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [elapsedSeconds, setElapsedSeconds] = useState(() => Math.max(0, Math.floor((Date.now() - alertCreatedAt) / 1000)));

  useEffect(() => {
    const updateElapsedTime = () => setElapsedSeconds(Math.max(0, Math.floor((Date.now() - alertCreatedAt) / 1000)));
    updateElapsedTime();
    const intervalId = window.setInterval(updateElapsedTime, 1000);
    return () => window.clearInterval(intervalId);
  }, [alertCreatedAt]);

  const now = Date.now();
  const trimmedReason = reason.trim();
  const expectedMoveAtMillis = expectedMove ? new Date(expectedMove).getTime() : null;
  const reasonValid = trimmedReason.length >= 3 && trimmedReason.length <= 1000;
  const expectedMoveValid = isFinalRound || (
    expectedMoveAtMillis !== null
    && Number.isFinite(expectedMoveAtMillis)
    && expectedMoveAtMillis > now
    && expectedMoveAtMillis <= now + MAX_EXPECTED_MOVE_AHEAD_MS
  );
  const canSubmit = reasonValid && expectedMoveValid && !submitting;
  const previousResponse = alert.responses[alert.responses.length - 1];
  const elapsedLabel = [
    String(Math.floor(elapsedSeconds / 3600)).padStart(2, "0"),
    String(Math.floor((elapsedSeconds % 3600) / 60)).padStart(2, "0"),
    String(elapsedSeconds % 60).padStart(2, "0"),
  ].join(":");

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError("");
    try {
      await submitJobIdleReason({
        alertId: alert.id,
        reason: trimmedReason,
        expectedMoveAtMillis: isFinalRound ? null : expectedMoveAtMillis,
      });
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not save the reason. Try again.");
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onSnooze(); }}>
      <DialogContent className="job-idle-alert-dialog max-h-[90vh] overflow-y-auto">
        <DialogHeader className="job-idle-alert-header">
          <div className="job-idle-alert-title-row">
            <DialogTitle>{isFinalRound ? "Vehicle still idle" : "Vehicle idle for over 60 minutes"}</DialogTitle>
            <span className="job-idle-alert-timer" role="timer" aria-label={`Alert open for ${elapsedLabel}`} title="Time since this alert was opened"><strong>{elapsedLabel}</strong></span>
          </div>
          <DialogDescription>
            {alert.vehicleNumber || "Vehicle"} on trip {alert.tripId} has not moved since {formatAlertDateTime(alert.idleSinceMillis)}.
            {isFinalRound && alert.expectedMoveAtMillis !== null && ` It was expected to move by ${formatAlertDateTime(alert.expectedMoveAtMillis)}.`}
          </DialogDescription>
        </DialogHeader>
        <form className="job-idle-alert-form" onSubmit={handleSubmit}>
          {alert.lastLocation && <p className="job-idle-alert-location">Last known location: <ResolvedLocation location={alert.lastLocation} /></p>}
          {isFinalRound && previousResponse && <p className="job-idle-alert-previous-reason">Earlier reason from {previousResponse.submittedByName || "a user"}: {previousResponse.reason}</p>}
          <label className="job-idle-alert-field">
            Reason for delay
            <textarea
              className="job-idle-alert-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={1000}
              required
              disabled={submitting}
            />
          </label>
          {!isFinalRound && (
            <label className="job-idle-alert-field">
              Date and time the vehicle will move
              <input
                type="datetime-local"
                className="job-idle-alert-date"
                min={toDatetimeLocalValue(now)}
                value={expectedMove}
                onChange={(event) => setExpectedMove(event.target.value)}
                required
                disabled={submitting}
              />
              <span className="job-idle-alert-hint">Must be within the next 30 days.</span>
            </label>
          )}
          {error && <p role="alert" className="job-idle-alert-error">{error}</p>}
          <DialogFooter className="job-idle-alert-footer">
            <button type="button" className="job-idle-alert-later" onClick={onSnooze} disabled={submitting}>Later</button>
            <button type="submit" className="job-idle-alert-submit" disabled={!canSubmit}>{submitting ? "Saving…" : "Submit reason"}</button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
