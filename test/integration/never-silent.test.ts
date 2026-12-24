import { env, exports } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import "../../src/worker/index";
import { runScheduled } from "../../src/worker/scheduler";

// An outage must reach someone after a restore, and after an alert channel a
// monitor was limited to is deleted.

const URL_ = "https://app.example.com/";
const HOUR = 3_600_000;

function api(path: string, method = "GET", body?: unknown): Promise<Response> {
  return exports.default.fetch(`https://openping.test${path}`, {
    method,
    headers: { authorization: "Bearer integration-api-token", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Run the scheduler with the monitor due and its target answering `status`. */
async function check(status: number): Promise<void> {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("x", { status }));
  await env.DB.prepare("UPDATE monitor_state SET next_check_at = 0").run();
  await runScheduled({ cron: "*/12 * * * *", scheduledTime: Date.now(), noRetry() {} }, env, { confirmDelayMs: 0 });
  vi.restoreAllMocks();
}

async function channel(name: string): Promise<string> {
  const res = await api("/api/channels", "POST", { type: "webhook", name, config: { url: `https://hooks.example.com/${name}` } });
  expect(res.status).toBe(201);
  return (await res.json<{ channel: { id: string } }>()).channel.id;
}

async function monitor(channels: string[]): Promise<Response> {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
  const res = await api("/api/monitors", "POST", { type: "http", name: "App", config: { url: URL_ }, notify: { channels } });
  vi.restoreAllMocks();
  return res;
}

const alerts = async () =>
  (await env.DB.prepare("SELECT event_type, channel_id FROM notification_outbox ORDER BY created_at").all<{ event_type: string; channel_id: string }>())
    .results;

const incidents = async () =>
  (await env.DB.prepare("SELECT id, status, resolved_at, duration_seconds FROM incidents ORDER BY started_at").all<{
    id: string;
    status: string;
    resolved_at: number | null;
    duration_seconds: number | null;
  }>()).results;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  for (const t of ["notification_outbox", "incidents", "monitor_state", "monitors", "notification_channels"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
});

afterEach(() => vi.restoreAllMocks());

describe("a restored backup", () => {
  const exportedAt = Date.now() - 2 * HOUR;
  const backup = (notify: string[] = []) => ({
    version: 1,
    exportedAt,
    monitors: [{ id: "mon_old", type: "http", name: "App", config: { url: URL_ }, notify: { channels: notify } }],
    maintenance: [],
    incidents: [{ id: "inc_old", monitorId: "mon_old", status: "open", startedAt: exportedAt - HOUR }],
  });

  it("taken during an outage closes that incident and alerts the next outage", async () => {
    const id = await channel("ops");
    expect((await api("/api/data/import", "POST", { data: backup() })).status).toBe(200);
    expect(await incidents()).toEqual([{ id: "inc_old", status: "resolved", resolved_at: exportedAt, duration_seconds: 3600 }]);

    await check(200);
    await check(503);
    expect(await alerts()).toEqual([{ event_type: "down", channel_id: id }]);
  });

  it("alerts for monitors limited to channels it doesn't have", async () => {
    const id = await channel("ops");
    expect((await api("/api/data/import", "POST", { data: backup(["chn_gone"]) })).status).toBe(200);
    await check(200);
    await check(503);
    expect(await alerts()).toEqual([{ event_type: "down", channel_id: id }]);
  });
});

describe("an open incident left behind by an earlier restore", () => {
  const leaveOpen = async (startedAt: number) => {
    const { id } = (await env.DB.prepare("SELECT id FROM monitors").first<{ id: string }>())!;
    await env.DB.prepare(
      "INSERT INTO incidents (id, monitor_id, status, notified, started_at, created_at, updated_at) VALUES ('inc_left', ?, 'open', 1, ?, ?, ?)",
    )
      .bind(id, startedAt, startedAt, startedAt)
      .run();
  };

  it("is closed by the next outage, which alerts", async () => {
    const id = await channel("ops");
    await monitor([]);
    await leaveOpen(Date.now() - 5 * HOUR);
    await check(200);
    await check(503);
    expect((await incidents()).map((i) => i.status)).toEqual(["resolved", "open"]);
    expect(await alerts()).toEqual([{ event_type: "down", channel_id: id }]);
  });

  it("is told apart from one another writer just opened", async () => {
    await channel("ops");
    await monitor([]);
    await check(200);
    await leaveOpen(Date.now() + 1000);
    await check(503);
    expect(await incidents()).toMatchObject([{ id: "inc_left", status: "open" }]);
    expect(await alerts()).toEqual([]);
  });
});

describe("a monitor limited to chosen channels", () => {
  it("alerts every channel once the chosen one is deleted", async () => {
    const [a, b] = [await channel("a"), await channel("b")];
    await monitor([a]);
    expect((await api(`/api/channels/${a}`, "DELETE")).status).toBe(200);
    await check(503);
    expect(await alerts()).toEqual([{ event_type: "down", channel_id: b }]);
  });

  it("keeps to the chosen channels that remain, and to one that is only turned off", async () => {
    const [a, b, c] = [await channel("a"), await channel("b"), await channel("c")];
    const res = await monitor([a, b]);
    const { id } = (await res.json<{ monitor: { id: string } }>()).monitor;
    await api(`/api/channels/${a}`, "DELETE");
    await check(503);
    expect(await alerts()).toEqual([{ event_type: "down", channel_id: b }]);

    await check(200);
    await env.DB.batch([env.DB.prepare("DELETE FROM notification_outbox"), env.DB.prepare("DELETE FROM incidents")]);
    expect((await api(`/api/channels/${b}`, "PUT", { enabled: false })).status).toBe(200);
    await check(503);
    expect(await alerts()).toEqual([]);

    // Its deleted channel doesn't block an edit, but a new unknown one does.
    expect((await api(`/api/monitors/${id}`, "PATCH", { name: "Renamed" })).status).toBe(200);
    expect((await api(`/api/monitors/${id}`, "PATCH", { notify: { channels: [c, "chn_typo"] } })).status).toBe(400);
  });

  it("alerts every channel when only push is left and no device is subscribed", async () => {
    const [a, b] = [await channel("a"), await channel("b")];
    await monitor([a, "push"]);
    await api(`/api/channels/${a}`, "DELETE");
    await check(503);
    expect(await alerts()).toEqual([{ event_type: "down", channel_id: b }]);
  });

  it("can't be created with a channel that doesn't exist", async () => {
    const res = await monitor(["chn_typo"]);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "validation", issues: [{ path: ["notify", "channels"], message: "No alert channel has the id chn_typo" }] });
  });
});
