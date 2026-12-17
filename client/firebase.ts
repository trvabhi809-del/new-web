import { FirebaseError, getApps, initializeApp } from "firebase/app";
import { RecaptchaVerifier, getAuth, signInWithEmailAndPassword, signInWithPhoneNumber, signOut, type ConfirmationResult } from "firebase/auth";
import { getFunctions, httpsCallable } from "firebase/functions";
import { deleteObject, getDownloadURL, getStorage, ref, uploadBytes } from "firebase/storage";
import { Timestamp, addDoc, collection, collectionGroup, deleteDoc, deleteField, doc, getDoc, getDocs, getFirestore, limit, onSnapshot, orderBy, query, runTransaction, serverTimestamp, setDoc, updateDoc, where, type DocumentSnapshot, type QueryDocumentSnapshot, type Unsubscribe } from "firebase/firestore";
import { normalizeTollPlaza, normalizeTollRateHistory, type TollEstimateRecord, type TollPlaza, type TollRateHistory, type TollVehicleClass } from "@/lib/tolls";
import type { FleetXTripHistory } from "@shared/api";

const firebaseConfig = {
  apiKey: "AIzaSyCDWAcTD1CwS8_t_N8Khfsw6__fiLIshcw",
  authDomain: "vasudevfleet-c84d6.firebaseapp.com",
  projectId: "vasudevfleet-c84d6",
  storageBucket: "vasudevfleet-c84d6.firebasestorage.app",
  messagingSenderId: "269780727361",
  appId: "1:269780727361:web:7b5f9d204cfc70ad5e78c0",
  measurementId: "G-CN8S4V5XLK",
};

export const isFirebaseConfigured = true;
export const app = getApps()[0] ?? initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
export const storage = getStorage(app);

export type FuelHistoryVehicle = {
  vehicleId: string;
  vehicleNumber: string;
  driverName: string;
  tankCapacityLitres: number | null;
  latestFuelLitres: number;
  latestOdometerKm: number | null;
};

export type FuelHistoryReading = {
  capturedAt: number;
  fuelLitres: number;
  tankCapacityLitres: number | null;
  odometerKm: number | null;
  speedKmh: number;
  latitude: number | null;
  longitude: number | null;
};

export async function getFuelHistoryVehicles(): Promise<FuelHistoryVehicle[]> {
  const snapshot = await getDocs(query(collection(db, "fuelVehicles"), orderBy("vehicleNumber")));
  return snapshot.docs.map((document) => {
    const data = document.data();
    return {
      vehicleId: String(data.vehicleId),
      vehicleNumber: String(data.vehicleNumber),
      driverName: String(data.driverName ?? "Unassigned"),
      tankCapacityLitres: data.tankCapacityLitres === null ? null : Number(data.tankCapacityLitres),
      latestFuelLitres: Number(data.latestFuelLitres),
      latestOdometerKm: data.latestOdometerKm === null ? null : Number(data.latestOdometerKm),
    };
  });
}

export async function getVehiclePlaybackHistory(vehicleId: string, from: number, to: number): Promise<FleetXTripHistory> {
  const readings = collection(db, "vehiclePlayback", encodeURIComponent(vehicleId), "readings");
  const snapshot = await getDocs(query(readings, where("capturedAt", ">=", Timestamp.fromMillis(from)), where("capturedAt", "<=", Timestamp.fromMillis(to)), orderBy("capturedAt", "asc")));
  const routePoints = snapshot.docs.flatMap((document) => {
    const data = document.data();
    const latitude = Number(data.latitude);
    const longitude = Number(data.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return [];
    return [{
      latitude,
      longitude,
      timeStamp: (data.capturedAt as Timestamp).toDate().toISOString(),
      speed: Number(data.speedKmh) || 0,
      course: Number(data.course) || 0,
      status: typeof data.status === "string" ? data.status : undefined,
    }];
  });
  const first = routePoints[0];
  const last = routePoints[routePoints.length - 1];
  if (!first || !last) return { trips: [], totalKm: 0 };
  const firstOdometer = snapshot.docs[0].data().odometerKm;
  const lastOdometer = snapshot.docs[snapshot.docs.length - 1].data().odometerKm;
  const odometerDistance = firstOdometer === null || firstOdometer === undefined || lastOdometer === null || lastOdometer === undefined
    ? Number.NaN
    : Number(lastOdometer) - Number(firstOdometer);
  const haversineDistance = routePoints.slice(1).reduce((distance, point, index) => {
    const previous = routePoints[index];
    const radians = (value: number) => value * Math.PI / 180;
    const latDelta = radians(point.latitude - previous.latitude);
    const lngDelta = radians(point.longitude - previous.longitude);
    const arc = Math.sin(latDelta / 2) ** 2 + Math.cos(radians(previous.latitude)) * Math.cos(radians(point.latitude)) * Math.sin(lngDelta / 2) ** 2;
    return distance + 6371 * 2 * Math.atan2(Math.sqrt(arc), Math.sqrt(1 - arc));
  }, 0);
  const totalKm = Number.isFinite(odometerDistance) && odometerDistance >= 0 ? odometerDistance : haversineDistance;
  return { trips: [{ tripId: "saved-route", vehicleNumber: String(snapshot.docs[0].data().vehicleNumber ?? ""), startTime: first.timeStamp, endTime: last.timeStamp, distanceKm: totalKm, routePoints }], totalKm };
}

export async function getFuelHistoryReadings(vehicleId: string, from: number, to: number): Promise<FuelHistoryReading[]> {
  const readings = collection(db, "fuelVehicles", encodeURIComponent(vehicleId), "readings");
  const snapshot = await getDocs(query(readings, where("capturedAt", ">=", Timestamp.fromMillis(from)), where("capturedAt", "<=", Timestamp.fromMillis(to)), orderBy("capturedAt", "asc")));
  return snapshot.docs.map((document) => {
    const data = document.data();
    return {
      capturedAt: (data.capturedAt as Timestamp).toMillis(),
      fuelLitres: Number(data.fuelLitres),
      tankCapacityLitres: data.tankCapacityLitres === null ? null : Number(data.tankCapacityLitres),
      odometerKm: data.odometerKm === null ? null : Number(data.odometerKm),
      speedKmh: Number(data.speedKmh),
      latitude: Number.isFinite(Number(data.latitude)) ? Number(data.latitude) : null,
      longitude: Number.isFinite(Number(data.longitude)) ? Number(data.longitude) : null,
    };
  });
}
const functions = getFunctions(app);
export type FleetMenuAccess = {
  realtime: boolean;
  fuelGraph: boolean;
  vehicles: boolean;
  customers: boolean;
  drivers: boolean;
};

export type UserProfile = {
  isAdmin?: boolean;
  role?: string;
  assigneeName?: string;
  name?: string;
  menuAccess?: Partial<FleetMenuAccess>;
};

export type FleetUserRole = "fleet_manager" | "admin";

export type IssueStatus = "open" | "closed";

export type IssueRecord = {
  id: string;
  title: string;
  description: string;
  category: string;
  status: IssueStatus;
  createdBy: string;
  createdByName: string;
  createdByEmail: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string;
  closedBy: string;
  closedByName: string;
  imageUrl: string;
  imagePath: string;
};

export type IssueInput = {
  title: string;
  description: string;
  category: string;
  imageFile?: File;
};

function mapIssueDocument(issueId: string, data: Record<string, unknown>): IssueRecord {
  return {
    id: issueId,
    title: typeof data.title === "string" ? data.title : "",
    description: typeof data.description === "string" ? data.description : "",
    category: typeof data.category === "string" ? data.category : "Other",
    status: data.status === "closed" ? "closed" : "open",
    createdBy: typeof data.createdBy === "string" ? data.createdBy : "",
    createdByName: typeof data.createdByName === "string" ? data.createdByName : "Fleet user",
    createdByEmail: typeof data.createdByEmail === "string" ? data.createdByEmail : "",
    createdAt: firestoreDateValue(data.createdAt),
    updatedAt: firestoreDateValue(data.updatedAt),
    closedAt: firestoreDateValue(data.closedAt),
    closedBy: typeof data.closedBy === "string" ? data.closedBy : "",
    closedByName: typeof data.closedByName === "string" ? data.closedByName : "",
    imageUrl: typeof data.imageUrl === "string" ? data.imageUrl : "",
    imagePath: typeof data.imagePath === "string" ? data.imagePath : "",
  };
}

export function subscribeToIssues(isAdmin: boolean, onChange: (issues: IssueRecord[]) => void, onError: (error: Error) => void): Unsubscribe {
  const currentUser = auth.currentUser;
  const issuesQuery = isAdmin
    ? collection(db, "issues")
    : query(collection(db, "issues"), where("createdBy", "==", currentUser?.uid ?? ""));
  return onSnapshot(issuesQuery, (snapshot) => {
    const issues = snapshot.docs
      .map((issueDocument) => mapIssueDocument(issueDocument.id, issueDocument.data()))
      .sort((left, right) => (right.createdAt || "").localeCompare(left.createdAt || ""));
    onChange(issues);
  }, onError);
}

export async function createIssue(input: IssueInput) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to raise an issue.");
  const profile = await getCurrentUserProfile();
  const displayName = profile?.assigneeName?.trim() || currentUser.displayName?.trim() || currentUser.email?.split("@")[0] || "Fleet user";
  const issueReference = doc(collection(db, "issues"));
  let imageUrl = "";
  let imagePath = "";
  if (input.imageFile) {
    imagePath = `issue-attachments/${currentUser.uid}/${issueReference.id}/${input.imageFile.name}`;
    const imageReference = ref(storage, imagePath);
    await uploadBytes(imageReference, input.imageFile, { contentType: input.imageFile.type });
    imageUrl = await getDownloadURL(imageReference);
  }
  await setDoc(issueReference, {
    title: input.title,
    description: input.description,
    category: input.category,
    imageUrl,
    imagePath,
    status: "open",
    createdBy: currentUser.uid,
    createdByName: displayName,
    createdByEmail: currentUser.email || "",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    closedAt: null,
    closedBy: "",
    closedByName: "",
  });
}

export async function closeIssue(issueId: string) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to close an issue.");
  const profile = await getCurrentUserProfile();
  const displayName = profile?.assigneeName?.trim() || currentUser.displayName?.trim() || currentUser.email?.split("@")[0] || "Fleet user";
  await updateDoc(doc(db, "issues", issueId), {
    status: "closed",
    updatedAt: serverTimestamp(),
    closedAt: serverTimestamp(),
    closedBy: currentUser.uid,
    closedByName: displayName,
  });
}

export type FleetUserSummary = {
  uid: string;
  email: string;
  displayName: string;
  role: FleetUserRole | "";
  menuAccess: FleetMenuAccess;
  deviceIds: string[];
  disabled: boolean;
  creationTime: string;
  lastSignInTime: string;
};

export async function getCurrentUserProfile(): Promise<UserProfile | undefined> {
  const currentUser = auth.currentUser;
  if (!currentUser) return undefined;
  const snapshot = await getDoc(doc(db, "users", currentUser.uid));
  return snapshot.data() as UserProfile | undefined;
}

function firestoreDateValue(value: unknown) {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  return typeof value === "string" ? value : "";
}

export async function getFleetUsers(): Promise<FleetUserSummary[]> {
  const snapshot = await getDocs(collection(db, "users"));
  return snapshot.docs.map((userDocument) => {
    const data = userDocument.data();
    return {
      uid: userDocument.id,
      email: typeof data.email === "string" ? data.email : "",
      displayName: typeof data.name === "string" ? data.name : "",
      role: data.role === "admin" || data.role === "fleet_manager" ? data.role : "",
      menuAccess: {
        realtime: data.menuAccess?.realtime === true,
        fuelGraph: data.menuAccess?.fuelGraph === true,
        vehicles: data.menuAccess?.vehicles === true,
        customers: data.menuAccess?.customers === true,
        drivers: data.menuAccess?.drivers === true,
      },
      deviceIds: Array.isArray(data.deviceIds) ? data.deviceIds.filter((deviceId): deviceId is string => typeof deviceId === "string") : [],
      disabled: data.disabled === true,
      creationTime: firestoreDateValue(data.createdAt),
      lastSignInTime: firestoreDateValue(data.lastLoginAt),
    };
  });
}

export async function updateFleetUserRole(userId: string, role: FleetUserRole) {
  await updateDoc(doc(db, "users", userId), {
    role,
    isAdmin: role === "admin",
  });
}

export async function updateFleetUserMenuAccess(userId: string, menuAccess: FleetMenuAccess) {
  await updateDoc(doc(db, "users", userId), { menuAccess });
}

export async function updateFleetUserDeviceIds(userId: string, deviceIds: string[]) {
  await updateDoc(doc(db, "users", userId), { deviceIds });
}

export async function getDeviceNames() {
  const snapshot = await getDocs(collection(db, "devices"));
  const names: Record<string, string> = {};
  snapshot.docs.forEach((deviceDocument) => {
    const name = deviceDocument.data().name;
    if (typeof name === "string") names[deviceDocument.id] = name;
  });
  return { deviceIds: snapshot.docs.map((deviceDocument) => deviceDocument.id), names };
}

export async function updateDeviceName(deviceId: string, name: string) {
  await setDoc(doc(db, "devices", deviceId), { name }, { merge: true });
}

export type LeadNote = { id: string; text: string; createdByName: string; createdAt: number };

export function subscribeToLeadNotes(leadKey: string, onChange: (notes: LeadNote[]) => void, onError: (error: Error) => void): Unsubscribe {
  const notesQuery = query(collection(db, "leadNotes", encodeURIComponent(leadKey), "notes"), orderBy("createdAt", "desc"));
  return onSnapshot(notesQuery, (snapshot) => {
    onChange(snapshot.docs.map((noteDocument) => {
      const data = noteDocument.data({ serverTimestamps: "estimate" });
      return {
        id: noteDocument.id,
        text: typeof data.text === "string" ? data.text : "",
        createdByName: typeof data.createdByName === "string" ? data.createdByName : "",
        createdAt: data.createdAt instanceof Timestamp ? data.createdAt.toMillis() : Date.now(),
      };
    }));
  }, onError);
}

export async function addLeadNote(leadKey: string, text: string) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to add a note.");
  const displayName = currentUser.displayName || currentUser.email || "Fleet user";
  await addDoc(collection(db, "leadNotes", encodeURIComponent(leadKey), "notes"), {
    text,
    createdBy: currentUser.uid,
    createdByName: displayName,
    createdAt: serverTimestamp(),
  });
}

export type LeadTaskPriority = "None" | "Low" | "Medium" | "High";
export type LeadTaskStatus = "Pending" | "Closed";
export type LeadTask = { id: string; createdAt: number; dueAt: number; note: string; assignee: string; creator: string; priority: LeadTaskPriority; status: LeadTaskStatus };

export type LeadTaskReminder = LeadTask & { leadKey: string };

const TASK_REMINDER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function leadTaskFromDocument(taskDocument: QueryDocumentSnapshot): LeadTask {
  const data = taskDocument.data({ serverTimestamps: "estimate" });
  return {
    id: taskDocument.id,
    createdAt: data.createdAt instanceof Timestamp ? data.createdAt.toMillis() : Date.now(),
    dueAt: typeof data.dueAt === "number" ? data.dueAt : 0,
    note: typeof data.note === "string" ? data.note : "",
    assignee: typeof data.assignee === "string" ? data.assignee : "",
    creator: typeof data.creator === "string" ? data.creator : "",
    priority: data.priority === "Low" || data.priority === "Medium" || data.priority === "High" ? data.priority : "None",
    status: data.status === "Closed" ? "Closed" : "Pending",
  };
}

export function subscribeToLeadTasks(leadKey: string, onChange: (tasks: LeadTask[]) => void, onError: (error: Error) => void): Unsubscribe {
  const tasksQuery = query(collection(db, "leadTasks", encodeURIComponent(leadKey), "tasks"), orderBy("createdAt", "desc"));
  return onSnapshot(tasksQuery, (snapshot) => {
    onChange(snapshot.docs.map(leadTaskFromDocument));
  }, onError);
}

export function subscribeToTaskReminders(onChange: (tasks: LeadTaskReminder[]) => void, onError: (error: Error) => void): Unsubscribe {
  const remindersQuery = query(
    collectionGroup(db, "tasks"),
    where("dueAt", ">=", Date.now() - TASK_REMINDER_WINDOW_MS),
    orderBy("dueAt", "desc"),
    limit(100),
  );
  return onSnapshot(remindersQuery, (snapshot) => {
    onChange(snapshot.docs.map((taskDocument) => ({
      ...leadTaskFromDocument(taskDocument),
      leadKey: decodeURIComponent(taskDocument.ref.parent.parent?.id ?? ""),
    })));
  }, onError);
}

export async function loadLeadTasks(): Promise<LeadTask[]> {
  const snapshot = await getDocs(collectionGroup(db, "tasks"));
  return snapshot.docs.map(leadTaskFromDocument);
}

export async function addLeadTask(leadKey: string, task: Omit<LeadTask, "id" | "createdAt">) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to create a task.");
  await addDoc(collection(db, "leadTasks", encodeURIComponent(leadKey), "tasks"), {
    ...task,
    createdBy: currentUser.uid,
    createdAt: serverTimestamp(),
  });
}

export async function updateLeadTask(leadKey: string, taskId: string, patch: Partial<Pick<LeadTask, "note" | "priority" | "dueAt" | "status">>) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to update a task.");
  await updateDoc(doc(db, "leadTasks", encodeURIComponent(leadKey), "tasks", taskId), {
    ...patch,
    updatedBy: currentUser.uid,
    updatedAt: serverTimestamp(),
  });
}

export async function deleteLeadTask(leadKey: string, taskId: string) {
  if (!auth.currentUser) throw new Error("You must be signed in to delete a task.");
  await deleteDoc(doc(db, "leadTasks", encodeURIComponent(leadKey), "tasks", taskId));
}

export function leadPhoneKey(phone: string) {
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : "";
}

export function subscribeToLeadProfileFields(leadKey: string, onChange: (fields: Record<string, string>) => void, onError: (error: Error) => void): Unsubscribe {
  return onSnapshot(doc(db, "leadProfiles", encodeURIComponent(leadKey)), (snapshot) => {
    const stored = snapshot.data()?.fields;
    if (!stored || typeof stored !== "object") {
      onChange({});
      return;
    }
    onChange(Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, string] => typeof entry[1] === "string")));
  }, onError);
}

export async function saveLeadProfileField(leadKey: string, label: string, value: string) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to edit a lead.");
  await setDoc(doc(db, "leadProfiles", encodeURIComponent(leadKey)), {
    fields: { [label]: value },
    updatedBy: currentUser.uid,
    updatedAt: serverTimestamp(),
  }, { merge: true });
}

export type LeadTripEventType = "created" | "contact-updated";
export type LeadTripEvent = { id: string; type: LeadTripEventType; tripId: string; tripDocumentId: string; customerCompanyName: string; createdByName: string; createdAt: number };

export function subscribeToLeadTripEvents(phoneKey: string, onChange: (events: LeadTripEvent[]) => void, onError: (error: Error) => void): Unsubscribe {
  const eventsQuery = query(collection(db, "leadTripEvents", phoneKey, "events"), orderBy("createdAt", "desc"));
  return onSnapshot(eventsQuery, (snapshot) => {
    onChange(snapshot.docs.map((eventDocument) => {
      const data = eventDocument.data({ serverTimestamps: "estimate" });
      return {
        id: eventDocument.id,
        type: data.type === "contact-updated" ? "contact-updated" : "created",
        tripId: typeof data.tripId === "string" ? data.tripId : "",
        tripDocumentId: typeof data.tripDocumentId === "string" ? data.tripDocumentId : "",
        customerCompanyName: typeof data.customerCompanyName === "string" ? data.customerCompanyName : "",
        createdByName: typeof data.createdByName === "string" ? data.createdByName : "",
        createdAt: data.createdAt instanceof Timestamp ? data.createdAt.toMillis() : Date.now(),
      };
    }));
  }, onError);
}

export async function addLeadTripEvent(contactNumber: string, event: { type: LeadTripEventType; tripId: string; tripDocumentId: string; customerCompanyName: string }) {
  const phoneKey = leadPhoneKey(contactNumber);
  if (!phoneKey) return;
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to log a trip event.");
  const displayName = currentUser.displayName || currentUser.email || "Fleet user";
  await addDoc(collection(db, "leadTripEvents", phoneKey, "events"), {
    type: event.type,
    tripId: event.tripId,
    tripDocumentId: event.tripDocumentId,
    customerCompanyName: event.customerCompanyName,
    createdBy: currentUser.uid,
    createdByName: displayName,
    createdAt: serverTimestamp(),
  });
}

export async function findTripDocumentIdByTripId(tripId: string): Promise<string | null> {
  const numericTripId = Number(tripId);
  const candidates = Number.isNaN(numericTripId) ? [tripId] : [tripId, numericTripId];
  const snapshot = await getDocs(query(collection(db, "trips"), where("tripId", "in", candidates)));
  return snapshot.docs[0]?.id ?? null;
}

export type LeadStageRecord = { label: string; color: string; reasons?: string[] };
export type LeadStageGroupRecord = { title: string; stages: LeadStageRecord[] };

const leadStagesReference = () => doc(db, "leadConfig", "stages");

export function subscribeToLeadStageGroups(onChange: (groups: LeadStageGroupRecord[] | undefined) => void, onError: (error: Error) => void): Unsubscribe {
  return onSnapshot(leadStagesReference(), (snapshot) => {
    const groups = snapshot.data()?.groups;
    onChange(Array.isArray(groups) ? (groups as LeadStageGroupRecord[]) : undefined);
  }, onError);
}

export async function updateLeadStageGroups(update: (groups: LeadStageGroupRecord[] | undefined) => LeadStageGroupRecord[]) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to change lead stages.");
  const reference = leadStagesReference();
  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(reference);
    const groups = snapshot.data()?.groups;
    transaction.set(reference, {
      groups: update(Array.isArray(groups) ? (groups as LeadStageGroupRecord[]) : undefined),
      updatedBy: currentUser.uid,
      updatedAt: serverTimestamp(),
    });
  });
}

export async function getFleetVehicleImageUrls() {
  const imageRequests = Array.from({ length: 28 }, (_, index) => {
    const id = index + 1;
    return getDownloadURL(ref(storage, `fleet-vehicles/${id}.jpeg`)).then((url) => ({ id, url }));
  });

  const results = await Promise.allSettled(imageRequests);
  return results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
}

export type EnquiryRecord = {
  name: string;
  company: string;
  email: string;
  phone: string;
  referral: string;
  fromLocation: string;
  toLocation: string;
  materialWeight: string;
  materialDimensions: string;
  vehicleType: string;
  service: string;
  message: string;
  duration: string;
  preferredBrand: string;
  equipment: string;
  serviceDate: string;
};

export type ManagedEnquiry = EnquiryRecord & {
  id: string;
  status: string;
  referralCodeOwnerId: string;
  referralCodeOwnerName: string;
  assignedTo: string;
  assignedToName: string;
  createdAt: string;
  updatedAt: string;
};

function mapManagedEnquiry(id: string, data: Record<string, unknown>): ManagedEnquiry {
  return {
    id,
    name: typeof data.name === "string" ? data.name : "",
    company: typeof data.company === "string" ? data.company : "",
    email: typeof data.email === "string" ? data.email : "",
    phone: typeof data.phone === "string" ? data.phone : "",
    referral: typeof data.referral === "string" ? data.referral : "",
    fromLocation: typeof data.fromLocation === "string" ? data.fromLocation : "",
    toLocation: typeof data.toLocation === "string" ? data.toLocation : "",
    materialWeight: typeof data.materialWeight === "string" ? data.materialWeight : "",
    materialDimensions: typeof data.materialDimensions === "string" ? data.materialDimensions : "",
    vehicleType: typeof data.vehicleType === "string" ? data.vehicleType : "",
    service: typeof data.service === "string" ? data.service : "",
    message: typeof data.message === "string" ? data.message : "",
    duration: typeof data.duration === "string" ? data.duration : "",
    preferredBrand: typeof data.preferredBrand === "string" ? data.preferredBrand : "",
    equipment: typeof data.equipment === "string" ? data.equipment : "",
    serviceDate: typeof data.serviceDate === "string" ? data.serviceDate : "",
    status: typeof data.status === "string" ? data.status : "new",
    referralCodeOwnerId: typeof data.referralCodeOwnerId === "string" ? data.referralCodeOwnerId : "",
    referralCodeOwnerName: typeof data.referralCodeOwnerName === "string" ? data.referralCodeOwnerName : "",
    assignedTo: typeof data.assignedTo === "string" ? data.assignedTo : "",
    assignedToName: typeof data.assignedToName === "string" ? data.assignedToName : "",
    createdAt: firestoreDateValue(data.createdAt),
    updatedAt: firestoreDateValue(data.updatedAt),
  };
}

function profileDisplayName(profile: UserProfile | undefined) {
  const currentUser = auth.currentUser;
  return profile?.assigneeName?.trim() || currentUser?.displayName?.trim() || currentUser?.email?.split("@")[0] || "Fleet user";
}

export async function createReferralCode() {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to create a referral code.");
  const profile = await getCurrentUserProfile();
  const ownerName = profileDisplayName(profile);
  const existingCodes = await getDocs(query(collection(db, "referralCodes"), where("ownerUid", "==", currentUser.uid)));
  if (existingCodes.size >= 2) throw new Error("You can keep a maximum of 2 active referral codes.");
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffix = Array.from({ length: 6 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("");
    const code = `VF-${suffix}`;
    const codeReference = doc(db, "referralCodes", code);
    try {
      await runTransaction(db, async (transaction) => {
        const existing = await transaction.get(codeReference);
        if (existing.exists()) throw new Error("Referral code already exists.");
        transaction.set(codeReference, { ownerUid: currentUser.uid, ownerName, code, createdAt: serverTimestamp() });
      });
      return code;
    } catch (error) {
      if (error instanceof Error && error.message === "Referral code already exists.") continue;
      throw error;
    }
  }
  throw new Error("A unique referral code could not be generated. Please try again.");
}

export async function getReferralCodes() {
  const currentUser = auth.currentUser;
  if (!currentUser) return [];
  const snapshot = await getDocs(query(collection(db, "referralCodes"), where("ownerUid", "==", currentUser.uid)));
  return snapshot.docs.map((referralDocument) => referralDocument.id).sort();
}

export async function deleteReferralCode(code: string) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to remove a referral code.");
  await deleteDoc(doc(db, "referralCodes", code));
}

export async function getManagedEnquiries(isAdmin: boolean) {
  const currentUser = auth.currentUser;
  if (!currentUser) return [];
  const references = isAdmin
    ? [await getDocs(collection(db, "enquiries"))]
    : await Promise.all([
      getDocs(query(collection(db, "enquiries"), where("referralCodeOwnerId", "==", currentUser.uid))),
      getDocs(query(collection(db, "enquiries"), where("assignedTo", "==", currentUser.uid))),
    ]);
  const documents = new Map(references.flatMap((snapshot) => snapshot.docs).map((enquiryDocument) => [enquiryDocument.id, enquiryDocument]));
  return [...documents.values()].map((enquiryDocument) => mapManagedEnquiry(enquiryDocument.id, enquiryDocument.data())).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export function subscribeToEnquiryNotifications(isAdmin: boolean, onChange: (enquiries: ManagedEnquiry[]) => void, onError: (error: Error) => void): Unsubscribe {
  const currentUser = auth.currentUser;
  const enquiriesQuery = isAdmin
    ? collection(db, "enquiries")
    : query(collection(db, "enquiries"), where("referralCodeOwnerId", "==", currentUser?.uid ?? ""));
  return onSnapshot(enquiriesQuery, (snapshot) => {
    onChange(snapshot.docs.map((enquiryDocument) => mapManagedEnquiry(enquiryDocument.id, enquiryDocument.data())).sort((left, right) => right.createdAt.localeCompare(left.createdAt)));
  }, onError);
}

export async function assignEnquiry(enquiryId: string, assignedTo: string, assignedToName: string) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to assign an enquiry.");
  await updateDoc(doc(db, "enquiries", enquiryId), { assignedTo, assignedToName, updatedAt: serverTimestamp() });
  await addDoc(collection(db, "enquiries", enquiryId, "history"), { action: "assigned", fieldChanged: "assignedTo", oldValue: null, newValue: assignedToName, changedBy: currentUser.uid, changedAt: serverTimestamp() });
}

export async function markEnquiryNoted(enquiryId: string) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to mark an enquiry as noted.");
  await updateDoc(doc(db, "enquiries", enquiryId), { status: "noted", updatedAt: serverTimestamp() });
  await addDoc(collection(db, "enquiries", enquiryId, "history"), { action: "noted", fieldChanged: "status", oldValue: "new", newValue: "noted", changedBy: currentUser.uid, changedAt: serverTimestamp() });
}

export type DriverVehicle = { vehicleId: string; vehicleNumber: string };

export type DriverStatus = "active" | "inactive";

export type DriverRecord = {
  id: string;
  name: string;
  phone: string;
  status: DriverStatus;
  assignedVehicleId: string;
  assignedVehicleNumber: string;
  assignedAt: string;
  createdAt: string;
};

export type DriverAssignmentAction = "assigned" | "reassigned" | "unassigned";

export type DriverAssignmentRecord = {
  id: string;
  action: DriverAssignmentAction;
  vehicleNumber: string;
  previousVehicleNumber: string;
  changedAt: string;
  changedByName: string;
};

export type DriverInput = { name: string; phone: string; vehicle: DriverVehicle | null };

function timestampToIso(value: unknown) {
  return value instanceof Timestamp ? value.toDate().toISOString() : "";
}

function mapDriver(id: string, data: Record<string, unknown>): DriverRecord {
  return {
    id,
    name: String(data.name ?? ""),
    phone: String(data.phone ?? ""),
    status: data.status === "inactive" ? "inactive" : "active",
    assignedVehicleId: String(data.assignedVehicleId ?? ""),
    assignedVehicleNumber: String(data.assignedVehicleNumber ?? ""),
    assignedAt: timestampToIso(data.assignedAt),
    createdAt: timestampToIso(data.createdAt),
  };
}

function assignmentAction(previousVehicleId: string, vehicleId: string): DriverAssignmentAction {
  if (!vehicleId) return "unassigned";
  return previousVehicleId ? "reassigned" : "assigned";
}

function requireSignedInUser(action: string) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error(`You must be signed in to ${action}.`);
  return currentUser;
}

export function subscribeToDrivers(onChange: (drivers: DriverRecord[]) => void, onError: (error: Error) => void): Unsubscribe {
  return onSnapshot(query(collection(db, "drivers"), orderBy("name")), (snapshot) => {
    onChange(snapshot.docs.map((driverDocument) => mapDriver(driverDocument.id, driverDocument.data({ serverTimestamps: "estimate" }))));
  }, onError);
}

function vehicleLockReference(vehicleId: string) {
  return doc(db, "vehicleDriverLocks", vehicleId);
}

export async function createDriver(input: DriverInput) {
  const currentUser = requireSignedInUser("add drivers");
  const changedByName = currentUser.displayName || currentUser.email || "Fleet user";
  const driverReference = doc(collection(db, "drivers"));
  await runTransaction(db, async (transaction) => {
    if (input.vehicle) {
      const lock = await transaction.get(vehicleLockReference(input.vehicle.vehicleId));
      if (lock.exists()) throw new Error(`${input.vehicle.vehicleNumber} is already assigned to another driver.`);
      transaction.set(vehicleLockReference(input.vehicle.vehicleId), { driverId: driverReference.id, vehicleNumber: input.vehicle.vehicleNumber, lockedAt: serverTimestamp() });
    }
    transaction.set(driverReference, {
      name: input.name,
    phone: input.phone,
    status: "active",
    assignedVehicleId: input.vehicle?.vehicleId ?? "",
      assignedVehicleNumber: input.vehicle?.vehicleNumber ?? "",
      assignedAt: input.vehicle ? serverTimestamp() : null,
      createdAt: serverTimestamp(),
      createdBy: currentUser.uid,
      updatedAt: serverTimestamp(),
      updatedBy: currentUser.uid,
    });
    if (input.vehicle) {
      transaction.set(doc(collection(driverReference, "assignments")), {
        action: "assigned",
        vehicleId: input.vehicle.vehicleId,
        vehicleNumber: input.vehicle.vehicleNumber,
        previousVehicleId: "",
        previousVehicleNumber: "",
        changedAt: serverTimestamp(),
        changedBy: currentUser.uid,
        changedByName,
      });
    }
  });
}

export async function assignDriverVehicle(driver: DriverRecord, vehicle: DriverVehicle | null) {
  const currentUser = requireSignedInUser("assign vehicles");
  const changedByName = currentUser.displayName || currentUser.email || "Fleet user";
  const nextVehicleId = vehicle?.vehicleId ?? "";
  if (driver.status === "inactive") throw new Error("Inactive drivers cannot be assigned a vehicle.");
  if (nextVehicleId === driver.assignedVehicleId) return;
  const driverReference = doc(db, "drivers", driver.id);
  await runTransaction(db, async (transaction) => {
    const nextLock = vehicle ? await transaction.get(vehicleLockReference(vehicle.vehicleId)) : null;
    const previousLock = driver.assignedVehicleId ? await transaction.get(vehicleLockReference(driver.assignedVehicleId)) : null;
    if (nextLock?.exists() && nextLock.data().driverId !== driver.id) throw new Error(`${vehicle?.vehicleNumber} is already assigned to another driver.`);
    if (vehicle) transaction.set(vehicleLockReference(vehicle.vehicleId), { driverId: driver.id, vehicleNumber: vehicle.vehicleNumber, lockedAt: serverTimestamp() });
    if (previousLock?.exists() && previousLock.data().driverId === driver.id) transaction.delete(previousLock.ref);
    transaction.update(driverReference, {
      assignedVehicleId: nextVehicleId,
      assignedVehicleNumber: vehicle?.vehicleNumber ?? "",
      assignedAt: vehicle ? serverTimestamp() : null,
      updatedAt: serverTimestamp(),
      updatedBy: currentUser.uid,
    });
    transaction.set(doc(collection(driverReference, "assignments")), {
      action: assignmentAction(driver.assignedVehicleId, nextVehicleId),
      vehicleId: nextVehicleId,
      vehicleNumber: vehicle?.vehicleNumber ?? "",
      previousVehicleId: driver.assignedVehicleId,
      previousVehicleNumber: driver.assignedVehicleNumber,
      changedAt: serverTimestamp(),
      changedBy: currentUser.uid,
      changedByName,
    });
  });
}

export async function setDriverStatus(driver: DriverRecord, status: DriverStatus) {
  const currentUser = requireSignedInUser("update drivers");
  if (driver.status === status) return;
  await updateDoc(doc(db, "drivers", driver.id), { status, updatedAt: serverTimestamp(), updatedBy: currentUser.uid });
}

export async function getDriverAssignments(driverId: string): Promise<DriverAssignmentRecord[]> {
  const snapshot = await getDocs(query(collection(db, "drivers", driverId, "assignments"), orderBy("changedAt", "desc")));
  return snapshot.docs.map((assignmentDocument) => {
    const data = assignmentDocument.data({ serverTimestamps: "estimate" });
    return {
      id: assignmentDocument.id,
      action: data.action as DriverAssignmentAction,
      vehicleNumber: String(data.vehicleNumber ?? ""),
      previousVehicleNumber: String(data.previousVehicleNumber ?? ""),
      changedAt: timestampToIso(data.changedAt),
      changedByName: String(data.changedByName ?? ""),
    };
  });
}

export async function signInWithEmail(email: string, password: string) {
  await signInWithEmailAndPassword(auth, email, password);
  const currentUser = auth.currentUser;
  if (!currentUser) return;

  try {
    await updateDoc(doc(db, "users", currentUser.uid), { lastLoginAt: serverTimestamp() });
  } catch (error) {
    console.error("Could not update the user's last sign-in time.", error);
  }
}

export async function saveEnquiry(enquiry: EnquiryRecord) {
  const enteredReferral = enquiry.referral.trim().toUpperCase();
  const referralSnapshot = enteredReferral ? await getDoc(doc(db, "referralCodes", enteredReferral)) : null;
  const referralData = referralSnapshot?.exists() ? referralSnapshot.data() : undefined;
  const enquiryReference = await addDoc(collection(db, "enquiries"), {
    ...enquiry,
    referral: enteredReferral,
    referralCodeOwnerId: typeof referralData?.ownerUid === "string" ? referralData.ownerUid : "",
    referralCodeOwnerName: typeof referralData?.ownerName === "string" ? referralData.ownerName : "",
    assignedTo: "",
    assignedToName: "",
    status: "new",
    source: "landing-page",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  await addDoc(collection(db, "enquiries", enquiryReference.id, "history"), { action: "created", fieldChanged: "", oldValue: null, newValue: enteredReferral || null, changedBy: "public", changedAt: serverTimestamp() });
}

export async function createManagedEnquiry(enquiry: EnquiryRecord, assignee?: FleetUserSummary) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to create an enquiry.");
  const profile = await getCurrentUserProfile();
  const isAdmin = profile?.isAdmin === true || profile?.role === "admin";
  const enteredReferral = enquiry.referral.trim().toUpperCase();
  const referralSnapshot = enteredReferral ? await getDoc(doc(db, "referralCodes", enteredReferral)) : null;
  const referralData = referralSnapshot?.exists() ? referralSnapshot.data() : undefined;
  const ownerName = profileDisplayName(profile);
  const assignedTo = isAdmin ? assignee?.uid || "" : currentUser.uid;
  const assignedToName = isAdmin ? assignee?.displayName || assignee?.email || "" : ownerName;
  const enquiryReference = await addDoc(collection(db, "enquiries"), {
    ...enquiry,
    email: enquiry.email || currentUser.email || "",
    referral: enteredReferral,
    referralCodeOwnerId: typeof referralData?.ownerUid === "string" ? referralData.ownerUid : "",
    referralCodeOwnerName: typeof referralData?.ownerName === "string" ? referralData.ownerName : "",
    assignedTo,
    assignedToName,
    status: "new",
    source: "dashboard",
    createdBy: currentUser.uid,
    createdByName: ownerName,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  await addDoc(collection(db, "enquiries", enquiryReference.id, "history"), { action: "created", fieldChanged: "", oldValue: null, newValue: enteredReferral || null, changedBy: currentUser.uid, changedAt: serverTimestamp() });
}

export type JobApplicationInput = {
  fullName: string;
  email: string;
  phone: string;
  city: string;
  position: string;
  experience: string;
  message: string;
};

export type JobApplicationRecord = JobApplicationInput & {
  id: string;
  resumePath: string;
  resumeFileName: string;
  status: string;
  createdAt: string;
};

export class DuplicateJobApplicationError extends Error {}

async function hashApplicationKey(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeApplicantName(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

async function applicantLockRef(fullName: string, email: string, phone: string) {
  const phoneDigits = phone.replace(/\D/g, "");
  return doc(db, "jobApplicationLocks", await hashApplicationKey(`identity:${normalizeApplicantName(fullName)}|${phoneDigits}|${email.trim().toLowerCase()}`));
}

function isApplicantBlocked(lock: DocumentSnapshot) {
  if (!lock.exists()) return false;
  const blockedUntil = lock.data().blockedUntil;
  return !(blockedUntil instanceof Timestamp) || blockedUntil.toMillis() > Date.now();
}

export async function submitJobApplication(input: JobApplicationInput, resume: File) {
  const fullName = input.fullName.trim();
  const email = input.email.trim().toLowerCase();
  const phone = input.phone.trim();
  const applicationRef = doc(collection(db, "jobApplications"));
  const identityLockRef = await applicantLockRef(fullName, email, phone);
  if (isApplicantBlocked(await getDoc(identityLockRef))) throw new DuplicateJobApplicationError();
  const safeName = resume.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-120);
  const resumePath = `job-applications/${applicationRef.id}/${Date.now()}-${safeName}`;
  await uploadBytes(ref(storage, resumePath), resume, { contentType: resume.type });
  await runTransaction(db, async (transaction) => {
    if (isApplicantBlocked(await transaction.get(identityLockRef))) throw new DuplicateJobApplicationError();
    transaction.set(identityLockRef, { applicationId: applicationRef.id, createdAt: serverTimestamp() });
    transaction.set(applicationRef, {
      fullName,
      email,
      phone,
      city: input.city.trim(),
      position: input.position.trim(),
      experience: input.experience.trim(),
      message: input.message.trim(),
      resumePath,
      resumeFileName: resume.name,
      status: "new",
      source: "landing-page",
      createdAt: serverTimestamp(),
    });
  });
}

function mapJobApplication(id: string, data: Record<string, unknown>): JobApplicationRecord {
  const createdAt = data.createdAt instanceof Timestamp ? data.createdAt.toDate().toISOString() : "";
  return {
    id,
    fullName: String(data.fullName ?? ""),
    email: String(data.email ?? ""),
    phone: String(data.phone ?? ""),
    city: String(data.city ?? ""),
    position: String(data.position ?? ""),
    experience: String(data.experience ?? ""),
    message: String(data.message ?? ""),
    resumePath: String(data.resumePath ?? ""),
    resumeFileName: String(data.resumeFileName ?? ""),
    status: String(data.status ?? ""),
    createdAt,
  };
}

export async function getJobApplications(): Promise<JobApplicationRecord[]> {
  const snapshot = await getDocs(query(collection(db, "jobApplications"), orderBy("createdAt", "desc")));
  return snapshot.docs.map((document) => mapJobApplication(document.id, document.data()));
}

export function getJobApplicationResumeUrl(resumePath: string) {
  return getDownloadURL(ref(storage, resumePath));
}

const REAPPLY_BLOCK_MONTHS = 6;

export function acceptJobApplication(applicationId: string) {
  return updateDoc(doc(db, "jobApplications", applicationId), { status: "accepted" });
}

export async function rejectJobApplication(application: JobApplicationRecord) {
  const lockRef = await applicantLockRef(application.fullName, application.email, application.phone);
  const lock = await getDoc(lockRef);
  if (!lock.exists()) await setDoc(lockRef, { applicationId: application.id, createdAt: serverTimestamp() });
  if (!lock.exists() || lock.data().applicationId === application.id) {
    const blockedUntil = new Date();
    blockedUntil.setMonth(blockedUntil.getMonth() + REAPPLY_BLOCK_MONTHS);
    await updateDoc(lockRef, { blockedUntil: Timestamp.fromDate(blockedUntil) });
  }
  await deleteObject(ref(storage, application.resumePath));
  await deleteDoc(doc(db, "jobApplications", application.id));
}

export type JobOpeningRecord = {
  id: string;
  position: string;
  description: string;
  imageUrl?: string;
  imagePath?: string;
};

export type JobOpeningFields = Pick<JobOpeningRecord, "position" | "description">;

export async function getJobOpenings(): Promise<JobOpeningRecord[]> {
  const snapshot = await getDocs(query(collection(db, "jobOpenings"), orderBy("createdAt", "desc")));
  return snapshot.docs.map((document) => {
    const data = document.data();
    return {
      id: document.id,
      position: String(data.position ?? ""),
      description: String(data.description ?? ""),
      imageUrl: typeof data.imageUrl === "string" ? data.imageUrl : undefined,
      imagePath: typeof data.imagePath === "string" ? data.imagePath : undefined,
    };
  });
}

async function uploadJobOpeningImage(image: File) {
  const imagePath = `job-openings/${Date.now()}-${storagePathSegment(image.name)}`;
  const imageReference = ref(storage, imagePath);
  await uploadBytes(imageReference, image, { contentType: image.type });
  return { imagePath, imageUrl: await getDownloadURL(imageReference) };
}

export async function createJobOpening(input: JobOpeningFields, image: File | null) {
  const uploaded = image ? await uploadJobOpeningImage(image) : null;
  return addDoc(collection(db, "jobOpenings"), { ...input, ...uploaded, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
}

export async function updateJobOpening(opening: JobOpeningRecord, input: JobOpeningFields, image: File | null, removeImage: boolean) {
  const uploaded = image ? await uploadJobOpeningImage(image) : null;
  const imageFields = uploaded ?? (removeImage ? { imagePath: deleteField(), imageUrl: deleteField() } : {});
  await updateDoc(doc(db, "jobOpenings", opening.id), { ...input, ...imageFields, updatedAt: serverTimestamp() });
  if ((uploaded || removeImage) && opening.imagePath) await deleteObject(ref(storage, opening.imagePath));
}

export async function deleteJobOpening(opening: JobOpeningRecord) {
  await deleteDoc(doc(db, "jobOpenings", opening.id));
  if (opening.imagePath) await deleteObject(ref(storage, opening.imagePath));
}

export type TripPayment = {
  description: string;
  amount: string;
  fileUrl?: string;
  category?: string;
  place?: string;
};

export type TripReceipt = {
  amount: string;
  receivedOn: string;
  note: string;
  fileUrl: string;
};

export type TripScheduleStop = {
  type: "loading" | "unloading";
  location: string;
  source: "trip" | "manual";
  plannedArrivalDate: string;
  plannedArrivalTime: string;
  plannedDepartureDate: string;
  plannedDepartureTime: string;
  haltHours: string;
  tatHours: string;
};

export type TripRecord = {
  id: string;
  tripId?: string | number;
  documentId?: string;
  userId?: string;
  createdBy?: string;
  userName?: string;
  vehicleNumber: string;
  vehicleType: string;
  billType: string;
  trvSubtype?: string;
  referenceName: string;
  assigneeName: string;
  customerCompanyName: string;
  contactPerson: string;
  contactNumber: string;
  fromLocation: string;
  toLocation: string;
  loadingPointCoordinates?: { lat: number; lng: number } | null;
  unloadingPointCoordinates?: { lat: number; lng: number } | null;
  unloadingRoutePath?: { lat: number; lng: number }[];
  plannedUnloadingRoutePath?: { lat: number; lng: number }[];
  plannedUnloadingDistanceKm?: string;
  plannedStartingToLoadingRoutePath?: { lat: number; lng: number }[];
  startingToLoadingDistanceKm?: string;
  manualScheduleStartingLocation?: string;
  manualScheduleStartingLatitude?: string;
  manualScheduleStartingLongitude?: string;
  manualScheduleStartingLocationSource?: "gps" | "manual";
  manualScheduleStops?: TripScheduleStop[];
  stopReasons?: Record<string, string>;
  dieselRequiredLitres?: string;
  reserveDieselLitres?: string;
  estimatedDieselLitres?: string;
  unloadingDistanceKm?: string;
  fuelQuantityLitres?: string;
  fuelPricePerLitre?: string;
  actualDieselFilledLitres?: string;
  actualDieselCost?: string;
  dieselFills?: DieselFill[];
  tollAmount?: string;
  tollEstimate?: TollEstimateRecord;
  tollVehicleClass?: string;
  otherTripExpenses?: TripPayment[];
  driverOtherExpenses?: TripPayment[];
  tripExpenseRemarks?: string;
  allowedExcessFuelLitres?: string;
  fuelUsageAlertEnabled?: boolean;
  deliveryDeadline?: string;
  materialDimensions: string;
  weight: string;
  weightUnit?: string;
  loadingWaitingDays?: string;
  loadingWaitingCostPerDay?: string;
  excessDistanceRatePerKm?: string;
  excessKilometers?: string;
  unloadingWaitingDays?: string;
  unloadingWaitingCostPerDay?: string;
  unloadingExcessDistanceRatePerKm?: string;
  unloadingExcessKilometers?: string;
  billTypeChangeReason?: string;
  loadingPointRadius: string;
  unloadingPointRadius: string;
  loadingRadius?: string;
  unloadingRadius?: string;
  description: string;
  financialDescription?: string;
  freightPerKilometer: string;
  freightPerKmRate?: string;
  distanceKm?: string;
  isFreightPerKm?: boolean;
  freightAmount: string;
  commission: string;
  advancePaymentReceived: string;
  advancePaymentReceivedFileUrl?: string;
  thirdPartyDescription: string;
  transporterName: string;
  transporterPhone: string;
  thirdPartyTransporterName?: string;
  thirdPartyTransportationPhone?: string;
  thirdPartyFreightAmount: string;
  bookingFreight: string;
  thirdPartyBookingFreight?: string;
  thirdPartyAdvancePayment: string;
  thirdPartyAdvanceFileUrl?: string;
  otherPayments: TripPayment[];
  otherPaymentsDescription?: string;
  otherPaymentsAmount?: string;
  otherPaymentsFileUrl?: string;
  receipts?: TripReceipt[];
  status: string;
  createdAt?: unknown;
};

export type TripInput = Omit<TripRecord, "id" | "documentId" | "createdAt"> & {
  advancePaymentFileName?: string;
  advancePaymentFileUrl?: string;
  thirdPartyAdvancePaymentFileName?: string;
  thirdPartyAdvancePaymentFileUrl?: string;
};

const firstTripValue = (data: Record<string, unknown>, keys: readonly string[], fallback = "") => {
  for (const key of keys) {
    const value = data[key];
    if (value !== undefined && value !== null && String(value).trim()) return String(value);
  }
  return fallback;
};

const tripTextFields = {
  vehicleNumber: ["vehicleNumber", "vehicle_number", "vehicleNo", "vehicle_no", "vehicle"],
  vehicleType: ["vehicleType", "vehicle_type"],
  billType: ["billType", "bill_type"],
  referenceName: ["referenceName", "reference_name", "reference"],
  assigneeName: ["assigneeName", "assignee_name", "assignee"],
  customerCompanyName: ["customerCompanyName", "customer_company_name", "customerCompany", "customer_company", "customerName", "customer_name", "customer"],
  contactPerson: ["contactPerson", "contact_person"],
  contactNumber: ["contactNumber", "contact_number", "phone", "contact"],
  fromLocation: ["fromLocation", "from_location", "from", "origin"],
  toLocation: ["toLocation", "to_location", "to", "destination"],
  materialDimensions: ["materialDimensions", "material_dimensions", "dimensions"],
  weight: ["weight", "materialWeight", "material_weight"],
  loadingPointRadius: ["loadingRadius", "loading_radius", "loadingPointRadius", "loading_point_radius"],
  unloadingPointRadius: ["unloadingRadius", "unloading_radius", "unloadingPointRadius", "unloading_point_radius"],
  description: ["financialDescription", "financial_description", "description"],
  freightPerKilometer: ["freightPerKmRate", "freight_per_km_rate", "freightPerKilometer", "freight_per_kilometer", "freightPerKm", "freight_per_km"],
  freightAmount: ["freightAmount", "freight_amount"],
  commission: ["commission"],
  advancePaymentReceived: ["advancePaymentReceived", "advance_payment_received"],
  thirdPartyDescription: ["thirdPartyDescription", "third_party_description"],
  transporterName: ["thirdPartyTransporterName", "third_party_transporter_name", "transporterName", "transporter_name"],
  transporterPhone: ["thirdPartyTransportationPhone", "third_party_transportation_phone", "transporterPhone", "transporter_phone"],
  thirdPartyFreightAmount: ["thirdPartyFreightAmount", "third_party_freight_amount"],
  bookingFreight: ["thirdPartyBookingFreight", "third_party_booking_freight", "bookingFreight", "booking_freight"],
  thirdPartyAdvancePayment: ["thirdPartyAdvancePayment", "third_party_advance_payment"],
} as const;

const pipeValues = (value: unknown) => String(value ?? "").split("|").map((part) => part.trim()).filter(Boolean);

const booleanValue = (value: unknown) => {
  if (typeof value === "boolean") return value;
  return ["true", "1", "yes"].includes(String(value ?? "").toLowerCase());
};

function tripCoordinates(value: unknown): { lat: number; lng: number } | null {
  if (!value || typeof value !== "object") return null;
  const coordinates = value as Record<string, unknown>;
  if (typeof coordinates.lat !== "number" || !Number.isFinite(coordinates.lat)) return null;
  if (typeof coordinates.lng !== "number" || !Number.isFinite(coordinates.lng)) return null;
  return { lat: coordinates.lat, lng: coordinates.lng };
}

function tripRoutePath(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((point) => {
    const coordinates = tripCoordinates(point);
    return coordinates ? [coordinates] : [];
  });
}

function mapTripDocument(documentId: string, data: Record<string, unknown>): TripRecord {
  const trip = Object.fromEntries(
    Object.entries(tripTextFields).map(([field, keys]) => [field, firstTripValue(data, keys)]),
  ) as unknown as Omit<TripRecord, "id" | "documentId" | "otherPayments" | "status" | "createdAt">;
  const storedPayments = Array.isArray(data.otherPayments)
    ? data.otherPayments.flatMap((payment) => {
        if (!payment || typeof payment !== "object") return [];
        const item = payment as Record<string, unknown>;
        return [{
          description: firstTripValue(item, ["description"]),
          amount: firstTripValue(item, ["amount"], "0.00"),
          fileUrl: firstTripValue(item, ["fileUrl", "file_url"]),
        }];
      })
    : [];
  const receipts = Array.isArray(data.receipts)
    ? data.receipts.flatMap((receipt) => {
        if (!receipt || typeof receipt !== "object") return [];
        const item = receipt as Record<string, unknown>;
        return [{
          amount: firstTripValue(item, ["amount"], "0"),
          receivedOn: firstTripValue(item, ["receivedOn"]),
          note: firstTripValue(item, ["note"]),
          fileUrl: firstTripValue(item, ["fileUrl", "file_url"]),
        }];
      })
    : [];
  const descriptions = pipeValues(data.otherPaymentsDescription);
  const amounts = pipeValues(data.otherPaymentsAmount);
  const files = pipeValues(data.otherPaymentsFileUrl);
  const otherPayments = storedPayments.length > 0
    ? storedPayments
    : Array.from({ length: Math.max(descriptions.length, amounts.length, files.length) }, (_, index) => ({
        description: descriptions[index] ?? "",
        amount: amounts[index] ?? "0.00",
        fileUrl: files[index] ?? "",
      })).filter((payment) => payment.description || payment.amount !== "0.00" || payment.fileUrl);
  const freightPerKmRate = firstTripValue(data, ["freightPerKmRate", "freight_per_km_rate", "freightPerKilometer", "freight_per_kilometer", "freightPerKm", "freight_per_km"], "0");
  const distanceKm = firstTripValue(data, ["distanceKm", "distance_km"], "0");
  const status = firstTripValue(data, ["status", "orderStatus", "order_status"], "confirmed").trim().toLowerCase().replace(/\s+/g, "-");

  const manualScheduleStops = Array.isArray(data.manualScheduleStops)
    ? data.manualScheduleStops.flatMap((stop) => {
        if (!stop || typeof stop !== "object") return [];
        const item = stop as Record<string, unknown>;
        const type: TripScheduleStop["type"] = item.type === "unloading" ? "unloading" : "loading";
        return [{
          type,
          location: firstTripValue(item, ["location"]),
          source: item.source === "trip" ? "trip" as const : "manual" as const,
          plannedArrivalDate: firstTripValue(item, ["plannedArrivalDate"]),
          plannedArrivalTime: firstTripValue(item, ["plannedArrivalTime"]),
          plannedDepartureDate: firstTripValue(item, ["plannedDepartureDate"]),
          plannedDepartureTime: firstTripValue(item, ["plannedDepartureTime"]),
          haltHours: firstTripValue(item, ["haltHours"]),
          tatHours: firstTripValue(item, ["tatHours"]),
        }];
      })
    : [];
  const tripExpenseList = (value: unknown): TripPayment[] => Array.isArray(value)
    ? value.flatMap((expense) => {
        if (!expense || typeof expense !== "object") return [];
        const item = expense as Record<string, unknown>;
        return [{
          description: firstTripValue(item, ["description"]),
          amount: firstTripValue(item, ["amount"]),
          fileUrl: firstTripValue(item, ["fileUrl", "file_url"]),
          category: firstTripValue(item, ["category"]),
          place: firstTripValue(item, ["place"]),
        }];
      })
    : [];
  const otherTripExpenses = tripExpenseList(data.otherTripExpenses);
  const driverOtherExpenses = tripExpenseList(data.driverOtherExpenses ?? data.otherTripExpenses);

  return {
    ...trip,
    id: firstTripValue(data, ["tripId", "trip_id", "tripNumber", "trip_number", "tripNo", "trip_no", "id"], documentId),
    tripId: firstTripValue(data, ["tripId", "trip_id", "tripNumber", "trip_number", "tripNo", "trip_no", "id"], documentId),
    documentId,
    loadingPointCoordinates: tripCoordinates(data.loadingPointCoordinates),
    unloadingPointCoordinates: tripCoordinates(data.unloadingPointCoordinates),
    unloadingRoutePath: tripRoutePath(data.unloadingRoutePath),
    plannedUnloadingRoutePath: tripRoutePath(data.plannedUnloadingRoutePath),
    plannedUnloadingDistanceKm: firstTripValue(data, ["plannedUnloadingDistanceKm"]),
    plannedStartingToLoadingRoutePath: tripRoutePath(data.plannedStartingToLoadingRoutePath),
    startingToLoadingDistanceKm: firstTripValue(data, ["startingToLoadingDistanceKm"]),
    manualScheduleStartingLocation: firstTripValue(data, ["manualScheduleStartingLocation"]),
    manualScheduleStartingLatitude: firstTripValue(data, ["manualScheduleStartingLatitude"]),
    manualScheduleStartingLongitude: firstTripValue(data, ["manualScheduleStartingLongitude"]),
    manualScheduleStartingLocationSource: data.manualScheduleStartingLocationSource === "gps" ? "gps" : "manual",
    manualScheduleStops,
    stopReasons: data.stopReasons && typeof data.stopReasons === "object" ? data.stopReasons as Record<string, string> : {},
    dieselRequiredLitres: firstTripValue(data, ["dieselRequiredLitres"]),
    reserveDieselLitres: firstTripValue(data, ["reserveDieselLitres"], "50"),
    estimatedDieselLitres: firstTripValue(data, ["estimatedDieselLitres"]),
    unloadingDistanceKm: firstTripValue(data, ["unloadingDistanceKm"]),
    fuelQuantityLitres: firstTripValue(data, ["fuelQuantityLitres"]),
    fuelPricePerLitre: firstTripValue(data, ["fuelPricePerLitre"]),
    actualDieselFilledLitres: firstTripValue(data, ["actualDieselFilledLitres"]),
    actualDieselCost: firstTripValue(data, ["actualDieselCost"]),
    dieselFills: Array.isArray(data.dieselFills) ? (data.dieselFills as Partial<DieselFill>[]).map((fill) => ({ litres: fill.litres ?? "", cost: fill.cost ?? "", fileUrl: fill.fileUrl ?? "", meterFileUrl: fill.meterFileUrl ?? "" })) : [],
    tollAmount: firstTripValue(data, ["tollAmount"]),
    tollEstimate: data.tollEstimate && typeof data.tollEstimate === "object" ? data.tollEstimate as TollEstimateRecord : undefined,
    tollVehicleClass: firstTripValue(data, ["tollVehicleClass"]),
    otherTripExpenses,
    driverOtherExpenses,
    tripExpenseRemarks: firstTripValue(data, ["tripExpenseRemarks"]),
    allowedExcessFuelLitres: firstTripValue(data, ["allowedExcessFuelLitres"], "10"),
    fuelUsageAlertEnabled: data.fuelUsageAlertEnabled === undefined ? true : booleanValue(data.fuelUsageAlertEnabled),
    deliveryDeadline: firstTripValue(data, ["deliveryDeadline", "delivery_deadline"]),
    userId: firstTripValue(data, ["userid", "userId", "user_id", "uid", "assigneeId", "assignee_id", "createdById", "created_by_id", "createdBy", "created_by"]),
    createdBy: firstTripValue(data, ["createdBy", "created_by", "createdById", "created_by_id"]),
    userName: firstTripValue(data, ["userName", "username", "user_name", "assigneeName", "assignee_name", "assignee", "createdByName", "created_by_name"]),
    trvSubtype: firstTripValue(data, ["trvSubtype", "trv_subtype"]),
    weightUnit: firstTripValue(data, ["weightUnit", "weight_unit"], "tons"),
    loadingWaitingDays: firstTripValue(data, ["loadingWaitingDays"], "0"),
    loadingWaitingCostPerDay: firstTripValue(data, ["loadingWaitingCostPerDay"], "0"),
    excessDistanceRatePerKm: firstTripValue(data, ["excessDistanceRatePerKm"], "0"),
    excessKilometers: firstTripValue(data, ["excessKilometers"], "0"),
    unloadingWaitingDays: firstTripValue(data, ["unloadingWaitingDays"], "0"),
    unloadingWaitingCostPerDay: firstTripValue(data, ["unloadingWaitingCostPerDay"], "0"),
    unloadingExcessDistanceRatePerKm: firstTripValue(data, ["unloadingExcessDistanceRatePerKm"], "0"),
    unloadingExcessKilometers: firstTripValue(data, ["unloadingExcessKilometers"], "0"),
    billTypeChangeReason: firstTripValue(data, ["billTypeChangeReason"]),
    loadingRadius: firstTripValue(data, ["loadingRadius", "loading_radius", "loadingPointRadius", "loading_point_radius"], "0.5"),
    unloadingRadius: firstTripValue(data, ["unloadingRadius", "unloading_radius", "unloadingPointRadius", "unloading_point_radius"], "0.5"),
    financialDescription: firstTripValue(data, ["financialDescription", "financial_description", "description"]),
    isFreightPerKm: data.isFreightPerKm !== undefined ? booleanValue(data.isFreightPerKm) : Number(freightPerKmRate) > 0 && Number(distanceKm) > 0,
    freightPerKmRate,
    distanceKm,
    advancePaymentReceivedFileUrl: firstTripValue(data, ["advancePaymentReceivedFileUrl", "advance_payment_received_file_url", "advancePaymentFileUrl", "advance_payment_file_url"]),
    thirdPartyTransporterName: firstTripValue(data, ["thirdPartyTransporterName", "third_party_transporter_name", "transporterName", "transporter_name"]),
    thirdPartyTransportationPhone: firstTripValue(data, ["thirdPartyTransportationPhone", "third_party_transportation_phone", "transporterPhone", "transporter_phone"]),
    thirdPartyBookingFreight: firstTripValue(data, ["thirdPartyBookingFreight", "third_party_booking_freight", "bookingFreight", "booking_freight"]),
    thirdPartyAdvanceFileUrl: firstTripValue(data, ["thirdPartyAdvanceFileUrl", "third_party_advance_file_url", "thirdPartyAdvancePaymentFileUrl", "third_party_advance_payment_file_url"]),
    otherPayments,
    otherPaymentsDescription: descriptions.join(" | "),
    otherPaymentsAmount: amounts.join(" | "),
    otherPaymentsFileUrl: files.join(" | "),
    receipts,
    status,
    createdAt: data.createdAt ?? data.created_at ?? data.date ?? data.tripDate ?? data.trip_date,
  };
}

export type TripJobStatus = "queued" | "idle" | "ongoing" | "delayed" | "completed" | "closed" | "cancelled" | "setup_required";

export type JobArrivalNotification = {
  id: string;
  jobId: string;
  tripId: string;
  vehicleNumber: string;
  phase: "loading" | "unloading";
  location: string;
  createdAt: string;
  createdAtMillis: number;
};

export type TripJobRecord = {
  id: string;
  tripId: string;
  tripDocumentId: string;
  vehicleId: string;
  vehicleNumber: string;
  loadingLocation: string;
  unloadingLocation: string;
  status: TripJobStatus;
  phase: string;
  loadingPointCoordinates: { lat: number; lng: number } | null;
  unloadingPointCoordinates: { lat: number; lng: number } | null;
  startingPointCoordinates: { lat: number; lng: number } | null;
  loadingPointRadiusKm: number;
  unloadingPointRadiusKm: number;
  deliveryDeadline: string;
  plannedLoadingArrivalDate: string;
  plannedLoadingArrivalTime: string;
  plannedLoadingDepartureDate: string;
  plannedLoadingDepartureTime: string;
  plannedUnloadingArrivalDate: string;
  plannedUnloadingArrivalTime: string;
  plannedUnloadingDepartureDate: string;
  plannedUnloadingDepartureTime: string;
  loadingArrivedAt: string;
  loadingDepartedAt: string;
  unloadingArrivedAt: string;
  unloadingDepartedAt: string;
  closeReason: string;
  closedAt: string;
  closedByName: string;
  createdBy: string;
  queueCreatedAt: string;
  completedAt: string;
  activatedAt: string;
  actualDistanceKm: number | null;
  actualDistanceToLoadingKm: number | null;
  actualDistanceToUnloadingKm: number | null;
  updatedAt: string;
};

function tripJobDate(value: unknown) {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  return typeof value === "string" ? value : "";
}

function mapTripJob(documentId: string, data: Record<string, unknown>): TripJobRecord {
  return {
    id: documentId,
    tripId: String(data.tripId ?? documentId),
    tripDocumentId: String(data.tripDocumentId ?? documentId),
    vehicleId: String(data.vehicleId ?? ""),
    vehicleNumber: String(data.vehicleNumber ?? ""),
    loadingLocation: String(data.loadingLocation ?? ""),
    unloadingLocation: String(data.unloadingLocation ?? ""),
    status: String(data.status ?? "setup_required") as TripJobStatus,
    phase: String(data.phase ?? "to_loading"),
    loadingPointCoordinates: tripCoordinates(data.loadingPointCoordinates),
    unloadingPointCoordinates: tripCoordinates(data.unloadingPointCoordinates),
    startingPointCoordinates: tripCoordinates(data.startingPointCoordinates),
    loadingPointRadiusKm: Number(data.loadingPointRadiusKm) || 0.5,
    unloadingPointRadiusKm: Number(data.unloadingPointRadiusKm) || 0.5,
    deliveryDeadline: tripJobDate(data.deliveryDeadline),
    plannedLoadingArrivalDate: String(data.plannedLoadingArrivalDate ?? ""),
    plannedLoadingArrivalTime: String(data.plannedLoadingArrivalTime ?? ""),
    plannedLoadingDepartureDate: String(data.plannedLoadingDepartureDate ?? ""),
    plannedLoadingDepartureTime: String(data.plannedLoadingDepartureTime ?? ""),
    plannedUnloadingArrivalDate: String(data.plannedUnloadingArrivalDate ?? ""),
    plannedUnloadingArrivalTime: String(data.plannedUnloadingArrivalTime ?? ""),
    plannedUnloadingDepartureDate: String(data.plannedUnloadingDepartureDate ?? ""),
    plannedUnloadingDepartureTime: String(data.plannedUnloadingDepartureTime ?? ""),
    loadingArrivedAt: tripJobDate(data.loadingArrivedAt),
    loadingDepartedAt: tripJobDate(data.loadingDepartedAt),
    unloadingArrivedAt: tripJobDate(data.unloadingArrivedAt),
    unloadingDepartedAt: tripJobDate(data.unloadingDepartedAt),
    closeReason: String(data.closeReason ?? ""),
    closedAt: tripJobDate(data.closedAt),
    closedByName: String(data.closedByName ?? ""),
    createdBy: String(data.createdBy ?? ""),
    queueCreatedAt: tripJobDate(data.queueCreatedAt),
    completedAt: tripJobDate(data.completedAt),
    activatedAt: tripJobDate(data.activatedAt),
    actualDistanceKm: data.actualDistanceKm === null || data.actualDistanceKm === undefined
      ? null
      : Number.isFinite(Number(data.actualDistanceKm)) ? Number(data.actualDistanceKm) : null,
    actualDistanceToLoadingKm: data.actualDistanceToLoadingKm === null || data.actualDistanceToLoadingKm === undefined
      ? null
      : Number.isFinite(Number(data.actualDistanceToLoadingKm)) ? Number(data.actualDistanceToLoadingKm) : null,
    actualDistanceToUnloadingKm: data.actualDistanceToUnloadingKm === null || data.actualDistanceToUnloadingKm === undefined
      ? null
      : Number.isFinite(Number(data.actualDistanceToUnloadingKm)) ? Number(data.actualDistanceToUnloadingKm) : null,
    updatedAt: tripJobDate(data.updatedAt),
  };
}

export async function subscribeTripJobs(onChange: (jobs: TripJobRecord[]) => void, onError: (error: Error) => void): Promise<Unsubscribe> {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to load jobs.");
  const profile = await getCurrentUserProfile();
  const isFleetAdmin = profile?.isAdmin === true || profile?.role === "admin";
  const jobsReference = collection(db, "jobs");
  const jobsQuery = isFleetAdmin ? jobsReference : query(jobsReference, where("createdBy", "==", currentUser.uid));
  return onSnapshot(jobsQuery, (snapshot) => {
    const jobs = snapshot.docs.map((document) => mapTripJob(document.id, document.data() as Record<string, unknown>));
    jobs.sort((first, second) => Date.parse(first.queueCreatedAt) - Date.parse(second.queueCreatedAt) || first.id.localeCompare(second.id));
    onChange(jobs);
  }, onError);
}

export function subscribeToJobArrivalNotifications(onChange: (notifications: JobArrivalNotification[]) => void, onError: (error: Error) => void): Unsubscribe {
  const notificationsQuery = query(collection(db, "jobArrivalNotifications"), orderBy("createdAt", "desc"));
  return onSnapshot(notificationsQuery, (snapshot) => {
    onChange(snapshot.docs.map((notification) => {
      const data = notification.data({ serverTimestamps: "estimate" });
      return {
        id: notification.id,
        jobId: String(data.jobId ?? ""),
        tripId: String(data.tripId ?? ""),
        vehicleNumber: String(data.vehicleNumber ?? ""),
        phase: data.phase === "unloading" ? "unloading" : "loading",
        location: String(data.location ?? ""),
        createdAt: tripJobDate(data.createdAt),
        createdAtMillis: data.createdAt instanceof Timestamp ? data.createdAt.toMillis() : Date.now(),
      };
    }));
  }, onError);
}

export function subscribeToArrivalReadAt(userId: string, onChange: (readAtMillis: number | null) => void, onError: (error: Error) => void): Unsubscribe {
  return onSnapshot(doc(db, "users", userId, "notificationState", "arrivals"), (snapshot) => {
    const readAt = snapshot.data({ serverTimestamps: "estimate" })?.readAt;
    onChange(readAt instanceof Timestamp ? readAt.toMillis() : null);
  }, onError);
}

export function markArrivalNotificationsRead(userId: string, readAtMillis?: number) {
  const readAt = readAtMillis === undefined ? serverTimestamp() : Timestamp.fromMillis(readAtMillis);
  return setDoc(doc(db, "users", userId, "notificationState", "arrivals"), { readAt }, { merge: true });
}

export function saveArrivalPushSubscription(userId: string, subscription: PushSubscriptionJSON) {
  return setDoc(doc(db, "users", userId, "pushSubscriptions", encodeURIComponent(subscription.endpoint ?? "")), { subscription, updatedAt: serverTimestamp() }, { merge: true });
}

export async function getTripJobLocationStatuses(jobIds: string[]) {
  const check = httpsCallable<{ jobIds: string[] }, { statuses: Record<string, boolean>; lastLocations: Record<string, string> }>(functions, "getTripJobLocationStatuses");
  return (await check({ jobIds })).data;
}

export async function getFleetXVehicleNumbers() {
  const load = httpsCallable<void, { vehicleNumbers: string[] }>(functions, "getFleetXVehicleNumbers");
  return (await load()).data.vehicleNumbers;
}

export type JobRequestDecision = {
  auditLogId: string;
  tripDocumentId: string;
  point: "loading" | "unloading";
  fieldChanged: string;
  status: "approved" | "rejected";
};

export function subscribeJobRequestDecisions(onChange: (decisions: JobRequestDecision[]) => void, onError: (error: Error) => void): Unsubscribe {
  return onSnapshot(collection(db, "jobRequestDecisions"), (snapshot) => {
    onChange(snapshot.docs.map((document) => {
      const data = document.data();
      return {
        auditLogId: document.id,
        tripDocumentId: String(data.tripDocumentId ?? ""),
        point: data.point === "unloading" ? "unloading" : "loading",
        fieldChanged: String(data.fieldChanged ?? ""),
        status: data.status === "rejected" ? "rejected" : "approved",
      };
    }));
  }, onError);
}

export async function setJobRequestDecision(decision: JobRequestDecision) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to decide job requests.");
  await setDoc(doc(db, "jobRequestDecisions", decision.auditLogId), {
    ...decision,
    decidedBy: currentUser.uid,
    decidedAt: serverTimestamp(),
  });
}

export type JobIdleAlertStatus = "open" | "awaiting_movement" | "answered" | "resolved";

export type JobIdleAlertResponse = {
  round: number;
  reason: string;
  expectedMoveAtMillis: number | null;
  submittedByName: string;
  submittedAtMillis: number;
};

export type JobIdleAlert = {
  id: string;
  jobId: string;
  tripId: string;
  vehicleNumber: string;
  loadingLocation: string;
  unloadingLocation: string;
  lastLocation: string;
  createdBy: string;
  idleSinceMillis: number;
  round: number;
  status: JobIdleAlertStatus;
  responses: JobIdleAlertResponse[];
  expectedMoveAtMillis: number | null;
  createdAtMillis: number;
  updatedAtMillis: number;
};

function timestampMillis(value: unknown, fallback: number) {
  return value instanceof Timestamp ? value.toMillis() : fallback;
}

export function subscribeToJobIdleAlerts(isAdmin: boolean, userId: string, onChange: (alerts: JobIdleAlert[]) => void, onError: (error: Error) => void): Unsubscribe {
  const alertsReference = collection(db, "jobIdleAlerts");
  const alertsQuery = isAdmin
    ? query(alertsReference, orderBy("createdAt", "desc"), limit(50))
    : query(alertsReference, where("createdBy", "==", userId));
  return onSnapshot(alertsQuery, (snapshot) => {
    const alerts = snapshot.docs.map((alertDocument): JobIdleAlert => {
      const data = alertDocument.data({ serverTimestamps: "estimate" });
      const createdAtMillis = timestampMillis(data.createdAt, Date.now());
      const responses = Array.isArray(data.responses) ? data.responses : [];
      return {
        id: alertDocument.id,
        jobId: String(data.jobId ?? ""),
        tripId: String(data.tripId ?? ""),
        vehicleNumber: String(data.vehicleNumber ?? ""),
        loadingLocation: String(data.loadingLocation ?? ""),
        unloadingLocation: String(data.unloadingLocation ?? ""),
        lastLocation: String(data.lastLocation ?? ""),
        createdBy: String(data.createdBy ?? ""),
        idleSinceMillis: Number(data.idleSinceMillis) || createdAtMillis,
        round: Number(data.round) || 1,
        status: String(data.status ?? "open") as JobIdleAlertStatus,
        responses: responses.map((response) => ({
          round: Number(response.round) || 1,
          reason: String(response.reason ?? ""),
          expectedMoveAtMillis: response.expectedMoveAt instanceof Timestamp ? response.expectedMoveAt.toMillis() : null,
          submittedByName: String(response.submittedByName ?? ""),
          submittedAtMillis: timestampMillis(response.submittedAt, createdAtMillis),
        })),
        expectedMoveAtMillis: typeof data.expectedMoveAtMillis === "number" ? data.expectedMoveAtMillis : null,
        createdAtMillis,
        updatedAtMillis: timestampMillis(data.updatedAt, createdAtMillis),
      };
    });
    alerts.sort((first, second) => second.updatedAtMillis - first.updatedAtMillis);
    onChange(alerts);
  }, onError);
}

export async function submitJobIdleReason(input: { alertId: string; reason: string; expectedMoveAtMillis: number | null }) {
  const submit = httpsCallable<typeof input, { success: boolean }>(functions, "submitJobIdleReason");
  await submit(input);
}

export type TripComment = {
  id: string;
  tripDocumentId: string;
  tripId: string;
  vehicleNumber: string;
  authorId: string;
  authorName: string;
  location: string;
  message: string;
  expectedMovementAtMillis: number | null;
  createdAtMillis: number;
  source: string;
};

export type VehicleIdleAlert = {
  id: string;
  jobId: string;
  tripDocumentId: string;
  tripId: string;
  vehicleNumber: string;
  lastKnownLocation: string;
  lastMovementAtMillis: number;
  idleStartedAtMillis: number;
  idleDurationMs: number;
  reasonForDelay: string;
  expectedMovementAtMillis: number | null;
  submittedBy: string;
  submittedByName: string;
  submittedAtMillis: number | null;
  reasonSubmitted: boolean;
  alertStatus: "active" | "escalated" | "overdue" | "resolved";
  escalationLevel: number;
  gpsStatus: "available" | "unavailable";
  snoozedUntilMillis: number | null;
  resolvedAtMillis: number | null;
  resolvedReason: string;
  createdAtMillis: number;
};

export type VehicleIdleConfig = {
  stationaryDistanceMeters: number;
  maxGpsAccuracyMeters: number;
  movingSpeedKmph: number;
  reminderIntervalMinutes: number;
};

export type VehicleIdleMonitorState = {
  id: string;
  tripDocumentId: string;
  tripId: string;
  vehicleNumber: string;
  gpsStatus: "available" | "unavailable";
  monitoringStatus: "active" | "inactive";
  lastKnownLocation: string;
  lastMovementAtMillis: number | null;
};

export const DEFAULT_VEHICLE_IDLE_CONFIG: VehicleIdleConfig = {
  stationaryDistanceMeters: 200,
  maxGpsAccuracyMeters: 100,
  movingSpeedKmph: 3,
  reminderIntervalMinutes: 15,
};

function nullableTimestampMillis(value: unknown): number | null {
  return value instanceof Timestamp ? value.toMillis() : null;
}

export function subscribeToTripComments(
  tripDocumentId: string,
  onChange: (comments: TripComment[]) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const commentsQuery = query(
    collection(db, "tripComments"),
    where("tripDocumentId", "==", tripDocumentId),
    orderBy("createdAt", "desc"),
  );
  return onSnapshot(commentsQuery, (snapshot) => {
    onChange(snapshot.docs.map((commentDocument): TripComment => {
      const data = commentDocument.data({ serverTimestamps: "estimate" });
      return {
        id: commentDocument.id,
        tripDocumentId: String(data.tripDocumentId ?? ""),
        tripId: String(data.tripId ?? ""),
        vehicleNumber: String(data.vehicleNumber ?? ""),
        authorId: String(data.authorId ?? ""),
        authorName: String(data.authorName ?? "Fleet User"),
        location: String(data.location ?? ""),
        message: String(data.message ?? ""),
        expectedMovementAtMillis: nullableTimestampMillis(data.expectedMovementAt),
        createdAtMillis: timestampMillis(data.createdAt, Date.now()),
        source: String(data.source ?? "user"),
      };
    }));
  }, onError);
}

export function subscribeToVehicleIdleAlerts(
  onChange: (alerts: VehicleIdleAlert[]) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const alertsQuery = query(collection(db, "vehicleIdleAlerts"), orderBy("createdAt", "desc"));
  return onSnapshot(alertsQuery, (snapshot) => {
    const alerts = snapshot.docs.map((alertDocument): VehicleIdleAlert => {
      const data = alertDocument.data({ serverTimestamps: "estimate" });
      const createdAtMillis = timestampMillis(data.createdAt, Date.now());
      const alertStatus = String(data.alertStatus ?? "active");
      return {
        id: alertDocument.id,
        jobId: String(data.jobId ?? ""),
        tripDocumentId: String(data.tripDocumentId ?? ""),
        tripId: String(data.tripId ?? ""),
        vehicleNumber: String(data.vehicleNumber ?? ""),
        lastKnownLocation: String(data.lastKnownLocation ?? ""),
        lastMovementAtMillis: timestampMillis(data.lastMovementAt, createdAtMillis),
        idleStartedAtMillis: timestampMillis(data.idleStartedAt, createdAtMillis),
        idleDurationMs: Number(data.idleDurationMs) || 0,
        reasonForDelay: String(data.reasonForDelay ?? ""),
        expectedMovementAtMillis: nullableTimestampMillis(data.expectedMovementAt),
        submittedBy: String(data.submittedBy ?? ""),
        submittedByName: String(data.submittedByName ?? ""),
        submittedAtMillis: nullableTimestampMillis(data.submittedAt),
        reasonSubmitted: data.reasonSubmitted === true,
        alertStatus: alertStatus === "resolved" || alertStatus === "overdue" || alertStatus === "escalated" ? alertStatus : "active",
        escalationLevel: Number(data.escalationLevel) || 1,
        gpsStatus: data.gpsStatus === "unavailable" ? "unavailable" : "available",
        snoozedUntilMillis: nullableTimestampMillis(data.snoozedUntil),
        resolvedAtMillis: nullableTimestampMillis(data.resolvedAt),
        resolvedReason: String(data.resolvedReason ?? ""),
        createdAtMillis,
      };
    });
    onChange(alerts);
  }, onError);
}

export function subscribeToVehicleIdleMonitorStates(
  onChange: (states: VehicleIdleMonitorState[]) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const statesQuery = query(collection(db, "vehicleIdleMonitorState"), orderBy("updatedAt", "desc"));
  return onSnapshot(statesQuery, (snapshot) => {
    onChange(snapshot.docs.map((stateDocument): VehicleIdleMonitorState => {
      const data = stateDocument.data({ serverTimestamps: "estimate" });
      return {
        id: stateDocument.id,
        tripDocumentId: String(data.tripDocumentId ?? ""),
        tripId: String(data.tripId ?? ""),
        vehicleNumber: String(data.vehicleNumber ?? ""),
        gpsStatus: data.gpsStatus === "unavailable" ? "unavailable" : "available",
        monitoringStatus: data.monitoringStatus === "inactive" ? "inactive" : "active",
        lastKnownLocation: String(data.lastKnownLocation ?? ""),
        lastMovementAtMillis: nullableTimestampMillis(data.lastMovementAt),
      };
    }));
  }, onError);
}

export async function getVehicleIdleConfig(): Promise<VehicleIdleConfig> {
  const snapshot = await getDoc(doc(db, "vehicleIdleConfig", "settings"));
  const data = snapshot.data() ?? {};
  return {
    stationaryDistanceMeters: Number(data.stationaryDistanceMeters) || DEFAULT_VEHICLE_IDLE_CONFIG.stationaryDistanceMeters,
    maxGpsAccuracyMeters: Number(data.maxGpsAccuracyMeters) || DEFAULT_VEHICLE_IDLE_CONFIG.maxGpsAccuracyMeters,
    movingSpeedKmph: Number(data.movingSpeedKmph) || DEFAULT_VEHICLE_IDLE_CONFIG.movingSpeedKmph,
    reminderIntervalMinutes: Number(data.reminderIntervalMinutes) || DEFAULT_VEHICLE_IDLE_CONFIG.reminderIntervalMinutes,
  };
}

export async function saveVehicleIdleConfig(config: VehicleIdleConfig) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("Sign in to update vehicle idle settings.");
  await setDoc(doc(db, "vehicleIdleConfig", "settings"), {
    ...config,
    updatedBy: currentUser.uid,
    updatedAt: serverTimestamp(),
  });
}

export async function addTripComment(input: {
  tripDocumentId: string;
  message: string;
  location: string;
  expectedMovementAtMillis: number | null;
}) {
  const add = httpsCallable<typeof input, { success: boolean; commentId: string }>(functions, "addTripComment");
  return (await add(input)).data;
}

export async function submitVehicleIdleReason(input: {
  alertId: string;
  reasonForDelay: string;
  expectedMovementAtMillis: number;
}) {
  const submit = httpsCallable<typeof input, { success: boolean }>(functions, "submitVehicleIdleReason");
  await submit(input);
}

export async function snoozeVehicleIdleAlert(alertId: string) {
  const snooze = httpsCallable<{ alertId: string }, { success: boolean; snoozedUntilMillis: number }>(functions, "snoozeVehicleIdleAlert");
  return (await snooze({ alertId })).data;
}

export async function closeTripJob(jobId: string, reason: string) {
  const close = httpsCallable<{ jobId: string; reason: string }, { success: boolean }>(functions, "closeTripJob");
  await close({ jobId, reason });
}

export async function calculateTripTollEstimate(input: { tripDocumentId: string; vehicleClass: TollVehicleClass; travelDate: string; route: { lat: number; lng: number }[] }) {
  const calculate = httpsCallable<typeof input, TollEstimateRecord>(functions, "calculateTripTollEstimate");
  return (await calculate(input)).data;
}

export type JobRouteTrip = Pick<TripRecord, "loadingPointCoordinates" | "unloadingPointCoordinates" | "unloadingRoutePath" | "plannedUnloadingRoutePath" | "plannedUnloadingDistanceKm" | "plannedStartingToLoadingRoutePath" | "startingToLoadingDistanceKm" | "loadingRadius" | "unloadingRadius" | "loadingPointRadius" | "unloadingPointRadius" | "manualScheduleStops" | "stopReasons">;

export type DriverCurrentJob = {
  driver: { id: string; name: string; vehicleNumber: string };
  job: TripJobRecord | null;
  trip: (JobRouteTrip & {
    documentId: string;
    tripId: string;
    customerCompanyName: string;
    vehicleNumber: string;
    driverOtherExpenses: DriverTripExpense[];
    tripExpenseRemarks: string;
    dieselFills: DieselFill[];
  }) | null;
  live: { latitude: number | null; longitude: number | null; speed: number; status: string; fetchedAt: string } | null;
};

export const DRIVER_EXPENSE_CATEGORIES = ["RTO", "Police", "Repairing & Maintenance", "Other"] as const;

export type DriverExpenseCategory = (typeof DRIVER_EXPENSE_CATEGORIES)[number];

export type DriverTripExpense = { category: DriverExpenseCategory; description: string; place: string; amount: string; fileUrl: string };

export type DieselFill = { litres: string; cost: string; fileUrl: string; meterFileUrl: string };

let driverRecaptcha: RecaptchaVerifier | null = null;

export async function sendDriverPhoneCode(phoneNumber: string, containerId: string): Promise<ConfirmationResult> {
  driverRecaptcha?.clear();
  driverRecaptcha = null;
  const container = document.getElementById(containerId);
  if (container) container.innerHTML = "";
  const verifier = new RecaptchaVerifier(auth, containerId, { size: "invisible" });
  driverRecaptcha = verifier;
  try {
    return await signInWithPhoneNumber(auth, phoneNumber, verifier);
  } catch (error) {
    verifier.clear();
    driverRecaptcha = null;
    throw error;
  }
}

export async function checkDriverPhone(phone: string) {
  const check = httpsCallable<{ phone: string }, { registered: boolean }>(functions, "checkDriverPhone");
  return (await check({ phone })).data.registered;
}

export async function saveDriverTripDetails(input: { jobId: string; stopReasons: Record<string, string>; driverOtherExpenses: DriverTripExpense[]; tripExpenseRemarks: string; dieselFills: DieselFill[] }) {
  const save = httpsCallable<typeof input, { success: boolean }>(functions, "saveDriverTripDetails");
  await save(input);
}

export async function uploadDriverExpenseFile(file: File) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("Sign in to upload files.");
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-120);
  const fileRef = ref(storage, `driver-uploads/${currentUser.uid}/expenses/${Date.now()}-${safeName}`);
  await uploadBytes(fileRef, file, { contentType: file.type });
  return getDownloadURL(fileRef);
}

export async function getDriverCurrentJob() {
  const load = httpsCallable<void, DriverCurrentJob>(functions, "getDriverCurrentJob");
  return (await load()).data;
}

export async function signOutDriver() {
  await signOut(auth);
}

export async function getTrips(): Promise<TripRecord[]> {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to load trips.");

  const profile = await getCurrentUserProfile();
  const isFleetAdmin = profile?.isAdmin === true || profile?.role === "admin";
  const tripsReference = collection(db, "trips");
  const snapshots = isFleetAdmin
    ? [await getDocs(tripsReference)]
    : await Promise.all([
      getDocs(query(tripsReference, where("createdBy", "==", currentUser.uid))),
      getDocs(query(tripsReference, where("userId", "==", currentUser.uid))),
    ]);
  const documents = new Map(snapshots.flatMap((snapshot) => snapshot.docs).map((document) => [document.id, document]));
  return Array.from(documents.values()).map((document) => mapTripDocument(document.id, document.data() as Record<string, unknown>));
}

let tollPlazasCache: Promise<TollPlaza[]> | null = null;

export async function getTollPlazas(): Promise<TollPlaza[]> {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to load toll plaza data.");
  if (!tollPlazasCache) {
    tollPlazasCache = getDocs(collection(db, "tollPlazas")).then((snapshot) => snapshot.docs.flatMap((document) => {
      const plaza = normalizeTollPlaza(document.data() as Record<string, unknown>, document.id);
      return plaza ? [plaza] : [];
    })).catch((error) => {
      tollPlazasCache = null;
      throw error;
    });
  }
  return tollPlazasCache;
}

export async function getTollRateHistory(tollId: string, travelDate: string): Promise<TollRateHistory[]> {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to load toll rates.");
  const historyQuery = query(
    collection(db, "tollPlazas", tollId, "rateHistory"),
    where("effectiveFrom", "<=", travelDate),
  );
  const snapshot = await getDocs(historyQuery);
  return snapshot.docs.flatMap((document) => {
    const history = normalizeTollRateHistory(document.data() as Record<string, unknown>);
    return history ? [history] : [];
  });
}

export async function getTrip(documentId: string): Promise<TripRecord> {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to load trips.");

  const snapshot = await getDoc(doc(db, "trips", documentId));
  if (!snapshot.exists()) throw new Error("Trip not found.");
  return mapTripDocument(snapshot.id, snapshot.data() as Record<string, unknown>);
}

export function subscribeToTrip(documentId: string, onChange: (trip: TripRecord) => void, onError: (error: Error) => void): Unsubscribe {
  return onSnapshot(doc(db, "trips", documentId), (snapshot) => {
    if (!snapshot.exists()) return onError(new Error("Trip not found."));
    onChange(mapTripDocument(snapshot.id, snapshot.data() as Record<string, unknown>));
  }, onError);
}

function storagePathSegment(value: string) {
  return value.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "file";
}

export async function uploadTripDocument(file: File, folder: string) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to upload trip documents.");

  const folderPath = storagePathSegment(folder);
  const fileName = storagePathSegment(file.name);
  const fileRef = ref(storage, `trip-documents/${currentUser.uid}/${folderPath}/${Date.now()}-${fileName}`);
  await uploadBytes(fileRef, file, {
    contentType: file.type || "application/octet-stream",
    contentDisposition: "inline",
  });
  return getDownloadURL(fileRef);
}

const TRIP_ID_SEEDS = {
  TRV: 2538,
  SAS: 5551,
} as const;

function tripIdCounterKey(billType: string): keyof typeof TRIP_ID_SEEDS {
  const normalizedBillType = billType.trim().toUpperCase();
  if (normalizedBillType.startsWith("TRV")) return "TRV";
  if (normalizedBillType.startsWith("SAS")) return "SAS";
  throw new Error("A Trip ID can only be generated for TRV or SAS bill types.");
}

function numericTripId(value: unknown) {
  const normalized = String(value ?? "").trim();
  if (!/^\d+$/.test(normalized)) return 0;
  const tripId = Number(normalized);
  return Number.isSafeInteger(tripId) ? tripId : 0;
}

async function getNextTripId(billType: string): Promise<number> {
  const snapshot = await getDocs(collection(db, "trips"));
  const trips = snapshot.docs.map((document) => document.data() as Pick<TripRecord, "billType" | "id">);
  const normalizedBillType = billType.trim().toUpperCase();

  if (normalizedBillType.startsWith("TRV")) {
    let maxId: number = TRIP_ID_SEEDS.TRV;
    for (const trip of trips) {
      if (String(trip.billType ?? "").trim().toUpperCase().startsWith("TRV")) {
        maxId = Math.max(maxId, numericTripId(trip.id));
      }
    }
    return maxId + 1;
  }

  if (normalizedBillType.startsWith("SAS")) {
    let maxId: number = TRIP_ID_SEEDS.SAS;
    for (const trip of trips) {
      if (String(trip.billType ?? "").trim().toUpperCase().startsWith("SAS")) {
        maxId = Math.max(maxId, numericTripId(trip.id));
      }
    }
    return maxId + 1;
  }

  let maxId = 1;
  for (const trip of trips) {
    maxId = Math.max(maxId, numericTripId(trip.id));
  }
  return maxId + 1;
}

async function advanceTripCounter(counterKey: keyof typeof TRIP_ID_SEEDS, targetTripId: number) {
  const counterReference = doc(db, "tripCounters", counterKey);

  await runTransaction(db, async (transaction) => {
    const counterSnapshot = await transaction.get(counterReference);
    const currentTripId = counterSnapshot.exists()
      ? Number(counterSnapshot.data().lastTripId)
      : TRIP_ID_SEEDS[counterKey];
    if (!Number.isSafeInteger(currentTripId)) {
      throw new Error(`The ${counterKey} Trip ID counter is invalid.`);
    }
    if (currentTripId < targetTripId) {
      transaction.set(counterReference, {
        lastTripId: targetTripId,
        updatedAt: serverTimestamp(),
      }, { merge: true });
    }
  });
}

export async function saveTrip(trip: TripInput, submissionId: string) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to create trips.");

  const counterKey = tripIdCounterKey(trip.billType);
  const counterReference = doc(db, "tripCounters", counterKey);
  const submissionReference = doc(db, "tripSubmissions", submissionId);

  const profile = await getCurrentUserProfile();
  const canReadAllTrips = profile?.isAdmin === true || profile?.role === "admin";

  const storedNextTripId = canReadAllTrips ? await getNextTripId(trip.billType) : 0;
  let tripId = 0;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const saved = await runTransaction(db, async (transaction) => {
        const submissionSnapshot = await transaction.get(submissionReference);
        if (submissionSnapshot.exists()) {
          return { tripId: Number(submissionSnapshot.data().tripId), created: false };
        }

        const counterSnapshot = await transaction.get(counterReference);
        const lastTripId = counterSnapshot.exists()
          ? Number(counterSnapshot.data().lastTripId)
          : TRIP_ID_SEEDS[counterKey];
        if (!Number.isSafeInteger(lastTripId)) {
          throw new Error(`The ${counterKey} Trip ID counter is invalid.`);
        }

        const nextTripId = Math.max(storedNextTripId, lastTripId + 1);
        const tripReference = doc(db, "trips", String(nextTripId));

        tripId = nextTripId;
        transaction.set(counterReference, {
          lastTripId: nextTripId,
          updatedAt: serverTimestamp(),
        }, { merge: true });
        transaction.set(tripReference, {
          ...trip,
          id: String(nextTripId),
          tripId,
          userId: currentUser.uid,
          createdBy: currentUser.uid,
          userName: currentUser.displayName || trip.userName || "",
          createdAt: serverTimestamp(),
        });
        transaction.set(submissionReference, {
          tripId: nextTripId,
          userId: currentUser.uid,
          createdAt: serverTimestamp(),
        });
        return { tripId: nextTripId, created: true };
      });

      return { documentId: String(saved.tripId), tripId: String(saved.tripId), created: saved.created };
    } catch (error) {
      if (!(error instanceof FirebaseError) || error.code !== "permission-denied" || attempt === 4) throw error;
      await advanceTripCounter(counterKey, tripId);
    }
  }

  throw new Error("The trip ID could not be allocated.");
}

export async function updateTrip(documentId: string, trip: TripInput) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to update trips.");

  await updateDoc(doc(db, "trips", documentId), trip);
}

export async function updateTripFields(documentId: string, fields: Partial<TripInput>) {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("You must be signed in to update trips.");

  await updateDoc(doc(db, "trips", documentId), fields);
}
