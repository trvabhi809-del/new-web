import { ChangeEvent, FormEvent, useEffect, useState } from "react";
import { onAuthStateChanged, type ConfirmationResult } from "firebase/auth";
import { DRIVER_EXPENSE_CATEGORIES, auth, checkDriverPhone, getDriverCurrentJob, saveDriverTripDetails, sendDriverPhoneCode, signOutDriver, uploadDriverExpenseFile, type DriverCurrentJob, type DieselFill, type DriverTripExpense } from "@/firebase";
import { JobRouteMap } from "./JobsPage";

const RECAPTCHA_CONTAINER_ID = "driver-recaptcha";
const FIELD_CLASS = "min-h-[44px] w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-base focus:outline-none focus-visible:ring-2 focus-visible:ring-black";
const PRIMARY_BUTTON_CLASS = "min-h-[44px] w-full rounded-md bg-black px-4 py-2 font-medium text-white hover:bg-gray-800 disabled:opacity-60 sm:w-auto";

function toE164(value: string) {
  const raw = value.trim();
  if (raw.startsWith("+")) return `+${raw.slice(1).replace(/\D/g, "")}`;
  const digits = raw.replace(/\D/g, "");
  return digits.length === 10 ? `+91${digits}` : `+${digits}`;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}

const MAX_EXPENSES = 20;
const MAX_DIESEL_FILLS = 20;
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];
const VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/webm"];
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

type ExpenseDraft = DriverTripExpense & { file?: File };
type DieselFillDraft = DieselFill & { file?: File; meterFile?: File };

const FILE_INPUT_CLASS = "block w-full text-sm file:mr-3 file:cursor-pointer file:rounded-md file:border-0 file:bg-blue-600 file:px-3 file:py-2 file:text-sm file:font-semibold file:text-white hover:file:bg-blue-700";
const EMPTY_EXPENSE: DriverTripExpense = { category: "RTO", description: "", place: "", amount: "", fileUrl: "" };
const EMPTY_DIESEL_FILL: DieselFill = { litres: "", cost: "", fileUrl: "", meterFileUrl: "" };

function DriverExpenseForm({ jobId, initialStopReasons, initialExpenses, initialRemarks, initialDieselFills, onSaved }: { jobId: string; initialStopReasons: Record<string, string>; initialExpenses: DriverTripExpense[]; initialRemarks: string; initialDieselFills: DieselFill[]; onSaved: () => void }) {
  const [expenses, setExpenses] = useState<ExpenseDraft[]>(() => initialExpenses.map((expense) => ({ ...expense, category: DRIVER_EXPENSE_CATEGORIES.includes(expense.category) ? expense.category : "Other", place: expense.place ?? "" })));
  const [remarks, setRemarks] = useState(initialRemarks);
  const [dieselFills, setDieselFills] = useState<DieselFillDraft[]>(initialDieselFills.length ? initialDieselFills.map((fill) => ({ ...fill, meterFileUrl: fill.meterFileUrl ?? "" })) : [{ ...EMPTY_DIESEL_FILL }]);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  const updateExpense = (index: number, values: Partial<ExpenseDraft>) => setExpenses((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, ...values } : item));
  const updateDieselFill = (index: number, values: Partial<DieselFillDraft>) => setDieselFills((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, ...values } : item));

  const chooseFile = (index: number, event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const isPhoto = PHOTO_TYPES.includes(file.type) && file.size <= MAX_PHOTO_BYTES;
    const isVideo = VIDEO_TYPES.includes(file.type) && file.size <= MAX_VIDEO_BYTES;
    if (!isPhoto && !isVideo) {
      setMessage("Choose a JPEG, PNG, or WebP photo under 5 MB, or an MP4, MOV, or WebM video under 50 MB.");
      event.target.value = "";
      return;
    }
    setMessage("");
    updateExpense(index, { file });
  };

  const chooseDieselFillFile = (index: number, event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const isPhoto = PHOTO_TYPES.includes(file.type) && file.size <= MAX_PHOTO_BYTES;
    const isVideo = VIDEO_TYPES.includes(file.type) && file.size <= MAX_VIDEO_BYTES;
    if (!isPhoto && !isVideo) {
      setMessage("Choose a JPEG, PNG, or WebP photo under 5 MB, or an MP4, MOV, or WebM video under 50 MB.");
      event.target.value = "";
      return;
    }
    setMessage("");
    updateDieselFill(index, { file });
  };

  const chooseMeterFile = (index: number, event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!PHOTO_TYPES.includes(file.type) || file.size > MAX_PHOTO_BYTES) {
      setMessage("Choose a JPEG, PNG, or WebP meter reading photo under 5 MB.");
      event.target.value = "";
      return;
    }
    setMessage("");
    updateDieselFill(index, { meterFile: file });
  };

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const activeFills = dieselFills.filter((fill) => fill.litres.trim() || fill.cost.trim());
    if (expenses.some((expense) => !expense.file && !expense.fileUrl) || activeFills.some((fill) => !fill.file && !fill.fileUrl)) {
      setMessage("Attach a bill photo or video to every expense and diesel refill.");
      return;
    }
    if (activeFills.some((fill) => !fill.meterFile && !fill.meterFileUrl)) {
      setMessage("Upload a meter reading image for every diesel refill.");
      return;
    }
    setSaving(true);
    setMessage("");
    try {
      const driverOtherExpenses = await Promise.all(expenses.map(async (expense) => ({
        category: expense.category,
        description: expense.category === "Other" ? expense.description.trim() : expense.category,
        place: expense.place.trim(),
        amount: expense.amount.trim() || "0",
        fileUrl: expense.file ? await uploadDriverExpenseFile(expense.file) : expense.fileUrl,
      })));
      const savedDieselFills = await Promise.all(activeFills.map(async (fill) => ({
        litres: fill.litres.trim(),
        cost: fill.cost.trim(),
        fileUrl: fill.file ? await uploadDriverExpenseFile(fill.file) : fill.fileUrl,
        meterFileUrl: fill.meterFile ? await uploadDriverExpenseFile(fill.meterFile) : fill.meterFileUrl,
      })));
      await saveDriverTripDetails({ jobId, stopReasons: initialStopReasons, driverOtherExpenses, tripExpenseRemarks: remarks.trim(), dieselFills: savedDieselFills });
      setExpenses(driverOtherExpenses);
      setDieselFills(savedDieselFills);
      setMessage("Saved.");
      onSaved();
    } catch (caughtError) {
      setMessage(errorMessage(caughtError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4 rounded-lg border bg-white p-4 text-sm shadow-sm md:p-6">
      <h2 className="text-base font-semibold">Trip expenses</h2>
      {expenses.map((expense, index) => (
        <div key={index} className="flex flex-col gap-3 rounded-md border bg-gray-50 p-3">
          <div className="flex items-center justify-between">
            <span className="font-medium">Expense {index + 1}</span>
            <button type="button" onClick={() => setExpenses((current) => current.filter((_, itemIndex) => itemIndex !== index))} className="min-h-[44px] px-2 text-red-700 underline">Remove</button>
          </div>
          <label className="flex flex-col gap-1">
            <span>Type</span>
            <select value={expense.category} onChange={(event) => updateExpense(index, { category: event.target.value as ExpenseDraft["category"] })} className={FIELD_CLASS}>
              {DRIVER_EXPENSE_CATEGORIES.map((category) => <option key={category} value={category}>{category}</option>)}
            </select>
          </label>
          {expense.category === "Other" && <input value={expense.description} onChange={(event) => updateExpense(index, { description: event.target.value })} required placeholder="Description" className={FIELD_CLASS} />}
          <div className="grid gap-2 sm:grid-cols-[1fr_10rem]">
            <input value={expense.place} onChange={(event) => updateExpense(index, { place: event.target.value })} required={expense.category !== "Other"} placeholder="Place" className={FIELD_CLASS} />
            <input value={expense.amount} onChange={(event) => updateExpense(index, { amount: event.target.value })} inputMode="decimal" placeholder="Amount (₹)" className={FIELD_CLASS} />
          </div>
          <label className="flex flex-col gap-1">
            <span>Bill photo or video</span>
            <input type="file" className="block w-full text-sm file:mr-3 file:cursor-pointer file:rounded-md file:border-0 file:bg-blue-600 file:px-3 file:py-2 file:text-sm file:font-semibold file:text-white hover:file:bg-blue-700" accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm" onChange={(event) => chooseFile(index, event)} />
          </label>
          {(expense.file || expense.fileUrl) && <span className="text-gray-500">{expense.file ? expense.file.name : "File uploaded"}</span>}
        </div>
      ))}
      {expenses.length < MAX_EXPENSES && (
        <button type="button" onClick={() => setExpenses((current) => [...current, { ...EMPTY_EXPENSE }])} className="min-h-[44px] rounded-md border border-gray-300 px-3 py-2 font-medium">Add expense</button>
      )}
      <div className="flex flex-col gap-3">
        <span className="font-medium">Diesel filled</span>
        {dieselFills.map((fill, index) => (
          <div key={index} className="flex flex-col gap-2 rounded-md border bg-gray-50 p-3">
            <div className="flex items-center justify-between">
              <span className="font-medium">Refill {index + 1}</span>
              <button type="button" onClick={() => setDieselFills((current) => current.filter((_, itemIndex) => itemIndex !== index))} className="min-h-[44px] px-2 text-red-700 underline">Remove</button>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <input value={fill.litres} onChange={(event) => updateDieselFill(index, { litres: event.target.value })} inputMode="decimal" placeholder="Litres e.g. 120.5" className={FIELD_CLASS} />
              <input value={fill.cost} onChange={(event) => updateDieselFill(index, { cost: event.target.value })} inputMode="decimal" placeholder="Cost (₹)" className={FIELD_CLASS} />
            </div>
            <label className="flex flex-col gap-1">
              <span>Bill photo or video</span>
              <input type="file" className="block w-full text-sm file:mr-3 file:cursor-pointer file:rounded-md file:border-0 file:bg-blue-600 file:px-3 file:py-2 file:text-sm file:font-semibold file:text-white hover:file:bg-blue-700" accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm" onChange={(event) => chooseDieselFillFile(index, event)} />
            </label>
            {(fill.file || fill.fileUrl) && <span className="text-gray-500">{fill.file ? fill.file.name : "File uploaded"}</span>}
            <label className="flex flex-col gap-1">
              <span>Meter reading photo</span>
              <input type="file" className={FILE_INPUT_CLASS} accept="image/jpeg,image/png,image/webp" capture="environment" onChange={(event) => chooseMeterFile(index, event)} />
            </label>
            {(fill.meterFile || fill.meterFileUrl) && <span className="text-gray-500">{fill.meterFile ? fill.meterFile.name : "Meter photo uploaded"}</span>}
          </div>
        ))}
        {dieselFills.length < MAX_DIESEL_FILLS && (
          <button type="button" onClick={() => setDieselFills((current) => [...current, { ...EMPTY_DIESEL_FILL }])} className="min-h-[44px] rounded-md border border-gray-300 px-3 py-2 font-medium">Add diesel refill</button>
        )}
      </div>
      <label className="flex flex-col gap-1">
        <span>Remarks</span>
        <textarea value={remarks} onChange={(event) => setRemarks(event.target.value)} rows={3} className={FIELD_CLASS} />
      </label>
      {message && <p className={message === "Saved." ? "text-gray-500" : "text-red-700"}>{message}</p>}
      <button type="submit" disabled={saving} className={PRIMARY_BUTTON_CLASS}>
        {saving ? "Saving…" : "Save expenses"}
      </button>
    </form>
  );
}

export default function DriverPage() {
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [confirmation, setConfirmation] = useState<ConfirmationResult | null>(null);
  const [trip, setTrip] = useState<DriverCurrentJob | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [authState, setAuthState] = useState<"checking" | "signedIn" | "signedOut">("checking");
  const [routeOpen, setRouteOpen] = useState(false);

  async function loadCurrentJob() {
    setLoading(true);
    setError("");
    try {
      setTrip(await getDriverCurrentJob());
    } catch (caughtError) {
      setTrip(null);
      setError(errorMessage(caughtError));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => onAuthStateChanged(auth, (user) => {
    setAuthState(user ? "signedIn" : "signedOut");
    if (user) void loadCurrentJob();
    else setTrip(null);
  }), []);

  async function handleSendCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError("");
    try {
      const e164 = toE164(phone);
      if (!(await checkDriverPhone(e164))) {
        setError("This phone number is not registered as a driver. Ask your fleet admin to add it.");
        return;
      }
      setConfirmation(await sendDriverPhoneCode(e164, RECAPTCHA_CONTAINER_ID));
    } catch (caughtError) {
      setError(errorMessage(caughtError));
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!confirmation) return;
    setLoading(true);
    setError("");
    try {
      await confirmation.confirm(code.trim());
      setConfirmation(null);
    } catch (caughtError) {
      setError(errorMessage(caughtError));
    } finally {
      setLoading(false);
    }
  }

  async function handleSignOut() {
    if (!window.confirm("Are you sure you want to sign out?")) return;
    await signOutDriver();
    setTrip(null);
    setPhone("");
    setCode("");
    setConfirmation(null);
  }

  const signedIn = authState === "signedIn";
  const liveLocation = trip?.live && trip.live.latitude != null && trip.live.longitude != null ? { lat: trip.live.latitude, lng: trip.live.longitude } : undefined;

  return (
    <main className="mx-auto flex h-screen w-full max-w-md flex-col gap-4 overflow-y-auto p-4 sm:p-6 md:max-w-2xl">
      <header className="flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold md:text-2xl">Driver trip</h1>
        {signedIn && <button type="button" onClick={handleSignOut} className="min-h-[44px] px-2 text-sm underline">Sign out</button>}
      </header>

      {error && <p role="alert" className="rounded bg-red-50 p-3 text-sm text-red-700">{error}</p>}

      {authState === "checking" && <p className="text-sm text-gray-500">Checking sign-in…</p>}

      {authState === "signedOut" && !confirmation && (
        <form onSubmit={handleSendCode} className="flex w-full flex-col gap-4 rounded-lg border bg-white p-4 shadow-sm md:p-6">
          <label className="flex flex-col gap-1 text-sm">
            <span>Registered phone number</span>
            <input value={phone} onChange={(event) => setPhone(event.target.value)} required placeholder="e.g. +91 98765 43210" className={FIELD_CLASS} />
          </label>
          <button type="submit" disabled={loading} className={PRIMARY_BUTTON_CLASS}>
            {loading ? "Sending code…" : "Send code"}
          </button>
        </form>
      )}

      {authState === "signedOut" && confirmation && (
        <form onSubmit={handleVerifyCode} className="flex w-full flex-col gap-4 rounded-lg border bg-white p-4 shadow-sm md:p-6">
          <label className="flex flex-col gap-1 text-sm">
            <span>Enter the 6-digit code</span>
            <input value={code} onChange={(event) => setCode(event.target.value)} required inputMode="numeric" maxLength={6} className={FIELD_CLASS} />
          </label>
          <button type="submit" disabled={loading} className={PRIMARY_BUTTON_CLASS}>
            {loading ? "Verifying…" : "Verify"}
          </button>
        </form>
      )}

      {signedIn && loading && <p className="text-sm text-gray-500">Loading your trip…</p>}

      {signedIn && !loading && trip && !trip.job && (
        <section className="rounded-lg border bg-white p-4 text-sm shadow-sm md:p-6">
          <p className="font-medium">{trip.driver.name}</p>
          <p className="text-gray-500">No active trip for {trip.driver.vehicleNumber || "your vehicle"}.</p>
        </section>
      )}

      {signedIn && !loading && trip?.job && (
        <section className="flex flex-col gap-4 rounded-lg border bg-white p-4 text-sm shadow-sm md:p-6">
          <div className="flex flex-col gap-1">
            <p className="text-base font-semibold">{trip.driver.name} · {trip.driver.vehicleNumber}</p>
            <p className="text-gray-600">Trip {trip.job.tripId || trip.job.tripDocumentId}{trip.trip?.customerCompanyName ? ` for ${trip.trip.customerCompanyName}` : ""}</p>
          </div>
          <dl className="grid gap-3 sm:grid-cols-2">
            <div>
              <dt className="text-gray-500">Status</dt>
              <dd className="font-medium">{trip.job.status} · {trip.job.phase || "—"}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Deadline</dt>
              <dd className="font-medium">{trip.job.deliveryDeadline ? new Date(trip.job.deliveryDeadline).toLocaleString() : "—"}</dd>
            </div>
            <div>
              <dt className="text-gray-500">From</dt>
              <dd className="font-medium">{trip.job.loadingLocation || "—"}</dd>
            </div>
            <div>
              <dt className="text-gray-500">To</dt>
              <dd className="font-medium">{trip.job.unloadingLocation || "—"}</dd>
            </div>
          </dl>
          {trip.live && <p className="text-gray-500">Last seen {new Date(trip.live.fetchedAt).toLocaleTimeString()} · {trip.live.status} · {trip.live.speed} km/h</p>}
          <button type="button" className="inline-flex min-h-[44px] items-center gap-2 self-start rounded-md bg-blue-600 px-4 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-700" onClick={() => setRouteOpen(true)}><span>Track Route</span></button>
        </section>
      )}

      {signedIn && routeOpen && trip?.job && (
        <JobRouteMap job={trip.job} trip={trip.trip} liveLocation={liveLocation} isAdmin={false} canEditRoute={false} onStopReasonSaved={() => {}} onRouteSaved={() => {}} onClose={() => setRouteOpen(false)} />
      )}

      {signedIn && trip?.job && (
        <DriverExpenseForm
          key={trip.job.id}
          jobId={trip.job.id}
          initialStopReasons={trip.trip?.stopReasons ?? {}}
          initialExpenses={trip.trip?.driverOtherExpenses ?? []}
          initialRemarks={trip.trip?.tripExpenseRemarks ?? ""}
          initialDieselFills={trip.trip?.dieselFills ?? []}
          onSaved={loadCurrentJob}
        />
      )}

      <div id={RECAPTCHA_CONTAINER_ID} />
    </main>
  );
}
