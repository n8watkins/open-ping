import { Hono } from "hono";
import type { AppEnv } from "../types";
import { clearSessionCookie, getSession, destroySession, listSessions, revokeAllSessions, revokeSession } from "../lib/sessions";
import { getAdminGithubLogin, getAdminEmail } from "../lib/admin";
import { getSetting } from "../db/settings";
import { timingSafeEqual } from "../lib/timing";
import { isValidMasterKey } from "../lib/crypto";
import { homePage } from "../lib/home-page";
import { countPasskeys, getPasskey } from "../db/passkeys";
import { relyingParty } from "../lib/passkey-ceremony";
import { requireAuth } from "../middleware/auth";

/** Session/identity endpoints mounted at /api/auth. */
export const apiAuth = new Hono<AppEnv>();

/** Current session + the CSRF token the client must echo on mutations. */
apiAuth.get("/me", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ authenticated: false });
  // A passkey session's identity is the passkey's row id; show its name.
  const identity =
    session.identity_kind === "passkey"
      ? ((await getPasskey(c.env, session.identity))?.name ?? "Passkey")
      : session.identity;
  return c.json({
    authenticated: true,
    identity,
    identityKind: session.identity_kind,
    csrf: session.csrf_secret,
    expiresAt: session.expires_at,
  });
});

/**
 * Unauthenticated bootstrap info for the login/setup screens, and what `/`
 * shows a signed-out visitor (`homePage`), which the app reads before it
 * renders anything at `/`, so no visitor sees the wrong page first.
 */
apiAuth.get("/status", async (c) => {
  const rp = await relyingParty(c);
  return c.json({
    setupComplete: (await getSetting(c.env, "setup_complete")) === "true",
    encryptionConfigured: isValidMasterKey(c.env.MASTER_KEY),
    githubEnabled: !!c.env.GITHUB_CLIENT_ID && !!c.env.GITHUB_CLIENT_SECRET,
    githubAdminConfigured: !!(await getAdminGithubLogin(c.env)),
    emailAdminConfigured: !!(await getAdminEmail(c.env)),
    // Passkey sign-in is offered only on installs that have one, and only on
    // the hostname passkeys are bound to (lib/passkey-ceremony.ts).
    passkeyConfigured: (await countPasskeys(c.env)) > 0,
    passkeyRpId: rp.rpId,
    passkeyOrigin: rp.origin,
    homePage: homePage(c.env),
    appSignIn: APP_SIGNIN_VERSION,
  });
});

/**
 * The version of the Android app's browser sign-in this install speaks
 * (routes/app-signin.ts). The app reads it before it adds an install, and asks
 * an older one to update first.
 */
export const APP_SIGNIN_VERSION = 1;

/** Explicit logout. Requires a valid session + matching CSRF token. */
apiAuth.post("/logout", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "unauthorized" }, 401);
  const csrf = c.req.header("x-csrf-token");
  if (!csrf || !(await timingSafeEqual(csrf, session.csrf_secret))) {
    return c.json({ error: "csrf_failed" }, 403);
  }
  await destroySession(c);
  return c.json({ ok: true });
});

/**
 * Sign out everywhere: revoke ALL sessions, whichever way (GitHub, email or a
 * passkey) they signed in, not just the current cookie. Lets the admin forcibly kill a leaked/stolen session token
 * (which is otherwise valid for up to 30 days) without waiting for expiry.
 */
apiAuth.post("/logout-all", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "unauthorized" }, 401);
  const csrf = c.req.header("x-csrf-token");
  if (!csrf || !(await timingSafeEqual(csrf, session.csrf_secret))) {
    return c.json({ error: "csrf_failed" }, 403);
  }
  await revokeAllSessions(c.env);
  clearSessionCookie(c);
  return c.json({ ok: true });
});

/**
 * Every signed-in session (Settings > Sign-in & security): which way it signed
 * in, whether it is the Android app's, its browser, and when it was last used.
 */
apiAuth.get("/sessions", requireAuth, async (c) => {
  const current = c.get("session")?.id ?? null;
  return c.json({ sessions: await listSessions(c.env, current) });
});

/** Sign one session out: a phone you lost, the app on a phone you don't recognise. */
apiAuth.delete("/sessions/:id", requireAuth, async (c) => {
  const session = c.get("session");
  const id = c.req.param("id");
  if (!/^[0-9a-f]{64}$/.test(id) || !(await revokeSession(c.env, id))) return c.json({ error: "not_found" }, 404);
  if (session?.id === id) clearSessionCookie(c);
  return c.json({ ok: true });
});
