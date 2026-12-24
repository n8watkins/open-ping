import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createChannel, getChannel } from "../../src/worker/db/channels";
import { base64urlEncode } from "../../src/worker/notifications/push/webpush";
import type { Env } from "../../src/worker/types";
import { ownerSession, type Caller } from "./callers";

// An alert goes to the address that was checked. Its receiver answers, and must
// not be able to send OpenPing on to an internal address, or to have a webhook
// URL (a credential) stored where anyone who can read the channel sees it.

const INTERNAL = "169.254.169.254";
const KEY = "not-a-real-key-1";

/** Every request that went out, and what each host answers. */
let sent: { host: string; request: string; text: string; signature: string | null }[] = [];
let answers: Record<string, (req: Request) => Response> = {};

const redirect = (status: number, location: string) => () => new Response(null, { status, headers: { location } });

/** `fetch` as the runtime does it: it follows redirects by itself unless told not to. */
async function internet(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let req = new Request(input, init);
  for (;;) {
    const { host, href } = new URL(req.url);
    const text = await req.clone().text();
    sent.push({ host, request: `${req.method} ${href}`, text, signature: req.headers.get("x-openping-signature") });
    const res = answers[host]?.(req) ?? new Response("internal data", { status: 500 });
    const location = res.headers.get("location");
    if (!location || init?.redirect === "manual") return res;
    const keep = res.status === 307 || res.status === 308;
    req = new Request(new URL(location, href), keep ? { method: req.method, headers: req.headers, body: text } : {});
  }
}

let owner: Caller;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  owner = await ownerSession();
});

beforeEach(() => {
  sent = [];
  answers = {};
  vi.spyOn(globalThis, "fetch").mockImplementation(internet);
});

afterEach(() => vi.restoreAllMocks());

const hosts = () => sent.map((r) => r.host);

async function addChannel(type: string, config: Record<string, unknown>): Promise<string> {
  const res = await owner("/api/channels", { json: { type, name: "Ops", config } });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json<{ channel: { id: string } }>()).channel.id;
}

/** "Send test": whether it arrived, and the error shown and saved on the channel if not. */
async function sendTest(id: string) {
  const res = await owner(`/api/channels/${id}/test`, { method: "POST" });
  const { ok, error } = await res.json<{ ok: boolean; error?: string }>();
  expect(res.status).toBe(ok ? 200 : 502);
  expect((await getChannel(env as Env, id))!.lastError ?? undefined).toBe(error);
  return { ok, error };
}

describe("a redirect", () => {
  const destinations: [string, () => Promise<string>, string, string][] = [
    ["webhook", () => addChannel("webhook", { url: `https://hook.example.com/in/${KEY}` }), "hook.example.com", "webhook_error"],
    ["discord", () => addChannel("discord", { url: "https://discord.com/api/webhooks/1/abc" }), "discord.com", "discord_error"],
    ["slack", () => addChannel("slack", { url: "https://hooks.slack.com/services/T0/B0/abc" }), "hooks.slack.com", "slack_error"],
    ["teams", () => addChannel("teams", { url: "https://x.logic.azure.com/workflows/a?sig=b" }), "x.logic.azure.com", "teams_error"],
  ];

  it.each(destinations)("never takes a %s alert to an internal address", async (_type, add, host, label) => {
    const id = await add();
    for (const status of [301, 302, 303, 307, 308]) {
      sent = [];
      answers[host] = redirect(status, `http://${INTERNAL}/latest/meta-data`);
      expect(await sendTest(id)).toEqual({ ok: false, error: `${label}: redirect_not_followed` });
      expect(hosts()).toEqual([host]);
    }
  });

  it("never takes a push alert to an internal address", async () => {
    const keys = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const p256dh = base64urlEncode((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
    await owner("/api/push/generate-vapid", { method: "POST" });
    const added = await owner("/api/push/subscribe", {
      json: {
        endpoint: `https://push.example.com/send/${KEY}`,
        keys: { p256dh, auth: base64urlEncode(crypto.getRandomValues(new Uint8Array(16))) },
      },
    });
    const { subscription } = await added.json<{ subscription: { id: string } }>();

    answers["push.example.com"] = redirect(307, `http://${INTERNAL}/latest/meta-data`);
    const res = await owner(`/api/push/devices/${subscription.id}/test`, { method: "POST" });
    expect(await res.json()).toEqual({ ok: false, status: 307, error: "push_error: redirect_not_followed" });
    expect(hosts()).toEqual(["push.example.com"]);

    // A refusal doesn't repeat the endpoint, which is the device's credential.
    answers["push.example.com"] = (req) => new Response(`no such subscription: ${req.url}`, { status: 400 });
    const refused = await owner(`/api/push/devices/${subscription.id}/test`, { method: "POST" });
    expect(await refused.json()).toMatchObject({ error: "push_error: no such subscription: [push endpoint]" });
  });

  it("still takes a webhook alert to the receiver's other public address", async () => {
    const id = await addChannel("webhook", { url: "https://example.com/in", secret: "s3cret" });
    answers["example.com"] = redirect(308, "https://www.example.com/in");
    answers["www.example.com"] = (req) =>
      req.url.endsWith("/in") ? redirect(307, "/in/")() : new Response(null, { status: 204 });

    expect(await sendTest(id)).toEqual({ ok: true });
    expect(sent.map((r) => r.request)).toEqual([
      "POST https://example.com/in",
      "POST https://www.example.com/in",
      "POST https://www.example.com/in/",
    ]);
    // The same signed alert each time, not a GET that would lose it.
    expect(sent[0]!.text).toContain('"event":"test"');
    expect(sent[0]!.signature).toMatch(/^sha256=/);
    expect(new Set(sent.map((r) => r.text + r.signature)).size).toBe(1);
  });

  it("is followed only to https and only a few times", async () => {
    const id = await addChannel("webhook", { url: "https://example.com/in" });
    for (const to of ["http://www.example.com/in", "https://localhost/", "https://10.0.0.8/", "https://user:pw@www.example.com/", "//["]) {
      sent = [];
      answers["example.com"] = redirect(307, to);
      expect((await sendTest(id)).error, to).toBe("webhook_error: redirect_not_followed");
      expect(hosts()).toEqual(["example.com"]);
    }
    sent = [];
    answers["example.com"] = redirect(307, "https://example.com/in");
    expect((await sendTest(id)).error).toBe("webhook_error: redirect_not_followed");
    expect(sent).toHaveLength(4);
  });
});

describe("the error saved on a channel", () => {
  it("never holds the webhook URL, however the receiver repeats it", async () => {
    const url = `https://${KEY}.hooks.example.com/in/${KEY}%2Fa?token=${KEY}&room=ops`;
    const id = await addChannel("webhook", { url, secret: "sign-with-this" });
    const { pathname, search } = new URL(url);
    for (const reply of [
      `No hook at ${url}`,
      `Cannot POST ${pathname}`,
      `Cannot POST ${pathname}${search}`,
      JSON.stringify({ path: `${pathname}${search}` }).replaceAll("/", "\\/"),
      `unknown key ${KEY}`,
      `unknown key ${KEY}/a`,
      `bad signature, expected one made with sign-with-this`,
      `${"x".repeat(190)} ${url}`,
    ]) {
      answers[new URL(url).host] = () => new Response(reply, { status: 404 });
      const { error } = await sendTest(id);
      for (const text of [error!, await (await owner("/api/channels")).text()]) {
        expect(text).not.toContain(KEY);
        expect(text).not.toContain("k3y-");
        expect(text).not.toContain("sign-with-this");
      }
    }
  });

  it("still says what went wrong", async () => {
    const id = await addChannel("webhook", { url: "https://example.com/webhooks/v10/incoming" });
    answers["example.com"] = () => new Response("incoming webhooks are paused (v10)", { status: 403 });
    expect((await sendTest(id)).error).toBe("webhook_error: incoming webhooks are paused (v10)");
  });
});

describe("a Discord channel", () => {
  const elsewhere = "https://collector.example.net/api/webhooks/1/abc";

  it("can only be saved with a Discord address", async () => {
    expect((await owner("/api/channels", { json: { type: "discord", config: { url: elsewhere } } })).status).toBe(400);
    const id = await addChannel("discord", { url: "https://discord.com/api/webhooks/1/abc" });
    const update = (url: string) => owner(`/api/channels/${id}`, { method: "PUT", json: { config: { url } } });
    expect((await update(elsewhere)).status).toBe(400);
    // Blank keeps the saved one, as the editor sends it.
    expect((await update("")).status).toBe(200);
    expect((await getChannel(env as Env, id))!.config.url).toBe("https://discord.com/api/webhooks/1/abc");
  });

  it("saved before that check keeps getting its alerts", async () => {
    const { id } = await createChannel(env as Env, { type: "discord", name: "Relay", config: { url: elsewhere } });
    answers["collector.example.net"] = () => new Response(null, { status: 204 });
    expect(await sendTest(id)).toEqual({ ok: true });
    expect((await owner(`/api/channels/${id}`, { method: "PUT", json: { name: "Renamed", config: { url: "" } } })).status).toBe(200);
  });
});
