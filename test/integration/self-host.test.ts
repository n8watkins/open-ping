import { env, exports } from "cloudflare:workers";
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/types";
import { sha256hex } from "../../src/worker/lib/ids";
import pkg from "../../package.json";

// What a new self-hosted install meets first: setup, its first monitors, a
// restored backup and the health check.

const TOKEN = "a-setup-token-for-this-test-only";
const fresh = { ...env, SETUP_TOKEN: TOKEN, API_TOKEN: undefined } as unknown as Env;

async function call(target: Env, path: string, init: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch!(new Request(`https://openping.test${path}`, init) as never, target as never, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const setup = (path: string, body: unknown, headers: Record<string, string> = { "x-setup-token": TOKEN }) =>
  call(fresh, `/api/setup/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

function api(path: string, method = "GET", body?: unknown): Promise<Response> {
  return exports.default.fetch(`https://openping.test${path}`, {
    method,
    headers: { authorization: "Bearer integration-api-token", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  for (const t of ["settings", "sessions", "maintenance_windows", "monitor_state", "monitors"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
});

afterEach(() => vi.restoreAllMocks());

describe("finishing setup", () => {
  it("refuses with only an untried email address or GitHub username, and keeps the token working", async () => {
    expect((await setup("complete", {})).status).toBe(400);
    for (const data of [{ timezone: "UTC", adminEmail: "me@example.com" }, { adminGithubLogin: "octocat" }]) {
      expect((await setup("save", { step: 4, stepId: "admin", data })).status).toBe(200);
      const res = await setup("complete", {});
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "sign_in_untested" });
    }
    const state = await call(fresh, "/api/setup/state", { headers: { "x-setup-token": TOKEN } });
    expect(state.status).toBe(200);
    expect((await state.json<{ status: { setupComplete: boolean } }>()).status.setupComplete).toBe(false);
  });

  it("accepts an owner who has signed in, which proves it works", async () => {
    await setup("save", { step: 4, stepId: "admin", data: { timezone: "UTC", adminEmail: "me@example.com" } });
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO sessions (id, identity, identity_kind, csrf_secret, created_at, expires_at, last_seen_at) VALUES (?, 'me@example.com', 'email', 'csrf', ?, ?, ?)",
    )
      .bind(await sha256hex("raw-session"), now, now + 60_000, now)
      .run();
    const { sessionCookieName } = await import("../../src/worker/lib/sessions");
    const res = await setup("complete", {}, { cookie: `${sessionCookieName(fresh)}=raw-session`, "x-csrf-token": "csrf" });
    expect(res.status).toBe(200);
  });

  it("names the field it refuses, so the wizard can say what to change", async () => {
    const res = await setup("save", { step: 2, stepId: "url", data: { appUrl: "https://status.example.com/status" } });
    expect(res.status).toBe(400);
    expect((await res.json<{ issues: { path: string[] }[] }>()).issues[0]!.path).toEqual(["data", "appUrl"]);
  });
});

describe("a target that can never be checked", () => {
  const create = (body: Record<string, unknown>) => api("/api/monitors", "POST", { name: "Local", ...body });

  it("is refused when saved, with the reason", async () => {
    for (const body of [
      { type: "http", config: { url: "http://localhost:3000/" } },
      { type: "http", config: { url: "http://192.168.1.10/" } },
      { type: "http", config: { url: "https://user:pass@example.com/" } },
      { type: "tcp", config: { host: "127.1", port: 5432 } },
      { type: "tcp", config: { host: "0:0:0:0:0:ffff:10.0.0.1", port: 5432 } },
      { type: "cert", config: { host: "nas.lan" } },
    ]) {
      const res = await create(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const { issues } = await res.json<{ issues: { path: string[]; message: string }[] }>();
      expect(issues[0]!.path[0]).toBe("config");
      expect(issues[0]!.message).toMatch(/public address|username and password/);
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM monitors").first("n")).toBe(0);
  });

  it("doesn't stop edits to a monitor that already has one", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
    const { monitor } = await (await create({ type: "http", config: { url: "https://a.example.com/" } })).json<{ monitor: { id: string } }>();
    const path = `/api/monitors/${monitor.id}`;
    expect((await api(path, "PATCH", { config: { url: "http://localhost/" } })).status).toBe(400);
    // As an older version saved it.

    await env.DB.prepare("UPDATE monitors SET config = ? WHERE id = ?").bind(JSON.stringify({ url: "http://localhost/" }), monitor.id).run();
    expect((await api(path, "PATCH", { name: "Renamed" })).status).toBe(200);
    expect((await api(path, "PATCH", { config: { url: "http://127.0.0.1/" } })).status).toBe(400);
  });
});

describe("importing a backup", () => {
  const backup = {
    version: 1,
    exportedAt: Date.now(),
    monitors: [
      { id: "mon_a", type: "http", name: "Paused", paused: true, config: { url: "https://a.example.com/" } },
      { id: "mon_b", type: "http", name: "Running", paused: false, config: { url: "https://b.example.com/" } },
    ],
    maintenance: [
      { title: "Upgrade", scope: "monitors", monitorIds: ["mon_a", "mon_b"], startsAt: 1, endsAt: 2 },
      { title: "Weekly", scope: "global", startsAt: 1, endsAt: 2, recurrence: { type: "weekly", weekday: 1, start: "02:00", durationMinutes: 30 } },
    ],
    incidents: [],
  };
  const restore = async () =>
    (await api("/api/data/import", "POST", { data: backup })).json<{ imported: { maintenance: number }; skipped: { maintenance: number } }>();

  it("keeps paused monitors paused", async () => {
    await restore();
    const { results } = await env.DB.prepare("SELECT name, paused FROM monitors ORDER BY name").all();
    expect(results).toEqual([{ name: "Paused", paused: 1 }, { name: "Running", paused: 0 }]);
  });

  it("doesn't add its maintenance windows again the second time", async () => {
    expect(await restore()).toMatchObject({ imported: { maintenance: 2 }, skipped: { maintenance: 0 } });
    expect(await restore()).toMatchObject({ imported: { maintenance: 0 }, skipped: { maintenance: 2 } });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM maintenance_windows").first("n")).toBe(2);
  });
});

describe("GET /api/health", () => {
  it("reports the running version and a working database", async () => {
    const res = await call(env as unknown as Env, "/api/health", {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, db: true, version: pkg.version });
  });

  it("answers 503 when the database has no tables or doesn't answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call({ ...env, DB: env.FRESH_DB } as unknown as Env, "/api/health", {});
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, db: false });
  });
});
