import { describe, expect, it } from "vitest";
import {
  findEffectiveTollRate,
  matchTollPlazasToRoute,
  normalizeTollPlaza,
  normalizeTollRateHistory,
  normalizeTollRates,
  normalizeTollVehicleClass,
} from "./tolls";

const plaza = (id: string, latitude: number, longitude: number, active = true) => ({
  id,
  name: `Plaza ${id}`,
  code: "",
  state: "Andhra Pradesh",
  highway: "NH-16",
  latitude,
  longitude,
  active,
  confidence: "complete",
  source: "NHAI",
  effectiveFrom: "2026-04-01",
  currentRates: {},
});

describe("toll data normalization", () => {
  it("normalizes flat and canonical nested source rates", () => {
    expect(normalizeTollRates({ car_single: "75", lcv_single: "", axle_4_6_single: "390" })).toEqual({
      car: { single: 75 },
      fourToSixAxle: { single: 390 },
    });
    expect(normalizeTollRates({ fourToSixAxle: { single: 450, return: 670 } })).toEqual({
      fourToSixAxle: { single: 450, return: 670 },
    });
    expect(normalizeTollVehicleClass("axle_4_6")).toBe("fourToSixAxle");
    expect(normalizeTollVehicleClass(undefined)).toBeUndefined();
  });

  it("normalizes a canonical toll master plaza record", () => {
    const normalized = normalizeTollPlaza({
      id: "TOLL_01088",
      name: "Shahpur Kalyanpur",
      status: "active",
      location: { latitude: 30.412142, longitude: 77.711422, highway: "7" },
      rates: { fourToSixAxle: { single: 450 } },
      ratePeriod: { effectiveFrom: "2026-06-21T18:30:00.000Z" },
      dataQuality: { source: "nhai", confidence: "complete" },
    });
    expect(normalized?.id).toBe("TOLL_01088");
    expect(normalized?.latitude).toBe(30.412142);
    expect(normalized?.currentRates.fourToSixAxle?.single).toBe(450);
    expect(normalized?.effectiveFrom).toBe("2026-06-22");
  });

  it("rejects invalid plaza coordinates and accepts numeric strings", () => {
    expect(normalizeTollPlaza({ tollplaza_id: 1, tollplaza_name: "Kaza", latitude: "16.38", longitude: "80.53" })?.latitude).toBe(16.38);
    expect(normalizeTollPlaza({ tollplaza_id: 1, tollplaza_name: "Bad", latitude: "invalid", longitude: "80.53" })).toBeNull();
  });

  it("selects the effective rate for the trip date", () => {
    const oldRate = normalizeTollRateHistory({ effectiveFrom: "2025-04-01", effectiveTo: "2026-03-31", rates: { axle_4_6: { single: 580 } } });
    const newRate = normalizeTollRateHistory({ effectiveFrom: "2026-04-01", rates: { fourToSixAxle: { single: 630 } } });
    expect(findEffectiveTollRate([oldRate!, newRate!], "fourToSixAxle", "2025-08-15")).toBe(580);
    expect(findEffectiveTollRate([oldRate!, newRate!], "fourToSixAxle", "2026-08-15")).toBe(630);
    expect(findEffectiveTollRate([newRate!], "car", "2026-08-15")).toBeUndefined();
  });
});

describe("route toll matching", () => {
  it("returns only active plazas near the route in travel order", () => {
    const route = [{ lat: 16.38, lng: 80.5 }, { lat: 16.38, lng: 80.55 }];
    const matches = matchTollPlazasToRoute([
      plaza("later", 16.38, 80.54),
      plaza("far", 16.39, 80.525),
      plaza("earlier", 16.38, 80.51),
      plaza("inactive", 16.38, 80.52, false),
    ], route, 350);
    expect(matches.map(({ plaza: matched }) => matched.id)).toEqual(["earlier", "later"]);
  });

  it("does not match a route with fewer than two points", () => {
    expect(matchTollPlazasToRoute([plaza("one", 16.38, 80.5)], [{ lat: 16.38, lng: 80.5 }])).toEqual([]);
  });
});
