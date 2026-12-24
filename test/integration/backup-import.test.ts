import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { IMPORT_LIMITS } from "../../src/worker/routes/data";
import type { Env } from "../../src/worker/types";
import { ownerSession, tokenWith, type Caller } from "./callers";
import { rowsD1, type Rows } from "./d1-rows";

// Restoring a backup writes monitors, maintenance windows and incidents. It
// must not get around the permissions of each, and it must either finish or
// leave the install as it was.

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 5);

const heartbeat = (name: string, extra: object = {}) => ({
  id: `old_${name}`,
  type: "heartbeat",
  name,
  config: { intervalSeconds: 3600, graceSeconds: 300 },
  ...extra,
});
const incident = (n: number, monitorId: string, extra: object = {}) => ({
  id: `inc_backup_${n}`,
  monitorId,
  status: "resolved",
  title: `Outage ${n}`,
  startedAt: T0 + n * 60_000,
  resolvedAt: T0 + n * 60_000 + 30_000,
  durationSeconds: 30,
  rootCause: "timeout",
  publicMessage: null,
  ...extra,
});
const window = (title: string, extra: object = {}) => ({
  title,
  scope: "global",
  monitorIds: null,
  startsAt: T0,
  endsAt: T0 + DAY,
  recurrence: null,
  publicMessage: null,
  ...extra,
});
const backup = (parts: { monitors?: unknown[]; maintenance?: unknown[]; incidents?: unknown[] } = {}) => ({
  version: 1,
  monitors: [],
  maintenance: [],
  incidents: [],
  ...parts,
});

interface Imported {
  imported: { monitors: number; maintenance: number; incidents: number };
  skipped: { monitors: number; maintenance: number; incidents: number };
  heartbeatMonitors: { id: string; name: string; heartbeatToken: string }[];
}

const restore = (caller: Caller, data: unknown, options?: object, target?: Env) =>
  caller("/api/data/import", { json: { data, options }, target });

/** A D1 binding that counts queries as Cloudflare does: a batch is one, whatever is in it. */
function countingD1(db: D1Database, count: { queries: number }): D1Database {
  return new Proxy(db, {
    get(target, prop) {
      // Each prepared statement runs once: on its own, or in a batch that then takes it back off.
      if (prop === "prepare") {
        return (sql: string) => {
          count.queries++;
          return target.prepare(sql);
        };
      }
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          count.queries += 1 - statements.length;
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** How many of each kind the install holds. */
async function stored() {
  return env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM monitors) AS monitors, (SELECT COUNT(*) FROM monitor_state) AS states,
            (SELECT COUNT(*) FROM maintenance_windows) AS maintenance, (SELECT COUNT(*) FROM incidents) AS incidents`,
  ).first();
}
const NOTHING = { monitors: 0, states: 0, maintenance: 0, incidents: 0 };

let owner: Caller;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  owner = await ownerSession();
});

afterEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DROP TRIGGER IF EXISTS broken_import"),
    env.DB.prepare("DELETE FROM incidents"),
    env.DB.prepare("DELETE FROM maintenance_windows"),
    env.DB.prepare("DELETE FROM monitors"),
  ]);
});

describe("what a token needs to restore a backup", () => {
  it.each([
    ["monitors", "monitors:edit", { monitors: [heartbeat("Job", { public: { visible: true } })] }],
    ["maintenance windows", "maintenance:edit", { maintenance: [window("Sale", { publicMessage: "Buy at evil.example" })] }],
    ["incidents", "incidents:edit", { incidents: [incident(1, "old_Job")] }],
  ])("the edit permission of its %s too", async (_what, scope, parts) => {
    const importer = await tokenWith(owner, ["backups:edit"]);
    for (const options of [{}, { dryRun: true }]) {
      const res = await restore(importer, backup(parts), options);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "insufficient_scope", required: scope });
    }
    expect(await stored()).toEqual(NOTHING);

    const both = await tokenWith(owner, ["backups:edit", scope]);
    expect((await restore(both, backup(parts))).status).toBe(200);
  });

  it("nothing more than those four, and the owner's browser needs none", async () => {
    const full = backup({
      monitors: [heartbeat("Job")],
      maintenance: [window("Upgrade")],
      incidents: [incident(1, "old_Job")],
    });
    const importer = await tokenWith(owner, ["backups:edit", "monitors:edit", "maintenance:edit", "incidents:edit"]);
    const res = await restore(importer, full);
    expect(res.status).toBe(200);
    expect((await res.json<Imported>()).imported).toEqual({ monitors: 1, maintenance: 1, incidents: 1 });
    expect((await restore(owner, full)).status).toBe(200);
  });
});

describe("a restore", () => {
  it("adds everything or nothing", async () => {
    const data = backup({
      monitors: [heartbeat("One"), heartbeat("Two"), heartbeat("Three")],
      maintenance: [window("Upgrade")],
      incidents: [incident(1, "old_One"), incident(2, "old_Two")],
    });
    // The database fails near the end, as it does when a limit is reached.
    await env.DB.prepare(
      `CREATE TRIGGER broken_import BEFORE INSERT ON incidents WHEN NEW.id = 'inc_backup_2'
       BEGIN SELECT RAISE(ABORT, 'broken for this test'); END`,
    ).run();
    expect((await restore(owner, data)).status).toBe(500);
    expect(await stored()).toEqual(NOTHING);

    await env.DB.prepare("DROP TRIGGER broken_import").run();
    const res = await restore(owner, data);
    expect((await res.json<Imported>()).imported).toEqual({ monitors: 3, maintenance: 1, incidents: 2 });
    expect(await stored()).toEqual({ monitors: 3, states: 3, maintenance: 1, incidents: 2 });
  });

  it("of the biggest backup it takes needs only a few database queries", async () => {
    const monitors = Array.from({ length: IMPORT_LIMITS.monitors }, (_, i) => heartbeat(`Job ${i}`));
    const maintenance = Array.from({ length: IMPORT_LIMITS.maintenance }, (_, i) =>
      window(`Window ${i}`, { scope: "monitors", monitorIds: [monitors[i % monitors.length]!.id] }),
    );
    const incidents = Array.from({ length: IMPORT_LIMITS.incidents }, (_, i) =>
      incident(i, monitors[i % monitors.length]!.id),
    );

    const count = { queries: 0 };
    const rows: Rows = { read: 0, written: 0 };
    const DB = countingD1(rowsD1(env.DB, rows), count);
    const res = await restore(owner, backup({ monitors, maintenance, incidents }), {}, { ...env, DB } as Env);
    expect(res.status).toBe(200);
    expect((await res.json<Imported>()).imported).toEqual({ ...IMPORT_LIMITS });
    expect(await stored()).toEqual({ ...IMPORT_LIMITS, states: IMPORT_LIMITS.monitors });
    expect(count.queries).toBeLessThan(10);
    // What IMPORT_LIMITS promises: a part of the free plan's 100,000 rows a day.
    expect(rows.written).toBeLessThan(35_000);
  });

  it.each(Object.entries(IMPORT_LIMITS))("refuses more than the limit of %s (%i), before writing", async (kind, limit) => {
    const item = { monitors: heartbeat("Job"), maintenance: window("Upgrade"), incidents: incident(1, "old_Job") }[kind];
    for (const options of [{}, { dryRun: true }]) {
      const res = await restore(owner, backup({ [kind]: Array.from({ length: limit + 1 }, () => item) }), options);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "invalid_import",
        errors: [`Too many items in "${kind}": ${limit + 1}, and one import takes at most ${limit}. Import it in parts.`],
      });
    }
    expect(await stored()).toEqual(NOTHING);
  });

  it("in parts adds up to the whole", async () => {
    const monitors = [heartbeat("One"), heartbeat("Two")];
    const maintenance = [window("Upgrade"), window("Move", { scope: "monitors", monitorIds: ["old_One", "old_Two"] })];
    const parts = [
      backup({ monitors, maintenance, incidents: [incident(1, "old_One"), incident(2, "old_Two")] }),
      backup({ monitors, maintenance, incidents: [incident(2, "old_Two"), incident(3, "old_Two")] }),
    ];
    await restore(owner, parts[0]);
    const second = await (await restore(owner, parts[1])).json<Imported>();
    expect(second.imported).toEqual({ monitors: 0, maintenance: 0, incidents: 1 });
    expect(second.skipped).toEqual({ monitors: 2, maintenance: 2, incidents: 1 });
    expect(await stored()).toEqual({ monitors: 2, states: 2, maintenance: 2, incidents: 3 });
  });

  it("holds maintenance windows to the normal rules", async () => {
    const weekly = { type: "weekly", weekday: 1, start: "22:00", durationMinutes: 30 };
    const good = [
      window("One-off"),
      window("Weekly", { recurrence: weekly }),
      window("One monitor", { scope: "monitors", monitorIds: ["old_Job", "old_Job", "old_gone"] }),
    ];
    const bad = [
      window("Ends before it starts", { endsAt: T0 - 1 }),
      window("Eighth day", { recurrence: { ...weekly, weekday: 7 } }),
      window("Backwards", { recurrence: { ...weekly, durationMinutes: -30 } }),
      window("No such time", { recurrence: { ...weekly, start: "25:99" } }),
      window("No such place", { recurrence: { ...weekly, timezone: "Mars/Olympus" } }),
      window("Too long", { publicMessage: "x".repeat(2001) }),
      window("Nobody's", { scope: "monitors", monitorIds: ["old_gone"] }),
      null,
    ];
    const res = await restore(owner, backup({ monitors: [heartbeat("Job")], maintenance: [...good, ...bad] }));
    const body = await res.json<Imported>();
    expect(body.imported.maintenance).toBe(good.length);
    expect(body.skipped.maintenance).toBe(bad.length);

    const { windows } = await (await owner("/api/maintenance")).json<{ windows: Record<string, unknown>[] }>();
    expect(windows.map((w) => w.title).sort()).toEqual(["One monitor", "One-off", "Weekly"]);
    expect(windows.find((w) => w.title === "One monitor")!.monitorIds).toEqual([body.heartbeatMonitors[0]!.id]);
    expect(windows.find((w) => w.title === "Weekly")!.recurrence).toEqual(weekly);
  });

  it("tells weekly windows apart by their time zone, and adds each once", async () => {
    const weekly = { type: "weekly", weekday: 1, start: "02:00", durationMinutes: 30 };
    const rules = [weekly, { ...weekly, timezone: "America/New_York" }, { ...weekly, timezone: "Asia/Tokyo" }];
    const data = backup({ maintenance: rules.map((recurrence) => window("Weekly", { recurrence })) });
    const first = await (await restore(owner, data)).json<Imported>();
    expect(first.imported.maintenance).toBe(3);
    const again = await (await restore(owner, data)).json<Imported>();
    expect(again.imported.maintenance).toBe(0);
    expect(again.skipped.maintenance).toBe(3);
  });

  it("skips incidents it can't use, and closes open ones as of the backup", async () => {
    const open = { status: "open", resolvedAt: null, durationSeconds: null };
    const res = await restore(owner, {
      ...backup({
        monitors: [heartbeat("Job")],
        incidents: [
          incident(1, "old_Job", open),
          incident(2, "old_gone"),
          incident(3, "old_Job", { startedAt: "yesterday" }),
          incident(4, "old_Job", { publicMessage: "x".repeat(2001) }),
          incident(5, "old_Job", open), // began after the backup says it was made
          incident(6, "old_Job", { publicMessage: "Fixed ✅" }),
        ],
      }),
      exportedAt: T0 + 240_000,
    });
    const body = await res.json<Imported>();
    expect(body.imported.incidents).toBe(3);
    expect(body.skipped.incidents).toBe(3);
    const rows = await env.DB.prepare(
      `SELECT id, monitor_id, status, title, root_cause, started_at, resolved_at, duration_seconds, public_message, public
         FROM incidents ORDER BY started_at`,
    ).all();
    const monitor_id = body.heartbeatMonitors[0]!.id;
    expect(rows.results).toEqual([
      {
        id: "inc_backup_1", monitor_id, status: "resolved", title: "Outage 1", root_cause: "timeout",
        started_at: T0 + 60_000, resolved_at: T0 + 240_000, duration_seconds: 180, public_message: null, public: 0,
      },
      {
        id: "inc_backup_5", monitor_id, status: "resolved", title: "Outage 5", root_cause: "timeout",
        started_at: T0 + 300_000, resolved_at: T0 + 300_000, duration_seconds: 0, public_message: null, public: 0,
      },
      {
        id: "inc_backup_6", monitor_id, status: "resolved", title: "Outage 6", root_cause: "timeout",
        started_at: T0 + 360_000, resolved_at: T0 + 390_000, duration_seconds: 30, public_message: "Fixed ✅", public: 0,
      },
    ]);
  });

  it("ignores a category from another install", async () => {
    const res = await restore(owner, backup({ monitors: [heartbeat("Job", { categoryId: "cat_elsewhere" })] }));
    expect(res.status).toBe(200);
    expect(await stored()).toMatchObject({ monitors: 1 });
  });
});

describe("an export", () => {
  it("leaves out private maintenance notes, and restores the rest as it was", async () => {
    const names = ["Zeta", "Alpha", "Mid", "Beta"];
    for (const name of names) {
      const { id: _id, ...monitor } = heartbeat(name);
      expect((await owner("/api/monitors", { json: monitor })).status).toBe(201);
    }
    await owner("/api/maintenance", {
      json: { title: "Upgrade", scope: "global", startsAt: T0, endsAt: T0 + DAY, privateNotes: "root password is hunter2" },
    });

    const reader = await tokenWith(owner, ["backups:read"]);
    const text = await (await reader("/api/data/export")).text();
    expect(text).toContain("Upgrade");
    expect(text).not.toMatch(/hunter2|privateNotes/);
    // Without its notes it is still the same window, so importing here adds no copy and keeps them.
    const again = await (await restore(owner, JSON.parse(text))).json<Imported>();
    expect(again.imported).toEqual({ monitors: 0, maintenance: 0, incidents: 0 });
    const { windows } = await (await owner("/api/maintenance")).json<{ windows: { privateNotes: string }[] }>();
    expect(windows.map((w) => w.privateNotes)).toEqual(["root password is hunter2"]);

    await env.DB.batch([env.DB.prepare("DELETE FROM monitors"), env.DB.prepare("DELETE FROM maintenance_windows")]);
    const res = await restore(owner, JSON.parse(text));
    expect((await res.json<Imported>()).imported).toEqual({ monitors: 4, maintenance: 1, incidents: 0 });
    const { monitors } = await (await owner("/api/monitors")).json<{ monitors: { name: string }[] }>();
    expect(monitors.map((m) => m.name)).toEqual(names);
  });

  it("from an older version keeps its private notes when restored", async () => {
    await restore(owner, backup({ maintenance: [window("Upgrade", { privateNotes: "call Sam first" })] }));
    const { windows } = await (await owner("/api/maintenance")).json<{ windows: { privateNotes: string }[] }>();
    expect(windows.map((w) => w.privateNotes)).toEqual(["call Sam first"]);
  });
});
