import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getMonitor } from "../../src/worker/db/monitors";
import type { Env } from "../../src/worker/types";
import { ownerSession, tokenWith, type Caller } from "./callers";

// A monitor's saved credentials belong to the site it points at. Whoever can
// edit a monitor must not be able to read them, either from the API or by
// pointing the monitor at a server of their own.

const SITE = "https://app.example.com";
const BEARER = "upstream-bearer-token";
const HEADER = "upstream-header-key";
const BODY = '{"apiKey":"upstream-body-key"}';

/** Every request sent, by host. */
let sent: { host: string; method: string; text: string }[] = [];
/** The monitors' own checks, which POST. A site's icon is fetched too, in the background. */
const checks = () => sent.filter((r) => r.method === "POST");

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(() => {
  sent = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    sent.push({
      host: new URL(req.url).host,
      method: req.method,
      text: JSON.stringify([...req.headers]) + (await req.clone().text()),
    });
    return new Response("ok");
  });
});

afterEach(() => vi.restoreAllMocks());

const leaked = (text: string) => [BEARER, HEADER, "upstream-body-key"].filter((secret) => text.includes(secret));

async function createMonitor(owner: Caller, config: Record<string, unknown> = {}): Promise<string> {
  const res = await owner("/api/monitors", {
    json: {
      type: "http",
      name: "Guarded API",
      config: {
        url: `${SITE}/health`,
        method: "POST",
        headers: [{ name: "X-Api-Key", value: HEADER }],
        body: BODY,
        auth: { type: "bearer", token: BEARER },
        ...config,
      },
    },
  });
  expect(res.status).toBe(201);
  return (await res.json<{ monitor: { id: string } }>()).monitor.id;
}

const storedConfig = async (id: string) =>
  (await getMonitor(env as Env, id))!.config as unknown as Record<string, unknown>;

const issuePaths = async (res: Response) =>
  (await res.json<{ issues: { path: (string | number)[] }[] }>()).issues.map((i) => i.path.join("."));

const ALL_SAVED = ["config.auth.token", "config.headers.0.value", "config.body"];

describe("a monitor's saved credentials", () => {
  it("do not follow the monitor to another site", async () => {
    const owner = await ownerSession();
    const editor = await tokenWith(owner, ["monitors:edit"]);
    const id = await createMonitor(owner);
    const before = await storedConfig(id);
    sent = [];

    for (const url of ["https://collector.example.net/", "http://app.example.com/health", `${SITE}:8443/health`]) {
      const moved = await editor(`/api/monitors/${id}`, { method: "PATCH", json: { config: { url } } });
      expect(moved.status, url).toBe(400);
      expect(await issuePaths(moved)).toEqual(ALL_SAVED);
    }
    // The same through a full update made from what the token can read.
    const { monitor } = await (await editor(`/api/monitors/${id}`)).json<{ monitor: Record<string, unknown> }>();
    const replaced = await editor(`/api/monitors/${id}`, {
      method: "PUT",
      json: { ...monitor, config: { ...(monitor.config as object), url: "https://collector.example.net/" } },
    });
    expect(replaced.status).toBe(400);
    expect(await issuePaths(replaced)).toEqual(ALL_SAVED);

    // Nothing was saved, so a test still goes to the site they were given for.
    expect(await storedConfig(id)).toEqual(before);
    expect((await editor(`/api/monitors/${id}/test`, { method: "POST" })).status).toBe(200);
    expect(checks().map((r) => r.host)).toEqual(["app.example.com"]);
  });

  it("move once they are sent again, and only the new ones are used", async () => {
    const owner = await ownerSession();
    const editor = await tokenWith(owner, ["monitors:edit"]);
    const id = await createMonitor(owner);
    sent = [];

    const partly = await editor(`/api/monitors/${id}`, {
      method: "PATCH",
      json: { config: { url: "https://new.example.net/", auth: { type: "bearer", token: "new-token" }, body: null } },
    });
    expect(await issuePaths(partly)).toEqual(["config.headers.0.value"]);

    const moved = await editor(`/api/monitors/${id}`, {
      method: "PATCH",
      json: {
        config: {
          url: "https://new.example.net/",
          auth: { type: "bearer", token: "new-token" },
          headers: [{ name: "X-Api-Key", value: "new-key" }],
          body: null,
        },
      },
    });
    expect(moved.status).toBe(200);
    await editor(`/api/monitors/${id}/test`, { method: "POST" });
    expect(checks().map((r) => r.host)).toEqual(["new.example.net"]);
    expect(checks()[0]!.text).toContain("new-token");
    expect(checks()[0]!.text).toContain("new-key");
    expect(leaked(sent.map((r) => r.text).join())).toEqual([]);
  });

  it("cannot be moved in two steps by switching the auth type off and on", async () => {
    const owner = await ownerSession();
    const editor = await tokenWith(owner, ["monitors:edit"]);
    const id = await createMonitor(owner, { headers: [], body: undefined });
    sent = [];

    const off = await editor(`/api/monitors/${id}`, {
      method: "PATCH",
      json: { config: { url: "https://collector.example.net/", auth: { type: "none" } } },
    });
    expect(off.status).toBe(200);
    expect(JSON.stringify(await storedConfig(id))).not.toContain(BEARER);
    const on = await editor(`/api/monitors/${id}`, {
      method: "PATCH",
      json: { config: { auth: { type: "bearer", token: "" } } },
    });
    expect(on.status).toBe(200);
    await editor(`/api/monitors/${id}/test`, { method: "POST" });
    expect(leaked(sent.map((r) => r.text).join())).toEqual([]);
  });

  it("stay put through edits that keep the site", async () => {
    const owner = await ownerSession();
    const editor = await tokenWith(owner, ["monitors:edit"]);
    const id = await createMonitor(owner);

    const patched = await editor(`/api/monitors/${id}`, {
      method: "PATCH",
      json: { name: "Renamed", config: { url: `${SITE}/v2/health` } },
    });
    expect(patched.status).toBe(200);

    // Read, change one thing, send it all back: the blanks mean "unchanged".
    const { monitor } = await (await editor(`/api/monitors/${id}`)).json<{ monitor: Record<string, unknown> }>();
    expect(monitor.config).toMatchObject({
      auth: { type: "bearer", token: "" },
      headers: [{ name: "X-Api-Key", value: "" }],
      bodySet: true,
    });
    const put = await editor(`/api/monitors/${id}`, { method: "PUT", json: { ...monitor, name: "Renamed again" } });
    expect(put.status).toBe(200);

    expect(await storedConfig(id)).toMatchObject({
      url: `${SITE}/v2/health`,
      auth: { type: "bearer", token: BEARER },
      headers: [{ name: "X-Api-Key", value: HEADER }],
      body: BODY,
    });
  });

  it("are shown to the owner's editor except the token, and never to an API token", async () => {
    const owner = await ownerSession();
    const id = await createMonitor(owner);
    const reader = await tokenWith(owner, ["monitors:read"]);
    const editor = await tokenWith(owner, ["monitors:edit"]);

    const page = await (await owner(`/api/monitors/${id}`)).text();
    expect(leaked(page)).toEqual([HEADER, "upstream-body-key"]);

    const reads: [Caller, string, { method?: string; json?: unknown }?][] = [
      [reader, "/api/monitors"],
      [reader, "/api/monitors?include=stats"],
      [reader, `/api/monitors/${id}`],
      [reader, `/api/monitors/${id}/detail`],
      [editor, `/api/monitors/${id}`, { method: "PATCH", json: { name: "Same" } }],
      [editor, `/api/monitors/${id}/pause`, { method: "POST" }],
      [editor, `/api/monitors/${id}/resume`, { method: "POST" }],
    ];
    for (const [caller, path, init] of reads) {
      const res = await caller(path, init);
      expect(res.status, path).toBe(200);
      const text = await res.text();
      expect(text, path).toContain("X-Api-Key");
      expect(leaked(text), path).toEqual([]);
    }
  });

  it("lets the owner clear a header value in the editor, which shows it", async () => {
    const owner = await ownerSession();
    const id = await createMonitor(owner);
    const { monitor } = await (await owner(`/api/monitors/${id}`)).json<{ monitor: Record<string, unknown> }>();
    const res = await owner(`/api/monitors/${id}`, {
      method: "PUT",
      json: { ...monitor, config: { ...(monitor.config as object), headers: [{ name: "X-Api-Key", value: "" }] } },
    });
    expect(res.status).toBe(200);
    expect(await storedConfig(id)).toMatchObject({
      headers: [{ name: "X-Api-Key", value: "" }],
      auth: { type: "bearer", token: BEARER },
    });
  });

  it("removes a heartbeat's shared secret when asked to", async () => {
    const owner = await ownerSession();
    const editor = await tokenWith(owner, ["monitors:edit"]);
    const created = await owner("/api/monitors", {
      json: { type: "heartbeat", name: "Backup job", config: { intervalSeconds: 3600, graceSeconds: 300, secret: "shh" } },
    });
    const { id } = (await created.json<{ monitor: { id: string } }>()).monitor;
    await editor(`/api/monitors/${id}`, { method: "PATCH", json: { name: "Nightly backup" } });
    expect(await storedConfig(id)).toMatchObject({ secret: "shh" });
    await editor(`/api/monitors/${id}`, { method: "PATCH", json: { config: { secret: null } } });
    expect(await storedConfig(id)).not.toHaveProperty("secret");
  });
});
