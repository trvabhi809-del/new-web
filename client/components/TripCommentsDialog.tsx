import { useEffect, useState, type FormEvent } from "react";
import { MessageSquare, MapPin, X } from "lucide-react";
import { toast } from "sonner";
import {
  addTripComment,
  subscribeToTripComments,
  type TripComment,
} from "@/firebase";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type TripCommentsDialogProps = {
  open: boolean;
  tripDocumentId: string;
  tripId: string;
  vehicleNumber: string;
  initialLocation?: string;
  additionalComments?: Array<{
    id: string;
    authorName: string;
    location: string;
    message: string;
    expectedMovementAtMillis: number | null;
    createdAtMillis: number;
  }>;
  onClose: () => void;
};

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function formatCommentDate(millis: number) {
  return new Intl.DateTimeFormat("en-IN", {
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

export function TripCommentsDialog({
  open,
  tripDocumentId,
  tripId,
  vehicleNumber,
  initialLocation = "",
  additionalComments = [],
  onClose,
}: TripCommentsDialogProps) {
  const [comments, setComments] = useState<TripComment[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [message, setMessage] = useState("");
  const [location, setLocation] = useState(initialLocation);
  const [expectedMovement, setExpectedMovement] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open || !tripDocumentId) return;
    setLoading(true);
    setLoadError("");
    return subscribeToTripComments(tripDocumentId, (nextComments) => {
      setComments(nextComments);
      setLoading(false);
    }, (error) => {
      setLoadError(error.message || "Trip comments could not be loaded.");
      setLoading(false);
    });
  }, [open, tripDocumentId]);

  useEffect(() => {
    if (open) setLocation(initialLocation);
  }, [initialLocation, open]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedMessage = message.trim();
    const expectedMovementAtMillis = expectedMovement ? new Date(expectedMovement).getTime() : null;
    if (!trimmedMessage || !location.trim()) return;
    if (expectedMovementAtMillis !== null
      && (expectedMovementAtMillis <= Date.now() || expectedMovementAtMillis > Date.now() + THIRTY_DAYS_MS)) {
      toast.error("Expected movement must be within the next 30 days.");
      return;
    }

    setSubmitting(true);
    try {
      await addTripComment({
        tripDocumentId,
        message: trimmedMessage,
        location: location.trim(),
        expectedMovementAtMillis,
      });
      setMessage("");
      setExpectedMovement("");
      toast.success("Trip comment added.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Trip comment could not be saved.");
    } finally {
      setSubmitting(false);
    }
  };

  const now = Date.now();
  const allComments = [...comments, ...additionalComments]
    .sort((first, second) => second.createdAtMillis - first.createdAtMillis);
  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }}>
      <DialogContent className="trip-comments-dialog max-h-[92vh] overflow-hidden">
        <DialogHeader className="trip-comments-header">
          <div>
            <DialogTitle>Trip comments</DialogTitle>
            <DialogDescription>Trip {tripId} <span>·</span> {vehicleNumber || "Vehicle not assigned"}</DialogDescription>
          </div>
          <button type="button" className="trip-comments-close" onClick={onClose} aria-label="Close comments"><X size={18} /></button>
        </DialogHeader>
        <div className="trip-comments-history" aria-live="polite">
          {loading && <div className="trip-comments-empty"><span className="trips-spinner" />Loading comments…</div>}
          {!loading && loadError && <p className="trip-comments-error" role="alert">{loadError}</p>}
          {!loading && !loadError && allComments.length === 0 && (
            <div className="trip-comments-empty"><MessageSquare size={22} /><strong>No comments yet</strong><span>Comments added to this trip will appear here.</span></div>
          )}
          {!loading && !loadError && allComments.map((comment) => (
            <article key={comment.id} className="trip-comment-entry">
              <div className="trip-comment-meta">
                <strong>{comment.authorName}</strong>
                <time dateTime={new Date(comment.createdAtMillis).toISOString()}>{formatCommentDate(comment.createdAtMillis)}</time>
              </div>
              {comment.location && <p className="trip-comment-location"><MapPin size={13} />{comment.location}</p>}
              <p className="trip-comment-message">{comment.message}</p>
              {comment.expectedMovementAtMillis !== null && (
                <p className="trip-comment-movement">Expected movement: {formatCommentDate(comment.expectedMovementAtMillis)}</p>
              )}
            </article>
          ))}
        </div>
        <form className="trip-comments-form" onSubmit={(event) => void handleSubmit(event)}>
          <label>
            Comment
            <textarea value={message} onChange={(event) => setMessage(event.target.value)} maxLength={2000} required placeholder="Add a trip update…" disabled={submitting} />
          </label>
          <div className="trip-comments-fields">
            <label>
              Location
              <input value={location} onChange={(event) => setLocation(event.target.value)} maxLength={200} placeholder="Location where this update was submitted" required disabled={submitting} />
            </label>
            <label>
              Expected movement (optional)
              <input
                type="datetime-local"
                min={toLocalDateTime(now)}
                max={toLocalDateTime(now + THIRTY_DAYS_MS)}
                value={expectedMovement}
                onChange={(event) => setExpectedMovement(event.target.value)}
                disabled={submitting}
              />
            </label>
          </div>
          <button className="trip-comments-submit" type="submit" disabled={submitting || !message.trim() || !location.trim()}>
            {submitting ? "Saving…" : "Add comment"}
          </button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
