import type { Context } from "hono";
import type { AppEnv, Env } from "../types";

/**
 * Rate limits for the routes anyone can call without signing in: "Is it
 * down?", the start of every sign-in, and guesses at the SETUP_TOKEN.
 *
 * These must never write to D1. The Workers Free plan allows 100,000 rows
 * written a day, and past that monitoring stops, so a limiter that counts in
 * the database (db/rate-limit.ts) hands strangers a way to switch it off:
 * even a refused request costs a write. The counters live in Cloudflare's
 * Rate Limiting binding instead (PUBLIC_LIMITER, wrangler.jsonc). It is
 * approximate and counts per Cloudflare location, which is fine for capping
 * abuse; what must be exact doesn't belong here.
 */

/** PUBLIC_LIMITER's `simple.limit`: every cap below divides it, so one binding serves them all. */
export const PUBLIC_LIMITER_UNITS = 3000;
/** Every window is a minute (PUBLIC_LIMITER's `simple.period`). */
const WINDOW_MS = 60_000;
/** What a refused caller is told to wait: the binding doesn't say when its window ends. */
export const PUBLIC_LIMIT_RETRY_SECONDS = WINDOW_MS / 1000;

/** Bounds the in-memory fallback, so a flood of addresses can't grow it. */
const MAX_LOCAL_KEYS = 10_000;
const local = { window: -1, counts: new Map<string, number>() };

/**
 * The fallback for an install without the binding (or while it fails): counts
 * in this isolate's memory. Weaker, but still never a database write.
 */
function allowLocally(key: string, perMinute: number): boolean {
  const window = Math.floor(Date.now() / WINDOW_MS);
  if (local.window !== window || local.counts.size >= MAX_LOCAL_KEYS) {
    local.window = window;
    local.counts.clear();
  }
  const count = local.counts.get(key) ?? 0;
  if (count >= perMinute) return false;
  local.counts.set(key, count + 1);
  return true;
}

/** Whether one more call for `key` fits within `perMinute` (a divisor of PUBLIC_LIMITER_UNITS). */
export async function allowPublic(env: Env, key: string, perMinute: number): Promise<boolean> {
  if (env.PUBLIC_LIMITER) {
    try {
      const delta = Math.ceil(PUBLIC_LIMITER_UNITS / perMinute);
      return (await env.PUBLIC_LIMITER.limit({ key, delta })).success;
    } catch (e) {
      console.error("[public-limit] the rate limiter failed, counting in memory", e);
    }
  }
  return allowLocally(key, perMinute);
}

/**
 * Who a request counts as: its IP address, or for IPv6 its /64, the block one
 * connection usually gets, so a caller can't be new on every request.
 */
export function callerKey(ip: string | undefined): string {
  if (!ip) return "unknown";
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups =
    tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/**
 * The usual pair: `perCaller` a minute for this caller, then `overall` for
 * everyone. A caller over its own cap never uses up the shared one.
 */
export async function allowPublicCaller(
  env: Env,
  scope: string,
  ip: string | undefined,
  perCaller: number,
  overall: number,
): Promise<boolean> {
  return (
    (await allowPublic(env, `${scope}:ip:${callerKey(ip)}`, perCaller)) &&
    (await allowPublic(env, `${scope}:global`, overall))
  );
}

/** The same for a JSON route: the `429` to answer with, or null to go on. */
export async function refusePublicCaller(
  c: Context<AppEnv>,
  scope: string,
  perCaller: number,
  overall: number,
): Promise<Response | null> {
  if (await allowPublicCaller(c.env, scope, c.req.header("cf-connecting-ip"), perCaller, overall)) return null;
  c.header("Retry-After", String(PUBLIC_LIMIT_RETRY_SECONDS));
  return c.json({ error: "rate_limited" }, 429);
}
