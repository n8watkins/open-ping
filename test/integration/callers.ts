/**
 * The two kinds of signed-in caller an integration test can be: the owner's
 * browser session, and an API token with chosen scopes. Requests go through the
 * real Worker.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";

import worker from "../../src/worker/index";
import { randomToken, sha256hex } from "../../src/worker/lib/ids";
import type { Env } from "../../src/worker/types";

const ORIGIN = "https://openping.test";

export interface Caller {
  (path: string, init?: { method?: string; json?: unknown; target?: Env }): Promise<Response>;
}

function callerWith(headers: Record<string, string>): Caller {
  return async (path, { method, json, target } = {}) =>
    worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: method ?? (json === undefined ? "GET" : "POST"),
        headers: { ...headers, ...(json === undefined ? {} : { "content-type": "application/json" }) },
        body: json === undefined ? undefined : JSON.stringify(json),
      }),
      target ?? (env as Env),
      createExecutionContext(),
    );
}

/** The owner's browser: a session written the way lib/sessions.ts writes one. */
export async function ownerSession(): Promise<Caller> {
  const token = randomToken(32);
  const csrf = randomToken(24);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO sessions (id, identity, identity_kind, csrf_secret, created_at, expires_at, last_seen_at, user_agent, ip)
     VALUES (?, 'owner', 'github', ?, ?, ?, ?, NULL, NULL)`,
  )
    .bind(await sha256hex(token), csrf, now, now + 3_600_000, now)
    .run();
  return callerWith({ cookie: `op_session=${token}`, "x-csrf-token": csrf });
}

/** An API token the owner created with exactly `scopes`. */
export async function tokenWith(owner: Caller, scopes: string[]): Promise<Caller> {
  const res = await owner("/api/api-tokens", { json: { name: `test ${scopes.join(" ")}`, scopes } });
  if (res.status !== 201) throw new Error(`creating a token failed: ${res.status} ${await res.text()}`);
  const { token } = await res.json<{ token: string }>();
  return callerWith({ authorization: `Bearer ${token}` });
}
