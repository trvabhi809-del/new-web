export const tollVehicleClasses = [
  "car",
  "lcv",
  "bus",
  "multiAxle",
  "fourToSixAxle",
  "sevenPlusAxle",
  "hcm",
] as const;

const legacyVehicleClasses: Record<string, TollVehicleClass> = {
  multiaxle: "multiAxle",
  axle_4_6: "fourToSixAxle",
  axle_7_plus: "sevenPlusAxle",
};

export function normalizeTollVehicleClass(value: unknown): TollVehicleClass | undefined {
  if (typeof value !== "string") return undefined;
  if ((tollVehicleClasses as readonly string[]).includes(value)) return value as TollVehicleClass;
  return legacyVehicleClasses[value.toLowerCase()];
}

export type TollVehicleClass = typeof tollVehicleClasses[number];
export type TollJourneyRates = Partial<Record<TollVehicleClass, {
  single?: number;
  return?: number;
  monthly?: number;
  commercial?: number;
}>>;

export type TollPlaza = {
  id: string;
  name: string;
  code: string;
  state: string;
  highway: string;
  latitude: number;
  longitude: number;
  active: boolean;
  confidence: string;
  source: string;
  effectiveFrom: string;
  currentRates: TollJourneyRates;
};

export type TollRateHistory = {
  effectiveFrom: string;
  effectiveTo?: string;
  rates: TollJourneyRates;
  source: string;
  confidence: string;
};

export type MatchedTollPlaza = {
  plaza: TollPlaza;
  routeOrder: number;
  distanceMeters: number;
};

export type TollEstimateRecord = {
  travelDate: string;
  vehicleClass: TollVehicleClass;
  total: number;
  confirmedAmount?: number;
  source: string;
  plazas: Array<{
    plazaId: string;
    name: string;
    amount?: number | null;
    effectiveFrom?: string;
    source?: string;
    confidence?: string;
  }>;
};

const legacyRateKeys: Record<TollVehicleClass, string[]> = {
  car: [],
  lcv: [],
  bus: [],
  multiAxle: ["multiaxle"],
  fourToSixAxle: ["axle_4_6"],
  sevenPlusAxle: ["axle_7_plus"],
  hcm: [],
};

function text(value: unknown) {
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

function finiteNumber(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (String(value).trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function tollRateDate(value: unknown) {
  const date = text(value);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(date)) return date.slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(date));
}

export function normalizeTollRates(record: Record<string, unknown>): TollJourneyRates {
  const rates: TollJourneyRates = {};
  for (const vehicleClass of tollVehicleClasses) {
    const nested = [vehicleClass, ...legacyRateKeys[vehicleClass]].map((key) => record[key])
      .find((value) => value && typeof value === "object") as Record<string, unknown> | undefined;
    const rate = (journey: "single" | "return" | "monthly" | "commercial") => finiteNumber(
      nested?.[journey]
      ?? record[`${vehicleClass}_${journey}`]
      ?? legacyRateKeys[vehicleClass].map((key) => record[`${key}_${journey}`]).find((value) => value !== undefined),
    );
    const values = {
      single: rate("single"),
      return: rate("return"),
      monthly: rate("monthly"),
      commercial: rate("commercial"),
    };
    const available = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null)) as NonNullable<TollJourneyRates[typeof vehicleClass]>;
    if (Object.keys(available).length) rates[vehicleClass] = available;
  }
  return rates;
}

export function normalizeTollPlaza(record: Record<string, unknown>, documentId = ""): TollPlaza | null {
  const id = text(record.id ?? record.tollId ?? record.tollplaza_id ?? documentId);
  const name = text(record.name ?? record.tollplaza_name);
  const location = record.location && typeof record.location === "object" ? record.location as Record<string, unknown> : {};
  const coordinates = record.coordinates && typeof record.coordinates === "object" ? record.coordinates as Record<string, unknown> : {};
  const data = record.data && typeof record.data === "object" ? record.data as Record<string, unknown> : {};
  const dataQuality = record.dataQuality && typeof record.dataQuality === "object" ? record.dataQuality as Record<string, unknown> : {};
  const road = record.road && typeof record.road === "object" ? record.road as Record<string, unknown> : {};
  const ratePeriod = record.ratePeriod && typeof record.ratePeriod === "object" ? record.ratePeriod as Record<string, unknown> : {};
  const latitude = finiteNumber(record.latitude ?? location.latitude ?? coordinates.latitude);
  const longitude = finiteNumber(record.longitude ?? location.longitude ?? coordinates.longitude);
  if (!id || !name || latitude === null || longitude === null || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  return {
    id,
    name,
    code: text(record.code ?? record.tollplaza_code),
    state: text(record.state ?? record.state_name ?? location.state),
    highway: text(record.highway ?? record.nh_no ?? location.highway),
    latitude,
    longitude,
    active: record.active !== false && text(record.active).toLowerCase() !== "false" && text(record.status).toLowerCase() !== "inactive",
    confidence: text(record.confidence ?? record.data_confidence ?? dataQuality.confidence ?? data.confidence) || "unknown",
    source: text(record.source ?? record.dataSource ?? record.data_source ?? dataQuality.source ?? data.source) || "unknown",
    effectiveFrom: tollRateDate(record.effectiveFrom ?? record.rate_effective_date ?? ratePeriod.effectiveFrom),
    currentRates: normalizeTollRates(record.currentRates && typeof record.currentRates === "object" ? record.currentRates as Record<string, unknown> : record.rates && typeof record.rates === "object" ? record.rates as Record<string, unknown> : record),
  };
}

export function normalizeTollRateHistory(record: Record<string, unknown>): TollRateHistory | null {
  const effectiveFrom = tollRateDate(record.effectiveFrom ?? record.rate_effective_date);
  const rawRates = record.rates && typeof record.rates === "object" ? record.rates as Record<string, unknown> : record;
  const rates = normalizeTollRates(rawRates);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom) || Object.keys(rates).length === 0) return null;
  return {
    effectiveFrom,
    effectiveTo: text(record.effectiveTo ?? record.effectiveToDate) || undefined,
    rates,
    source: text(record.source ?? record.dataSource ?? record.data_source) || "unknown",
    confidence: text(record.confidence ?? record.dataConfidence ?? record.data_confidence) || "unknown",
  };
}

function projectedPoint(point: { lat: number; lng: number }, referenceLatitude: number) {
  const latitudeScale = 111_320;
  const longitudeScale = latitudeScale * Math.cos(referenceLatitude * Math.PI / 180);
  return { x: point.lng * longitudeScale, y: point.lat * latitudeScale };
}

function pointToSegmentMeters(point: { lat: number; lng: number }, start: { lat: number; lng: number }, end: { lat: number; lng: number }) {
  const referenceLatitude = (point.lat + start.lat + end.lat) / 3;
  const projectedPointValue = projectedPoint(point, referenceLatitude);
  const projectedStart = projectedPoint(start, referenceLatitude);
  const projectedEnd = projectedPoint(end, referenceLatitude);
  const dx = projectedEnd.x - projectedStart.x;
  const dy = projectedEnd.y - projectedStart.y;
  const lengthSquared = dx * dx + dy * dy;
  const fraction = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((projectedPointValue.x - projectedStart.x) * dx + (projectedPointValue.y - projectedStart.y) * dy) / lengthSquared));
  const closestX = projectedStart.x + fraction * dx;
  const closestY = projectedStart.y + fraction * dy;
  return { distanceMeters: Math.hypot(projectedPointValue.x - closestX, projectedPointValue.y - closestY), fraction };
}

export function matchTollPlazasToRoute(plazas: TollPlaza[], route: { lat: number; lng: number }[], toleranceMeters = 350): MatchedTollPlaza[] {
  if (route.length < 2) return [];
  const matches = plazas.flatMap((plaza) => {
    if (!plaza.active) return [];
    let closest = { distanceMeters: Number.POSITIVE_INFINITY, routeOrder: 0 };
    for (let index = 0; index < route.length - 1; index += 1) {
      const segment = pointToSegmentMeters({ lat: plaza.latitude, lng: plaza.longitude }, route[index], route[index + 1]);
      if (segment.distanceMeters < closest.distanceMeters) {
        closest = { distanceMeters: segment.distanceMeters, routeOrder: index + segment.fraction };
      }
    }
    return closest.distanceMeters <= toleranceMeters ? [{ plaza, ...closest }] : [];
  });
  matches.sort((first, second) => first.routeOrder - second.routeOrder || first.plaza.id.localeCompare(second.plaza.id));
  return matches.filter((match, index) => matches.findIndex((candidate) => candidate.plaza.id === match.plaza.id) === index);
}

export function findEffectiveTollRateRecord(history: TollRateHistory[], vehicleClass: TollVehicleClass, travelDate: string) {
  return history
    .filter((item) => item.effectiveFrom <= travelDate && (!item.effectiveTo || item.effectiveTo >= travelDate))
    .sort((first, second) => second.effectiveFrom.localeCompare(first.effectiveFrom))
    .find((item) => item.rates[vehicleClass]?.single !== undefined);
}

export function findEffectiveTollRate(history: TollRateHistory[], vehicleClass: TollVehicleClass, travelDate: string) {
  return findEffectiveTollRateRecord(history, vehicleClass, travelDate)?.rates[vehicleClass]?.single;
}

export function getTollVehicleClassLabel(vehicleClass: TollVehicleClass) {
  return ({
    car: "Car",
    lcv: "LCV",
    bus: "Bus",
    multiAxle: "Multi-axle",
    fourToSixAxle: "4–6 axle",
    sevenPlusAxle: "7+ axle",
    hcm: "HCM / EME",
  })[vehicleClass];
}
