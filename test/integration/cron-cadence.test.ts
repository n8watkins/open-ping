import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import "../../src/worker/index";
import { createMonitor } from "../../src/worker/db/monitors";
import { runScheduled } from "../../src/worker/scheduler";
import { loadRangeHistory } from "../../src/worker/history/range";
import { buildOverview } from "../../src/worker/routes/overview";
import { createMonitorSchema } from "../../src/shared/schemas";
import { CHECK_LOG_LENGTH_SQL } from "../../src/worker/history/check-log";
import { rowsD1, type Rows } from "./d1-rows";

/**
 * The 12-minute cron, through the real scheduler and D1 on a fake clock: every
 * polled monitor checked on each run whatever interval is stored, what a day of
 * that costs in D1 rows, and history views that stay cheap on a database with a
 * sample every minute.
 */

const MINUTE = 60_000;
/** A 12-minute mark of the clock. */
const T0 = Date.UTC(2026, 9, 26, 6, 0, 0);

/** `intervalSeconds`: stored as it is, as a database from an older or changed install may hold. */
async function addMonitor(name: string, intervalSeconds = 720) {
  const input = createMonitorSchema.parse({
    type: "http",
    name,
    config: { url: `https://${name.toLowerCase().replace(/\W+/g, "-")}.example.com/` },
    confirmFailures: "off",
  });
  const monitor = await createMonitor(env, input);
  await env.DB.prepare("UPDATE monitors SET interval_seconds = ? WHERE id = ?").bind(intervalSeconds, monitor.id).run();
  return monitor;
}

/** The cron runs from `from` on, one every 12 minutes, and the D1 rows they read and wrote. */
async function cronRuns(from: number, runs: number): Promise<Rows> {
  const rows = { read: 0, written: 0 };
  const db = rowsD1(env.DB, rows);
  for (let k = 0; k < runs; k++) {
    const at = from + k * 12 * MINUTE;
    vi.setSystemTime(at);
    await runScheduled({ cron: "*/12 * * * *", scheduledTime: at, noRetry() {} }, { ...env, DB: db }, { confirmDelayMs: 0 });
  }
  return rows;
}

/** What the Overview (and so the Monitors list) reports for each monitor: "stored effective reason". */
async function reported(): Promise<Record<string, string>> {
  const { monitors } = await buildOverview(env, Date.now());
  return Object.fromEntries(
    monitors.map((m) => [m.name, `${m.intervalSeconds} ${m.effectiveIntervalSeconds} ${m.intervalReason}`]),
  );
}

/** The checks recorded for a monitor: its sample rows and the passing checks its hour summaries logged. */
async function samplesOf(id: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM samples WHERE monitor_id = ?1)
          + (SELECT COALESCE(SUM(${CHECK_LOG_LENGTH_SQL}), 0) FROM summaries WHERE monitor_id = ?1 AND period = 'hour') AS n`,
  )
    .bind(id)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // Monitors are created a minute before the first tick, so they are due on it.
  vi.setSystemTime(T0 - MINUTE);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM monitors"),
    env.DB.prepare("DELETE FROM samples"),
    env.DB.prepare("DELETE FROM summaries"),
    env.DB.prepare("DELETE FROM scheduler_runs"),
    env.DB.prepare("DELETE FROM locks"),
  ]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("what the cron costs in D1 rows (docs/FREE_TIER.md)", { timeout: 60_000 }, () => {
  it("measures 20 monitors over two hours of runs", async () => {
    for (let i = 0; i < 20; i++) await addMonitor(`Cost ${i}`);
    await cronRuns(T0, 1); // the first checks (warm-up)
    const rows = await cronRuns(T0 + 12 * MINUTE, 10);
    // Bounds that catch a regression: about 119 written and 725 read a run
    // when a passing check's sample moved into its hour summary.
    expect(rows.written / 10).toBeLessThan(130);
    expect(rows.read / 10).toBeLessThan(900);
  });
});

describe("the all-monitors views with a sample a minute", { timeout: 60_000 }, () => {
  it("read a bounded number of rows, not every sample of the last 24 hours", async () => {
    // A fixed clock, mid-hour, so the hour rows in range don't move with the wall clock.
    const now = T0 + 20 * MINUTE;
    vi.setSystemTime(now);
    for (let i = 0; i < 20; i++) await addMonitor(`Busy ${i}`, 60);
    // A day of 1-minute samples and hourly summaries for each, as 1-minute checks leave.
    await env.DB.batch([
      env.DB.prepare(
        `WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM n WHERE k < 1440)
         INSERT INTO samples (id, monitor_id, at, ok, state, duration_ms)
         SELECT m.id || ':' || k, m.id, ?1 - k * 60000, 1, 'up', 100 + k % 50 FROM monitors m, n`,
      ).bind(now),
      env.DB.prepare(
        `WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM n WHERE k < 24)
         INSERT INTO summaries (id, monitor_id, period, bucket_start, checks, ok_checks, sum_latency_ms,
                                min_latency_ms, max_latency_ms, monitored_seconds)
         SELECT m.id || ':hour:' || ((?1 / 3600000 - k) * 3600000), m.id, 'hour', (?1 / 3600000 - k) * 3600000,
                60, 60, 7200, 100, 149, 3600
           FROM monitors m, n`,
      ).bind(now),
    ]);
    const rows = { read: 0, written: 0 };
    const measured = { ...env, DB: rowsD1(env.DB, rows) };
    const history = await loadRangeHistory(measured, "24h", now);
    const historyRead = rows.read;
    await buildOverview(measured, now);
    const overviewRead = rows.read - historyRead;
    // Every sample would be 20 x 1,440 = 28,800 rows per view (measured before:
    // about 57,600 for the 24h history and 86,000 for the overview).
    expect(historyRead).toBeLessThan(2_000);
    expect(overviewRead).toBeLessThan(4_000);
    expect(history.overall.latency).toBeTruthy();
  });
});

describe("the 12-minute cron", { timeout: 60_000 }, () => {
  it("checks every polled monitor on each 12-minute run, whatever interval is stored", async () => {
    const fast = await addMonitor("Stored at a minute", 60);
    const slow = await addMonitor("Hourly", 3600);
    await cronRuns(T0, 3);
    expect(await samplesOf(fast.id)).toBe(3);
    expect(await samplesOf(slow.id)).toBe(3);
    const next = await env.DB.prepare("SELECT next_check_at FROM monitor_state WHERE monitor_id = ?")
      .bind(fast.id)
      .first<{ next_check_at: number }>();
    // One cron interval after the last check.
    expect(next!.next_check_at - (T0 + 24 * MINUTE)).toBeGreaterThanOrEqual(12 * MINUTE);
    const runs = await env.DB.prepare("SELECT COUNT(*) AS n FROM scheduler_runs").first<{ n: number }>();
    expect(runs?.n).toBe(3);
    // The monitors' pages say every 12 minutes, and why.
    expect(await reported()).toEqual({
      "Stored at a minute": "60 720 install_schedule",
      Hourly: "3600 720 install_schedule",
    });
  });
});
