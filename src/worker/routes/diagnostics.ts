import { isMonitoringDelayed } from "../lib/lease";
import { Hono } from "hono";
import type { AppEnv, Env } from "../types";
import { requireAuth } from "../middleware/auth";
import pkg from "../../../package.json";
import { getJSON } from "../db/settings";

/**
 * Diagnostics + usage-estimate API mounted at /api/diagnostics (PRD §19, §25).
 * Admin-only: surfaces scheduler health, table counts and OpenPing's *own*
 * usage estimates. The usage numbers are deliberately labelled as estimates -
 * Cloudflare's dashboard is the authoritative source for billing/limits.
 *
 * All routes require an authenticated session (auth middleware also enforces
 * CSRF on mutations - there are none here, but the guard is uniform).
 */
export const diagnostics = new Hono<AppEnv>();

diagnostics.use("*", requireAuth);


/** Cron fires every 12 minutes (PRD §25). */
const CRON_INTERVAL_MINUTES = 12;
const SECONDS_PER_DAY = 86400;
/** Default check cadence when no monitors exist to sample a real interval. */
const DEFAULT_INTERVAL_SECONDS = 720;
/** Rows a run reads per monitor on a two-month-old install (estimateUsage). */
const READS_PER_MONITOR_RUN = 130;
/** Very rough per-row footprint used only for a ballpark DB size estimate. */
const BYTES_PER_ROW = 256;

/** Retention horizons (informational; see PRD §22 history pipeline). */
interface RetentionConfig {
  /** How long raw samples are kept. */
  sampleHours: number;
  /** How long hourly summaries are kept. */
  hourlyDays: number;
  /** How long daily summaries are kept. */
  dailyDays: number;
}

const DEFAULT_RETENTION: RetentionConfig = {
  sampleHours: 24,
  hourlyDays: 64,
  dailyDays: 400,
};

/**
 * Pure helper: derive OpenPing's own usage estimates from current sizing.
 * No DB or runtime access so it is trivially unit-testable. These are
 * estimates only - authoritative usage lives in the Cloudflare dashboard.
 */
export function estimateUsage(input: {
  monitors: number;
  intervalSeconds: number;
  sampleRows: number;
  summaryRows: number;
  incidentRows: number;
}): {
  scheduledExecutionsPerDay: number;
  httpChecksPerDay: number;
  dbReadsPerDayEstimate: number;
  dbWritesPerDayEstimate: number;
  estimatedDbBytes: number;
  note: string;
} {
  const monitors = Math.max(0, input.monitors);
  const intervalSeconds =
    input.intervalSeconds > 0 ? input.intervalSeconds : DEFAULT_INTERVAL_SECONDS;
  const sampleRows = Math.max(0, input.sampleRows);
  const summaryRows = Math.max(0, input.summaryRows);
  const incidentRows = Math.max(0, input.incidentRows);

  // Cron runs every 12 min => 24*60/12 = 120 scheduled executions/day.
  const scheduledExecutionsPerDay = Math.round(
    (24 * 60) / CRON_INTERVAL_MINUTES,
  );

  // Each enabled monitor is checked once per interval.
  const checksPerMonitorPerDay = SECONDS_PER_DAY / intervalSeconds;
  const httpChecksPerDay = Math.round(monitors * checksPerMonitorPerDay);

  // Rows read: each run reads every monitor and its state, and its upkeep
  // re-reads the hour and day summaries that may have changed (up to two days
  // and two months a monitor): about 130 rows a monitor and run on an install
  // with two months of history (test/integration/history-compaction.test.ts),
  // plus a few rows a check.
  const dbReadsPerDayEstimate = Math.round(
    scheduledExecutionsPerDay * (monitors * READS_PER_MONITOR_RUN + 10) + httpChecksPerDay * 5,
  );

  // Rows written, index entries included, as D1 bills them (measured in
  // test/integration/check-write-rows.test.ts and hosted-cadence.test.ts): a
  // passing check writes 3 (its state and its hour summary); each monitor's
  // hour summary costs 3 more when it starts and 1 when its check log is
  // cleared a day later; and each run's upkeep rewrites each monitor's day and
  // month summaries, plus about 8 rows of its own (its lease and run record).
  // Failures and state changes add their sample, incident and timeline rows.
  const dbWritesPerDayEstimate = Math.round(
    httpChecksPerDay * 3 + monitors * 24 * 4 + scheduledExecutionsPerDay * (monitors * 2 + 8),
  );

  // Very rough ballpark; real row sizes vary with payload/error text.
  const estimatedDbBytes =
    (sampleRows + summaryRows + incidentRows) * BYTES_PER_ROW;

  return {
    scheduledExecutionsPerDay,
    httpChecksPerDay,
    dbReadsPerDayEstimate,
    dbWritesPerDayEstimate,
    estimatedDbBytes,
    note: "estimates only; see Cloudflare dashboard for authoritative usage",
  };
}

interface SchedulerRunRow {
  id: string;
  cron: string | null;
  started_at: number;
  finished_at: number | null;
  ok: number | null;
  monitors_checked: number | null;
  monitors_skipped: number | null;
  check_failures: number | null;
  notification_failures: number | null;
  duration_ms: number | null;
  d1_queries: number | null;
  confirmations: number | null;
  confirmations_cleared: number | null;
  confirmations_deferred: number | null;
  error: string | null;
}

function mapRun(r: SchedulerRunRow) {
  return {
    id: r.id,
    cron: r.cron,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    ok: r.ok,
    monitorsChecked: r.monitors_checked,
    monitorsSkipped: r.monitors_skipped,
    checkFailures: r.check_failures,
    notificationFailures: r.notification_failures,
    // Wall-clock time, mostly D1 round trips: d1Queries says how many (null
    // for runs recorded before migration 0011).
    durationMs: r.duration_ms,
    d1Queries: r.d1_queries,
    // Confirmation re-checks (null for runs before migration 0014): made,
    // passed (a blip that opened no incident), and left for the next run.
    confirmations: r.confirmations,
    confirmationsCleared: r.confirmations_cleared,
    confirmationsDeferred: r.confirmations_deferred,
    error: r.error,
  };
}

const RUN_COLUMNS =
  "id, cron, started_at, finished_at, ok, monitors_checked, monitors_skipped, check_failures, notification_failures, duration_ms, d1_queries, confirmations, confirmations_cleared, confirmations_deferred, error";

async function countRows(
  env: Env,
  sql: string,
  binds: unknown[] = [],
): Promise<number> {
  const stmt = env.DB.prepare(sql);
  const row = await (binds.length ? stmt.bind(...binds) : stmt).first<{
    n: number;
  }>();
  return row?.n ?? 0;
}

async function gatherCounts(env: Env) {
  const [
    monitors,
    monitorsEnabled,
    incidentsOpen,
    samples,
    summaries,
    pushSubscriptions,
    channels,
    outboxPending,
    outboxDead,
  ] = await Promise.all([
    countRows(env, "SELECT COUNT(*) AS n FROM monitors"),
    countRows(env, "SELECT COUNT(*) AS n FROM monitors WHERE enabled = 1"),
    countRows(env, "SELECT COUNT(*) AS n FROM incidents WHERE status = 'open'"),
    countRows(env, "SELECT COUNT(*) AS n FROM samples"),
    countRows(env, "SELECT COUNT(*) AS n FROM summaries"),
    countRows(env, "SELECT COUNT(*) AS n FROM push_subscriptions"),
    countRows(env, "SELECT COUNT(*) AS n FROM notification_channels"),
    countRows(
      env,
      "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'pending'",
    ),
    countRows(
      env,
      "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'dead'",
    ),
  ]);

  return {
    monitors,
    monitorsEnabled,
    incidentsOpen,
    samples,
    summaries,
    pushSubscriptions,
    channels,
    outboxPending,
    outboxDead,
  };
}

diagnostics.get("/", async (c) => c.json(await buildDiagnostics(c.env)));

/**
 * Scheduler health: the last successful and failed runs, the 20 most recent
 * runs (with their D1 query counts) and table counts. Shared by
 * GET /api/diagnostics and the MCP `get_diagnostics` tool.
 */
export async function buildDiagnostics(env: Env) {
  let dbOk: boolean;
  try {
    await env.DB.prepare("SELECT 1 AS one").first();
    dbOk = true;
  } catch {
    dbOk = false;
  }

  const [lastSuccessful, lastFailed, recent, counts, monitoringDelayed] = await Promise.all([
    env.DB.prepare(
      `SELECT ${RUN_COLUMNS} FROM scheduler_runs WHERE ok = 1 ORDER BY started_at DESC LIMIT 1`,
    ).first<SchedulerRunRow>(),
    env.DB.prepare(
      `SELECT ${RUN_COLUMNS} FROM scheduler_runs WHERE ok = 0 ORDER BY started_at DESC LIMIT 1`,
    ).first<SchedulerRunRow>(),
    env.DB.prepare(
      `SELECT ${RUN_COLUMNS} FROM scheduler_runs ORDER BY started_at DESC LIMIT 20`,
    ).all<SchedulerRunRow>(),
    gatherCounts(env),
    isMonitoringDelayed(env, Date.now()),
  ]);

  return {
    version: pkg.version,
    dbOk,
    lastSuccessfulRun: lastSuccessful ? mapRun(lastSuccessful) : null,
    lastFailedRun: lastFailed ? mapRun(lastFailed) : null,
    recentRuns: (recent.results ?? []).map(mapRun),
    monitoringDelayed,
    counts,
  };
}

diagnostics.get("/usage", async (c) => {
  const env = c.env;

  const stored = await getJSON<Partial<RetentionConfig>>(env, "retention");
  const retention: RetentionConfig = { ...DEFAULT_RETENTION, ...(stored ?? {}) };

  const counts = await gatherCounts(env);

  // Representative cadence: the tightest interval among enabled monitors drives
  // the worst-case check volume. Falls back to the default when none exist.
  const intervalRow = await env.DB.prepare(
    "SELECT MIN(interval_seconds) AS n FROM monitors WHERE enabled = 1",
  ).first<{ n: number | null }>();
  const intervalSeconds = intervalRow?.n ?? DEFAULT_INTERVAL_SECONDS;

  const incidentRows = await countRows(
    env,
    "SELECT COUNT(*) AS n FROM incidents",
  );

  const usage = estimateUsage({
    monitors: counts.monitorsEnabled,
    intervalSeconds,
    sampleRows: counts.samples,
    summaryRows: counts.summaries,
    incidentRows,
  });

  return c.json({
    ...usage,
    intervalSeconds,
    retention,
    counts: { ...counts, incidents: incidentRows },
  });
});
