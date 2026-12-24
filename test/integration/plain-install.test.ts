import { env } from "cloudflare:workers";
import { applyD1Migrations, createExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/types";

/**
 * What every install does whatever a caller sends or an old setting says:
 * the sign-in status and paths, no limit on monitors, status pages or
 * channels, and the 12-minute interval whatever interval is asked for.
 */

const ORIGIN = "https://openping.test";
const SHELL = "<!doctype html><title>OpenPing</title>";

/** The SPA shell, so client routes answer as they do in production. */
const ASSETS = {
  fetch: async () => new Response(SHELL, { headers: { "content-type": "text/html; charset=utf-8" } }),
} as unknown as Fetcher;

/** Settings older versions read, still set on an install that updated. */
const LEFTOVERS = {
  WAITLIST_ENABLED: "true",
  TURNSTILE: "on",
  TURNSTILE_SITE_KEY: "0x0",
  TURNSTILE_SECRET_KEY: "0x0",
  HOSTED_SIGNUP_URL: "https://app.hosted.test/sign-up",
  HOSTED_MODE: "1",
  TENANT_ID: "abcdefgh12345678",
};

type CallInit = { method?: string; json?: unknown; headers?: Record<string, string>; extra?: Record<string, string> };

async function call(path: string, init: CallInit = {}): Promise<Response> {
  const headers = new Headers({ origin: ORIGIN, "cf-connecting-ip": "198.51.100.1", ...init.headers });
  if (init.json !== undefined) headers.set("content-type", "application/json");
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: init.method ?? (init.json !== undefined ? "POST" : "GET"),
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
      redirect: "manual",
    }),
    { ...env, ASSETS, ...init.extra } as Env,
    createExecutionContext(),
  );
}

const asAdmin = (path: string, init: CallInit = {}) =>
  call(path, { ...init, headers: { authorization: "Bearer integration-api-token", ...init.headers } });

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM monitors"),
    env.DB.prepare("DELETE FROM notification_channels"),
    env.DB.prepare("DELETE FROM status_pages WHERE is_default = 0"),
    env.DB.prepare("DELETE FROM rate_limits"),
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("signing in", () => {
  it.each([
    ["a new install", {}],
    ["one with settings from an older version", LEFTOVERS],
  ])("reports the same status on %s", async (_name, extra) => {
    const res = await call("/api/auth/status", { extra });
    expect(res.status).toBe(200);
    const status = await res.json<Record<string, unknown>>();
    expect(Object.keys(status).sort()).toEqual(
      [
        "setupComplete",
        "encryptionConfigured",
        "githubEnabled",
        "githubAdminConfigured",
        "emailAdminConfigured",
        "passkeyConfigured",
        "passkeyRpId",
        "passkeyOrigin",
        "homePage",
        // The Android app's browser sign-in (routes/app-signin.ts).
        "appSignIn",
      ].sort(),
    );
    expect(status.setupComplete).toBe(false);
  });

  it("offers setup, recovery, the magic link and GitHub", async () => {
    const setup = await call("/api/setup/state");
    expect(setup.status).toBe(503);
    expect(await setup.json()).toEqual({ error: "setup_token_not_configured" });

    const recover = await call("/api/auth/passkeys/recover/options", { json: {} });
    expect(recover.status).toBe(409);
    expect(await recover.json()).toEqual({ error: "setup_incomplete" });

    expect((await call("/api/auth/magic/request", { json: { email: "owner@example.test" } })).status).toBe(200);

    const github = await call("/auth/github/start");
    expect(github.status).toBe(302);
    expect(github.headers.get("location")).toBe(`${ORIGIN}/login?error=github_not_configured`);
  });

  it("serves /login as the app, and an unknown path as its not-found page", async () => {
    const login = await call("/login");
    expect(login.status).toBe(200);
    expect(await login.text()).toBe(SHELL);
    for (const [path, method] of [
      ["/auth/hosted?t=abc", "GET"],
      ["/__platform/health", "GET"],
      ["/__platform/scheduled", "POST"],
    ] as const) {
      const res = await call(path, { method, extra: LEFTOVERS });
      expect(res.status, path).toBe(404);
      expect(res.headers.getSetCookie(), path).toEqual([]);
    }
  });

  it("refuses to sign out a session that isn't one", async () => {
    const out = await call("/api/auth/logout", { method: "POST", headers: { "x-csrf-token": "x", cookie: "op_session=no" } });
    expect(out.status).toBe(401);
  });
});

describe("monitors, status pages and channels", () => {
  const site = (name: string, extra: Record<string, unknown> = {}) => ({
    type: "http",
    name,
    config: { url: "https://site.example.com/" },
    ...extra,
  });
  const monitorOf = async (res: Response) => (await res.json<{ monitor: { id: string; intervalSeconds: number } }>()).monitor;

  it("have no limit", async () => {
    for (let i = 1; i <= 7; i++) {
      const json = { type: "heartbeat", name: `Job ${i}`, config: { intervalSeconds: 3600, graceSeconds: 300 } };
      expect((await asAdmin("/api/monitors", { json })).status, `monitor ${i}`).toBe(201);
    }
    for (const slug of ["second", "third"]) {
      expect((await asAdmin("/api/status-pages", { json: { name: slug, slug } })).status, slug).toBe(201);
    }
    const discord = { type: "discord", name: "Ops", config: { url: "https://discord.com/api/webhooks/1/abc" } };
    expect((await asAdmin("/api/channels", { json: discord })).status).toBe(201);
  });

  it("checks every polled monitor every 12 minutes, whatever interval is sent", async () => {
    const res = await asAdmin("/api/monitors", { json: site("Plain", { intervalSeconds: 60 }) });
    expect(res.status).toBe(201);
    const created = await monitorOf(res);
    expect(created.intervalSeconds).toBe(720);
    // One that never was valid is ignored too, as any field the API doesn't use.
    const odd = await asAdmin("/api/monitors", { json: site("Plain odd", { intervalSeconds: 90 }) });
    expect(odd.status).toBe(201);
    expect((await monitorOf(odd)).intervalSeconds).toBe(720);
    const path = `/api/monitors/${created.id}`;
    expect((await asAdmin(path, { method: "PUT", json: site("Plain", { intervalSeconds: 30 }) })).status).toBe(200);
    const patch = await asAdmin(path, { method: "PATCH", json: { intervalSeconds: "soon" } });
    expect(patch.status).toBe(200);
    expect(await monitorOf(patch)).toMatchObject({ intervalSeconds: 720, effectiveIntervalSeconds: 720, intervalReason: "set" });

    // One stored at 1 minute is still checked every 12, and the API says why.
    await env.DB.prepare("UPDATE monitors SET interval_seconds = 60 WHERE id = ?").bind(created.id).run();
    expect(await monitorOf(await asAdmin(path))).toMatchObject({
      intervalSeconds: 60,
      effectiveIntervalSeconds: 720,
      intervalReason: "install_schedule",
    });
  });

  it("restores a backup at 12 minutes, whatever interval it carries", async () => {
    const monitors = [site("Fast backup", { intervalSeconds: 60 }), site("Odd backup", { intervalSeconds: 90 })];
    const res = await asAdmin("/api/data/import", { json: { data: { version: 1, monitors, maintenance: [], incidents: [] } } });
    expect(res.status).toBe(200);
    const { results } = await env.DB.prepare("SELECT name, interval_seconds FROM monitors ORDER BY name").all();
    expect(results).toEqual([
      { name: "Fast backup", interval_seconds: 720 },
      { name: "Odd backup", interval_seconds: 720 },
    ]);
  });
});
