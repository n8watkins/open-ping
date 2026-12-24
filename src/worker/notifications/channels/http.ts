/**
 * Shared delivery plumbing for the HTTP alert providers. Pure: no DB access and
 * no retry loop; a failed send is retried by the durable outbox with backoff.
 */

import { readCappedText } from "../../lib/capped-text";

export interface SendResult {
  ok: boolean;
  status?: number;
  error?: string;
  /**
   * The provider asked us to wait this long before trying again (a 429's
   * `Retry-After` header or Telegram's `retry_after`). The outbox never retries
   * sooner than this.
   */
  retryAfterMs?: number;
  /**
   * Not an attempt at all: the sender itself (OpenPing Hosted's mail, over its
   * daily cap) says it can't send before this time (epoch ms). The outbox
   * waits until then and keeps every attempt it had (db/outbox.ts markDeferred).
   */
  deferUntil?: number;
}

/** Per-request bound so one hung provider can't stall the sequential outbox drain. */
export const SEND_TIMEOUT_MS = 10_000;

/**
 * Parse a `Retry-After` header: delay-seconds (Slack, Teams, Discord) or an
 * HTTP date. Returns milliseconds, or undefined when absent or unusable.
 */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const ms = Math.ceil(Number(trimmed) * 1000);
    return ms > 0 ? ms : undefined;
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  const ms = at - now;
  return ms > 0 ? ms : undefined;
}

/** Characters of an error reply that are kept: they are stored in `last_error`. */
const DETAIL_CHARS = 200;
/** Characters read before the secrets are taken out, so a cut can't leave part of one behind. */
const DETAIL_READ_CHARS = 8192;
/** The fetch standard's redirect statuses. */
const REDIRECTS: readonly number[] = [301, 302, 303, 307, 308];
/** Redirects one alert may take, where any are allowed at all. */
const MAX_HOPS = 3;

/** Where a redirect that repeats the request as it is (307, 308) leads, or null. */
function nextHop(res: Response, from: string): string | null {
  const location = res.headers.get("Location");
  if (!location || (res.status !== 307 && res.status !== 308)) return null;
  try {
    return new URL(location, from).href;
  } catch {
    return null;
  }
}

/**
 * POST an alert to its destination. A redirect is not followed, unless
 * `mayFollow` accepts the address it leads to.
 *
 * A destination is checked before it is used (lib/ssrf.ts,
 * shared/channel-targets.ts), but only the address that was configured. The
 * remote server picks where a redirect goes, so `fetch` following it would
 * deliver the alert to, and read a reply from, an address nothing checked. A
 * redirect that isn't followed comes back as the reply, and {@link refusal}
 * makes it a failed delivery. So does a 301, 302 or 303: `fetch` would turn
 * the POST into a GET, and count an alert as sent that never arrived.
 *
 * Answers null when there was no reply. The exception is dropped on purpose: it
 * can carry the URL, which for these destinations is the credential.
 */
export async function postAlert(
  url: string,
  headers: Record<string, string>,
  body: RequestInit["body"],
  mayFollow?: (target: string) => boolean,
): Promise<Response | null> {
  // One bound for all hops, so a hung destination can't stall the sequential outbox drain.
  const signal = AbortSignal.timeout(SEND_TIMEOUT_MS);
  let target = url;
  try {
    for (let hops = 0; ; hops++) {
      const res = await fetch(target, { method: "POST", headers, body, redirect: "manual", signal });
      const next = hops < MAX_HOPS ? nextHop(res, target) : null;
      if (!next || !mayFollow?.(next)) return res;
      await res.body?.cancel().catch(() => {});
      target = next;
    }
  } catch {
    return null;
  }
}

/**
 * The failed result for a reply that isn't a success. `label` prefixes the
 * error (`slack_error: no_service`), and `redact` takes the destination's
 * secrets out of the reply's text, which is stored in `last_error` and shown to
 * whoever can read the channel.
 */
export async function refusal(
  res: Response,
  label: string,
  redact: (text: string) => string,
): Promise<SendResult> {
  if (REDIRECTS.includes(res.status)) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, status: res.status, error: `${label}: redirect_not_followed` };
  }
  const reply = await readCappedText(res, DETAIL_READ_CHARS).catch(() => "");
  const detail = redact(reply).slice(0, DETAIL_CHARS).trim();
  const result: SendResult = {
    ok: false,
    status: res.status,
    error: detail ? `${label}: ${detail}` : label,
  };
  // A 429 (or 503) says when to come back; the outbox honours it.
  const retryAfterMs = parseRetryAfter(res.headers.get("Retry-After"));
  if (retryAfterMs !== undefined) result.retryAfterMs = retryAfterMs;
  if (res.status === 429 && !detail) result.error = `${label}: rate_limited`;
  return result;
}

/**
 * POST a JSON body to a webhook whose URL is its credential (Slack, Teams,
 * Discord) and map the response to a {@link SendResult}. A network failure or
 * timeout becomes a retryable `network_error`.
 */
export async function postJson(url: string, body: unknown, label: string): Promise<SendResult> {
  const res = await postAlert(url, { "Content-Type": "application/json" }, JSON.stringify(body));
  if (!res) return { ok: false, error: "network_error" };
  if (res.ok) return { ok: true, status: res.status };
  return refusal(res, label, (text) => redactUrl(text, url, "[webhook URL]"));
}

/** Replace every occurrence of `secret` in `text` (a no-op for an empty secret). */
export function redactSecret(text: string, secret: string, replacement: string): string {
  return secret ? text.split(secret).join(replacement) : text;
}

/** A piece of a URL that could be a key: long, or a mix with digits. Not `services` or `v10`. */
const looksLikeKey = (piece: string) => piece.length >= 16 || (piece.length >= 6 && /\d/.test(piece));

function decoded(piece: string): string {
  try {
    return decodeURIComponent(piece);
  } catch {
    return piece;
  }
}

/**
 * Take a destination's URL out of text it answered with, in the forms servers
 * repeat it: whole, as the path a "not found" page names, or just a key out of
 * it (some services put the key in the host name).
 */
export function redactUrl(text: string, url: string, replacement: string): string {
  const pieces = new Set([url]);
  try {
    const { href, host, pathname, search } = new URL(url);
    pieces.add(href);
    if (pathname.length >= 6) pieces.add(pathname + search).add(pathname);
    for (const piece of [...host.split("."), ...(pathname + search).split(/[/?&=]/)]) {
      for (const form of [piece, decoded(piece)]) if (looksLikeKey(form)) pieces.add(form);
    }
  } catch {
    // Not a URL: only the text itself is taken out.
  }
  // Longest first, so a whole URL goes as one piece.
  return [...pieces]
    .sort((a, b) => b.length - a.length)
    .reduce((out, piece) => redactSecret(out, piece, replacement), text);
}

/** Truncate to `max` characters, marking any elision with an ellipsis. */
export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
