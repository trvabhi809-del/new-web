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
  const [reason, setReason] = useState("");
  const [expectedMove, setExpectedMove] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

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
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isFinalRound ? "Vehicle still idle" : "Vehicle idle for over 60 minutes"}</DialogTitle>
          <DialogDescription>
            {alert.vehicleNumber || "Vehicle"} on trip {alert.tripId} has not moved since {formatAlertDateTime(alert.idleSinceMillis)}.
            {isFinalRound && alert.expectedMoveAtMillis !== null && ` It was expected to move by ${formatAlertDateTime(alert.expectedMoveAtMillis)}.`}
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={handleSubmit}>
          {alert.lastLocation && <p className="text-xs text-[#657782]">Last known location: <ResolvedLocation location={alert.lastLocation} /></p>}
          {isFinalRound && previousResponse && <p className="rounded-md bg-[#f4f7f9] px-3 py-2 text-xs text-[#4a5b64]">Earlier reason from {previousResponse.submittedByName || "a user"}: {previousResponse.reason}</p>}
          <label className="grid gap-1.5 text-sm font-medium text-[#1f3440]">
            Reason for delay
            <textarea
              className="min-h-24 rounded-md border border-[#c9d1d8] px-3 py-2 text-sm font-normal outline-none focus:border-[#1286c3]"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={1000}
              required
              disabled={submitting}
            />
          </label>
          {!isFinalRound && (
            <label className="grid gap-1.5 text-sm font-medium text-[#1f3440]">
              Date and time the vehicle will move
              <input
                type="datetime-local"
                className="h-10 rounded-md border border-[#c9d1d8] px-3 text-sm font-normal outline-none focus:border-[#1286c3]"
                min={toDatetimeLocalValue(now)}
                value={expectedMove}
                onChange={(event) => setExpectedMove(event.target.value)}
                required
                disabled={submitting}
              />
              <span className="text-xs font-normal text-[#657782]">Must be within the next 30 days.</span>
            </label>
          )}
          {error && <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
          <DialogFooter>
            <button type="button" className="rounded-md border border-[#c9d1d8] px-4 py-2 text-sm hover:bg-[#f7f8fa] disabled:opacity-50" onClick={onSnooze} disabled={submitting}>Later</button>
            <button type="submit" className="rounded-md bg-[#1286c3] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50" disabled={!canSubmit}>{submitting ? "Saving…" : "Submit reason"}</button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
