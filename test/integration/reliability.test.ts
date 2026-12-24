import { env, exports } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import "../../src/worker/index";
import { createChannel } from "../../src/worker/db/channels";
import { countingD1 } from "../../src/worker/lib/budget";
import { forgetBuiltPages } from "../../src/worker/routes/public";
import { runScheduled } from "../../src/worker/scheduler";
import type { Env } from "../../src/worker/types";
import { rowsD1 } from "./d1-rows";

// What happens when something outside OpenPing misbehaves for a while: a chat
// provider that is down or hangs, a run that is slow, a scheduler that stops.
// Runs are made at made-up times, 12 minutes apart, as the cron makes them.

const ORIGIN = "https://openping.test";
const T0 = Date.UTC(2026, 6, 1, 12, 0);
const TICK = 12 * 60_000;
const HOUR = 3_600_000;
const controller = { cron: "*/12 * * * *", scheduledTime: T0, noRetry() {} } as ScheduledController;

function api(path: string, method = "GET", body?: unknown): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { authorization: "Bearer integration-api-token", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const rows = async <T>(sql: string, ...binds: unknown[]) =>
  (await env.DB.prepare(sql).bind(...binds).all<T>()).results;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher;
const run = (extra: Partial<Env> = {}, opts: Parameters<typeof runScheduled>[2] = {}) =>
  runScheduled(controller, { ...env, ...extra }, { confirmDelayMs: 0, ...opts });
const at = (t: number) => vi.setSystemTime(t);

const channel = (name: string) =>
  createChannel(env, { type: "discord", name, config: { url: `https://discord.com/api/webhooks/${name}/token` } });

async function monitors(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const res = await api("/api/monitors", "POST", {
      type: "http",
      name: `Site ${i}`,
      config: { url: `https://site${i}.example.com/` },
      public: { visible: true, showUptime: true },
    });
    expect(res.status).toBe(201);
    ids.push(((await res.json()) as { monitor: { id: string } }).monitor.id);
  }
  await env.DB.prepare("UPDATE monitor_state SET state = 'up', next_check_at = 0").run();
  return ids;
}

async function heartbeat(name: string): Promise<{ id: string; token: string }> {
  const res = await api("/api/monitors", "POST", {
    type: "heartbeat",
    name,
    config: { intervalSeconds: 3600, graceSeconds: 300 },
  });
  const { monitor } = (await res.json()) as { monitor: { id: string; heartbeatToken: string } };
  return { id: monitor.id, token: monitor.heartbeatToken };
}
const beat = (token: string, query = "") => exports.default.fetch(`${ORIGIN}/hb/${token}${query}`, { method: "POST" });
const stateOf = async (id: string) =>
  (await rows<{ state: string }>("SELECT state FROM monitor_state WHERE monitor_id = ?", id))[0]?.state;

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  fetcher = async () => new Response("ok");
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
    fetcher(input instanceof Request ? input.url : String(input), init),
  );
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  forgetBuiltPages(env);
  await env.DB.batch(
    ["notification_outbox", "notification_channels", "incidents", "maintenance_windows", "monitors", "locks", "scheduler_runs"].map(
      (t) => env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("an alert provider that is down", () => {
  /** Discord and one site, each up or down; `sent` is what Discord accepted. */
  function world() {
    const w = { site: true, discord: false, sent: [] as string[], tries: 0 };
    fetcher = async (url, init) => {
      if (!url.includes("discord")) return new Response("", { status: w.site ? 200 : 500 });
      w.tries++;
      if (!w.discord) return new Response("", { status: 500 });
      w.sent.push(String(init?.body));
      return new Response(null, { status: 204 });
    };
    return w;
  }

  it("for hours still gets the alert once it is back", async () => {
    await channel("ops");
    await monitors(1);
    const w = world();
    w.site = false;
    for (let k = 0; k <= 30; k++) {
      at(T0 + k * TICK);
      if (k === 25) w.discord = true; // five hours later
      await run();
    }
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toContain("Site 0");
    expect(w.tries).toBeGreaterThan(5);
  });

  it("for over a day is given up on, and shown as such", async () => {
    await channel("ops");
    await monitors(1);
    const w = world();
    w.site = false;
    await run();
    for (let h = 1; h <= 30; h++) {
      at(T0 + h * HOUR);
      await run();
    }
    expect(await rows("SELECT event_type, status FROM notification_outbox")).toEqual([{ event_type: "down", status: "dead" }]);
    const diag = (await (await api("/api/diagnostics")).json()) as { counts: { outboxDead: number } };
    expect(diag.counts.outboxDead).toBe(1);
  });

  it("never says a monitor is down after saying it recovered", async () => {
    await channel("ops");
    await monitors(1);
    const w = world();
    w.site = false;
    await run();
    w.site = true;
    w.discord = true;
    for (let k = 1; k <= 8; k++) {
      at(T0 + k * TICK);
      await run();
    }
    const events = await rows<{ event_type: string; status: string }>("SELECT event_type, status FROM notification_outbox ORDER BY created_at");
    // Either order of arrival is fine as long as the recovery is last.
    const sent = events.filter((e) => e.status === "sent").map((e) => e.event_type);
    expect(sent.at(-1)).toBe("recovered");
    expect(events.every((e) => e.status === "sent" || e.status === "suppressed")).toBe(true);
    expect(w.sent.at(-1)).toMatch(/recover|back up/i);
  });

  it("doesn't hold up another channel's alerts, however long its own queue", async () => {
    const dead = await channel("dead");
    await channel("good");
    const ids = await monitors(1);
    await env.DB.batch(
      Array.from({ length: 60 }, (_, i) =>
        env.DB
          .prepare(
            `INSERT INTO notification_outbox (id, event_key, event_type, monitor_id, channel_type, channel_id, payload, status, attempts, next_attempt_at, created_at, updated_at)
             VALUES (?, ?, 'degraded', ?, 'channel', ?, '{}', 'failed', 1, ?, ?, ?)`,
          )
          .bind(`old${i}`, `old${i}`, ids[0], dead.id, T0 - HOUR, T0 - HOUR, T0 - HOUR),
      ),
    );
    const good: string[] = [];
    fetcher = async (url) => {
      if (url.includes("/dead/")) return new Response("", { status: 500 });
      if (url.includes("/good/")) good.push(url);
      return url.includes("discord") ? new Response(null, { status: 204 }) : new Response("", { status: 500 });
    };
    await run();
    expect(good).toHaveLength(1);
  });

  it("costs a run one try per channel, not one per alert", async () => {
    await channel("dead");
    await monitors(2); // two, so they aren't grouped
    let tries = 0;
    fetcher = async (url) => {
      if (url.includes("discord")) tries++;
      return new Response("", { status: 500 });
    };
    await run();
    expect(tries).toBe(1);
    // The one that wasn't tried is due right away, with no attempt spent.
    const waiting = await rows<{ status: string; attempts: number; next_attempt_at: number }>(
      "SELECT status, attempts, next_attempt_at FROM notification_outbox ORDER BY attempts",
    );
    expect(waiting[0]).toMatchObject({ status: "pending", attempts: 0 });
    expect(waiting[0]!.next_attempt_at).toBeLessThanOrEqual(T0);
  });
});

describe("a dead channel's backlog", () => {
  it("costs no database writes while it waits", async () => {
    const dead = await channel("dead");
    const ids = await monitors(1);
    const queue = (n: number) =>
      env.DB.batch(
        Array.from({ length: n }, (_, i) =>
          env.DB
            .prepare(
              `INSERT INTO notification_outbox (id, event_key, event_type, monitor_id, channel_type, channel_id, payload, status, attempts, next_attempt_at, created_at, updated_at)
               VALUES (?1, ?1, 'recovered', ?2, 'channel', ?3, ?4, 'pending', 0, ?5, ?5, ?5)`,
            )
            .bind(`q${n}-${i}`, ids[0], dead.id, JSON.stringify({ event: "recovered", monitorId: ids[0], monitorName: "Site 0", state: "up", title: "t", body: "b", detectedAt: T0 }), T0 - 10 * HOUR + i * 3 * 60_000),
        ),
      );
    fetcher = async (url) => new Response("", { status: url.includes("discord") ? 500 : 200 });
    const written = async (k: number) => {
      at(T0 + k * TICK);
      await env.DB.prepare("UPDATE monitor_state SET next_check_at = 0").run();
      const rows = { read: 0, written: 0 };
      await run({ DB: rowsD1(env.DB, rows) });
      return rows.written;
    };
    await queue(2);
    await written(0);
    const few = await written(1);
    await queue(150);
    await written(2); // encrypts the payloads it claims, once
    expect(await written(3)).toBeLessThanOrEqual(few + 5);
  });
});

describe("a run that is slow", () => {
  it("never has its alerts sent again by the next run", async () => {
    await channel("ops");
    await monitors(3); // one grouped alert
    let sends = 0;
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => (finish = resolve));
    fetcher = async (url) => {
      if (!url.includes("discord")) return new Response("", { status: 500 });
      if (++sends === 1) await slow;
      return new Response(null, { status: 204 });
    };
    const first = run();
    await vi.waitFor(() => expect(sends).toBe(1));
    at(T0 + TICK);
    await run();
    finish();
    await first;
    expect(sends).toBe(1);
  });

  it("stops starting checks in time to save its results, and the rest go next", async () => {
    await monitors(9);
    const paid = { WORKERS_PLAN: "paid" };
    let checks = 0;
    fetcher = async () => {
      // Each check "takes" a minute.
      checks++;
      at(Date.now() + 60_000);
      return new Response("ok");
    };
    await run(paid, { checksStartByMs: 3 * 60_000 });
    expect(checks).toBeGreaterThan(0);
    expect(checks).toBeLessThan(9);
    // What was checked is saved; what wasn't is still due.
    const due = () => rows("SELECT monitor_id FROM monitor_state WHERE next_check_at = 0");
    expect(await due()).toHaveLength(9 - checks);
    fetcher = async () => new Response("ok");
    await run(paid);
    expect(await due()).toHaveLength(0);
  });
});

describe("heartbeats", () => {
  it("get a full interval to ping after a maintenance window or a pause", async () => {
    const maint = await heartbeat("Under maintenance");
    const paused = await heartbeat("Paused");
    const off = await heartbeat("Turned off");
    for (const h of [maint, paused, off]) expect((await beat(h.token)).status).toBe(200);
    await api("/api/maintenance", "POST", {
      scope: "monitors",
      monitorIds: [maint.id],
      startsAt: T0 + 60_000,
      endsAt: T0 + 3 * HOUR,
    });
    expect((await api(`/api/monitors/${paused.id}/pause`, "POST")).status).toBe(200);
    expect((await api(`/api/monitors/${off.id}`, "PATCH", { enabled: false })).status).toBe(200);
    for (let k = 1; k <= 14; k++) {
      at(T0 + k * TICK);
      await run();
    }
    at(T0 + 15 * TICK); // the window is just over
    expect((await api(`/api/monitors/${paused.id}/resume`, "POST")).status).toBe(200);
    expect((await api(`/api/monitors/${off.id}`, "PATCH", { enabled: true })).status).toBe(200);
    for (let k = 15; k <= 19; k++) {
      at(T0 + k * TICK);
      await run();
      for (const h of [maint, paused, off]) expect(await stateOf(h.id), `run ${k}`).not.toBe("down");
    }
    expect(await stateOf(maint.id)).not.toBe("maintenance");
    // And one that really stays silent is still caught.
    for (let k = 20; k <= 23; k++) {
      at(T0 + k * TICK);
      await run();
    }
    for (const h of [maint, paused, off]) expect(await stateOf(h.id)).toBe("down");
  });

  it("count a failure right after a success, and still ignore repeats", async () => {
    const { id, token } = await heartbeat("Nightly job");
    await beat(token);
    at(T0 + 1_000);
    expect(await (await beat(token)).json()).toMatchObject({ throttled: true });
    at(T0 + 2_000);
    expect(await (await beat(token, "?status=1")).json()).not.toHaveProperty("throttled");
    expect(await stateOf(id)).toBe("down");
    at(T0 + 3_000);
    expect(await (await beat(token, "?status=1")).json()).toMatchObject({ throttled: true });
  });

  it("can't be used to write without limit by flipping the result", async () => {
    const { token } = await heartbeat("Leaked token");
    // The first beat, then 12 a minute as without flipping. The limiter's minutes
    // are the real clock's, not this file's made-up time, so beats that straddle
    // one get a second 12.
    let counted = 0;
    for (let i = 0; i < 60; i++) {
      const body = (await (await beat(token, i % 2 ? "?status=1" : "")).json()) as { throttled?: boolean };
      if (!body.throttled) counted++;
    }
    expect(counted).toBeGreaterThan(5);
    expect(counted).toBeLessThanOrEqual(1 + 2 * 12);
  });
});

describe("a scheduler that stopped", () => {
  it("is said on the status page, the badge, the Overview, System and the health check", async () => {
    await monitors(1);
    await env.DB.prepare(
      "INSERT OR REPLACE INTO settings (key, value, encrypted, updated_at) VALUES ('status_page_enabled', 'true', 0, 0)",
    ).run();
    await env.DB.prepare("UPDATE status_pages SET enabled = 1").run();
    await run();
    const look = async () => {
      forgetBuiltPages(env);
      const json = async (path: string) => (await (await api(path)).json()) as Record<string, unknown>;
      return {
        page: (await json("/api/public/status")).overall,
        badge: /<title>(.*?)<\/title>/.exec(await (await api("/api/public/badge.svg")).text())?.[1],
        overview: (await json("/api/overview")).monitoringDelayed,
        system: (await json("/api/diagnostics")).monitoringDelayed,
        health: (await json("/api/health")).monitoringDelayed,
      };
    };
    expect(await look()).toEqual({ page: "operational", badge: "status: operational", overview: false, system: false, health: false });
    at(T0 + HOUR);
    expect(await look()).toEqual({ page: "delayed", badge: "status: monitoring delayed", overview: true, system: true, health: true });
  });
});

describe("the public status page", () => {
  it("costs the same few queries for 2 monitors as for 30, and none again within seconds", async () => {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO settings (key, value, encrypted, updated_at) VALUES ('status_page_enabled', 'true', 0, 0)",
    ).run();
    await env.DB.prepare("UPDATE status_pages SET enabled = 1").run();
    const { default: app } = await import("../../src/worker/index");
    const usage = { d1: 0 };
    const counted = { ...env, DB: countingD1(env.DB, usage) } as Env;
    const load = async () => {
      const before = usage.d1;
      const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
      const res = await (app as unknown as { fetch: (r: Request, e: Env, c: ExecutionContext) => Promise<Response> }).fetch(
        new Request(`${ORIGIN}/api/public/status`),
        counted,
        ctx,
      );
      const body = (await res.json()) as { groups: { services: unknown[] }[] };
      return { queries: usage.d1 - before, services: body.groups.flatMap((g) => g.services).length };
    };
    await monitors(2);
    const few = await load();
    expect(few.services).toBe(2);
    expect((await load()).queries).toBeLessThanOrEqual(2);
    await monitors(28);
    at(T0 + 21_000);
    expect(await load()).toEqual({ queries: few.queries, services: 30 });
    // Turning it off shows at once.
    await env.DB.prepare("UPDATE settings SET value = 'false' WHERE key = 'status_page_enabled'").run();
    await env.DB.prepare("UPDATE status_pages SET enabled = 0").run();
    const off = await exports.default.fetch(`${ORIGIN}/api/public/status`);
    expect(((await off.json()) as { enabled: boolean }).enabled).toBe(false);
  });
});

describe("how often monitors are checked", () => {
  it("is told as it is when there are more than one run can check", async () => {
    const ids = await monitors(50);
    type M = { monitor: { effectiveIntervalSeconds: number; intervalReason: string } };
    const shown = async () => ((await (await api(`/api/monitors/${ids[0]}`)).json()) as M).monitor;
    expect(await shown()).toMatchObject({ effectiveIntervalSeconds: 1440, intervalReason: "run_capacity" });
    const list = (await (await api("/api/monitors")).json()) as { monitors: M["monitor"][] };
    expect(new Set(list.monitors.map((m) => m.effectiveIntervalSeconds))).toEqual(new Set([1440]));
    await env.DB.prepare("UPDATE monitors SET paused = 1 WHERE id IN (SELECT id FROM monitors LIMIT -1 OFFSET 30)").run();
    expect(await shown()).toMatchObject({ effectiveIntervalSeconds: 720, intervalReason: "set" });
  }, 30_000);
});
