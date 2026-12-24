import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RETIRED_VARS, buildProdConfig, parseJsonc } from "./prod-config.mjs";

const ID = "11111111-2222-3333-4444-555555555555";
const template = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));

describe("parseJsonc", () => {
  it("drops comments and trailing commas but keeps them inside strings", () => {
    const text = '{\n  // note\n  "a": "x // y /* z */", /* block */\n  "b": [1, 2,],\n}';
    expect(parseJsonc(text)).toEqual({ a: "x // y /* z */", b: [1, 2] });
  });

  it("keeps commas before a bracket inside strings", () => {
    expect(parseJsonc('{"a": "x,}", "b": "y, ]",}')).toEqual({ a: "x,}", b: "y, ]" });
  });

  it("drops a trailing comma followed by a comment", () => {
    expect(parseJsonc('{"a": 1, // last\n}')).toEqual({ a: 1 });
  });

  it("keeps escaped quotes inside strings", () => {
    expect(parseJsonc('{"a": "say \\"hi\\" // not a comment"}')).toEqual({
      a: 'say "hi" // not a comment',
    });
  });

  it("parses the real wrangler.jsonc", () => {
    expect(template.name).toBe("open-ping");
    expect(template.d1_databases[0]).toMatchObject({ binding: "DB", database_name: "open-ping" });
    // A public template never carries one account's database id.
    expect(template.d1_databases[0]).not.toHaveProperty("database_id");
  });
});

describe("buildProdConfig", () => {
  it("swaps in the database id and overrides vars, keeping everything else", () => {
    const config = buildProdConfig(template, {
      database_id: ID,
      vars: { WAITLIST_ENABLED: "true" },
    });
    expect(config.d1_databases[0]).toEqual({ ...template.d1_databases[0], database_id: ID });
    expect(config.vars).toEqual({ ...template.vars, WAITLIST_ENABLED: "true" });
    expect(config.triggers).toEqual(template.triggers);
    expect(config.main).toBe(template.main);
  });

  it("lets a deployment swap the EMAIL binding for a service binding", () => {
    const services = [{ binding: "MAILROOM", service: "mailroom", entrypoint: "Mailroom", props: { app: "openping" } }];
    const config = buildProdConfig(template, { database_id: ID, services, send_email: [] });
    expect(config.services).toEqual(services);
    expect(config.send_email).toEqual([]);
    expect(buildProdConfig(template, { database_id: ID }).send_email).toEqual(template.send_email);
    expect(() => buildProdConfig(template, { database_id: ID, services: {} })).toThrow(/services/);
  });

  it("lets a deployment turn off the workers.dev address and preview URLs", () => {
    const config = buildProdConfig(template, { database_id: ID, workers_dev: false, preview_urls: false });
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(buildProdConfig(template, { database_id: ID })).not.toHaveProperty("workers_dev");
    expect(() => buildProdConfig(template, { database_id: ID, workers_dev: "no" })).toThrow(/workers_dev/);
  });

  it("keeps the template's vars when no overrides are given", () => {
    expect(buildProdConfig(template, { database_id: ID }).vars).toEqual(template.vars);
  });

  it("rejects a missing or malformed database id", () => {
    expect(() => buildProdConfig(template, {})).toThrow(/database_id/);
    expect(() => buildProdConfig(template, { database_id: "nope" })).toThrow(/database_id/);
  });

  it("refuses a template that already carries a database id", () => {
    const withId = {
      ...template,
      d1_databases: [{ ...template.d1_databases[0], database_id: ID }],
    };
    expect(() => buildProdConfig(withId, { database_id: ID })).toThrow(/remove the D1 database_id/);
  });

  it("rejects a template without the DB binding", () => {
    expect(() => buildProdConfig({ ...template, d1_databases: [] }, { database_id: ID })).toThrow(
      /bound as "DB"/,
    );
  });

  it("rejects a var the template does not define, so typos fail loudly", () => {
    expect(() =>
      buildProdConfig(template, { database_id: ID, vars: { WAITLIST_ENABLE: "true" } }),
    ).toThrow(/unknown var "WAITLIST_ENABLE"/);
  });

  it("leaves out vars that no longer do anything, so an old deploy.local.json still deploys", () => {
    const old = { HOME_PAGE: "landing", HOSTED_SIGNUP_URL: "https://app.example.com/sign-up" };
    expect(buildProdConfig(template, { database_id: ID, vars: old }).vars).toEqual({ ...template.vars, HOME_PAGE: "landing" });
    for (const name of RETIRED_VARS) expect(template.vars).not.toHaveProperty(name);
  });

  it("rejects non-string var values", () => {
    expect(() =>
      buildProdConfig(template, { database_id: ID, vars: { WAITLIST_ENABLED: true } }),
    ).toThrow(/must be a string/);
  });
});
