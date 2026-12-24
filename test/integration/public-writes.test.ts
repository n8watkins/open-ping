import { env } from "cloudflare:workers";
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/types";
import { signState } from "../../src/worker/lib/signed-state";

/**
 * What a stranger can call must not write to D1: the Workers Free plan allows
 * 100,000 rows written a day, and past that monitoring stops. Every route here
 * goes through the real Worker with a database that notes each write.
 */

const ORIGIN = "https://openping.test";
let writes: string[] = [];

const target = {
  ...env,
  GITHUB_CLIENT_ID: "Ov23test",
  GITHUB_CLIENT_SECRET: "test-client-secret",
  ADMIN_EMAIL: "admin@openping.test",
  SETUP_TOKEN: "a-setup-token",
  DB: new Proxy(env.DB, {
    get(db, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          if (/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) writes.push(sql.trim().split("\n")[0]!);
          return db.prepare(sql);
        };
      }
      const value = Reflect.get(db, prop, db);
      return typeof value === "function" ? value.bind(db) : value;
    },
  }),
} as Env;

async function call(path: string, ip: string, json?: unknown, headers: Record<string, string> = {}, to = target) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: json === undefined ? "GET" : "POST",
      headers: { "cf-connecting-ip": ip, ...(json === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: json === undefined ? undefined : JSON.stringify(json),
      redirect: "manual",
    }),
    to,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

const isItDown = (ip: string, host = "site.example", to = target) =>
  call("/api/tools/is-it-down", ip, { url: `https://${host}/` }, {}, to);
const startApp = (ip: string) => call(`/auth/app/start?challenge=${"a".repeat(43)}&state=${"b".repeat(32)}`, ip);

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.prepare(
    "INSERT INTO settings (key, value, encrypted, updated_at) VALUES ('setup_complete', 'true', 0, 0) ON CONFLICT(key) DO UPDATE SET value = 'true'",
  ).run();
  await env.DB.prepare(
    `INSERT INTO passkeys (id, credential_id, public_key, alg, sign_count, name, rp_id, created_at)
     VALUES ('pk_test', 'cred', 'key', -7, 0, 'Laptop', 'openping.test', 0)`,
  ).run();
  // The signing key is made once per install; from then on nothing is written.
  await signState(env as Env, "warm-up", null, 1000);
});
beforeEach(async () => {
  // The limits count by the clock's minute: a test that runs into the next one would see them start over.
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 4_000) await new Promise((next) => setTimeout(next, left));
  writes = [];
  vi.stubGlobal("fetch", async () => new Response("ok"));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("routes open to anyone", () => {
  it("never write to D1, whether the call is let through or refused", async () => {
    const statuses: Record<string, Set<number>> = {};
    const routes: Record<string, (ip: string, i: number) => Promise<Response>> = {
      isItDown: (ip, i) => isItDown(ip, `h${i}.example`),
      app: startApp,
      exchange: (ip) => call("/auth/app/exchange", ip, {}),
      github: (ip) => call("/auth/github/start", ip),
      githubCallback: (ip) => call("/auth/github/callback?code=x&state=y", ip, undefined, { cookie: "op_oauth_state=y" }),
      passkey: (ip) => call("/api/auth/passkeys/login/options", ip, {}),
      passkeyVerify: (ip) => call("/api/auth/passkeys/login/verify", ip, {}, { origin: ORIGIN }),
      recovery: (ip) => call("/api/auth/passkeys/recover/options", ip, {}, { "x-setup-token": "wrong" }),
      magic: (ip) => call("/api/auth/magic/request", ip, { email: "stranger@example.com" }),
    };
    let n = 0;
    for (const [name, route] of Object.entries(routes)) {
      n += 1;
      statuses[name] = new Set();
      for (let i = 0; i < 35; i++) statuses[name].add((await route(`203.0.113.${n}`, i)).status);
    }
    // Both the allowed and the refused paths really ran.
    expect([...statuses.isItDown!]).toEqual([200, 429]);
    expect([...statuses.app!]).toEqual([302, 429]);
    expect([...statuses.passkey!]).toEqual([200, 429]);
    expect([...statuses.recovery!]).toEqual([403, 429]);
    expect([...statuses.github!]).toEqual([302]);
    // Looking up a code to redeem it deletes it; one that isn't there costs nothing.
    expect(writes.filter((sql) => !sql.startsWith("DELETE FROM auth_tokens WHERE id = ?"))).toEqual([]);
  });

  it("keep each route's own limit, and don't let one IPv6 connection dodge it", async () => {
    const allowed = async (ip: (i: number) => string) => {
      let ok = 0;
      for (let i = 0; i < 25; i++) if ((await isItDown(ip(i), `v6-${ip(0).length}-${i}.example`)).status === 200) ok += 1;
      return ok;
    };
    expect(await allowed(() => "198.51.100.77")).toBe(15);
    expect(await allowed((i) => `2001:db8:1:2:${i + 1}::${i + 1}`)).toBe(15);
    expect(await allowed((i) => `2001:db8:1:${i + 100}::1`)).toBe(25);
  });

  it("still limit, still without a write, when the binding is missing or fails", async () => {
    const failing = {
      limit: () => {
        throw new Error("unavailable");
      },
    } as unknown as RateLimit;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [ip, PUBLIC_LIMITER] of [
      ["198.51.100.80", undefined],
      ["198.51.100.81", failing],
    ] as const) {
      const statuses: number[] = [];
      for (let i = 0; i < 20; i++) statuses.push((await isItDown(ip, `m${i}.example`, { ...target, PUBLIC_LIMITER })).status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(15);
    }
    expect(writes).toEqual([]);
    quiet.mockRestore();
  });
});

describe("GitHub sign-in state", () => {
  const callback = (state: string, cookie: string) =>
    call(`/auth/github/callback?code=c&state=${encodeURIComponent(state)}`, "198.51.100.90", undefined, {
      cookie: `op_oauth_state=${cookie}`,
    });
  const error = (res: Response) => new URL(res.headers.get("location")!).searchParams.get("error");

  it("must be signed by this install, for this purpose, unexpired and held by the same browser", async () => {
    const started = await call("/auth/github/start", "198.51.100.91");
    const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
    expect(started.headers.get("set-cookie")).toContain(`op_oauth_state=${state};`);

    // Genuine: it gets as far as GitHub's token endpoint (which the stub fails).
    expect(["state_missing", "state_expired"]).not.toContain(error(await callback(state, state)));
    expect(error(await callback(state, "another-browser"))).toBe("state_missing");
    const altered = `A${state.slice(1)}`;
    expect(error(await callback(altered, altered))).toBe("state_expired");
    const other = await signState(env as Env, "app_signin", "x", 60_000);
    expect(error(await callback(other, other))).toBe("state_expired");
    const old = await signState(env as Env, "oauth_state", "x", -1);
    expect(error(await callback(old, old))).toBe("state_expired");
  });

  it("keeps the signing key out of the settings API", async () => {
    const res = await call("/api/settings", "198.51.100.92", undefined, { authorization: "Bearer integration-api-token" });
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("signin_state_key");
  });
});

describe("the setup wizard's token", () => {
  beforeAll(async () => {
    await env.DB.prepare("UPDATE settings SET value = 'false' WHERE key = 'setup_complete'").run();
  });
  const open = (ip: string, token?: string) =>
    call("/api/setup/state", ip, undefined, token === undefined ? {} : { "x-setup-token": token });

  it("can't be guessed without end: past the limit, not even the right one gets in", async () => {
    const guesses = new Set<number>();
    for (let i = 0; i < 60; i++) guesses.add((await open("198.51.100.95", `guess-${i}`)).status);
    expect([...guesses]).toEqual([403]);
    const right = await open("198.51.100.95", "a-setup-token");
    expect(right.status).toBe(429);
    expect(right.headers.get("retry-after")).toBe("60");
    expect(await right.json()).toEqual({ error: "rate_limited" });
    // It holds up nobody else, and no guess costs a write.
    expect((await open("198.51.100.96", "a-setup-token")).status).toBe(200);
    expect(writes).toEqual([]);
  });

  it("isn't tried by opening the wizard without one", async () => {
    for (let i = 0; i < 70; i++) expect((await open("198.51.100.97")).status).toBe(403);
    expect((await open("198.51.100.97", "a-setup-token")).status).toBe(200);
  });
});
