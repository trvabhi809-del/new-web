import { describe, expect, it } from "vitest";
import tripDistance from "./trip-distance.js";

const { calculateTripDistance, calculateTripDistanceInWindow, distanceBetweenReadings } = tripDistance;
const point = (latitude, longitude, capturedAt, odometerKm = null) => ({ latitude, longitude, capturedAt, odometerKm });

describe("trip distance tracking", () => {
  it("uses valid GPS intervals and ignores duplicate timestamps", () => {
    const result = calculateTripDistance([
      point(19, 72, 0),
      point(19.01, 72, 5 * 60_000),
      point(19.02, 72, 5 * 60_000),
      point(19.02, 72, 10 * 60_000),
    ]);

    expect(result.totalKm).toBeCloseTo(2.224, 2);
    expect(result.points).toHaveLength(3);
  });

  it("rejects implausible GPS jumps and long unobserved gaps", () => {
    const origin = point(19, 72, 0);
    expect(distanceBetweenReadings(origin, point(20, 72, 5 * 60_000))).toBe(0);
    expect(distanceBetweenReadings(origin, point(19.01, 72, 31 * 60_000))).toBe(0);
  });

  it("uses a plausible odometer delta rather than counting GPS and odometer together", () => {
    const previous = point(19, 72, 0, 1000);
    const current = point(19.01, 72, 5 * 60_000, 1002);
    expect(distanceBetweenReadings(previous, current)).toBe(2);
  });

  it("uses a plausible odometer delta when GPS has jumped or has a long gap", () => {
    const previous = point(19, 72, 0, 1000);
    expect(distanceBetweenReadings(previous, point(20, 72, 5 * 60_000, 1005))).toBe(5);
    expect(distanceBetweenReadings(previous, point(19.01, 72, 60 * 60_000, 1040))).toBe(40);
  });

  it("falls back to GPS distance when the odometer resets", () => {
    const previous = point(19, 72, 0, 1000);
    const current = point(19.01, 72, 5 * 60_000, 2);
    expect(distanceBetweenReadings(previous, current)).toBeCloseTo(1.112, 2);
  });

  it("measures a stage window from its last preceding point through its end", () => {
    const points = [
      point(19, 72, 0),
      point(19.01, 72, 5 * 60_000),
      point(19.02, 72, 10 * 60_000),
      point(19.03, 72, 15 * 60_000),
    ];

    expect(calculateTripDistanceInWindow(points, 10 * 60_000, 15 * 60_000)).toBeCloseTo(1.112, 2);
  });
});
