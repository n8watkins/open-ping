import { describe, expect, it } from "vitest";
import { MONITORING_DELAYED_AFTER_MS, monitoringDelayed } from "./scheduler-health";

const NOW = Date.UTC(2026, 11, 24, 12);
const LATE = NOW - MONITORING_DELAYED_AFTER_MS - 1;

describe("monitoringDelayed", () => {
  it("is late once three 12-minute runs and a little have been missed", () => {
    expect(monitoringDelayed(NOW - 36 * 60_000, 0, NOW)).toBe(false);
    expect(monitoringDelayed(LATE, 0, NOW)).toBe(true);
  });
  it("gives a new install time for its first run, and notices when it never comes", () => {
    expect(monitoringDelayed(null, NOW - 60_000, NOW)).toBe(false);
    expect(monitoringDelayed(null, LATE, NOW)).toBe(true);
  });
  it("has nothing to be late for without monitors", () => {
    expect(monitoringDelayed(LATE, null, NOW)).toBe(false);
  });
});
