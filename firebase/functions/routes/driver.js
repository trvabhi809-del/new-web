const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { getApps, initializeApp } = require("firebase-admin/app");
const { FieldValue, Timestamp, getFirestore } = require("firebase-admin/firestore");
const { FLEETX_SECRETS, getFleetXLiveData } = require("./fleetx");
const { normalizeVehicleNumber } = require("./job-logic");

const ACTIVE_JOB_STATUSES = ["ongoing", "delayed"];

function db() {
  const app = getApps().find((candidate) => candidate.name === "[DEFAULT]") ?? initializeApp();
  return getFirestore(app);
}

function normalizePhone(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (raw.startsWith("+")) return `+${raw.slice(1).replace(/\D/g, "")}`;
  const digits = raw.replace(/\D/g, "");
  return digits.length === 10 ? `+91${digits}` : `+${digits}`;
}

function isoDate(value) {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  return String(value ?? "");
}

async function findDriverByPhone(firestore, phone) {
  const snapshot = await firestore.collection("drivers").get();
  return snapshot.docs.find((driverDocument) => normalizePhone(driverDocument.data().phone) === phone);
}

async function resolveDriver(request, firestore) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to view your trip.");
  const phone = normalizePhone(request.auth.token.phone_number);
  if (!phone) throw new HttpsError("permission-denied", "Sign in with the phone number registered for you.");

  const match = await findDriverByPhone(firestore, phone);
  if (!match) throw new HttpsError("permission-denied", "This phone number is not registered as a driver.");

  const driver = match.data();
  if (driver.status === "inactive") throw new HttpsError("permission-denied", "This driver account is inactive.");

  await firestore.collection("driverProfiles").doc(request.auth.uid).set({ driverId: match.id, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return { id: match.id, name: String(driver.name ?? ""), vehicleNumber: String(driver.assignedVehicleNumber ?? "") };
}

async function findCurrentJob(firestore, vehicleNumber) {
  if (!vehicleNumber) return null;
  const vehicleKey = normalizeVehicleNumber(vehicleNumber);
  const snapshot = await firestore.collection("jobs").where("status", "in", ACTIVE_JOB_STATUSES).get();
  const jobs = snapshot.docs
    .map((jobDocument) => ({ id: jobDocument.id, ...jobDocument.data() }))
    .filter((job) => normalizeVehicleNumber(job.vehicleNumber) === vehicleKey && isoDate(job.activatedAt) !== "")
    .sort((left, right) => isoDate(right.activatedAt).localeCompare(isoDate(left.activatedAt)));
  return jobs[0] ?? null;
}

async function findLiveVehicle(vehicleNumber) {
  try {
    const liveData = await getFleetXLiveData();
    const vehicleKey = normalizeVehicleNumber(vehicleNumber);
    const vehicle = liveData.vehicles.find((item) => normalizeVehicleNumber(item.vehicleNumber) === vehicleKey);
    if (!vehicle) return null;
    return {
      latitude: vehicle.latitude,
      longitude: vehicle.longitude,
      speed: vehicle.speed,
      status: vehicle.status,
      fetchedAt: liveData.fetchedAt,
    };
  } catch {
    return null;
  }
}

async function resolveAssignedJob(request, firestore, jobId) {
  const driver = await resolveDriver(request, firestore);
  const jobSnapshot = await firestore.collection("jobs").doc(jobId).get();
  const job = jobSnapshot.exists ? jobSnapshot.data() : null;
  const assigned = Boolean(driver.vehicleNumber)
    && job
    && ACTIVE_JOB_STATUSES.includes(job.status)
    && normalizeVehicleNumber(job.vehicleNumber) === normalizeVehicleNumber(driver.vehicleNumber);
  if (!assigned) throw new HttpsError("permission-denied", "This trip is not assigned to you.");
  return { driver, job };
}

function sanitizeText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function sanitizeFileUrl(value) {
  const url = sanitizeText(value, 2000);
  return url.startsWith("https://firebasestorage.googleapis.com/") ? url : "";
}

function sanitizeStopReasons(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 200)
      .map(([key, reason]) => [sanitizeText(key, 64), sanitizeText(reason, 500)])
      .filter(([key]) => key)
  );
}

function sanitizeLitres(value) {
  const litres = sanitizeText(value, 20);
  return /^\d+(\.\d{1,2})?$/.test(litres) ? litres : "";
}

function sanitizeAmount(value) {
  const amount = sanitizeText(value, 20);
  return /^\d+(\.\d{1,2})?$/.test(amount) ? amount : "";
}

function sanitizeDieselFills(value) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 20)
    .map((fill) => ({ litres: sanitizeLitres(fill?.litres), cost: sanitizeAmount(fill?.cost), fileUrl: sanitizeFileUrl(fill?.fileUrl), meterFileUrl: sanitizeFileUrl(fill?.meterFileUrl) }))
    .filter((fill) => fill.litres || fill.cost);
}

function sumDecimals(values) {
  return Number(values.reduce((total, value) => total + Number(value), 0).toFixed(2));
}

function driverDieselFills(trip) {
  if (Array.isArray(trip.dieselFills) && trip.dieselFills.length) {
    return trip.dieselFills.map((fill) => ({ litres: String(fill?.litres ?? ""), cost: String(fill?.cost ?? ""), fileUrl: String(fill?.fileUrl ?? ""), meterFileUrl: String(fill?.meterFileUrl ?? "") }));
  }
  const litres = String(trip.actualDieselFilledLitres ?? "");
  const cost = String(trip.actualDieselCost ?? "");
  return litres || cost ? [{ litres, cost, fileUrl: "", meterFileUrl: "" }] : [];
}

const EXPENSE_CATEGORIES = ["RTO", "Police", "Repairing & Maintenance", "Other"];

function sanitizeExpenses(value) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 20)
    .map((expense) => {
      const category = EXPENSE_CATEGORIES.includes(expense?.category) ? expense.category : "Other";
      return {
        category,
        description: sanitizeText(expense?.description, 200) || (category === "Other" ? "" : category),
        place: sanitizeText(expense?.place, 200),
        amount: sanitizeText(expense?.amount, 20) || "0",
        fileUrl: sanitizeFileUrl(expense?.fileUrl),
      };
    })
    .filter((expense) => expense.description || expense.place || expense.fileUrl);
}

exports.saveDriverTripDetails = onCall(async (request) => {
  const firestore = db();
  const jobId = sanitizeText(request.data?.jobId, 200);
  if (!jobId) throw new HttpsError("invalid-argument", "Missing trip.");
  const { job } = await resolveAssignedJob(request, firestore, jobId);
  const tripDocumentId = String(job.tripDocumentId ?? "");
  if (!tripDocumentId) throw new HttpsError("failed-precondition", "This job has no trip record.");

  const dieselFills = sanitizeDieselFills(request.data?.dieselFills);
  const driverOtherExpenses = sanitizeExpenses(request.data?.driverOtherExpenses);
  if (dieselFills.some((fill) => !fill.fileUrl)) throw new HttpsError("invalid-argument", "Every diesel refill needs a bill photo or video.");
  if (dieselFills.some((fill) => !fill.meterFileUrl)) throw new HttpsError("invalid-argument", "Every diesel refill needs a meter reading image.");
  if (driverOtherExpenses.some((expense) => expense.category !== "Other" && !expense.place)) throw new HttpsError("invalid-argument", "Every RTO, police, and repair expense needs a place.");
  if (driverOtherExpenses.some((expense) => !expense.fileUrl)) throw new HttpsError("invalid-argument", "Every expense needs a bill photo or video.");
  await firestore.collection("trips").doc(tripDocumentId).set({
    stopReasons: sanitizeStopReasons(request.data?.stopReasons),
    driverOtherExpenses,
    tripExpenseRemarks: sanitizeText(request.data?.tripExpenseRemarks, 2000),
    dieselFills,
    actualDieselFilledLitres: dieselFills.length ? String(sumDecimals(dieselFills.map((fill) => fill.litres))) : "",
    actualDieselCost: dieselFills.length ? String(sumDecimals(dieselFills.map((fill) => fill.cost))) : "",
  }, { merge: true });
  return { success: true };
});

exports.checkDriverPhone = onCall(async (request) => {
  const phone = normalizePhone(request.data?.phone);
  if (!/^\+\d{8,15}$/.test(phone)) throw new HttpsError("invalid-argument", "Enter a valid phone number.");
  const match = await findDriverByPhone(db(), phone);
  return { registered: Boolean(match) && match.data().status !== "inactive" };
});

function routeCoordinates(value) {
  if (!value || !Number.isFinite(value.lat) || !Number.isFinite(value.lng)) return null;
  return { lat: value.lat, lng: value.lng };
}

function routePath(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((point) => {
    const coordinates = routeCoordinates(point);
    return coordinates ? [coordinates] : [];
  });
}

function scheduleStops(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((stop) => {
    if (!stop || typeof stop !== "object") return [];
    return [{
      type: stop.type === "unloading" ? "unloading" : "loading",
      location: String(stop.location ?? ""),
      source: stop.source === "trip" ? "trip" : "manual",
      plannedArrivalDate: String(stop.plannedArrivalDate ?? ""),
      plannedArrivalTime: String(stop.plannedArrivalTime ?? ""),
      plannedDepartureDate: String(stop.plannedDepartureDate ?? ""),
      plannedDepartureTime: String(stop.plannedDepartureTime ?? ""),
      haltHours: String(stop.haltHours ?? ""),
      tatHours: String(stop.tatHours ?? ""),
    }];
  });
}

exports.getDriverCurrentJob = onCall({ secrets: FLEETX_SECRETS }, async (request) => {
  const firestore = db();
  const driver = await resolveDriver(request, firestore);
  const job = await findCurrentJob(firestore, driver.vehicleNumber);
  if (!job) return { driver, job: null, trip: null, live: null };

  const tripSnapshot = job.tripDocumentId ? await firestore.collection("trips").doc(String(job.tripDocumentId)).get() : null;
  const trip = tripSnapshot?.exists ? tripSnapshot.data() : null;
  const live = await findLiveVehicle(driver.vehicleNumber);

  return {
    driver,
    job: {
      id: job.id,
      tripId: String(job.tripId ?? ""),
      tripDocumentId: String(job.tripDocumentId ?? ""),
      vehicleNumber: String(job.vehicleNumber ?? ""),
      status: String(job.status ?? ""),
      phase: String(job.phase ?? ""),
      loadingLocation: String(job.loadingLocation ?? ""),
      unloadingLocation: String(job.unloadingLocation ?? ""),
      loadingPointCoordinates: routeCoordinates(job.loadingPointCoordinates),
      unloadingPointCoordinates: routeCoordinates(job.unloadingPointCoordinates),
      startingPointCoordinates: routeCoordinates(job.startingPointCoordinates),
      loadingPointRadiusKm: Number(job.loadingPointRadiusKm) || 0.5,
      unloadingPointRadiusKm: Number(job.unloadingPointRadiusKm) || 0.5,
      deliveryDeadline: isoDate(job.deliveryDeadline),
      plannedLoadingArrivalDate: String(job.plannedLoadingArrivalDate ?? ""),
      plannedLoadingArrivalTime: String(job.plannedLoadingArrivalTime ?? ""),
      plannedLoadingDepartureDate: String(job.plannedLoadingDepartureDate ?? ""),
      plannedLoadingDepartureTime: String(job.plannedLoadingDepartureTime ?? ""),
      plannedUnloadingArrivalDate: String(job.plannedUnloadingArrivalDate ?? ""),
      plannedUnloadingArrivalTime: String(job.plannedUnloadingArrivalTime ?? ""),
      plannedUnloadingDepartureDate: String(job.plannedUnloadingDepartureDate ?? ""),
      plannedUnloadingDepartureTime: String(job.plannedUnloadingDepartureTime ?? ""),
      loadingArrivedAt: isoDate(job.loadingArrivedAt),
      loadingDepartedAt: isoDate(job.loadingDepartedAt),
      unloadingArrivedAt: isoDate(job.unloadingArrivedAt),
      unloadingDepartedAt: isoDate(job.unloadingDepartedAt),
      closeReason: String(job.closeReason ?? ""),
      closedByName: "",
      createdBy: "",
      queueCreatedAt: isoDate(job.queueCreatedAt),
      completedAt: isoDate(job.completedAt),
      activatedAt: isoDate(job.activatedAt),
      updatedAt: isoDate(job.updatedAt),
    },
    trip: trip
      ? {
          documentId: tripSnapshot.id,
          tripId: String(trip.tripId ?? trip.id ?? tripSnapshot.id),
          customerCompanyName: String(trip.customerCompanyName ?? ""),
          vehicleNumber: String(trip.vehicleNumber ?? ""),
          stopReasons: trip.stopReasons ?? {},
          driverOtherExpenses: Array.isArray(trip.driverOtherExpenses) ? trip.driverOtherExpenses : Array.isArray(trip.otherTripExpenses) ? trip.otherTripExpenses : [],
          tripExpenseRemarks: String(trip.tripExpenseRemarks ?? ""),
          dieselFills: driverDieselFills(trip),
          loadingPointCoordinates: routeCoordinates(trip.loadingPointCoordinates),
          unloadingPointCoordinates: routeCoordinates(trip.unloadingPointCoordinates),
          unloadingRoutePath: routePath(trip.unloadingRoutePath),
          loadingRadius: String(trip.loadingRadius ?? ""),
          unloadingRadius: String(trip.unloadingRadius ?? ""),
          loadingPointRadius: String(trip.loadingPointRadius ?? ""),
          unloadingPointRadius: String(trip.unloadingPointRadius ?? ""),
          manualScheduleStops: scheduleStops(trip.manualScheduleStops),
        }
      : null,
    live,
  };
});
