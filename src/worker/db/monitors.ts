import type { Env } from "../types";
import { newId, randomToken, sha256hex } from "../lib/ids";
import { encryptConfig, decryptConfig } from "../lib/secret-config";
import { MONITOR_TYPES, type MonitorType } from "../../shared/states";
import { intervalSecondsOf } from "../../shared/schemas";
import type { FastCandidate } from "../../shared/check-interval";
import type {
  Assertion,
  ConfirmFailures,
  CertConfig,
  CreateMonitorInput,
  DnsConfig,
  DomainConfig,
  HeartbeatConfig,
  HttpConfig,
  NotifyPrefs,
  PublicConfig,
  Schedule,
  TcpConfig,
} from "../../shared/schemas";

/** Config shapes across every monitor type, stored as JSON in the `config` column. */
type MonitorConfig =
  | HttpConfig
  | HeartbeatConfig
  | DnsConfig
  | TcpConfig
  | DomainConfig
  | CertConfig;

/**
 * Monitor CRUD data layer. The `monitors` table stores config/schedule/
 * assertions/notify/public as JSON TEXT and booleans as 0/1 integers; this
 * module maps rows to/from a camelCase `MonitorRecord` with parsed objects.
 * Timestamps are epoch milliseconds. Polled monitors (http/dns/tcp/domain) run
 * on a fixed interval (720s); heartbeat monitors derive interval/grace from
 * their config.
 */

export interface MonitorRecord {
  id: string;
  type: MonitorType;
  name: string;
  enabled: boolean;
  paused: boolean;
  intervalSeconds: number;
  graceSeconds: number | null;
  /** Re-check a failure before opening an incident (polled types only). */
  confirmFailures: ConfirmFailures;
  config: MonitorConfig;
  schedule: Schedule;
  assertions: Assertion[];
  notify: NotifyPrefs;
  public: PublicConfig;
  categoryId: string | null;
  heartbeatToken: string | null;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

/** Raw shape of a `monitors` row as returned by D1. */
export interface MonitorRow {
  id: string;
  type: string;
  name: string;
  enabled: number;
  paused: number;
  interval_seconds: number;
  grace_seconds: number | null;
  /** 'retry' | 'off'; NULL (rows before migration 0014) means 'retry'. */
  confirm_failures?: string | null;
  config: string;
  schedule: string;
  assertions: string | null;
  notify: string | null;
  public: string | null;
  category_id: string | null;
  heartbeat_token: string | null;
  heartbeat_token_hash: string | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

/** Parse a JSON column, falling back to a sensible empty on null/corrupt data. */
function parseJson<T>(raw: string | null, fallback: T): T {
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const DEFAULT_NOTIFY: NotifyPrefs = { channels: [] };
const DEFAULT_PUBLIC: PublicConfig = {
  visible: false,
  sortOrder: 0,
  showUptime: true,
  showResponseTime: false,
  showIncidentDetails: true,
};

/**
 * Parse the stored public config. Monitors saved before `showScheduledOff` was
 * removed still carry it in their JSON; drop it so the API never returns a
 * setting that no longer does anything (and the editor can't round-trip it).
 */
function readPublic(raw: string | null): PublicConfig {
  const parsed = parseJson<PublicConfig & { showScheduledOff?: unknown }>(
    raw,
    DEFAULT_PUBLIC,
  );
  if (parsed === null || typeof parsed !== "object") return DEFAULT_PUBLIC;
  const { showScheduledOff: _removed, ...rest } = parsed;
  return rest;
}

/** Map a raw row to a typed record, parsing JSON and coercing 0/1 to booleans. */
function rowToMonitor(row: MonitorRow): MonitorRecord {
  return {
    id: row.id,
    // Validate against the known set; fall back to "http" for an unknown/corrupt
    // value so a bad row can't produce an off-union `type`.
    type: (MONITOR_TYPES as readonly string[]).includes(row.type)
      ? (row.type as MonitorType)
      : "http",
    name: row.name,
    enabled: row.enabled !== 0,
    paused: row.paused !== 0,
    intervalSeconds: row.interval_seconds,
    graceSeconds: row.grace_seconds ?? null,
    confirmFailures: row.confirm_failures === "off" ? "off" : "retry",
    config: parseJson<MonitorConfig>(row.config, {} as MonitorConfig),
    schedule: parseJson<Schedule>(row.schedule, { mode: "always" }),
    assertions: parseJson<Assertion[]>(row.assertions, []),
    notify: parseJson<NotifyPrefs>(row.notify, DEFAULT_NOTIFY),
    public: readPublic(row.public),
    categoryId: row.category_id ?? null,
    heartbeatToken: row.heartbeat_token,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function decryptRecord(env: Env, rec: MonitorRecord): Promise<MonitorRecord> {
  rec.config = (await decryptConfig(
    env,
    rec.config as Record<string, unknown>,
  )) as MonitorRecord["config"];
  return rec;
}

/** Every monitor, in display order (for a caller that batches its reads). */
export function listMonitorsStatement(env: Env): D1PreparedStatement {
  return env.DB.prepare("SELECT * FROM monitors ORDER BY sort_order, created_at");
}

/** Decode (and decrypt) the rows of {@link listMonitorsStatement}. */
export function monitorsFromRows(env: Env, rows: MonitorRow[]): Promise<MonitorRecord[]> {
  return Promise.all(rows.map((r) => decryptRecord(env, rowToMonitor(r))));
}

export async function listMonitors(env: Env): Promise<MonitorRecord[]> {
  const res = await listMonitorsStatement(env).all<MonitorRow>();
  return monitorsFromRows(env, res.results ?? []);
}

/**
 * What effectiveIntervals needs of every monitor (lib/monitor-intervals.ts),
 * without reading or decrypting their configs.
 */
export async function listIntervalCandidates(env: Env): Promise<FastCandidate[]> {
  const res = await env.DB.prepare(
    "SELECT id, type, interval_seconds, created_at, paused, enabled FROM monitors",
  ).all<{ id: string; type: string; interval_seconds: number; created_at: number; paused: number; enabled: number }>();
  return (res.results ?? []).map((r) => ({
    id: r.id,
    type: r.type,
    intervalSeconds: r.interval_seconds,
    createdAt: r.created_at,
    paused: r.paused === 1,
    enabled: r.enabled === 1,
  }));
}

export async function getMonitor(
  env: Env,
  id: string,
): Promise<MonitorRecord | null> {
  const row = await env.DB.prepare("SELECT * FROM monitors WHERE id = ?")
    .bind(id)
    .first<MonitorRow>();
  return row ? decryptRecord(env, rowToMonitor(row)) : null;
}

/** Look up a heartbeat monitor by its ingestion token (for /hb/:token). */
export async function getMonitorByHeartbeatToken(
  env: Env,
  token: string,
): Promise<MonitorRecord | null> {
  const tokenHash = await sha256hex(token);
  let row = await env.DB.prepare(
    "SELECT * FROM monitors WHERE heartbeat_token_hash = ? AND type = 'heartbeat'",
  )
    .bind(tokenHash)
    .first<MonitorRow>();

  // Tokens created before the hash column was introduced remain valid. Once a
  // legacy token proves possession, replace it with its hash so later reads and
  // database backups no longer expose the bearer credential.
  if (!row) {
    row = await env.DB.prepare(
      "SELECT * FROM monitors WHERE heartbeat_token = ? AND type = 'heartbeat'",
    )
      .bind(token)
      .first<MonitorRow>();
    if (row) {
      await env.DB.prepare(
        `UPDATE monitors
         SET heartbeat_token_hash = ?, heartbeat_token = NULL, updated_at = ?
         WHERE id = ? AND heartbeat_token = ?`,
      )
        .bind(tokenHash, Date.now(), row.id, token)
        .run();
      row.heartbeat_token = null;
      row.heartbeat_token_hash = tokenHash;
    }
  }
  return row ? decryptRecord(env, rowToMonitor(row)) : null;
}

/** Replace a heartbeat monitor's ingestion token and return the raw value once. */
export async function rotateHeartbeatToken(
  env: Env,
  id: string,
): Promise<string | null> {
  const rawToken = randomToken(18);
  const result = await env.DB.prepare(
    `UPDATE monitors
     SET heartbeat_token = NULL, heartbeat_token_hash = ?, updated_at = ?
     WHERE id = ? AND type = 'heartbeat'`,
  )
    .bind(await sha256hex(rawToken), Date.now(), id)
    .run();
  return result.meta.changes > 0 ? rawToken : null;
}

/**
 * The writes that create a monitor, for a caller that batches them. All of them
 * must run in one transaction (one `batch`): a monitor without its
 * monitor_state row would be permanently un-checkable, because every other code
 * path only UPDATEs monitor_state (0 rows when absent). `heartbeatToken` is a
 * heartbeat's raw ingestion token, which D1 stores only as a hash: it can't be
 * read again later. Monitors are listed in the order of `now`, so give each of
 * several its own.
 */
export async function createMonitorStatements(
  env: Env,
  input: CreateMonitorInput,
  { now = Date.now(), paused = false }: { now?: number; paused?: boolean } = {},
): Promise<{ id: string; heartbeatToken: string | null; statements: D1PreparedStatement[] }> {
  const id = newId("mon");
  const heartbeatToken = input.type === "heartbeat" ? randomToken(18) : null;
  const heartbeatTokenHash = heartbeatToken
    ? await sha256hex(heartbeatToken)
    : null;
  const intervalSeconds = intervalSecondsOf(input);
  const graceSeconds =
    input.type === "heartbeat" ? input.config.graceSeconds : null;
  const assertions = input.type === "http" ? input.assertions : null;
  const storedConfig = await encryptConfig(
    env,
    input.type,
    input.config as Record<string, unknown>,
  );

  const statements = [
    env.DB.prepare(
      `INSERT INTO monitors (
         id, type, name, enabled, paused, interval_seconds, grace_seconds, confirm_failures,
         config, schedule, assertions, notify, public, category_id, heartbeat_token,
         heartbeat_token_hash, sort_order, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      input.type,
      input.name,
      input.enabled ? 1 : 0,
      paused ? 1 : 0,
      intervalSeconds,
      graceSeconds,
      input.confirmFailures,
      JSON.stringify(storedConfig),
      JSON.stringify(input.schedule),
      assertions == null ? null : JSON.stringify(assertions),
      JSON.stringify(input.notify),
      JSON.stringify(input.public),
      input.categoryId ?? null,
      null,
      heartbeatTokenHash,
      0,
      now,
      now,
    ),
    env.DB.prepare(
      `INSERT INTO monitor_state (
         monitor_id, state, state_since, consecutive_failures,
         consecutive_successes, next_check_at, updated_at
       ) VALUES (?, 'unknown', ?, 0, 0, ?, ?)`,
    ).bind(id, now, now, now),
  ];
  return { id, heartbeatToken, statements };
}

export async function createMonitor(
  env: Env,
  input: CreateMonitorInput,
): Promise<MonitorRecord> {
  const { id, heartbeatToken, statements } = await createMonitorStatements(env, input);
  await env.DB.batch(statements);

  const created = await getMonitor(env, id);
  if (!created) throw new Error("createMonitor: failed to read back inserted row");
  // The raw token is returned only by this creation response. It is never
  // recoverable from D1 after the request completes.
  created.heartbeatToken = heartbeatToken;
  return created;
}

/**
 * Replace a monitor's settings; null when there is no such monitor. The config
 * is stored exactly as given: the caller has already filled in the credentials
 * an edit left unchanged (`keepStoredSecrets`, routes/monitors.ts).
 */
export async function updateMonitor(
  env: Env,
  id: string,
  input: CreateMonitorInput,
): Promise<MonitorRecord | null> {
  const existing = await getMonitor(env, id);
  if (!existing) return null;

  const now = Date.now();
  const intervalSeconds = intervalSecondsOf(input);
  const graceSeconds =
    input.type === "heartbeat" ? input.config.graceSeconds : null;
  const assertions = input.type === "http" ? input.assertions : null;
  const storedConfig = await encryptConfig(
    env,
    input.type,
    input.config as Record<string, unknown>,
  );

  // Full replace of mutable fields; id, heartbeat_token, created_at and
  // sort_order are preserved (type is immutable, enforced at the route layer).
  const update = env.DB.prepare(
    `UPDATE monitors SET
       name = ?, enabled = ?, interval_seconds = ?, grace_seconds = ?, confirm_failures = ?,
       config = ?, schedule = ?, assertions = ?, notify = ?, public = ?,
       category_id = ?, updated_at = ?
     WHERE id = ?`,
  )
    .bind(
      input.name,
      input.enabled ? 1 : 0,
      intervalSeconds,
      graceSeconds,
      input.confirmFailures,
      JSON.stringify(storedConfig),
      JSON.stringify(input.schedule),
      assertions == null ? null : JSON.stringify(assertions),
      JSON.stringify(input.notify),
      JSON.stringify(input.public),
      input.categoryId ?? null,
      now,
      id,
    );
  const comesBackOn = input.type === "heartbeat" && !existing.enabled && input.enabled;
  await env.DB.batch([update, ...(comesBackOn ? [restartHeartbeatStatement(env, id, now)] : [])]);

  return getMonitor(env, id);
}

export async function setPaused(
  env: Env,
  id: string,
  paused: boolean,
): Promise<MonitorRecord | null> {
  const existing = await getMonitor(env, id);
  if (!existing) return null;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE monitors SET paused = ?, updated_at = ? WHERE id = ?").bind(paused ? 1 : 0, now, id),
    ...(existing.paused && !paused && existing.type === "heartbeat" ? [restartHeartbeatStatement(env, id, now)] : []),
  ]);
  return getMonitor(env, id);
}

/**
 * Give a heartbeat monitor that comes back on (resumed, or enabled again) a
 * whole interval from now to ping: no beat was expected while it was off, so
 * its last one says nothing about whether the job runs.
 */
function restartHeartbeatStatement(env: Env, id: string, now: number): D1PreparedStatement {
  return env.DB.prepare(
    "UPDATE monitor_state SET last_beat_at = ?, updated_at = ? WHERE monitor_id = ? AND last_beat_at IS NOT NULL",
  ).bind(now, now, id);
}

export async function deleteMonitor(env: Env, id: string): Promise<void> {
  // Explicit cascading delete (child → parent) so removal works regardless of
  // whether FK enforcement is active. Batched so it runs as one transaction.
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM incident_events WHERE incident_id IN (SELECT id FROM incidents WHERE monitor_id = ?)",
    ).bind(id),
    env.DB.prepare("DELETE FROM incidents WHERE monitor_id = ?").bind(id),
    env.DB.prepare("DELETE FROM samples WHERE monitor_id = ?").bind(id),
    env.DB.prepare("DELETE FROM status_intervals WHERE monitor_id = ?").bind(id),
    env.DB.prepare("DELETE FROM summaries WHERE monitor_id = ?").bind(id),
    env.DB.prepare("DELETE FROM monitor_state WHERE monitor_id = ?").bind(id),
    // Purge any queued/failed deliveries for this monitor so a "down" alert
    // can't fire for a monitor that no longer exists (migration 0004 added the
    // monitor_id column that makes this correlation possible).
    env.DB.prepare("DELETE FROM notification_outbox WHERE monitor_id = ?").bind(id),
    env.DB.prepare("DELETE FROM monitors WHERE id = ?").bind(id),
  ]);
}
