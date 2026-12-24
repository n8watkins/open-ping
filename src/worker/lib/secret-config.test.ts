import { describe, it, expect } from "vitest";
import { encryptValue, generateMasterKey } from "./crypto";
import {
  secretValuePresent,
  isCiphertext,
  encryptConfig,
  decryptConfig,
  redactConfig,
  redactConfigForToken,
  keepStoredSecrets,
} from "./secret-config";
import type { Env } from "../types";

function envWithKey(): Env {
  return { MASTER_KEY: generateMasterKey() } as unknown as Env;
}

const noKeyEnv = {} as unknown as Env;

describe("secretValuePresent", () => {
  it("is true only for non-empty strings", () => {
    expect(secretValuePresent("x")).toBe(true);
    expect(secretValuePresent("")).toBe(false);
    expect(secretValuePresent(undefined)).toBe(false);
    expect(secretValuePresent(123)).toBe(false);
  });
});

describe("isCiphertext (structural, not a prefix sniff)", () => {
  it("accepts only a well-formed v1:<iv>:<ct> or v2:<kid>:<iv>:<ct> shape", () => {
    expect(isCiphertext("v1:AAAA:BBBB")).toBe(true);
    expect(isCiphertext("v1:abc123+/=:def456+/=")).toBe(true);
    expect(isCiphertext("v2:0a1b2c3d:AAAA:BBBB")).toBe(true);
  });
  it("rejects plaintext that merely starts with 'v1:'", () => {
    // The bug: such a value used to be mistaken for ciphertext and stored raw.
    expect(isCiphertext("v1:my-password")).toBe(false);
    expect(isCiphertext("v1:")).toBe(false);
    expect(isCiphertext("v1:onlyonesegment")).toBe(false);
    expect(isCiphertext("v2:AAAA:BBBB")).toBe(false);
    expect(isCiphertext("v2:0A1B2C3D:AAAA:BBBB")).toBe(false);
    expect(isCiphertext("v2:0a1b2c3d:AAAA")).toBe(false);
    expect(isCiphertext("plain")).toBe(false);
    expect(isCiphertext(123)).toBe(false);
  });
});

describe("a plaintext secret beginning with 'v1:' is still encrypted at rest", () => {
  it("does not skip encryption for a colon-containing 'v1:'-prefixed value", async () => {
    const env = envWithKey();
    const hbConfig = { intervalSeconds: 3600, secret: "v1:looks-like-cipher" };
    const enc = await encryptConfig(env, "heartbeat", hbConfig);
    expect(JSON.stringify(enc)).not.toContain("looks-like-cipher");
    const dec = await decryptConfig(env, enc);
    expect(dec.secret).toBe("v1:looks-like-cipher");
  });
});

describe("encrypt/decrypt round-trip with a master key", () => {
  it("seals every HTTP config field and restores the complete document", async () => {
    const env = envWithKey();

    const httpConfig = {
      url: "https://api-user:api-pass@example.com/check?token=query-secret",
      method: "POST",
      headers: { Authorization: "custom-secret", "X-Api-Key": "header-secret" },
      body: '{"password":"body-secret"}',
      auth: { type: "bearer", token: "super-secret-token" },
    };
    const encHttp = await encryptConfig(env, "http", httpConfig);
    const stored = JSON.stringify(encHttp);
    expect(Object.keys(encHttp)).toEqual(["__openping_sealed_config_v1"]);
    expect(stored).not.toContain("api-pass");
    expect(stored).not.toContain("query-secret");
    expect(stored).not.toContain("header-secret");
    expect(stored).not.toContain("body-secret");
    expect(stored).not.toContain("super-secret-token");

    const decHttp = await decryptConfig(env, encHttp);
    expect(decHttp).toEqual(httpConfig);
  });

  it("seals and restores heartbeat configuration", async () => {
    const env = envWithKey();

    const hbConfig = { intervalSeconds: 3600, secret: "hb-secret" };
    const encHb = await encryptConfig(env, "heartbeat", hbConfig);
    expect(JSON.stringify(encHb)).not.toContain("hb-secret");

    const decHb = await decryptConfig(env, encHb);
    expect(decHb).toEqual(hbConfig);
  });

  it("is idempotent: already-encrypted values are not re-encrypted", async () => {
    const env = envWithKey();
    const once = await encryptConfig(env, "heartbeat", { secret: "s" });
    const twice = await encryptConfig(env, "heartbeat", once);
    expect(twice).toEqual(once);
    expect((await decryptConfig(env, twice)).secret).toBe("s");
  });

  it("leaves an envelope intact when the key is wrong", async () => {
    const stored = await encryptConfig(envWithKey(), "http", {
      url: "https://example.com?token=hidden",
    });

    await expect(decryptConfig(envWithKey(), stored)).resolves.toEqual(stored);
  });
});

describe("legacy config compatibility", () => {
  it("reads plaintext rows unchanged", async () => {
    const legacy = {
      url: "https://example.com",
      headers: { "X-Legacy": "plain" },
      auth: { type: "bearer", token: "plain-token" },
    };

    await expect(decryptConfig(envWithKey(), legacy)).resolves.toEqual(legacy);
  });

  it("decrypts rows with legacy field-level encryption", async () => {
    const env = envWithKey();
    const encryptedToken = await encryptValue(env, "legacy-token");
    const legacy = {
      url: "https://example.com",
      auth: { type: "bearer", token: encryptedToken },
    };

    await expect(decryptConfig(env, legacy)).resolves.toEqual({
      url: "https://example.com",
      auth: { type: "bearer", token: "legacy-token" },
    });
  });

  it("migrates legacy field encryption into a sealed document on write", async () => {
    const env = envWithKey();
    const encryptedToken = await encryptValue(env, "legacy-token");
    const stored = await encryptConfig(env, "http", {
      url: "https://example.com",
      auth: { type: "bearer", token: encryptedToken },
    });

    expect(Object.keys(stored)).toEqual(["__openping_sealed_config_v1"]);
    await expect(decryptConfig(env, stored)).resolves.toEqual({
      url: "https://example.com",
      auth: { type: "bearer", token: "legacy-token" },
    });
  });
});

describe("no master key (best-effort)", () => {
  it("returns plaintext config unchanged", async () => {
    const config = {
      url: "https://example.com",
      auth: { type: "bearer", token: "plain-token" },
    };
    const enc = await encryptConfig(noKeyEnv, "http", config);
    expect((enc.auth as Record<string, unknown>).token).toBe("plain-token");
  });
});

describe("redactConfig", () => {
  it("blanks token/password/secret but keeps non-secret fields", () => {
    const http = {
      url: "https://example.com",
      auth: { type: "basic", username: "admin", password: "p@ss" },
    };
    const red = redactConfig(http);
    expect((red.auth as Record<string, unknown>).password).toBe("");
    expect((red.auth as Record<string, unknown>).username).toBe("admin");
    expect(red.url).toBe("https://example.com");

    const hb = { intervalSeconds: 60, secret: "shh" };
    const redHb = redactConfig(hb);
    expect(redHb.secret).toBe("");
    expect(redHb.intervalSeconds).toBe(60);

    // Original config is not mutated (deep clone).
    expect((http.auth as Record<string, unknown>).password).toBe("p@ss");
  });
});

describe("redactConfigForToken", () => {
  it("also blanks header values and swaps the request body for a marker", () => {
    const config = {
      url: "https://example.com",
      method: "POST",
      headers: [{ name: "X-Api-Key", value: "k-123" }],
      body: '{"token":"b-456"}',
      auth: { type: "bearer", token: "t-789" },
    };
    const red = redactConfigForToken(config);
    expect(red).toEqual({
      url: "https://example.com",
      method: "POST",
      headers: [{ name: "X-Api-Key", value: "" }],
      bodySet: true,
      auth: { type: "bearer", token: "" },
    });
    // The original is untouched.
    expect(config.headers[0]!.value).toBe("k-123");
    expect(config.body).toContain("b-456");
  });

  it("adds no marker when there is no body, and leaves other monitor types alone", () => {
    expect(redactConfigForToken({ url: "https://example.com", headers: [] })).toEqual({
      url: "https://example.com",
      headers: [],
    });
    expect(redactConfigForToken({ host: "db.example.com", port: 5432 })).toEqual({ host: "db.example.com", port: 5432 });
  });
});

describe("keepStoredSecrets", () => {
  const stored = {
    url: "https://example.com/health",
    method: "POST",
    headers: [
      { name: "X-Api-Key", value: "k-123" },
      { name: "Accept", value: "application/json" },
    ],
    body: '{"query":"up"}',
    auth: { type: "bearer", token: "existing-token" },
  };
  const paths = (kept: { path: (string | number)[] }[]) => kept.map((k) => k.path.join("."));

  it("fills in a blank or missing token, and reports it", () => {
    for (const token of ["", undefined]) {
      const r = keepStoredSecrets({ auth: { type: "bearer", token } }, stored);
      expect(r.config.auth).toEqual({ type: "bearer", token: "existing-token" });
      expect(paths(r.kept)).toEqual(["auth.token"]);
    }
  });

  it("uses a token that was sent, and reports nothing", () => {
    const r = keepStoredSecrets({ auth: { type: "bearer", token: "new-token" } }, stored);
    expect(r.config.auth).toEqual({ type: "bearer", token: "new-token" });
    expect(r.kept).toEqual([]);
  });

  it("never brings back a credential of another auth type", () => {
    for (const auth of [{ type: "none" }, { type: "basic", username: "ops", password: "" }]) {
      const r = keepStoredSecrets({ auth }, stored);
      expect(r.config.auth).toEqual(auth);
      expect(r.kept).toEqual([]);
    }
    // Left behind by an older version, which kept the password when auth was turned off.
    const stale = { auth: { type: "none", password: "old" } };
    const r = keepStoredSecrets({ auth: { type: "basic", username: "ops", password: "" } }, stale);
    expect(r.config.auth).toEqual({ type: "basic", username: "ops", password: "" });
  });

  it("reads a blank header value as unchanged only for a caller that never sees values", () => {
    const headers = [{ name: "x-api-key", value: "" }, { name: "Accept", value: "text/plain" }, { name: "X-New", value: "" }];
    const token = keepStoredSecrets({ headers }, stored, { blankHeaderIsUnchanged: true });
    expect(token.config.headers).toEqual([
      { name: "x-api-key", value: "k-123" },
      { name: "Accept", value: "text/plain" },
      { name: "X-New", value: "" },
    ]);
    expect(paths(token.kept)).toEqual(["headers.0.value"]);

    const editor = keepStoredSecrets({ headers }, stored);
    expect(editor.config.headers).toEqual(headers);
    expect(editor.kept).toEqual([]);
  });

  it("matches headers with the same name in order", () => {
    const twice = { headers: [{ name: "X-Key", value: "one" }, { name: "X-Key", value: "two" }] };
    const r = keepStoredSecrets(
      { headers: [{ name: "X-Key", value: "new" }, { name: "X-Key", value: "" }] },
      twice,
      { blankHeaderIsUnchanged: true },
    );
    expect(r.config.headers).toEqual([{ name: "X-Key", value: "new" }, { name: "X-Key", value: "two" }]);
  });

  it("keeps the request body only when the edit says it is unchanged", () => {
    expect(keepStoredSecrets({}, stored).config).not.toHaveProperty("body");
    const same = keepStoredSecrets({}, stored, { bodyUnchanged: true });
    expect(same.config.body).toBe(stored.body);
    expect(paths(same.kept)).toEqual(["body"]);
    // A body that was sent wins over the marker, even an empty one.
    const sent = keepStoredSecrets({ body: "" }, stored, { bodyUnchanged: true });
    expect(sent.config.body).toBe("");
    expect(sent.kept).toEqual([]);
  });

  it("counts everything a partial update did not send as kept", () => {
    const r = keepStoredSecrets({ ...stored, url: "https://other.example" }, stored, { sent: new Set(["url"]) });
    expect(paths(r.kept)).toEqual(["auth.token", "headers.0.value", "headers.1.value", "body"]);
    const cleared = keepStoredSecrets(
      { url: "https://other.example", auth: { type: "none" }, headers: [] },
      stored,
      { sent: new Set(["url", "auth", "headers", "body"]) },
    );
    expect(cleared.kept).toEqual([]);
    expect(cleared.config).toEqual({ url: "https://other.example", auth: { type: "none" }, headers: [] });
  });

  it("keeps a heartbeat's shared secret unless a partial update removed it", () => {
    const heartbeat = { intervalSeconds: 60, secret: "shh" };
    expect(keepStoredSecrets({ intervalSeconds: 60 }, heartbeat).config.secret).toBe("shh");
    expect(keepStoredSecrets({ intervalSeconds: 60, secret: "" }, heartbeat).config.secret).toBe("shh");
    expect(keepStoredSecrets({ intervalSeconds: 60, secret: "new" }, heartbeat).config.secret).toBe("new");
    const removed = keepStoredSecrets({ intervalSeconds: 60 }, heartbeat, { sent: new Set(["secret"]) });
    expect(removed.config).toEqual({ intervalSeconds: 60 });
  });

  it("preserves a redacted token across decrypt, merge, reseal, and redact", async () => {
    const env = envWithKey();
    const existing = await decryptConfig(
      env,
      await encryptConfig(env, "http", {
        url: "https://example.com?credential=protected",
        auth: { type: "bearer", token: "existing-token" },
      }),
    );
    const { config } = keepStoredSecrets(
      { url: "https://example.com/new", auth: { type: "bearer", token: "" } },
      existing,
    );
    const resealed = await encryptConfig(env, "http", config);
    const resolved = await decryptConfig(env, resealed);

    expect(resolved).toEqual({
      url: "https://example.com/new",
      auth: { type: "bearer", token: "existing-token" },
    });
    expect(redactConfig(resolved)).toEqual({
      url: "https://example.com/new",
      auth: { type: "bearer", token: "" },
    });
    expect(JSON.stringify(resealed)).not.toContain("existing-token");
  });
});
