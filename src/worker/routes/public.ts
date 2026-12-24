import { Hono } from "hono";
import type { AppEnv, Env } from "../types";
import { listMonitors } from "../db/monitors";
import { getSetting } from "../db/settings";
import { publicMaintenance, type MaintenanceWindow } from "../db/maintenance";
import {
  getDefaultPage,
  getStatusPageBySlug,
  selectPageMonitors,
  type IncludeMode,
  type StatusPageRecord,
} from "../db/status-pages";
import type { MonitorState, MonitorType } from "../../shared/states";
import {
  updatesForIncidents,
  type IncidentUpdate,
  type IncidentUpdateStatus,
} from "../db/incident-updates";
import { IN_JSON_LIST, jsonList } from "../db/sql-list";
import { isMonitoringDelayed } from "../lib/lease";

/**
 * Public status-page API mounted at /api/public (PRD §15). This router is
 * UNAUTHENTICATED, so every value it emits is deliberately and strictly
 * redacted (acceptance criterion #27): it NEVER reads or returns a monitor's
 * config (URLs, request bodies, auth/credentials, headers), its heartbeat
 * token, or any internal diagnostic error (monitor_state.last_error, the
 * incidents.error column, private notes). Incident/maintenance copy comes only
 * from the admin-authored `public_message`; service identity comes only from the
 * public display name, falling back to the monitor name. Anything the operator
 * has not explicitly marked public (public.visible / incidents.public) is
 * omitted or anonymized to "A service".
 */
export const publicStatus = new Hono<AppEnv>();

const DAY_MS = 24 * 60 * 60 * 1000;
const BAR_DAYS = 90;
const RECENT_INCIDENT_LIMIT = 10;
const UPCOMING_MAINT_LIMIT = 10;
// Short, shared cache window: this endpoint is unauthenticated and does
// unbounded per-monitor work, so let the CDN absorb bursts (the page tolerates a
// few seconds of staleness). The "decrypt only visible monitors" optimization
// lives in db/monitors.ts and is a separate follow-up.
const STATUS_CACHE_SECONDS = 20;

// ---------------------------------------------------------------------------
// Public-facing value types (the wire shape consumed by the status page SPA).
// ---------------------------------------------------------------------------

/** Safe, public-only projection of a monitor's lifecycle state. */
export type PublicServiceState =
  | "operational"
  | "degraded"
  | "down"
  | "suspended"
  | "maintenance"
  | "scheduled_off"
  | "unknown";

/** Aggregate banner status for the whole page. */
export type OverallStatus =
  | "operational"
  | "degraded"
  | "partial_outage"
  | "major_outage"
  | "maintenance"
  | "all_off"
  | "awaiting_data"
  | "delayed";

/** One day in the 90-day uptime bar strip. */
interface PublicBar {
  date: string; // YYYY-MM-DD (UTC)
  uptimePct: number | null;
  state: "up" | "degraded" | "down" | "none";
}

interface PublicService {
  id: string;
  name: string;
  description: string | null;
  state: PublicServiceState;
  showUptime: boolean;
  uptime90d: number | null;
  latestMs: number | null;
  /**
   * When the service went off-hours (epoch ms), set only while `state` is
   * `scheduled_off` so the page can say "Scheduled off since Fri 4:48 PM".
   * Null for every other state: a "down since" time would reveal an outage the
   * operator has not made public as an incident.
   */
  since: number | null;
  bars: PublicBar[];
}

/** One admin-posted status update, as the public sees it. */
export interface PublicIncidentUpdate {
  id: string;
  status: IncidentUpdateStatus;
  message: string;
  /** When it was posted (epoch ms). */
  at: number;
}

export interface PublicIncident {
  id: string;
  title: string;
  /** The admin's one-line public summary (incidents.public_message). */
  message: string;
  startedAt: number;
  resolvedAt: number | null;
  durationSeconds: number | null;
  monitorName: string;
  /** The status updates, newest first (empty when none were posted). */
  updates: PublicIncidentUpdate[];
}

interface PublicMaint {
  // NB: the window's internal `title` is deliberately NOT exposed - operators
  // treat it as an internal label (it has no "shown publicly" hint in the admin
  // UI), and the sibling incident projection anonymizes its title for the same
  // reason. Only the admin-authored public message is surfaced.
  message: string;
  startsAt: number;
  endsAt: number;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested) - no DB, no request context.
// ---------------------------------------------------------------------------

/**
 * Derive the overall page banner from the public service states plus whether a
 * maintenance window is currently active.
 *
 * Precedence (PRD §15): an *outage* (any service `down` or `suspended`) always
 * wins, then an active maintenance window, then a `degraded` service. After
 * that, a page whose services are ALL `scheduled_off` reads `all_off`, and
 * anything else is operational. "No outages" for the maintenance clause means
 * no down/suspended services - a degraded service does not block the
 * maintenance banner. `scheduled_off`, `maintenance` and `unknown` service
 * states never count toward an outage, so a page with some services off-hours
 * and the rest up stays operational. `suspended` (a turned-off Render app) IS an
 * outage and counts with `down` toward partial/major outage.
 *
 * `all_off` covers two cases the caller tells apart by the service count: a
 * page with no public services, and a page whose services are all off-hours.
 *
 * `unknown` services (never checked yet, warming up or paused) carry no
 * information, so they never count either way: they cannot make the page
 * "operational", and a page where every service is unknown reads
 * `awaiting_data` ("Waiting for the first checks") instead of claiming all
 * systems are operational. Outage size is measured against the services that
 * do have a state, so one down service next to a never-checked one is a major
 * outage, not a partial one.
 *
 * `delayed` means OpenPing itself stopped checking (shared/scheduler-health.ts),
 * so the last results can't back up "operational", "degraded" or "no data yet".
 * A known outage, maintenance and off-hours still show as themselves.
 */
export function computeOverall(
  services: { state: PublicServiceState }[],
  hasActiveMaintenance: boolean,
  delayed = false,
): OverallStatus {
  if (services.length === 0) return "all_off";

  let down = 0;
  let degraded = 0;
  let off = 0;
  let unknown = 0;
  for (const s of services) {
    if (s.state === "down" || s.state === "suspended") down += 1;
    else if (s.state === "degraded") degraded += 1;
    else if (s.state === "scheduled_off") off += 1;
    else if (s.state === "unknown") unknown += 1;
  }
  const known = services.length - unknown;

  if (down > 0) return down === known ? "major_outage" : "partial_outage";
  if (hasActiveMaintenance) return "maintenance";
  if (known > 0 && off === known) return "all_off";
  if (delayed) return "delayed";
  if (degraded > 0) return "degraded";
  if (known === 0) return "awaiting_data";
  return "operational";
}

/** Map a raw monitor lifecycle state to its safe public projection. */
function mapPublicState(state: MonitorState): PublicServiceState {
  switch (state) {
    case "up":
      return "operational";
    case "degraded":
      return "degraded";
    case "down":
      return "down";
    case "suspended":
      // A turned-off Render free-tier app: surfaced distinctly (never collapsed
      // to operational) and counted as an outage in computeOverall.
      return "suspended";
    case "maintenance":
      return "maintenance";
    case "scheduled_off":
      // Outside the operating schedule: reported as such, never as
      // operational. computeOverall keeps it out of the outage count.
      return "scheduled_off";
    default:
      // unknown / warming_up / paused - nothing meaningful to show publicly.
      return "unknown";
  }
}

/**
 * How a service counts toward the page banner. An SSL certificate or domain
 * inside its expiry warning window is `degraded` on its own row ("renew
 * soon"), but the service itself works, so it doesn't turn the whole page
 * "Degraded" for visitors. Expired is down and counts as usual. PURE.
 */
export function bannerState(type: MonitorType, state: PublicServiceState): PublicServiceState {
  return state === "degraded" && (type === "cert" || type === "domain") ? "operational" : state;
}

/** Format an epoch-ms instant as a UTC YYYY-MM-DD string. */
function utcDateString(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Round a percentage to 3 decimal places. */
function roundPct(pct: number): number {
  return Math.round(pct * 1000) / 1000;
}

/** Minimal shape of a daily `summaries` row needed for the public page. */
interface DaySummaryRow {
  bucket_start: number;
  checks: number;
  ok_checks: number;
}

/**
 * Pure reducer: turn daily summary rows into the 90-day uptime % and the bar
 * strip (one entry per UTC day, oldest first). Days with no data are emitted as
 * `{ uptimePct: null, state: "none" }`; the headline figure is null when there
 * is no data at all, so a service that was never checked shows "No data yet"
 * rather than a 100% it never earned.
 */
export function computeUptimeAndBars(
  rows: DaySummaryRow[],
  now: number,
): { uptime90d: number | null; bars: PublicBar[] } {
  const byDate = new Map<string, { checks: number; ok: number }>();
  let totalChecks = 0;
  let totalOk = 0;

  for (const r of rows) {
    const key = utcDateString(r.bucket_start);
    const agg = byDate.get(key) ?? { checks: 0, ok: 0 };
    agg.checks += r.checks;
    agg.ok += r.ok_checks;
    byDate.set(key, agg);
    totalChecks += r.checks;
    totalOk += r.ok_checks;
  }

  const bars: PublicBar[] = [];
  for (let i = BAR_DAYS - 1; i >= 0; i--) {
    const date = utcDateString(now - i * DAY_MS);
    const agg = byDate.get(date);
    if (!agg || agg.checks <= 0) {
      bars.push({ date, uptimePct: null, state: "none" });
      continue;
    }
    const pct = (agg.ok / agg.checks) * 100;
    const state: PublicBar["state"] =
      agg.ok <= 0 ? "down" : agg.ok >= agg.checks ? "up" : "degraded";
    bars.push({ date, uptimePct: roundPct(pct), state });
  }

  const uptime90d = totalChecks > 0 ? roundPct((totalOk / totalChecks) * 100) : null;
  return { uptime90d, bars };
}

// ---------------------------------------------------------------------------
// DB readers (each selects ONLY public-safe columns).
// ---------------------------------------------------------------------------

interface PublicStateRow {
  monitor_id: string;
  state: MonitorState;
  state_since: number | null;
  last_duration_ms: number | null;
  last_checked_at: number | null;
}

/** Daily summary counters for these monitors over the trailing 90 days, in one query, by monitor. */
async function loadDaySummaries(
  env: Env,
  monitorIds: string[],
  sinceMs: number,
  now: number,
): Promise<Map<string, DaySummaryRow[]>> {
  const byMonitor = new Map<string, DaySummaryRow[]>();
  if (monitorIds.length === 0) return byMonitor;
  const res = await env.DB.prepare(
    `SELECT monitor_id, bucket_start, checks, ok_checks
       FROM summaries
      WHERE monitor_id ${IN_JSON_LIST}
        AND period = 'day'
        AND bucket_start >= ?
        AND bucket_start <= ?`,
  )
    .bind(jsonList(monitorIds), sinceMs, now)
    .all<DaySummaryRow & { monitor_id: string }>();
  for (const { monitor_id, ...row } of res.results ?? []) {
    const rows = byMonitor.get(monitor_id);
    if (rows) rows.push(row);
    else byMonitor.set(monitor_id, [row]);
  }
  return byMonitor;
}

/** Project a maintenance window to its public shape (admin message only). */
function toPublicMaint(w: MaintenanceWindow): PublicMaint {
  return {
    message: w.publicMessage ?? "",
    startsAt: w.startsAt,
    endsAt: w.endsAt,
  };
}

/**
 * Load active + upcoming maintenance windows that carry a public message. Uses
 * the recurrence-aware `publicMaintenance` helper (via `isWindowActiveAt`) so a
 * weekly window is only "active" during its actual recurring slot, not for the
 * whole multi-month envelope. Only `public_message` (never `private_notes`) is
 * exposed; empty messages are dropped.
 *
 * Per-page scoping: a `global` window is relevant to every page, but a
 * `monitors`-scoped window is shown only when at least one of its monitors is on
 * this page (`pageMonitorIds`). This mirrors the incident scoping so a window
 * about a monitor that isn't on this page can never surface on it.
 */
async function loadMaintenance(
  env: Env,
  now: number,
  pageMonitorIds: Set<string>,
): Promise<{ active: PublicMaint[]; upcoming: PublicMaint[] }> {
  const { active, upcoming } = await publicMaintenance(env, now);
  const hasMessage = (w: MaintenanceWindow) =>
    w.publicMessage != null && w.publicMessage !== "";
  const onPage = (w: MaintenanceWindow) =>
    w.scope === "global" ||
    (w.monitorIds ?? []).some((id) => pageMonitorIds.has(id));
  return {
    active: active.filter(hasMessage).filter(onPage).map(toPublicMaint),
    upcoming: upcoming
      .filter(hasMessage)
      .filter(onPage)
      .map(toPublicMaint)
      .slice(0, UPCOMING_MAINT_LIMIT),
  };
}

/** Public-safe columns of an `incidents` row (no error/notes/title/url). */
interface PublicIncidentRow {
  id: string;
  monitor_id: string;
  started_at: number;
  resolved_at: number | null;
  duration_seconds: number | null;
  public_message: string | null;
}

/**
 * Project an incident row to its public shape. The service is named only if its
 * monitor is itself public; otherwise it is anonymized to "A service" so the
 * incident can still appear without leaking which internal service it belongs
 * to. The title is rebuilt from the public name (the stored title embeds the
 * internal monitor name) and the body is the admin-authored public message.
 */
function toPublicIncident(
  row: PublicIncidentRow,
  publicNames: Map<string, string>,
  updates: readonly IncidentUpdate[] = [],
): PublicIncident {
  const named = publicNames.get(row.monitor_id);
  const monitorName = named ?? "A service";
  return {
    id: row.id,
    title: `${monitorName} incident`,
    message: row.public_message ?? "",
    startedAt: row.started_at,
    resolvedAt: row.resolved_at,
    durationSeconds: row.duration_seconds,
    monitorName,
    // Only the posted copy and when: never who posted it or when it was edited.
    updates: updates.map((u) => ({ id: u.id, status: u.status, message: u.message, at: u.postedAt })),
  };
}

/**
 * Load the public incidents (active + recent-resolved) for exactly the monitors
 * on this page. The `monitor_id IN (...)` clause is the redaction boundary: an
 * incident for a monitor that isn't on this page can never appear on it, even if
 * that incident is itself flagged public. Only public-safe columns are selected
 * (never `error`, `title`, or notes). `LIMIT 10` is applied per page to the
 * resolved list, preserving the original semantics. The ids travel as one JSON
 * parameter (db/sql-list.ts), so a page of any size fits D1's 100-parameter
 * limit. An empty page short-circuits: there is nothing to return.
 */
async function loadPublicIncidents(
  env: Env,
  monitorIds: string[],
): Promise<{ active: PublicIncidentRow[]; recent: PublicIncidentRow[] }> {
  if (monitorIds.length === 0) return { active: [], recent: [] };
  const ids = jsonList(monitorIds);
  const [activeRes, recentRes] = await Promise.all([
    env.DB.prepare(
      `SELECT id, monitor_id, started_at, resolved_at, duration_seconds, public_message
         FROM incidents
        WHERE public = 1 AND status = 'open' AND monitor_id ${IN_JSON_LIST}
        ORDER BY started_at DESC`,
    )
      .bind(ids)
      .all<PublicIncidentRow>(),
    env.DB.prepare(
      `SELECT id, monitor_id, started_at, resolved_at, duration_seconds, public_message
         FROM incidents
        WHERE public = 1 AND status = 'resolved' AND monitor_id ${IN_JSON_LIST}
        ORDER BY resolved_at DESC
        LIMIT ?`,
    )
      .bind(ids, RECENT_INCIDENT_LIMIT)
      .all<PublicIncidentRow>(),
  ]);
  return { active: activeRes.results ?? [], recent: recentRes.results ?? [] };
}

// ---------------------------------------------------------------------------
// Page resolution (PRD §16 - multiple per-category status pages).
//
// A request may target a specific published page via `?slug=`; otherwise it gets
// the single default page. Either way we normalize to a `ResolvedPage`: the
// branding block (identical wire shape to the legacy settings-driven page so the
// SPA needs no change), the kill-switch `enabled` flag, and the monitor-include
// config that drives per-page filtering. When no `status_pages` row exists (a
// fresh install or a test env that only seeds legacy `status_page_*` settings) we
// synthesize a default page from those settings so nothing regresses.
// ---------------------------------------------------------------------------

interface ResolvedPageBranding {
  name: string;
  description: string | null;
  logo: string | null;
  accent: string;
  theme: string;
  homepage: string | null;
  footer: string | null;
  attribution: boolean;
}

interface ResolvedPage {
  page: ResolvedPageBranding;
  enabled: boolean;
  include: {
    includeMode: IncludeMode;
    categoryIds: string[];
    monitorIds: string[];
  };
}

/** Map a persisted `status_pages` row to a ResolvedPage (branding + include). */
function fromRecord(row: StatusPageRecord): ResolvedPage {
  return {
    page: {
      name: row.name,
      description: row.description,
      logo: row.logo,
      accent: row.accent ?? "#6d8bff",
      theme: row.theme ?? "dark",
      homepage: row.homepage,
      footer: row.footer,
      attribution: row.attribution,
    },
    enabled: row.enabled,
    include: {
      includeMode: row.includeMode,
      categoryIds: row.categoryIds,
      monitorIds: row.monitorIds,
    },
  };
}

/** Legacy fallback: synthesize the default page from `status_page_*` settings. */
async function fromSettings(env: Env): Promise<ResolvedPage> {
  const [
    name,
    description,
    logo,
    accent,
    theme,
    homepage,
    footer,
    attributionRaw,
    enabledRaw,
  ] = await Promise.all([
    getSetting(env, "status_page_name"),
    getSetting(env, "status_page_description"),
    getSetting(env, "status_page_logo"),
    getSetting(env, "status_page_accent"),
    getSetting(env, "status_page_theme"),
    getSetting(env, "status_page_homepage"),
    getSetting(env, "status_page_footer"),
    getSetting(env, "status_page_attribution"),
    getSetting(env, "status_page_enabled"),
  ]);
  return {
    page: {
      name: name ?? "OpenPing",
      description: description ?? null,
      logo: logo ?? null,
      accent: accent ?? "#6d8bff",
      theme: theme ?? "dark",
      homepage: homepage ?? null,
      footer: footer ?? null,
      attribution: attributionRaw == null ? true : attributionRaw === "true",
    },
    enabled: enabledRaw === "true",
    // Legacy single page shows every visible monitor (current behavior).
    include: { includeMode: "all", categoryIds: [], monitorIds: [] },
  };
}

/**
 * Resolve the page for this request. Returns "not_found" only when an explicit
 * `?slug=` was given that matches no page (so a bad slug is a hard 404, never a
 * silent fallthrough to the default page - that would leak the wrong page's
 * monitors).
 */
async function resolvePage(
  env: Env,
  slug: string | undefined,
): Promise<ResolvedPage | "not_found"> {
  if (slug != null) {
    const row = await getStatusPageBySlug(env, slug);
    return row ? fromRecord(row) : "not_found";
  }
  const def = await getDefaultPage(env);
  return def ? fromRecord(def) : fromSettings(env);
}

// ---------------------------------------------------------------------------
// GET /status - the entire public status page payload.
// ---------------------------------------------------------------------------

/**
 * Pages built in the last STATUS_CACHE_SECONDS, kept in this Worker's memory:
 * the Cache-Control header alone doesn't stop many visitors at once from each
 * costing a full build. The key is the page's own settings, read on every
 * request, so turning a page off or changing it shows at once. Per database
 * binding, so nothing is ever shared between installs.
 */
const builtPages = new WeakMap<object, Map<string, { at: number; body: object }>>();

/** Forgets the pages kept for this install (tests change data and look again at once). */
export function forgetBuiltPages(env: Env): void {
  builtPages.delete(env.DB);
}

publicStatus.get("/status", async (c) => {
  const env = c.env;
  const now = Date.now();

  // Let the CDN serve repeat hits; applies to both the disabled early-return
  // below and the full payload.
  c.header("Cache-Control", `public, max-age=${STATUS_CACHE_SECONDS}`);

  // --- Resolve the target page (by ?slug=, else the default page) ---
  const resolved = await resolvePage(env, c.req.query("slug"));
  if (resolved === "not_found") {
    return c.json({ error: "not_found" }, 404);
  }
  const { page, enabled, include } = resolved;

  // Enforce the operator's kill switch server-side: when the status page is not
  // explicitly enabled, expose nothing but the page name. None of the work
  // below (services, uptime, incidents, maintenance) runs or is returned.
  if (!enabled) {
    return c.json({ enabled: false, page: { name: page.name } });
  }

  const pages = builtPages.get(env.DB) ?? new Map<string, { at: number; body: object }>();
  builtPages.set(env.DB, pages);
  for (const [key, built] of pages) if (now - built.at >= STATUS_CACHE_SECONDS * 1000) pages.delete(key);
  const key = JSON.stringify([page, include]);
  const recent = pages.get(key);
  if (recent) return c.json(recent.body);

  // --- Visible monitors, then narrowed to the ones on THIS page ---
  const visible = (await listMonitors(env)).filter(
    (m) => m.public?.visible === true,
  );
  const pageMonitors = selectPageMonitors(include, visible);
  const pageMonitorIds = pageMonitors.map((m) => m.id);
  const pageMonitorIdSet = new Set(pageMonitorIds);

  // Current state per monitor (no last_error / no last_status_code).
  const stateRes = await env.DB.prepare(
    `SELECT monitor_id, state, state_since, last_duration_ms, last_checked_at FROM monitor_state`,
  ).all<PublicStateRow>();
  const stateMap = new Map<string, PublicStateRow>(
    (stateRes.results ?? []).map((s) => [s.monitor_id, s]),
  );

  // Public display name per on-page monitor (for incident attribution). Scoped
  // to this page's monitors - incidents are queried against the same set.
  const publicNames = new Map<string, string>();
  for (const m of pageMonitors) {
    publicNames.set(m.id, m.public.name || m.name);
  }

  // --- Build services (with grouping metadata carried alongside) ---
  const daySummaries = await loadDaySummaries(
    env,
    pageMonitors.filter((m) => m.public.showUptime).map((m) => m.id),
    now - BAR_DAYS * DAY_MS,
    now,
  );
  let updatedAt = 0;
  const built = pageMonitors.map((m) => {
    const st = stateMap.get(m.id);
    if (st?.last_checked_at != null && st.last_checked_at > updatedAt) {
      updatedAt = st.last_checked_at;
    }
    const pub = m.public;
    const state = mapPublicState(st?.state ?? "unknown");

    let uptime90d: number | null = null;
    let bars: PublicBar[] = [];
    if (pub.showUptime) {
      const computed = computeUptimeAndBars(daySummaries.get(m.id) ?? [], now);
      uptime90d = computed.uptime90d;
      bars = computed.bars;
    }

    const service: PublicService = {
      id: m.id,
      name: m.public.name || m.name,
      description: pub.description ?? null,
      state,
      showUptime: pub.showUptime,
      uptime90d,
      latestMs: pub.showResponseTime ? (st?.last_duration_ms ?? null) : null,
      since:
        state === "scheduled_off"
          ? (st?.state_since ?? st?.last_checked_at ?? null)
          : null,
      bars,
    };

    const group = pub.group && pub.group.length > 0 ? pub.group : null;
    return { service, group, sortOrder: pub.sortOrder ?? 0, banner: bannerState(m.type, state) };
  });
  if (updatedAt === 0) updatedAt = now;

  // --- Group + sort (services by sortOrder then name; null group last) ---
  const groupMap = new Map<
    string | null,
    { service: PublicService; sortOrder: number }[]
  >();
  for (const item of built) {
    const arr = groupMap.get(item.group) ?? [];
    arr.push({ service: item.service, sortOrder: item.sortOrder });
    groupMap.set(item.group, arr);
  }
  const groups = [...groupMap.entries()]
    .map(([groupName, arr]) => {
      arr.sort(
        (a, b) =>
          a.sortOrder - b.sortOrder ||
          a.service.name.localeCompare(b.service.name),
      );
      return {
        name: groupName,
        services: arr.map((x) => x.service),
        minSortOrder: Math.min(...arr.map((x) => x.sortOrder)),
      };
    })
    .sort((a, b) => {
      if (a.name === null) return 1;
      if (b.name === null) return -1;
      return a.minSortOrder - b.minSortOrder || a.name.localeCompare(b.name);
    })
    .map((g) => ({ name: g.name, services: g.services }));

  // --- Maintenance + overall banner (scoped to this page's monitors) ---
  const maintenance = await loadMaintenance(env, now, pageMonitorIdSet);
  const overall = computeOverall(
    built.map((b) => ({ state: b.banner })),
    maintenance.active.length > 0,
    await isMonitoringDelayed(env, now),
  );

  // --- Public incidents (public=1 AND on this page; safe columns only) ---
  // Their updates are looked up only by the ids of incidents that passed that
  // boundary, so an update can never surface for a private incident.
  const incidents = await loadPublicIncidents(env, pageMonitorIds);
  const updates = await updatesForIncidents(
    env,
    [...incidents.active, ...incidents.recent].map((r) => r.id),
  );
  const activeIncidents = incidents.active.map((r) =>
    toPublicIncident(r, publicNames, updates.get(r.id)),
  );
  const recentIncidents = incidents.recent.map((r) =>
    toPublicIncident(r, publicNames, updates.get(r.id)),
  );

  const body = { page, enabled, overall, updatedAt, groups, activeIncidents, recentIncidents, maintenance };
  pages.set(key, { at: now, body });
  return c.json(body);
});

// ---------------------------------------------------------------------------
// Feed data (routes/feeds.ts): the same page resolution and privacy boundary as
// GET /status, for the RSS and Atom feeds.
// ---------------------------------------------------------------------------

/** How many incidents a feed lists, newest first. */
export const FEED_INCIDENT_LIMIT = 50;

export interface PublicFeedData {
  page: { name: string; description: string | null };
  /** Public incidents on this page, newest first, each with its updates. */
  incidents: PublicIncident[];
}

/**
 * Everything a status page feed shows: the page's name and its public
 * incidents with their updates. "not_found" for an unknown slug and for a page
 * that is turned off, so a feed never reveals more than the page itself.
 */
export async function loadPublicFeed(
  env: Env,
  slug: string | undefined,
): Promise<PublicFeedData | "not_found"> {
  const resolved = await resolvePage(env, slug);
  if (resolved === "not_found" || !resolved.enabled) return "not_found";

  const visible = (await listMonitors(env)).filter((m) => m.public?.visible === true);
  const pageMonitors = selectPageMonitors(resolved.include, visible);
  const page = { name: resolved.page.name, description: resolved.page.description };
  if (pageMonitors.length === 0) return { page, incidents: [] };

  const publicNames = new Map(pageMonitors.map((m) => [m.id, m.public.name || m.name]));
  const ids = pageMonitors.map((m) => m.id);
  const res = await env.DB.prepare(
    `SELECT id, monitor_id, started_at, resolved_at, duration_seconds, public_message
       FROM incidents
      WHERE public = 1 AND monitor_id ${IN_JSON_LIST}
      ORDER BY started_at DESC
      LIMIT ?`,
  )
    .bind(jsonList(ids), FEED_INCIDENT_LIMIT)
    .all<PublicIncidentRow>();
  const rows = res.results ?? [];
  const updates = await updatesForIncidents(env, rows.map((r) => r.id));
  return {
    page,
    incidents: rows.map((r) => toPublicIncident(r, publicNames, updates.get(r.id))),
  };
}

// ---------------------------------------------------------------------------
// GET /badge.svg - a shields.io-style status badge (bonus).
//
// Emits ONLY the aggregate banner state (the same `overall` value the status
// page derives) - no service names, config, tokens, or errors. Honours the
// `status_page_enabled` kill switch (renders a neutral "unknown" badge when the
// status page is off). Safe to embed with a plain <img>, which is not subject to
// frame-ancestors/X-Frame-Options.
// ---------------------------------------------------------------------------

const BADGE_META: Record<OverallStatus | "unknown", { label: string; color: string }> = {
  operational: { label: "operational", color: "#2fbf6e" },
  degraded: { label: "degraded", color: "#f5a524" },
  partial_outage: { label: "partial outage", color: "#f0b429" },
  major_outage: { label: "major outage", color: "#ef4757" },
  maintenance: { label: "maintenance", color: "#8b8bf5" },
  // Overridden to "off hours" when the page has services and all are off.
  all_off: { label: "no services", color: "#64748b" },
  awaiting_data: { label: "no data yet", color: "#64748b" },
  delayed: { label: "monitoring delayed", color: "#64748b" },
  unknown: { label: "unknown", color: "#64748b" },
};

/** Escape the small set of characters that are unsafe inside SVG text/XML. */
function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** A safe hex color (#RGB or #RRGGBB) or null. Guards SVG attribute injection. */
function sanitizeHexColor(raw: string | undefined): string | null {
  if (!raw) return null;
  const withHash = raw[0] === "#" ? raw : `#${raw}`;
  return /^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/.test(withHash) ? withHash : null;
}

/** Build a minimal flat "label | value" SVG badge (shields.io style). */
function renderBadge(
  label: string,
  value: string,
  color: string,
  labelColor = "#555",
): string {
  // ~6.2px per glyph is a good monospace-ish approximation for 11px text.
  const charW = 6.2;
  const pad = 6;
  const labelW = Math.round(label.length * charW + pad * 2);
  const valueW = Math.round(value.length * charW + pad * 2);
  const total = labelW + valueW;
  const labelX = (labelW / 2) * 10;
  const valueX = (labelW + valueW / 2) * 10;
  const labelTextW = (label.length * charW) * 10;
  const valueTextW = (value.length * charW) * 10;
  const l = escapeXml(label);
  const v = escapeXml(value);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${l}: ${v}">
  <title>${l}: ${v}</title>
  <linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>
  <clipPath id="r"><rect width="${total}" height="20" rx="3" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelW}" height="20" fill="${labelColor}"/>
    <rect x="${labelW}" width="${valueW}" height="20" fill="${color}"/>
    <rect width="${total}" height="20" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="110" text-rendering="geometricPrecision">
    <text x="${labelX}" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)" textLength="${labelTextW}">${l}</text>
    <text x="${labelX}" y="140" transform="scale(.1)" textLength="${labelTextW}">${l}</text>
    <text x="${valueX}" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)" textLength="${valueTextW}">${v}</text>
    <text x="${valueX}" y="140" transform="scale(.1)" textLength="${valueTextW}">${v}</text>
  </g>
</svg>`;
}

publicStatus.get("/badge.svg", async (c) => {
  const env = c.env;
  const now = Date.now();

  // Badges are embedded widely (READMEs, dashboards): let the CDN absorb hits.
  c.header("Cache-Control", `public, max-age=${STATUS_CACHE_SECONDS}`);
  c.header("Content-Type", "image/svg+xml; charset=utf-8");

  const label = (c.req.query("label") ?? "status").slice(0, 40);
  // Optional branded label-side color (?labelColor=0f172a); the value side stays
  // status-colored (green/amber/red) since that carries meaning. Default gray.
  const labelColor = sanitizeHexColor(c.req.query("labelColor")) ?? "#555";

  // Same page resolution as /status. A disabled page - or a `?slug=` that matches
  // no page - renders the neutral "unknown" badge rather than breaking the <img>.
  const resolved = await resolvePage(env, c.req.query("slug"));
  if (resolved === "not_found" || !resolved.enabled) {
    const m = BADGE_META.unknown;
    return c.body(renderBadge(label, m.label, m.color, labelColor));
  }

  const visible = (await listMonitors(env)).filter(
    (mon) => mon.public?.visible === true,
  );
  const pageMonitors = selectPageMonitors(resolved.include, visible);
  const pageMonitorIdSet = new Set(pageMonitors.map((mon) => mon.id));

  const stateRes = await env.DB.prepare(
    `SELECT monitor_id, state FROM monitor_state`,
  ).all<{ monitor_id: string; state: MonitorState }>();
  const stateMap = new Map<string, MonitorState>(
    (stateRes.results ?? []).map((s) => [s.monitor_id, s.state]),
  );

  const services = pageMonitors.map((mon) => ({
    state: bannerState(mon.type, mapPublicState(stateMap.get(mon.id) ?? "unknown")),
  }));
  const maintenance = await loadMaintenance(env, now, pageMonitorIdSet);
  const overall = computeOverall(
    services,
    maintenance.active.length > 0,
    await isMonitoringDelayed(env, now),
  );

  const m = BADGE_META[overall];
  const value = overall === "all_off" && services.length > 0 ? "off hours" : m.label;
  return c.body(renderBadge(label, value, m.color, labelColor));
});
