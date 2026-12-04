import { addDoc, collection, getDocs, orderBy, query, where, type QueryConstraint } from "firebase/firestore";
import { type AuditAction, type AuditLog } from "@shared/api";
import { auth, db, getCurrentUserProfile, getTrips } from "@/firebase";

const AUDIT_LOGS_COLLECTION = "auditLogs";
export const RECEIPT_FIELD = "Amount Received";

function formatTimestamp(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

function currentUserId() {
  return auth.currentUser?.uid || auth.currentUser?.displayName || "system";
}

function auditLogFromDocument(id: string, data: Record<string, unknown>): AuditLog {
  return {
    id,
    timestamp: String(data.timestamp ?? ""),
    tripId: String(data.tripId ?? ""),
    action: String(data.action ?? "update") as AuditAction,
    fieldChanged: String(data.fieldChanged ?? ""),
    oldValue: data.oldValue === null || data.oldValue === undefined ? null : String(data.oldValue),
    newValue: data.newValue === null || data.newValue === undefined ? null : String(data.newValue),
    updatedBy: String(data.updatedBy ?? "system"),
    comments: String(data.comments ?? ""),
    status: data.status === "failed" ? "failed" : "success",
    point: data.point === "loading" || data.point === "unloading" ? data.point : undefined,
    documentUrl: typeof data.documentUrl === "string" && data.documentUrl ? data.documentUrl : undefined,
  };
}

export const auditLogService = {
  async createAuditLog(
    tripId: string,
    action: AuditAction,
    fieldChanged = "",
    oldValue?: string,
    newValue?: string,
    updatedBy = currentUserId(),
    comments = "",
    point?: "loading" | "unloading",
    documentUrl?: string,
  ): Promise<AuditLog> {
    const auditLog: Omit<AuditLog, "id"> = {
      timestamp: formatTimestamp(new Date()),
      tripId,
      action,
      fieldChanged,
      oldValue: oldValue ?? null,
      newValue: newValue ?? null,
      updatedBy: updatedBy || "system",
      comments,
      status: "success",
      ...(point ? { point } : {}),
      ...(documentUrl ? { documentUrl } : {}),
    };
    const document = await addDoc(collection(db, AUDIT_LOGS_COLLECTION), auditLog);
    return { id: document.id, ...auditLog };
  },

  async getAllAuditLogs(): Promise<AuditLog[]> {
    const profile = await getCurrentUserProfile();
    const isFleetAdmin = profile?.isAdmin === true || profile?.role === "admin";
    const auditLogsReference = collection(db, AUDIT_LOGS_COLLECTION);

    if (isFleetAdmin) {
      const snapshot = await getDocs(query(auditLogsReference, orderBy("timestamp", "desc")));
      return snapshot.docs.map((document) => auditLogFromDocument(document.id, document.data() as Record<string, unknown>));
    }

    const visibleTrips = await getTrips();
    const tripIds = [...new Set(visibleTrips.map((trip) => trip.documentId).filter(Boolean))];
    if (!tripIds.length) return [];

    const snapshots = await Promise.all(
      tripIds.map((tripId) => getDocs(query(auditLogsReference, where("tripId", "==", tripId)))),
    );
    return snapshots
      .flatMap((snapshot) => snapshot.docs.map((document) => auditLogFromDocument(document.id, document.data() as Record<string, unknown>)))
      .sort((first, second) => second.timestamp.localeCompare(first.timestamp));
  },

  async getAuditLogsByTripId(tripId: string): Promise<AuditLog[]> {
    const constraints: QueryConstraint[] = [where("tripId", "==", tripId), orderBy("timestamp", "desc")];
    const snapshot = await getDocs(query(collection(db, AUDIT_LOGS_COLLECTION), ...constraints));
    return snapshot.docs.map((document) => auditLogFromDocument(document.id, document.data() as Record<string, unknown>));
  },

  async logTripCreation(tripId: string, customerCompanyName: string, userId = currentUserId()) {
    await this.createAuditLog(tripId, "create", "Trip", "N/A", `Trip created for ${customerCompanyName}`, userId, "Trip creation");
  },

  async logTripUpdate(tripId: string, fieldChanged: string, oldValue: string | number | undefined, newValue: string | number | undefined, userId = currentUserId()) {
    const previous = String(oldValue ?? "");
    const next = String(newValue ?? "");
    if (previous === next) return;
    await this.createAuditLog(tripId, "update", fieldChanged, previous, next, userId, `Field "${fieldChanged}" updated`);
  },

  async logCustomerReceipt(
    tripId: string,
    amount: number,
    previousReceived: number,
    newReceived: number,
    receivedOn: string,
    note: string,
    fileUrl: string,
    userId = currentUserId(),
  ) {
    const details = [`Receipt of ₹${amount.toLocaleString("en-IN", { maximumFractionDigits: 2 })} received on ${receivedOn}`, note && `Note: ${note}`]
      .filter(Boolean)
      .join(". ");
    await this.createAuditLog(tripId, "update", RECEIPT_FIELD, String(previousReceived), String(newReceived), userId, details, undefined, fileUrl || undefined);
  },

  async logTripDeletion(tripId: string, customerCompanyName: string, userId = currentUserId()) {
    await this.createAuditLog(tripId, "delete", "Trip", `Trip for ${customerCompanyName}`, "DELETED", userId, "Trip deletion");
  },

  async logTripStatusChange(tripId: string, oldStatus: string, newStatus: string, userId = currentUserId()) {
    if (oldStatus === newStatus) return;
    await this.createAuditLog(tripId, "update", "Status", oldStatus, newStatus, userId, `Status changed from ${oldStatus} to ${newStatus}`);
  },

  async logTripApproval(tripId: string, userId = currentUserId()) {
    await this.createAuditLog(tripId, "approve", "Status", "pending", "approved", userId, "Trip approved");
  },

  async logTripCancellation(tripId: string, reason: string, userId = currentUserId()) {
    await this.createAuditLog(tripId, "cancel", "Status", "active", "cancelled", userId, `Trip cancelled: ${reason}`);
  },
};
