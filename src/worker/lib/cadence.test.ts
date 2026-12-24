import { describe, expect, it } from "vitest";

import { checkIntervalSeconds, DUE_SLACK_MS, shownIntervals, type IntervalCandidate } from "./cadence";

const m = (id: string, intervalSeconds: number, extra: Partial<IntervalCandidate> = {}): IntervalCandidate => ({
  id,
  type: "http",
  intervalSeconds,
  ...extra,
});
const plain = (map: ReturnType<typeof shownIntervals>) =>
  Object.fromEntries([...map].map(([id, e]) => [id, `${e.seconds} ${e.reason}`]));

describe("how often a monitor is checked", () => {
  it("is every 12 minutes for a polled one, whatever is stored", () => {
    expect(checkIntervalSeconds({ type: "http", intervalSeconds: 60 })).toBe(720);
    expect(checkIntervalSeconds({ type: "dns", intervalSeconds: 3600 })).toBe(720);
  });

  it("never changes a heartbeat's interval", () => {
    expect(checkIntervalSeconds({ type: "heartbeat", intervalSeconds: 60 })).toBe(60);
  });

  it("lets a check run up to 6 minutes early, half the gap between runs", () => {
    expect(DUE_SLACK_MS).toBe(6 * 60_000);
  });
});

describe("the interval people are shown, and why", () => {
  it("says when the cron checks at another speed than is stored", () => {
    expect(plain(shownIntervals([m("set", 720), m("fast", 60), m("hourly", 3600), m("hb", 60, { type: "heartbeat" })]))).toEqual({
      set: "720 set",
      fast: "720 install_schedule",
      hourly: "720 install_schedule",
      hb: "60 set",
    });
  });

  it("says when more monitors are on than one run can check", () => {
    const list = [m("a", 720), m("b", 720), m("c", 720), m("off", 720, { paused: true }), m("hb", 3600, { type: "heartbeat" })];
    expect(plain(shownIntervals(list, 3))).toEqual({ a: "720 set", b: "720 set", c: "720 set", off: "720 set", hb: "3600 set" });
    expect(plain(shownIntervals(list, 2))).toEqual({
      a: "1440 run_capacity",
      b: "1440 run_capacity",
      c: "1440 run_capacity",
      off: "720 set",
      hb: "3600 set",
    });
  });
});
