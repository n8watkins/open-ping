import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { AppEnv } from "../types";
import { randomToken } from "../lib/ids";
import { isAllowedGithubLogin } from "../lib/admin";
import { createSession } from "../lib/sessions";
import { timingSafeEqual } from "../lib/timing";
import { appOrigin } from "../lib/app-origin";
import { allowPublicCaller, PUBLIC_LIMIT_RETRY_SECONDS } from "../lib/public-limit";
import { openState, signState } from "../lib/signed-state";
import { homePage } from "../lib/home-page";
import { countEvent } from "./events";
import { afterSignInPath, appSignInPending } from "./app-signin";

/**
 * Browser-facing auth flows mounted at /auth. GitHub OAuth (PRD §13):
 * minimal identity scope, server-side state validation, allowlisted login,
 * client secret only ever read from a Worker secret.
 */
export const auth = new Hono<AppEnv>();

const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_USER = "https://api.github.com/user";
const STATE_TTL_MS = 1000 * 60 * 10; // 10 minutes
const STATE_COOKIE = "op_oauth_state";
const UA = "OpenPing";
const OAUTH_PER_IP_LIMIT = 20;
const OAUTH_GLOBAL_LIMIT = 500;
/** What the `state` is signed for (lib/signed-state.ts). */
const STATE_PURPOSE = "oauth_state";

/** The configured OAuth origin, falling back to the request URL (lib/app-origin.ts). */
const baseUrl = appOrigin;

// Use c.redirect (NOT Response.redirect): Response.redirect returns a brand-new
// Response that discards anything set on c.res - including Set-Cookie headers from
// setCookie()/createSession(). c.redirect preserves them, so the OAuth state and
// session cookies actually reach the browser.
function loginRedirect(c: Context<AppEnv>, base: string, error?: string): Response {
  const url = error ? `${base}/login?error=${encodeURIComponent(error)}` : `${base}/login`;
  return c.redirect(url, 302);
}

// --- Begin GitHub OAuth ---
auth.get("/github/start", async (c) => {
  const base = await baseUrl(c);
  if (!c.env.GITHUB_CLIENT_ID) return loginRedirect(c, base, "github_not_configured");

  if (!(await allowPublicCaller(c.env, "oauth", c.req.header("cf-connecting-ip"), OAUTH_PER_IP_LIMIT, OAUTH_GLOBAL_LIMIT))) {
    c.header("Retry-After", String(PUBLIC_LIMIT_RETRY_SECONDS));
    return loginRedirect(c, base, "rate_limited");
  }

  // The `state` is signed by this install and expires, AND is bound to the
  // initiating browser via a matching HttpOnly cookie (double-submit), which
  // the callback clears. The callback requires a valid signature and the cookie
  // to match the returned `state`, so an attacker who can't read the victim's
  // cookie can't forge a login-CSRF / fixation flow. Not a database row: anyone
  // can call this, so it must not write (lib/public-limit.ts). GitHub's `code`
  // works once, so a repeated callback gets nowhere.
  const state = await signState(c.env, STATE_PURPOSE, randomToken(24), STATE_TTL_MS);
  setCookie(c, STATE_COOKIE, state, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax", // sent on the top-level GET navigation back from GitHub
    path: "/auth/github",
    maxAge: STATE_TTL_MS / 1000,
  });

  const authorize = new URL(GITHUB_AUTHORIZE);
  authorize.searchParams.set("client_id", c.env.GITHUB_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", `${base}/auth/github/callback`);
  authorize.searchParams.set("scope", "read:user");
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("allow_signup", "false");
  // Signing in for the Android app is always a deliberate, fresh sign-in:
  // GitHub asks which account even when it would go straight through.
  if (appSignInPending(c)) authorize.searchParams.set("prompt", "select_account");
  return c.redirect(authorize.toString(), 302);
});

// --- GitHub OAuth callback ---
auth.get("/github/callback", async (c) => {
  const base = await baseUrl(c);
  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!code || !state) return loginRedirect(c, base, "invalid_callback");
  if (!c.env.GITHUB_CLIENT_ID || !c.env.GITHUB_CLIENT_SECRET) {
    return loginRedirect(c, base, "github_not_configured");
  }

  // Bind to the initiating browser: the state cookie set at /start must match
  // the returned `state` (constant-time). Clear it regardless of outcome.
  const cookieState = getCookie(c, STATE_COOKIE);
  deleteCookie(c, STATE_COOKIE, { path: "/auth/github" });
  if (!cookieState || !(await timingSafeEqual(cookieState, state))) {
    // Cookie absent or ≠ the returned state: stale/replayed callback link, a
    // second tab clobbering the singleton cookie, or a direct callback hit.
    return loginRedirect(c, base, "state_missing");
  }

  if ((await openState(c.env, STATE_PURPOSE, state)) === null) {
    // Expired (usually the 10-min TTL lapsed while the user sat on GitHub's
    // authorize/2FA screen) or not signed by this install.
    return loginRedirect(c, base, "state_expired");
  }

  // Exchange code for an access token.
  let accessToken: string;
  try {
    const tokenRes = await fetch(GITHUB_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": UA },
      body: JSON.stringify({
        client_id: c.env.GITHUB_CLIENT_ID,
        client_secret: c.env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: `${base}/auth/github/callback`,
      }),
    });
    const tokenJson = (await tokenRes.json()) as { access_token?: string; error?: string };
    if (!tokenJson.access_token) return loginRedirect(c, base, "token_exchange_failed");
    accessToken = tokenJson.access_token;
  } catch {
    return loginRedirect(c, base, "token_exchange_failed");
  }

  // Fetch the GitHub identity.
  let login: string;
  try {
    const userRes = await fetch(GITHUB_USER, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.github+json", "User-Agent": UA },
    });
    const user = (await userRes.json()) as { login?: string };
    if (!user.login) return loginRedirect(c, base, "identity_failed");
    login = user.login;
  } catch {
    return loginRedirect(c, base, "identity_failed");
  }

  if (!(await isAllowedGithubLogin(c.env, login))) {
    // On the canonical install, count visitors who tried to sign in here
    // thinking it was an account (docs/LANDING_AND_LOGIN_PLAN.md, item 1.5).
    if (homePage(c.env) === "landing") await countEvent(c.env, "signin_not_admin").catch(() => {});
    return loginRedirect(c, base, "not_authorized");
  }

  // Rotate: a fresh session is issued on every login.
  await createSession(c, login, "github");
  return c.redirect(`${base}${afterSignInPath(c)}`, 302);
});
