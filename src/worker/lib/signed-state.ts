import type { Env } from "../types";
import { getSetting } from "../db/settings";
import { randomToken } from "./ids";

/**
 * Short-lived state for someone who hasn't signed in yet, carried by their
 * own browser and signed, instead of kept in a D1 row: starting a sign-in is
 * open to anyone, so it must not cost a database write (lib/public-limit.ts).
 *
 * A value is `<base64url JSON>.<base64url HMAC-SHA-256>`. It is signed, not
 * encrypted, names what it is for (one purpose's value is never accepted for
 * another) and expires.
 */

/** "key" in the name keeps it out of exports and the settings API (isSecretSettingKey). */
const SIGNING_KEY_SETTING = "signin_state_key";

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
}

/** This install's signing key, made the first time one is needed (the only write). */
async function signingKey(env: Env, create: boolean): Promise<CryptoKey | null> {
  let secret = await getSetting(env, SIGNING_KEY_SETTING);
  if (!secret && create) {
    await env.DB.prepare(
      `INSERT INTO settings (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)
       ON CONFLICT(key) DO NOTHING`,
    )
      .bind(SIGNING_KEY_SETTING, randomToken(32), Date.now())
      .run();
    // Another request may have made it first; whichever row is stored wins.
    secret = await getSetting(env, SIGNING_KEY_SETTING);
  }
  if (!secret) return null;
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

const signedText = (purpose: string, body: string) => encoder.encode(`${purpose}.${body}`);

export async function signState(env: Env, purpose: string, data: unknown, ttlMs: number): Promise<string> {
  const key = await signingKey(env, true);
  if (!key) throw new Error("no key to sign the sign-in state with");
  const body = toBase64Url(encoder.encode(JSON.stringify({ data, exp: Date.now() + ttlMs })));
  const mac = await crypto.subtle.sign("HMAC", key, signedText(purpose, body));
  return `${body}.${toBase64Url(new Uint8Array(mac))}`;
}

/** The data signed for `purpose`, or null when the value is altered, for something else or expired. */
export async function openState(env: Env, purpose: string, value: string | undefined): Promise<unknown> {
  const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(value ?? "");
  if (!match) return null;
  const [, body, mac] = match as unknown as [string, string, string];
  const key = await signingKey(env, false);
  if (!key) return null;
  try {
    // verify() compares in constant time.
    if (!(await crypto.subtle.verify("HMAC", key, fromBase64Url(mac), signedText(purpose, body)))) return null;
    const { data, exp } = JSON.parse(new TextDecoder().decode(fromBase64Url(body))) as { data: unknown; exp: number };
    return exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}
