import { describe, expect, it } from "vitest";
import jobLogic from "./job-logic.js";

const { distanceKm, nextTripPhase, normalizeVehicleNumber } = jobLogic;
const loading = { lat: 19.076, lng: 72.8777 };
const unloading = { lat: 18.5204, lng: 73.8567 };

describe("trip job progression", () => {
  it("normalizes vehicle numbers for FleetX matching", () => {
    expect(normalizeVehicleNumber("MH-02-AB-1234")).toBe("MH02AB1234");
  });

  it("measures zero distance for the same point", () => {
    expect(distanceKm(loading, loading)).toBeCloseTo(0);
  });

  it("advances only through the loading and unloading geofences", () => {
    expect(nextTripPhase("to_loading", loading, loading, unloading, 1, 1)).toBe("loading");
    expect(nextTripPhase("loading", { lat: 19.5, lng: 72.9 }, loading, unloading, 1, 1)).toBe("in_transit");
    expect(nextTripPhase("in_transit", unloading, loading, unloading, 1, 1)).toBe("unloading");
    expect(nextTripPhase("unloading", unloading, loading, unloading, 1, 1)).toBe("completed");
  });

  it("keeps a queued trip from advancing outside the loading radius", () => {
    expect(nextTripPhase("to_loading", { lat: 19.5, lng: 72.9 }, loading, unloading, 1, 1)).toBe("to_loading");
  });

  it("returns an unloading vehicle to transit when it leaves the unloading radius", () => {
    expect(nextTripPhase("unloading", { lat: 19.5, lng: 72.9 }, loading, unloading, 1, 1)).toBe("in_transit");
  });
});

describe("job status lifecycle", () => {
  const { nextJobStatus } = jobLogic;

  it("marks a job idle without live location and activates it when location returns", () => {
    expect(nextJobStatus("queued", 2000, 1000, false)).toBe("idle");
    expect(nextJobStatus("idle", 2000, 1000, true)).toBe("ongoing");
  });

  it("marks a job delayed after its delivery deadline when location is available", () => {
    expect(nextJobStatus("queued", 1000, 1001, true)).toBe("delayed");
    expect(nextJobStatus("ongoing", 1000, 1001, true)).toBe("delayed");
  });

  it("does not change completed jobs", () => {
    expect(nextJobStatus("completed", 1000, 2000, false)).toBe("completed");
  });
});
