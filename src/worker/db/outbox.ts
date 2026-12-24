import type { Env } from "../types";
import { newId } from "../lib/ids";
import { decryptValue, encryptValue, isCiphertext } from "../lib/crypto";

/**
 * Notification outbox (PRD §12). Every notification we intend to deliver is
 * first written here as a durable, per-channel delivery record, then drained by
 * the scheduler. Each row tracks its own `status`, `attempts` and
 * `next_attempt_at`, so a flaky channel retries independently of the others and
 * is eventually parked as `dead` once it exhausts `maxAttempts` (the
 * dispatcher keeps trying a failing provider for a day).
 *
 * Idempotency is enforced by the UNIQUE `event_key`: re-enqueuing the same key
 * (e.g. a scheduler that re-runs after a crash) is a no-op via
 * `ON CONFLICT DO NOTHING`. `payload` is encrypted when MASTER_KEY is configured,
 * while legacy plaintext JSON remains readable. All timestamps are epoch milliseconds.
 */

/** Base retry delay (30s) and ceiling (1h) for exponential backoff. */
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 3_600_000;

/** Max length of a stored `last_error` string (defensive truncation). */
const MAX_ERROR_LEN = 500;

export interface OutboxEntry {
  id: string;
  eventKey: string;
  monitorId: string | null;
  channelId: string | null;
  channelType: string;
  target: string | null;
  eventType: string;
  payload: unknown;
  payloadError: string | null;
  status: string;
  attempts: number;
  nextAttemptAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Raw shape of a `notification_outbox` row as returned by D1. */
export interface OutboxRow {
  id: string;
  event_key: string;
  monitor_id: string | null;
  channel_id: string | null;
  channel_type: string;
  target: string | null;
  event_type: string;
  payload: string;
  status: string;
  attempts: number;
  next_attempt_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface ParsedPayload {
  value: unknown;
  error: string | null;
}

/** Decrypt protected payloads, accepting legacy plaintext JSON rows. */
async function parsePayload(env: Env, raw: string): Promise<ParsedPayload> {
  let serialized = raw;
  if (isCiphertext(raw)) {
    try {
      serialized = await decryptValue(env, raw);
    } catch {
      return { value: null, error: "payload_decryption_failed" };
    }
  }
  try {
    return { value: JSON.parse(serialized), error: null };
  } catch {
    return { value: null, error: "payload_invalid_json" };
  }
}

/** Map a raw row to a typed entry, parsing the JSON payload. */
async function rowToEntry(env: Env, row: OutboxRow): Promise<OutboxEntry> {
  const parsedPayload = await parsePayload(env, row.payload);
  return {
    id: row.id,
    eventKey: row.event_key,
    monitorId: row.monitor_id ?? null,
    channelId: row.channel_id ?? null,
    channelType: row.channel_type,
    target: row.target ?? null,
    eventType: row.event_type,
    payload: parsedPayload.value,
    payloadError: parsedPayload.error,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Enqueue one or more delivery records. Each is inserted `pending` with zero
 * attempts and `next_attempt_at = now`, so the next drain picks it up
 * immediately. Inserts are idempotent on `event_key`: a duplicate key is
 * silently dropped, making re-enqueue safe to retry.
 */
export async function enqueue(env: Env, entries: NewOutboxEntry[]): Promise<void> {
  if (entries.length === 0) return;
  await env.DB.batch(await enqueueStatements(env, entries));
}

/** One delivery to queue (see {@link enqueue}). */
export interface NewOutboxEntry {
  eventKey: string;
  monitorId?: string | null;
  channelId?: string | null;
  channelType: string;
  target?: string | null;
  eventType: string;
  payload: unknown;
}

/**
 * The inserts {@link enqueue} makes (payloads encrypted), for a caller that
 * batches them with other writes.
 */
export async function enqueueStatements(env: Env, entries: NewOutboxEntry[]): Promise<D1PreparedStatement[]> {
  const now = Date.now();
  const protectedEntries = await Promise.all(
    entries.map(async (entry) => {
      const serialized = JSON.stringify(entry.payload) ?? "null";
      return {
        entry,
        payload: env.MASTER_KEY
          ? await encryptValue(env, serialized)
          : serialized,
      };
    }),
  );
  const statements = protectedEntries.map(({ entry: e, payload }) =>
    env.DB.prepare(
      `INSERT INTO notification_outbox (
         id, event_key, monitor_id, channel_id, channel_type, target, event_type,
         payload, status, attempts, next_attempt_at, last_error,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?)
       ON CONFLICT(event_key) DO NOTHING`,
    ).bind(
      newId("out"),
      e.eventKey,
      e.monitorId ?? null,
      e.channelId ?? null,
      e.channelType,
      e.target ?? null,
      e.eventType,
      payload,
      now,
      now,
      now,
    ),
  );
  return statements;
}

/**
 * Up to `limit` records due for delivery: those `pending` (never tried) or
 * `failed` (awaiting retry) whose `next_attempt_at` has arrived. Each
 * destination takes turns (its oldest first), so a broken channel with a long
 * backlog can't crowd out the alerts of the ones that work. This reads but
 * doesn't lock: each delivery is held right before it is sent (holdForDelivery).
 * A statement, for a caller that batches it with other work.
 */
export function claimDueStatement(env: Env, now: number, limit: number): D1PreparedStatement {
  return env.DB.prepare(
    `SELECT o.* FROM (
       SELECT id, ROW_NUMBER() OVER (
                PARTITION BY channel_type, channel_id, target ORDER BY next_attempt_at, created_at, rowid) AS turn
         FROM notification_outbox
        WHERE status IN ('pending', 'failed') AND next_attempt_at <= ?
     ) d JOIN notification_outbox o ON o.id = d.id
      ORDER BY d.turn, o.next_attempt_at, o.created_at, o.rowid LIMIT ?`,
  ).bind(now, limit);
}

/**
 * How long a record being sent is held back from any other delivery pass:
 * longer than the 15 minutes Cloudflare lets a cron run live, so a pass that is
 * still sending can never have its alert sent again by the next one. Marking it
 * sent or failed ends the hold; if the pass died, it is tried again after it.
 */
export const DELIVERY_HOLD_MS = 16 * 60_000;

/**
 * Holds the records of one delivery for the pass about to send it, all of them
 * or none. False when another pass got to one of them since they were claimed
 * at `now`: leave them to it. Only what is really being sent is written, so a
 * dead channel's backlog costs no writes while it waits.
 */
export async function holdForDelivery(env: Env, target: OutboxIds, now: number): Promise<boolean> {
  const ids = typeof target === "string" ? [target] : target.ids;
  const free = `id IN (SELECT value FROM json_each(?1)) AND status IN ('pending', 'failed') AND next_attempt_at <= ?2`;
  const { results } = await env.DB.prepare(
    `UPDATE notification_outbox SET next_attempt_at = ?3
      WHERE ${free} AND (SELECT COUNT(*) FROM notification_outbox WHERE ${free}) = ?4
      RETURNING id`,
  )
    .bind(JSON.stringify(ids), now, Date.now() + DELIVERY_HOLD_MS, ids.length)
    .all();
  return (results ?? []).length > 0;
}

/**
 * Drops "it's down" alerts that failed to send and are out of date: the same
 * destination already has the recovery that came after. Without this a delayed
 * down alert could arrive after "recovered" and read as a new outage. Run it
 * right before a claim.
 */
export function supersedeStaleStatement(env: Env, now: number): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE notification_outbox
        SET status = 'suppressed', last_error = 'recovered_before_delivery', updated_at = ?
      WHERE status = 'failed' AND attempts > 0
        AND event_type IN ('down', 'heartbeat_missed', 'flapping')
        AND EXISTS (SELECT 1 FROM notification_outbox r
                     WHERE r.monitor_id = notification_outbox.monitor_id
                       AND r.event_type = 'recovered'
                       AND r.channel_type = notification_outbox.channel_type
                       AND r.channel_id IS notification_outbox.channel_id
                       AND r.target IS notification_outbox.target
                       AND r.created_at >= notification_outbox.created_at)`,
  ).bind(now);
}

/**
 * Decode the rows of {@link claimDueStatement}. A legacy plaintext payload is
 * upgraded (encrypted in place) as soon as the dispatcher claims it, all of
 * them in one round trip; the current delivery still parses the original JSON,
 * while retained sent/dead history is no longer left exposed in D1.
 */
export async function outboxEntriesFromRows(env: Env, rows: OutboxRow[]): Promise<OutboxEntry[]> {
  const legacy = env.MASTER_KEY ? rows.filter((row) => !isCiphertext(row.payload)) : [];
  if (legacy.length > 0) {
    const now = Date.now();
    const upgrades = await Promise.all(
      legacy.map(async (row) =>
        env.DB.prepare("UPDATE notification_outbox SET payload = ?, updated_at = ? WHERE id = ? AND payload = ?").bind(
          await encryptValue(env, row.payload),
          now,
          row.id,
          row.payload,
        ),
      ),
    );
    await env.DB.batch(upgrades);
  }
  return Promise.all(rows.map((row) => rowToEntry(env, row)));
}

export async function claimDue(
  env: Env,
  now: number,
  limit: number,
): Promise<OutboxEntry[]> {
  const res = await env.DB.batch<OutboxRow>([supersedeStaleStatement(env, now), claimDueStatement(env, now, limit)]);
  return outboxEntriesFromRows(env, res[1]?.results ?? []);
}

/**
 * What a mark applies to: one record's id, or a grouped alert
 * (notifications/dispatcher.ts): every record it carried, marked together in
 * one query so they stay together on a retry, and the id of the message they
 * were tried in, kept as their batch_id so the alert cap counts it once.
 */
export type OutboxIds = string | { ids: readonly string[]; batchId: string };

/** The `WHERE` match for {@link OutboxIds}, its bound value, and the batch_id to record (null for one record). */
function idMatch(target: OutboxIds): { sql: string; value: string; batchId: string | null } {
  return typeof target === "string"
    ? { sql: "id = ?", value: target, batchId: null }
    : { sql: "id IN (SELECT value FROM json_each(?))", value: JSON.stringify(target.ids), batchId: target.batchId };
}

/** Statuses a record never leaves: delivered, given up, or held back by the alert cap. */
const TERMINAL = "('sent', 'dead', 'suppressed')";

/** Mark records as successfully delivered. */
export async function markSent(env: Env, target: OutboxIds): Promise<void> {
  const match = idMatch(target);
  await env.DB.prepare(
    `UPDATE notification_outbox SET status = 'sent', batch_id = ?, updated_at = ? WHERE ${match.sql}`,
  )
    .bind(match.batchId, Date.now(), match.value)
    .run();
}

/**
 * Hold back records the alert cap stopped (notifications/dispatcher.ts): never
 * sent and never retried, kept with the reason so they can be looked up.
 */
export async function markSuppressed(env: Env, ids: readonly string[], reason: string): Promise<void> {
  if (ids.length === 0) return;
  await env.DB.prepare(
    `UPDATE notification_outbox SET status = 'suppressed', last_error = ?, updated_at = ?
      WHERE id IN (SELECT value FROM json_each(?)) AND status NOT IN ${TERMINAL}`,
  )
    .bind(reason.slice(0, MAX_ERROR_LEN), Date.now(), JSON.stringify(ids))
    .run();
}

/**
 * How many alerts went out to each destination since `since` (rows: channel_id,
 * target, sent): a grouped alert counts once, by its batch_id. Only the events
 * in `events` count. Read once per delivery pass, for the alert cap.
 */
export function recentSendsStatement(env: Env, since: number, events: readonly string[]): D1PreparedStatement {
  // next_attempt_at bounds the scan through idx_outbox_pending: a row is sent at
  // or after it became due, so one sent since `since` was due no earlier than
  // a retry's longest wait (an hour) before it.
  return env.DB.prepare(
    `SELECT channel_id, target, COUNT(DISTINCT COALESCE(batch_id, id)) AS sent
       FROM notification_outbox
      WHERE status = 'sent' AND next_attempt_at >= ? AND updated_at >= ?
        AND event_type IN (SELECT value FROM json_each(?))
      GROUP BY channel_id, target`,
  ).bind(since - BACKOFF_CAP_MS, since, JSON.stringify(events));
}

/**
 * Record a failed delivery attempt. `newAttemptCount` is the post-increment
 * count of attempts. `computeRetry` decides whether to schedule another retry
 * (`failed` with a backoff `next_attempt_at`) or park the record (`dead`) once
 * `maxAttempts` is reached. The error is truncated before being stored.
 * `retryAfterMs` is the provider's own "try again in" hint (a 429's
 * Retry-After); the next attempt is never sooner than it.
 */
export async function markFailed(
  env: Env,
  ids: OutboxIds,
  newAttemptCount: number,
  error: string,
  maxAttempts: number,
  retryAfterMs?: number,
): Promise<void> {
  const now = Date.now();
  const { status, nextAttemptAt } = computeRetry(newAttemptCount, maxAttempts, now, retryAfterMs);
  const match = idMatch(ids);
  // Never resurrect a terminal row: if post-send bookkeeping throws after an
  // entry is already 'sent' (or 'dead'), the caller's catch must not be able to
  // flip it back to 'failed' and cause a duplicate delivery on the next claim.
  await env.DB.prepare(
    `UPDATE notification_outbox
        SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?,
            batch_id = ?, updated_at = ?
      WHERE ${match.sql} AND status NOT IN ${TERMINAL}`,
  )
    .bind(
      status,
      newAttemptCount,
      nextAttemptAt,
      error.slice(0, MAX_ERROR_LEN),
      match.batchId,
      now,
      match.value,
    )
    .run();
}

/**
 * Put a delivery off until `until` without counting an attempt: the sender
 * can't take it before then (OpenPing Hosted's mail over its daily cap,
 * notifications/mail.ts), so trying sooner, or giving up after the usual
 * attempts, would only lose the alert. Like markFailed, it never touches a
 * terminal row.
 */
export async function markDeferred(env: Env, ids: OutboxIds, until: number, error: string): Promise<void> {
  const now = Date.now();
  const match = idMatch(ids);
  await env.DB.prepare(
    `UPDATE notification_outbox
        SET status = 'failed', next_attempt_at = ?, last_error = ?, batch_id = ?, updated_at = ?
      WHERE ${match.sql} AND status NOT IN ${TERMINAL}`,
  )
    .bind(Math.max(until, now), error.slice(0, MAX_ERROR_LEN), match.batchId, now, match.value)
    .run();
}

/**
 * Pure exponential backoff: `min(CAP, BASE * 2^attempt)`, jitter-free. `attempt`
 * is 0-based, so attempt 0 returns BASE (30s) and the delay doubles each step up
 * to the 1h ceiling.
 */
export function backoffMs(attempt: number): number {
  const exp = 2 ** Math.max(0, attempt);
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * exp);
}

/**
 * Pure retry decision. Once `newAttemptCount` reaches `maxAttempts` the record
 * is `dead` (no further retries, `nextAttemptAt = now`); otherwise it is
 * `failed` and scheduled `backoffMs(newAttemptCount)` into the future, or
 * later when the provider asked for more time (`retryAfterMs`, capped at the
 * backoff ceiling so a hostile or broken header can't park a row for days).
 */
export function computeRetry(
  newAttemptCount: number,
  maxAttempts: number,
  now: number,
  retryAfterMs?: number,
): { status: "failed" | "dead"; nextAttemptAt: number } {
  if (newAttemptCount >= maxAttempts) {
    return { status: "dead", nextAttemptAt: now };
  }
  const floor =
    retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(retryAfterMs, BACKOFF_CAP_MS)
      : 0;
  return { status: "failed", nextAttemptAt: now + Math.max(backoffMs(newAttemptCount), floor) };
}
