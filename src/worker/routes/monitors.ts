import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppEnv, Env } from "../types";
import { requireAuth } from "../middleware/auth";
import { createMonitorSchema, intervalSecondsOf, type CertConfig, type CreateMonitorInput } from "../../shared/schemas";
import {
  createMonitor,
  deleteMonitor,
  getMonitor,
  listMonitors,
  rotateHeartbeatToken,
  setPaused,
  updateMonitor,
} from "../db/monitors";
import { runMonitorCheck } from "../checks/runner";
import { blockedTargetIssue } from "../checks/target";
import { applyCheckResult, readState } from "../checks/state";
import { parseDomainCache } from "../checks/domain";
import { certificateDetail, parseCertCache } from "../checks/cert";
import { firstCheckWithin, type FirstCheckResult } from "../checks/first-check";
import {
  computeUptime,
  computeIncidentMetrics,
  computeUptimeWindows,
  UPTIME_WINDOWS,
} from "../history/metrics";
import {
  keepStoredSecrets,
  redactConfig,
  redactConfigForToken,
  type KeepSecretsOptions,
} from "../lib/secret-config";
import { sameOrigin } from "../../shared/origin";
import { downtimeBreakdown, loadRangeHistory } from "../history/range";
import { loggedChecks, mergeChecks, type ListedCheck } from "../history/check-log";
import { bucketStart, sampleHorizon } from "../history/rollups";
import { parseTimeRange, type MonitorHistoryResponse } from "../../shared/time-range";
import { computeListStats } from "../history/list-stats";
import type { MonitorRecord } from "../db/monitors";
import {
  hostedPlan,
  fastMonitorLimit,
  intervalLimit,
  monitorLimit,
  ignoreIntervalWithoutPlan,
  withCheckInterval,
  type HostedPlan,
  type PlanLimitRefusal,
} from "../lib/plan-limits";
import { cadenceFor, withInterval, withIntervals } from "../lib/monitor-intervals";
import { getIcon, getIconRow, iconAtFor, refreshStaleIcons } from "../lib/favicon";
import { checkerUserAgent } from "../lib/user-agent";

/**
 * A monitor as the owner's browser sees it: secret config fields and ingestion
 * credentials blanked. Custom header values and the request body stay, because
 * the editor shows them.
 */
export function redactMonitor(m: MonitorRecord): MonitorRecord {
  return {
    ...m,
    heartbeatToken: null,
    config: redactConfig(
      m.config as Record<string, unknown>,
    ) as MonitorRecord["config"],
  };
}

/** A monitor as an API token or MCP client sees it: header values and the request body go too. */
export function redactMonitorForToken(m: MonitorRecord): MonitorRecord {
  return {
    ...m,
    heartbeatToken: null,
    config: redactConfigForToken(m.config as Record<string, unknown>) as MonitorRecord["config"],
  };
}

/** A monitor as whoever made this request may see it. */
function presentTo(c: Context<AppEnv>, m: MonitorRecord): MonitorRecord {
  return c.get("token") ? redactMonitorForToken(m) : redactMonitor(m);
}

/** Add a new heartbeat's ingestion token to the presented monitor: the creation response only. */
export function presentCreatedMonitor(
  m: MonitorRecord,
  presented: MonitorRecord = redactMonitor(m),
): MonitorRecord {
  return m.type === "heartbeat"
    ? { ...presented, heartbeatToken: m.heartbeatToken }
    : presented;
}


/**
 * A partial monitor update: only the fields present change. `config` and
 * `public` are merged key by key into the stored values (a config key set to
 * null is removed); every other field replaces the stored value. The merged
 * result is then validated with the same `createMonitorSchema` as a full PUT.
 * `type` may be sent but must match the stored type.
 */
export const monitorPatchSchema = z
  .object({
    type: z.string().optional(),
    name: z.unknown().optional(),
    enabled: z.unknown().optional(),
    confirmFailures: z.unknown().optional(),
    intervalSeconds: z.unknown().optional(),
    schedule: z.unknown().optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    assertions: z.unknown().optional(),
    notify: z.unknown().optional(),
    public: z.record(z.string(), z.unknown()).optional(),
    categoryId: z.unknown().optional(),
  })
  .strict();
export type MonitorPatch = z.infer<typeof monitorPatchSchema>;

/**
 * PURE. Apply a {@link MonitorPatch} to a stored (decrypted, unredacted)
 * monitor, giving a full create/update body. The merge starts from the stored
 * config, so a patch that does not mention a credential keeps it, unless it
 * moves the monitor to another site ({@link withStoredSecrets}).
 */
export function mergeMonitorPatch(
  existing: MonitorRecord,
  patch: MonitorPatch,
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    ...(existing.config as Record<string, unknown>),
  };
  for (const [key, value] of Object.entries(patch.config ?? {})) {
    if (value === null) delete config[key];
    else config[key] = value;
  }
  const pick = <T>(value: T | undefined, fallback: unknown) =>
    value !== undefined ? value : fallback;
  return {
    type: existing.type,
    name: pick(patch.name, existing.name),
    enabled: pick(patch.enabled, existing.enabled),
    confirmFailures: pick(patch.confirmFailures, existing.confirmFailures),
    // Polled monitors only: a heartbeat's interval is in its config.
    ...(existing.type !== "heartbeat"
      ? { intervalSeconds: pick(patch.intervalSeconds, existing.intervalSeconds) }
      : {}),
    schedule: pick(patch.schedule, existing.schedule),
    notify: pick(patch.notify, existing.notify),
    public: patch.public ? { ...existing.public, ...patch.public } : existing.public,
    categoryId: pick(patch.categoryId, existing.categoryId),
    config,
    ...(existing.type === "http"
      ? { assertions: pick(patch.assertions, existing.assertions) }
      : {}),
  };
}

/** What createMonitorSchema can't see: a target no check can reach, and unknown channels. */
async function writeIssues(
  env: Env,
  input: CreateMonitorInput,
  existing?: MonitorRecord,
): Promise<z.core.$ZodIssue[]> {
  const target = blockedTargetIssue(input, existing);
  return [...(target ? [target] : []), ...(await unknownChannelIssues(env, input, existing))];
}

/**
 * The issue to refuse a write with when `notify.channels` names a channel that
 * doesn't exist (a typo would otherwise drop that channel's alerts unnoticed).
 * Ids the monitor already had are let through, so one whose channel was deleted
 * since can still be edited.
 */
async function unknownChannelIssues(
  env: Env,
  input: CreateMonitorInput,
  existing?: MonitorRecord,
): Promise<z.core.$ZodIssue[]> {
  const kept = new Set(["push", ...(existing?.notify?.channels ?? [])]);
  const added = input.notify.channels.filter((id) => !kept.has(id));
  if (!added.length) return [];
  const { results } = await env.DB.prepare("SELECT id FROM notification_channels").all<{ id: string }>();
  const known = new Set(results.map((r) => r.id));
  return added
    .filter((id) => !known.has(id))
    .map((id) => ({
      code: "custom" as const,
      path: ["notify", "channels"],
      message: `No alert channel has the id ${id}`,
      input: id,
    }));
}

/** Outcome of a monitor write, mapped to a response by each caller. */
export type MonitorWriteResult =
  | { ok: true; monitor: MonitorRecord }
  | {
      ok: false;
      status: 400 | 404;
      error: "validation" | "not_found" | "type_immutable";
      issues?: z.core.$ZodIssue[];
    }
  | PlanLimitRefusal;

/**
 * Validate and create a monitor (POST /api/monitors and the MCP tool). In
 * hosted mode `plan` is the tenant's, and a monitor over its limits is refused
 * (lib/plan-limits.ts); a plain install passes none.
 */
export async function createMonitorFromBody(
  env: Env,
  body: unknown,
  plan?: HostedPlan,
): Promise<MonitorWriteResult> {
  const parsed = createMonitorSchema.safeParse(ignoreIntervalWithoutPlan(body, plan));
  if (!parsed.success) {
    return { ok: false, status: 400, error: "validation", issues: parsed.error.issues };
  }
  const issues = await writeIssues(env, parsed.data);
  if (issues.length) return { ok: false, status: 400, error: "validation", issues };
  const input = withCheckInterval(parsed.data, plan);
  const refused =
    intervalLimit(plan, input) ?? (await monitorLimit(env, plan)) ?? (await fastMonitorLimit(env, plan, input));
  if (refused) return refused;
  return { ok: true, monitor: await createMonitor(env, input) };
}

/**
 * Create a monitor and run its first check right away (POST /api/monitors, the
 * web editor, MCP create_monitor and the CLI). The response waits a few
 * seconds for that check; a slower one finishes through `waitUntil`.
 */
export async function createMonitorAndCheck(
  env: Env,
  body: unknown,
  waitUntil: ((p: Promise<unknown>) => void) | undefined,
  plan?: HostedPlan,
): Promise<MonitorWriteResult & { firstCheck?: FirstCheckResult }> {
  const r = await createMonitorFromBody(env, body, plan);
  if (!r.ok) return r;
  return { ...r, firstCheck: await firstCheckWithin(env, r.monitor, waitUntil) };
}

/** The request's `waitUntil`, when the runtime gave it one. */
export function requestWaitUntil(c: {
  executionCtx: { waitUntil(p: Promise<unknown>): void };
}): ((p: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx;
    return (p) => ctx.waitUntil(p);
  } catch {
    // Hono throws when there is no execution context (some test harnesses).
    return undefined;
  }
}

/**
 * An edit is held to the plan's interval and fast monitor allowance only when
 * it changes the interval, so a monitor kept from a bigger plan can still be
 * renamed or retargeted.
 */
async function intervalChangeLimit(env: Env, plan: HostedPlan | undefined, existing: MonitorRecord, input: CreateMonitorInput) {
  if (intervalSecondsOf(input) === existing.intervalSeconds) return null;
  return intervalLimit(plan, input) ?? (await fastMonitorLimit(env, plan, input, existing));
}

/** What a monitor edit needs to know about whoever sent it. */
export interface MonitorEditOptions {
  plan?: HostedPlan;
  /** An API token or MCP client: it is never shown header values, so a blank one it sends is unchanged. */
  viaToken?: boolean;
}

/**
 * Fill in the credentials an edit left unchanged. They were given for the site
 * the monitor points at now, so an edit that also moves it to another one
 * (scheme, host or port) is refused until each is sent again or removed:
 * nobody can read a stored password, token, header value or request body by
 * pointing the monitor at a server of their own.
 */
function withStoredSecrets(
  existing: MonitorRecord,
  input: CreateMonitorInput,
  opts: KeepSecretsOptions,
): { ok: true; input: CreateMonitorInput } | Extract<MonitorWriteResult, { ok: false }> {
  const stored = existing.config as Record<string, unknown>;
  const { config, kept } = keepStoredSecrets(input.config as Record<string, unknown>, stored, opts);
  if (input.type === "http" && kept.length > 0 && !sameOrigin(stored.url, config.url)) {
    return {
      ok: false,
      status: 400,
      error: "validation",
      issues: kept.map(({ path, label }) => ({
        code: "custom" as const,
        path: ["config", ...path],
        message: `The monitor now points at another site, and the saved ${label} is not sent there. Enter it again, or remove it.`,
      })),
    };
  }
  return { ok: true, input: { ...input, config } as CreateMonitorInput };
}

/** Validate and fully replace a monitor (PUT /api/monitors/:id). */
export async function replaceMonitor(
  env: Env,
  id: string,
  body: unknown,
  { plan, viaToken }: MonitorEditOptions = {},
): Promise<MonitorWriteResult> {
  const parsed = createMonitorSchema.safeParse(ignoreIntervalWithoutPlan(body, plan));
  if (!parsed.success) {
    return { ok: false, status: 400, error: "validation", issues: parsed.error.issues };
  }
  const existing = await getMonitor(env, id);
  if (!existing) return { ok: false, status: 404, error: "not_found" };
  if (existing.type !== parsed.data.type) {
    return { ok: false, status: 400, error: "type_immutable" };
  }
  const issues = await writeIssues(env, parsed.data, existing);
  if (issues.length) return { ok: false, status: 400, error: "validation", issues };
  const merged = withStoredSecrets(existing, parsed.data, {
    // Not part of the config schema, which drops it: only the raw body has it.
    bodyUnchanged: (body as { config?: { bodySet?: unknown } }).config?.bodySet === true,
    blankHeaderIsUnchanged: viaToken,
  });
  if (!merged.ok) return merged;
  const input = withCheckInterval(merged.input, plan, existing);
  const refused = await intervalChangeLimit(env, plan, existing, input);
  if (refused) return refused;
  const monitor = await updateMonitor(env, id, input);
  if (!monitor) return { ok: false, status: 404, error: "not_found" };
  return { ok: true, monitor };
}

/** Validate and partially update a monitor (PATCH /api/monitors/:id and MCP). */
export async function patchMonitor(
  env: Env,
  id: string,
  body: unknown,
  { plan, viaToken }: MonitorEditOptions = {},
): Promise<MonitorWriteResult> {
  const patch = monitorPatchSchema.safeParse(ignoreIntervalWithoutPlan(body, plan));
  if (!patch.success) {
    return { ok: false, status: 400, error: "validation", issues: patch.error.issues };
  }
  const existing = await getMonitor(env, id);
  if (!existing) return { ok: false, status: 404, error: "not_found" };
  if (patch.data.type !== undefined && patch.data.type !== existing.type) {
    return { ok: false, status: 400, error: "type_immutable" };
  }
  const parsed = createMonitorSchema.safeParse(mergeMonitorPatch(existing, patch.data));
  if (!parsed.success) {
    return { ok: false, status: 400, error: "validation", issues: parsed.error.issues };
  }
  const issues = await writeIssues(env, parsed.data, existing);
  if (issues.length) return { ok: false, status: 400, error: "validation", issues };
  const merged = withStoredSecrets(existing, parsed.data, {
    sent: new Set(Object.keys(patch.data.config ?? {})),
    blankHeaderIsUnchanged: viaToken,
  });
  if (!merged.ok) return merged;
  const input = withCheckInterval(merged.input, plan, existing);
  const refused = await intervalChangeLimit(env, plan, existing, input);
  if (refused) return refused;
  const monitor = await updateMonitor(env, id, input);
  if (!monitor) return { ok: false, status: 404, error: "not_found" };
  return { ok: true, monitor };
}

/** Uptime of every monitor over 24h, 7d, 30d and 90d (three D1 reads). */
export async function listMonitorUptime(env: Env, now: number = Date.now()) {
  const [list, windows] = await Promise.all([
    listMonitors(env),
    computeUptimeWindows(env, now),
  ]);
  return {
    windows: UPTIME_WINDOWS.map((w) => ({ key: w.key, label: w.label })),
    monitors: list.map((m) => {
      const uptime = windows.get(m.id);
      return {
        id: m.id,
        name: m.name,
        type: m.type,
        paused: m.paused,
        ...Object.fromEntries(
          UPTIME_WINDOWS.map((w) => {
            const r = uptime?.[w.key];
            return [
              w.key,
              {
                uptimePct: r?.uptimePct ?? 100,
                checks: r?.checks ?? 0,
                downSeconds: r?.downSeconds ?? 0,
              },
            ];
          }),
        ),
      } as {
        id: string;
        name: string;
        type: MonitorRecord["type"];
        paused: boolean;
      } & Record<
        (typeof UPTIME_WINDOWS)[number]["key"],
        { uptimePct: number; checks: number; downSeconds: number }
      >;
    }),
  };
}

/** Map a failed write to the JSON error body the REST API has always used (402: the plan limit body). */
function writeError(r: Extract<MonitorWriteResult, { ok: false }>) {
  if (r.error === "plan_limit") return r.body;
  return r.issues ? { error: r.error, issues: r.issues } : { error: r.error };
}

/**
 * Monitor CRUD API mounted at /api/monitors. All routes require an
 * authenticated session; the auth middleware also enforces CSRF on mutations.
 *
 * Secret config fields (auth password/token, heartbeat secret) are blanked in
 * every response, and an API token does not get custom header values or the
 * request body either ({@link presentTo}). A client sends the blanks back and
 * {@link withStoredSecrets} puts the stored values in again.
 */
export const monitors = new Hono<AppEnv>();

monitors.use("*", requireAuth);

// `?include=stats` adds `stats`, keyed by monitor id: 7-day uptime, typical
// response time and the latest incident, for the Monitors list (two more reads).
monitors.get("/", async (c) => {
  const list = await listMonitors(c.env);
  const body = { monitors: withIntervals(list.map((m) => presentTo(c, m)), cadenceFor(hostedPlan(c), c.env)) };
  if (c.req.query("include") !== "stats") return c.json(body);
  const stats = await computeListStats(c.env, list.map((m) => m.id));
  return c.json({ ...body, stats });
});

monitors.post("/", async (c) => {
  const body = await c.req.json().catch(() => undefined);
  const r = await createMonitorAndCheck(c.env, body, requestWaitUntil(c), hostedPlan(c));
  if (!r.ok) return c.json(writeError(r), r.status);
  const monitor = await withInterval(
    c.env,
    hostedPlan(c),
    presentCreatedMonitor(r.monitor, presentTo(c, r.monitor)),
  );
  return c.json({ monitor, firstCheck: r.firstCheck }, 201);
});

const editOptions = (c: Context<AppEnv>): MonitorEditOptions => ({
  plan: hostedPlan(c),
  viaToken: Boolean(c.get("token")),
});

/** After an edit: fetch the icon again if the monitor's address moved to another site. */
async function refreshIconIfMoved(c: Parameters<typeof requestWaitUntil>[0] & { env: Env }, monitor: MonitorRecord) {
  const row = await getIconRow(c.env, monitor.id);
  refreshStaleIcons(c.env, [monitor], row ? new Map([[monitor.id, row]]) : new Map(), requestWaitUntil(c));
}

// The monitored site's icon, kept by lib/favicon.ts. Registered with the static paths so it wins over /:id.
monitors.get("/:id/icon", async (c) => {
  const found = await getIcon(c.env, c.req.param("id"));
  if (!found) return c.body(null, 404);
  return c.body(found.icon, 200, {
    "content-type": found.contentType,
    "cache-control": "private, max-age=86400",
    // Only PNG, ICO, GIF, JPEG or WebP are ever stored (sniffed by their bytes), and never as anything else.
    "x-content-type-options": "nosniff",
  });
});

// Registered before /:id so the static path wins.
monitors.get("/uptime", async (c) => c.json(await listMonitorUptime(c.env)));

monitors.get("/:id", async (c) => {
  const monitor = await getMonitor(c.env, c.req.param("id"));
  if (!monitor) return c.json({ error: "not_found" }, 404);
  return c.json({ monitor: await withInterval(c.env, hostedPlan(c), presentTo(c, monitor)) });
});

/** Rich detail: monitor + current state + uptime windows + latency + incidents. */
monitors.get("/:id/detail", async (c) => {
  const id = c.req.param("id");
  const monitor = await getMonitor(c.env, id);
  if (!monitor) return c.json({ error: "not_found" }, 404);
  const now = Date.now();
  const DAY = 86400000;

  const stateRow = await c.env.DB.prepare(
    `SELECT state, state_since, last_checked_at, last_success_at, last_duration_ms,
            last_status_code, last_error, consecutive_failures, consecutive_successes,
            next_check_at, active_incident_id, is_flapping, cert_cache, last_meta
     FROM monitor_state WHERE monitor_id = ?`,
  )
    .bind(id)
    .first<Record<string, unknown> & { cert_cache: string | null; last_meta: string | null }>();
  const { cert_cache: certCacheRaw = null, last_meta: lastMeta = null, ...state } = stateRow ?? {};

  const [d1, d7, d30, d90, d365] = await Promise.all([
    computeUptime(c.env, id, now - DAY, now),
    computeUptime(c.env, id, now - 7 * DAY, now),
    computeUptime(c.env, id, now - 30 * DAY, now),
    computeUptime(c.env, id, now - 90 * DAY, now),
    computeUptime(c.env, id, now - 365 * DAY, now),
  ]);

  // Downtime and the suspended share of it per window, so the page can say
  // when a long-range figure is pulled down by the host suspending the app
  // rather than by outages. Status intervals are kept 400 days.
  const downIntervals = await c.env.DB.prepare(
    `SELECT state, started_at AS startedAt, ended_at AS endedAt
       FROM status_intervals
      WHERE monitor_id = ? AND state IN ('down', 'suspended')
        AND (ended_at IS NULL OR ended_at > ?)`,
  )
    .bind(id, now - 365 * DAY)
    .all<{ state: string; startedAt: number; endedAt: number | null }>();
  const spans = downIntervals.results ?? [];
  const downtime = Object.fromEntries(
    (
      [
        ["d1", 1],
        ["d7", 7],
        ["d30", 30],
        ["d90", 90],
        ["d365", 365],
      ] as const
    ).map(([key, days]) => [key, downtimeBreakdown(spans, now - days * DAY, now)]),
  );

  // The last 24 hours' checks (no older than the sample retention): the sample
  // rows, and the passing checks their hour summaries logged instead
  // (history/check-log.ts).
  const checksFrom = Math.max(now - DAY, await sampleHorizon(c.env, now));
  const [samplesRes, hoursRes] = await Promise.all([
    c.env.DB.prepare(
      `SELECT at, ok, state, duration_ms AS durationMs, status_code AS statusCode, error, meta
       FROM samples WHERE monitor_id = ? AND at >= ? ORDER BY at`,
    )
      .bind(id, checksFrom)
      .all<ListedCheck>(),
    c.env.DB.prepare(
      `SELECT bucket_start, check_log FROM summaries
        WHERE monitor_id = ? AND period = 'hour' AND bucket_start >= ? AND check_log IS NOT NULL`,
    )
      .bind(id, bucketStart("hour", checksFrom))
      .all<{ bucket_start: number; check_log: string | null }>(),
  ]);
  const checks = mergeChecks(
    samplesRes.results ?? [],
    loggedChecks(hoursRes.results ?? [], checksFrom, Number.POSITIVE_INFINITY),
  );
  const timed = checks.flatMap((s) => (s.ok && s.durationMs != null ? [Number(s.durationMs)] : []));
  const latency = timed.length
    ? {
        avg: timed.reduce((a, b) => a + b, 0) / timed.length,
        min: Math.min(...timed),
        max: Math.max(...timed),
      }
    : null;
  // Only the latest check carries its type-specific meta (resolved DNS records,
  // domain expiry), which the page shows next to the target: a sample row's
  // own, or for a logged check the monitor's latest.
  const samples = checks.map(({ meta, logged, ...sample }, i, all) => {
    const raw = logged ? lastMeta : meta;
    if (i !== all.length - 1 || !raw) return sample;
    try {
      return { ...sample, meta: JSON.parse(raw) as unknown };
    } catch {
      return sample;
    }
  });

  const incidentsRes = await c.env.DB.prepare(
    `SELECT id, status, title, started_at AS startedAt, resolved_at AS resolvedAt,
            duration_seconds AS durationSeconds, error
     FROM incidents WHERE monitor_id = ? ORDER BY started_at DESC LIMIT 20`,
  )
    .bind(id)
    .all();

  const incidentMetrics = await computeIncidentMetrics(c.env, id, now);

  const iconRow = await getIconRow(c.env, id);
  refreshStaleIcons(c.env, [monitor], iconRow ? new Map([[id, iconRow]]) : new Map(), requestWaitUntil(c));

  return c.json({
    iconAt: iconAtFor(monitor, iconRow),
    monitor: await withInterval(c.env, hostedPlan(c), presentTo(c, monitor)),
    state: stateRow ? state : null,
    // A certificate monitor's last read, for the Certificate panel (SANs and
    // all, which the samples leave out); null before the first read.
    ...(monitor.type === "cert"
      ? { certificate: certificateDetail(monitor.config as CertConfig, parseCertCache(certCacheRaw), now) }
      : {}),
    // null for a window with no counted checks (never checked yet, always off
    // hours, or a certificate that can't be read from here), shown as "-"
    // rather than a 100% nothing earned.
    uptime: {
      d1: d1.checks ? d1.uptimePct : null,
      d7: d7.checks ? d7.uptimePct : null,
      d30: d30.checks ? d30.uptimePct : null,
      d90: d90.checks ? d90.uptimePct : null,
      d365: d365.checks ? d365.uptimePct : null,
    },
    downtime,
    latency: { avg: latency?.avg ?? null, min: latency?.min ?? null, max: latency?.max ?? null },
    incidentMetrics,
    recentSamples: samples,
    recentIncidents: incidentsRes.results ?? [],
  });
});

/**
 * Range history for one monitor: uptime, state and response time per hour
 * (24h, 7d) or UTC day (30d, 90d), latency stats with median and p95, the
 * response-time points (every OK check for 24h, bucket averages otherwise) and
 * the count of incidents overlapping the range. `range` defaults to 7d.
 */
monitors.get("/:id/history", async (c) => {
  const id = c.req.param("id");
  const range = parseTimeRange(c.req.query("range"));
  const h = await loadRangeHistory(c.env, range, Date.now(), id);
  const m = h.monitors[0];
  if (!m) return c.json({ error: "not_found" }, 404);
  const points =
    range === "24h"
      ? (h.samples.get(id) ?? [])
      : m.buckets.flatMap((b) => (b.avgMs != null ? [{ t: b.t, ms: b.avgMs }] : []));
  const body: MonitorHistoryResponse = {
    ...m,
    range: h.range,
    from: h.from,
    to: h.to,
    now: h.now,
    bucketMs: h.bucketMs,
    points,
    incidentCount: h.incidentCount,
  };
  return c.json(body);
});

monitors.put("/:id", async (c) => {
  const body = await c.req.json().catch(() => undefined);
  const r = await replaceMonitor(c.env, c.req.param("id"), body, editOptions(c));
  if (!r.ok) return c.json(writeError(r), r.status);
  await refreshIconIfMoved(c, r.monitor);
  return c.json({ monitor: await withInterval(c.env, hostedPlan(c), presentTo(c, r.monitor)) });
});

/** Partial update: see {@link monitorPatchSchema}. */
monitors.patch("/:id", async (c) => {
  const body = await c.req.json().catch(() => undefined);
  const r = await patchMonitor(c.env, c.req.param("id"), body, editOptions(c));
  if (!r.ok) return c.json(writeError(r), r.status);
  await refreshIconIfMoved(c, r.monitor);
  return c.json({ monitor: await withInterval(c.env, hostedPlan(c), presentTo(c, r.monitor)) });
});

monitors.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const existing = await getMonitor(c.env, id);
  if (!existing) return c.json({ error: "not_found" }, 404);
  await deleteMonitor(c.env, id);
  return c.json({ ok: true });
});

monitors.post("/:id/pause", async (c) => {
  const monitor = await setPaused(c.env, c.req.param("id"), true);
  if (!monitor) return c.json({ error: "not_found" }, 404);
  return c.json({ monitor: await withInterval(c.env, hostedPlan(c), presentTo(c, monitor)) });
});

monitors.post("/:id/resume", async (c) => {
  const monitor = await setPaused(c.env, c.req.param("id"), false);
  if (!monitor) return c.json({ error: "not_found" }, 404);
  return c.json({ monitor: await withInterval(c.env, hostedPlan(c), presentTo(c, monitor)) });
});

monitors.post("/:id/rotate-heartbeat-token", async (c) => {
  const token = await rotateHeartbeatToken(c.env, c.req.param("id"));
  if (!token) return c.json({ error: "not_found" }, 404);
  return c.json({ heartbeatToken: token });
});

/**
 * Manual test (PRD §9). Runs a check now and returns the outcome. By default it
 * does NOT affect stored history/state; pass ?apply=1 to persist the result.
 * Available for all polled types (http/dns/tcp/domain/cert); heartbeats are
 * push-driven and cannot be actively probed. A domain monitor always asks RDAP,
 * falling back to its cached read if that fails, like a scheduled check, and
 * a certificate monitor always reads the server the same way. An
 * outcome whose confirmation was deferred (RDAP rate limited the lookup) is
 * returned but never applied: it is the scheduler's to retry.
 */
monitors.post("/:id/test", async (c) => {
  const monitor = await getMonitor(c.env, c.req.param("id"));
  if (!monitor) return c.json({ error: "not_found" }, 404);
  if (monitor.type === "heartbeat") {
    return c.json({ error: "not_testable", message: "Heartbeat monitors are push-driven." }, 400);
  }
  const apply = c.req.query("apply") === "1" || c.req.query("apply") === "true";
  const known =
    monitor.type === "domain" || monitor.type === "cert" || apply ? await readState(c.env, monitor.id) : undefined;
  const outcome = await runMonitorCheck(monitor, {
    confirm: monitor.confirmFailures !== "off",
    userAgent: checkerUserAgent(c.env),
    ...(monitor.type === "domain"
      ? { domainCache: parseDomainCache(known?.domain_cache), refreshDomain: true }
      : {}),
    ...(monitor.type === "cert" ? { certCache: parseCertCache(known?.cert_cache), refreshCert: true } : {}),
    now: Date.now(),
  });
  const applied = apply && outcome.confirmation !== "deferred";
  if (applied) await applyCheckResult(c.env, monitor, outcome, known);
  return c.json({ outcome, applied });
});
