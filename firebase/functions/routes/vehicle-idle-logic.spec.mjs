import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  DEFAULT_MAX_GPS_ACCURACY_METERS,
  DEFAULT_MOVING_SPEED_KMPH,
  DEFAULT_STATIONARY_DISTANCE_METERS,
  ESCALATION_THRESHOLD_MS,
  IDLE_ALERT_THRESHOLD_MS,
  getAlertLevel,
  hasConfirmedMovement,
  idleAlertId,
  isGpsAvailable,
  isValidFix,
} = require("./vehicle-idle-logic.js");

const config = {
  movingSpeedKmph: DEFAULT_MOVING_SPEED_KMPH,
  stationaryDistanceMeters: DEFAULT_STATIONARY_DISTANCE_METERS,
};

describe("vehicle idle monitoring logic", () => {
  it("uses the 60-minute alert and 120-minute escalation thresholds", () => {
    expect(IDLE_ALERT_THRESHOLD_MS).toBe(60 * 60 * 1000);
    expect(ESCALATION_THRESHOLD_MS).toBe(120 * 60 * 1000);
    expect(getAlertLevel(30 * 60 * 1000)).toBeNull();
    expect(getAlertLevel(IDLE_ALERT_THRESHOLD_MS)).toBe(1);
    expect(getAlertLevel(ESCALATION_THRESHOLD_MS)).toBe(2);
  });

  it("rejects invalid coordinates and inaccurate GPS fixes", () => {
    expect(isValidFix({ latitude: 91, longitude: 80 }, DEFAULT_MAX_GPS_ACCURACY_METERS)).toBe(false);
    expect(isValidFix({ latitude: 17, longitude: 80, accuracyMeters: 150 }, DEFAULT_MAX_GPS_ACCURACY_METERS)).toBe(false);
    expect(isValidFix({ latitude: 17, longitude: 80, accuracyMeters: 30 }, DEFAULT_MAX_GPS_ACCURACY_METERS)).toBe(true);
  });

  it("distinguishes offline or stale GPS from stationary valid fixes", () => {
    const now = 1_800_000_000_000;
    expect(isGpsAvailable({ latitude: 17, longitude: 80, status: "offline" }, now, DEFAULT_MAX_GPS_ACCURACY_METERS)).toBe(false);
    expect(isGpsAvailable({ latitude: 17, longitude: 80, status: "running", gpsTimestampMillis: now - 16 * 60 * 1000 }, now, DEFAULT_MAX_GPS_ACCURACY_METERS)).toBe(false);
    expect(isGpsAvailable({ latitude: 17, longitude: 80, status: "parked", gpsTimestampMillis: now }, now, DEFAULT_MAX_GPS_ACCURACY_METERS)).toBe(true);
  });

  it("requires sufficient displacement after accounting for GPS accuracy", () => {
    const anchor = { latitude: 17, longitude: 80, accuracyMeters: 50 };
    expect(hasConfirmedMovement({ latitude: 17.0005, longitude: 80, accuracyMeters: 50, speed: 0 }, anchor, config)).toBe(false);
    expect(hasConfirmedMovement({ latitude: 17.003, longitude: 80, accuracyMeters: 20, speed: 0 }, anchor, config)).toBe(true);
    expect(hasConfirmedMovement({ latitude: 17, longitude: 80, speed: 4 }, anchor, config)).toBe(true);
  });

  it("creates distinct alert IDs for separate idle events", () => {
    expect(idleAlertId("trip-1", 100)).not.toBe(idleAlertId("trip-1", 200));
  });
});
