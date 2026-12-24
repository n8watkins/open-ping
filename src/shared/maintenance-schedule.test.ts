import { describe, expect, it } from "vitest";
import {
  currentOccurrenceStart,
  isTimeZone,
  isWindowActiveAt,
  maintenanceStatus,
  nextRecurringOccurrence,
  type Recurrence,
} from "./maintenance-schedule";

const at = (iso: string) => Date.parse(iso);
const weekly = (r: Partial<Recurrence>, range = { startsAt: at("2026-01-01T00:00Z"), endsAt: at("2028-01-01T00:00Z") }) => ({
  ...range,
  recurrence: { type: "weekly" as const, weekday: 0, start: "03:00", durationMinutes: 60, ...r },
});

describe("weekly windows with a time zone", () => {
  // New York: UTC-5 until 2027-03-14 02:00, then UTC-4 until 2027-11-07 02:00.
  const w = weekly({ timezone: "America/New_York" });

  it("keep their local time when the clocks change", () => {
    expect(isWindowActiveAt(w, at("2027-03-07T08:30Z"))).toBe(true); // 03:30 EST
    expect(isWindowActiveAt(w, at("2027-03-14T07:30Z"))).toBe(true); // 03:30 EDT
    expect(isWindowActiveAt(w, at("2027-03-14T08:30Z"))).toBe(false); // 04:30 EDT
    expect(nextRecurringOccurrence(w, at("2027-03-07T09:00Z"))).toEqual({
      startsAt: at("2027-03-14T07:00Z"),
      endsAt: at("2027-03-14T08:00Z"),
    });
    expect(nextRecurringOccurrence(w, at("2027-11-01T00:00Z"))?.startsAt).toBe(at("2027-11-07T08:00Z"));
  });

  it("stay in UTC without one, as every window made before the setting did", () => {
    const utc = weekly({});
    expect(isWindowActiveAt(utc, at("2027-03-07T03:30Z"))).toBe(true);
    expect(isWindowActiveAt(utc, at("2027-03-14T03:30Z"))).toBe(true);
    expect(isWindowActiveAt(utc, at("2027-03-14T07:30Z"))).toBe(false);
  });

  it("still run when the change skips their start, and once when it repeats it", () => {
    const skipped = weekly({ timezone: "America/New_York", start: "02:30" });
    // 02:30 doesn't exist on 2027-03-14: 03:30 EDT, as far past the change.
    expect(currentOccurrenceStart(skipped.recurrence, at("2027-03-14T07:45Z"))).toBe(at("2027-03-14T07:30Z"));
    const twice = weekly({ timezone: "America/New_York", start: "01:30", durationMinutes: 30 });
    expect(isWindowActiveAt(twice, at("2027-11-07T05:45Z"))).toBe(true); // the first 01:45
    expect(isWindowActiveAt(twice, at("2027-11-07T06:45Z"))).toBe(false); // the second
  });

  it("use the zone's own weekday, across midnight and east of UTC", () => {
    const tokyo = weekly({ timezone: "Asia/Tokyo", weekday: 1, start: "00:30" }); // Monday 00:30 = Sunday 15:30 UTC
    expect(isWindowActiveAt(tokyo, at("2027-01-03T15:45Z"))).toBe(true);
    expect(isWindowActiveAt(tokyo, at("2027-01-04T00:45Z"))).toBe(false);
    const lordHowe = weekly({ timezone: "Australia/Lord_Howe" }); // a half-hour change
    expect(isWindowActiveAt(lordHowe, at("2027-04-03T16:15Z"))).toBe(false);
    expect(isWindowActiveAt(lordHowe, at("2027-04-03T16:45Z"))).toBe(true); // 03:15 at +10:30
  });

  it("stay within the window's own range", () => {
    const bounded = weekly({ timezone: "America/New_York" }, { startsAt: at("2027-03-08T00:00Z"), endsAt: at("2027-03-15T00:00Z") });
    expect(maintenanceStatus(bounded, at("2027-03-07T08:30Z"))).toBe("upcoming");
    expect(maintenanceStatus(bounded, at("2027-03-14T07:30Z"))).toBe("active");
    expect(maintenanceStatus(bounded, at("2027-03-14T09:00Z"))).toBe("ended");
  });

  it("know a real zone from a made-up one", () => {
    expect(isTimeZone("Europe/Berlin")).toBe(true);
    expect(isTimeZone("Mars/Olympus")).toBe(false);
    expect(isTimeZone("")).toBe(false);
    expect(isWindowActiveAt(weekly({ timezone: "Mars/Olympus" }), at("2027-03-07T03:30Z"))).toBe(false);
  });
});
