import type { Env } from "../types";
import { hitRateLimit } from "../db/rate-limit";
import { sendResendEmail } from "./channels/resend";
import type { SendResult } from "./channels/http";

/**
 * Where OpenPing's email goes out (alerts, the weekly summary, the monthly
 * report, sign-in links).
 *
 * - With a `MAILROOM` service binding (the canonical install: github.com/
 *   n8watkins/mailroom, app "openping"), every email goes through mailroom,
 *   which holds the account's one Email Service binding and its monthly caps.
 *   MAILROOM wins over EMAIL and Resend when it is present.
 * - Otherwise a plain install that set its own RESEND_API_KEY sends through
 *   Resend (channels/resend.ts), and one without a key through Cloudflare Email
 *   Service, the Worker's `EMAIL` send_email binding (no API key), both from the
 *   `email_from` setting. EMAIL_TRANSPORT (cloudflare or resend) picks one.
 */

/** One email, already rendered. */
export interface OutgoingEmail {
  /** The From address. */
  from: string;
  to: string;
  subject: string;
  html?: string;
  text?: string;
  /** What it is, for the counts per category. */
  category: MailCategory;
  /** Extra message headers, such as List-Unsubscribe. */
  headers?: Record<string, string>;
}

export type MailCategory = "alert" | "report" | "signin";

export interface MailTransport {
  send(message: OutgoingEmail): Promise<SendResult>;
}

/** The slice of the Workers `send_email` binding this module uses. */
export interface EmailBinding {
  send(message: {
    to: string;
    from: { email: string; name?: string };
    subject: string;
    html?: string;
    text?: string;
    headers?: Record<string, string>;
  }): Promise<unknown>;
}

/** What mailroom's `send()` takes and answers (github.com/n8watkins/mailroom, src/types.ts). */
export interface MailroomBinding {
  send(request: {
    kind: string;
    to: string;
    subject: string;
    text: string;
    html?: string;
    from?: string;
    fromName?: string;
    replyTo?: string;
    headers?: Record<string, string>;
    key?: string;
  }): Promise<{ ok: true; messageId: string; duplicate?: boolean } | { ok: false; code: string; retryable: boolean; message: string }>;
}

export type MailProvider = "mailroom" | "cloudflare" | "resend";

/** Which provider this install sends with; null when none is set up. */
export function mailProvider(env: Env): MailProvider | null {
  if (env.MAILROOM) return "mailroom";
  const wanted = env.EMAIL_TRANSPORT?.trim().toLowerCase();
  if (wanted === "resend") return env.RESEND_API_KEY ? "resend" : null;
  if (wanted === "cloudflare") return env.EMAIL ? "cloudflare" : null;
  // Unset: a Resend key is something the owner set on purpose, while the EMAIL
  // binding ships in wrangler.jsonc, so it says nothing about whether Cloudflare
  // Email is set up. An install that sent through Resend before the binding
  // existed must keep doing so after an upgrade.
  if (env.RESEND_API_KEY) return "resend";
  return env.EMAIL ? "cloudflare" : null;
}

/** The From address used when the `email_from` setting is empty. */
export function defaultFrom(env: Env): string {
  return env.DEFAULT_EMAIL_FROM?.trim() || "OpenPing <onboarding@resend.dev>";
}

/** "Name <a@b.c>" or "a@b.c" as the binding's {email, name}. */
export function parseFrom(from: string): { email: string; name?: string } {
  const m = from.match(/^\s*(.*?)\s*<\s*([^>]+?)\s*>\s*$/);
  const address = m?.[2];
  if (address) return m[1] ? { email: address, name: m[1].replace(/^"|"$/g, "") } : { email: address };
  return { email: from.trim() };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAILY_CAP = 150;

/** Emails per UTC day this install may send (EMAIL_DAILY_CAP, default 150). */
export function emailDailyCap(env: Env): number {
  const n = Number(env.EMAIL_DAILY_CAP);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_DAILY_CAP;
}

/**
 * Cloudflare Email Service through the `EMAIL` binding. Keeps the install under
 * a daily cap (counted in D1, so it holds across Worker isolates) and logs one
 * line per send with the category and never an address. The per-category
 * counts live in `rate_limits` under `email-sent:<category>`, for an admin page.
 */
export function cloudflareTransport(env: Env, now: () => number = Date.now): MailTransport {
  return {
    async send(m) {
      const binding = env.EMAIL;
      if (!binding) return { ok: false, error: "email_not_configured" };
      const t = now();
      const cap = await hitRateLimit(env, "email-sent:all", emailDailyCap(env), { now: t, windowMs: DAY_MS });
      if (!cap.allowed) {
        console.error(JSON.stringify({ event: "email_daily_cap_reached", category: m.category }));
        return { ok: false, error: "email_daily_cap", deferUntil: nextUtcDay(t) };
      }
      try {
        await binding.send({
          to: m.to,
          from: parseFrom(m.from),
          subject: m.subject,
          ...(m.html ? { html: m.html } : {}),
          text: m.text ?? "",
          ...(m.headers ? { headers: m.headers } : {}),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { ok: false, error: `cloudflare_email_error: ${detail.slice(0, 200)}` };
      }
      console.log(JSON.stringify({ event: "email_sent", category: m.category }));
      await hitRateLimit(env, `email-sent:${m.category}`, Number.MAX_SAFE_INTEGER, { now: t, windowMs: DAY_MS }).catch(() => undefined);
      return { ok: true };
    },
  };
}

/** mailroom's kind for each of OpenPing's email categories (all allowed for app "openping" in its apps file). */
const MAILROOM_KINDS: Record<MailCategory, string> = { alert: "alert", report: "report", signin: "signin" };

/**
 * The shared mailroom, over the `MAILROOM` service binding. The install's
 * EMAIL_DAILY_CAP still applies locally. mailroom picks the sender (its app's
 * first sender), since the app's From must be one mailroom lists; the From
 * name is kept. A refused send is logged by code and returned as the outbox's
 * last error; caps wait for the next UTC day instead of spending attempts, and
 * every other refusal goes through the outbox's bounded backoff.
 */
export function mailroomTransport(env: Env, now: () => number = Date.now): MailTransport {
  return {
    async send(m) {
      const binding = env.MAILROOM;
      if (!binding) return { ok: false, error: "email_not_configured" };
      const t = now();
      const cap = await hitRateLimit(env, "email-sent:all", emailDailyCap(env), { now: t, windowMs: DAY_MS });
      if (!cap.allowed) {
        console.error(JSON.stringify({ event: "email_daily_cap_reached", category: m.category }));
        return { ok: false, error: "email_daily_cap", deferUntil: nextUtcDay(t) };
      }
      const name = parseFrom(m.from).name;
      let result: Awaited<ReturnType<MailroomBinding["send"]>>;
      try {
        result = await binding.send({
          kind: MAILROOM_KINDS[m.category],
          to: m.to,
          subject: m.subject,
          text: m.text ?? "",
          ...(m.html ? { html: m.html } : {}),
          ...(name ? { fromName: name } : {}),
          ...(m.headers ? { headers: m.headers } : {}),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(JSON.stringify({ event: "mailroom_unreachable", category: m.category }));
        return { ok: false, error: `mailroom_unavailable: ${detail.slice(0, 200)}` };
      }
      if (!result.ok) {
        console.error(JSON.stringify({ event: "mailroom_refused", category: m.category, code: result.code }));
        const failed: SendResult = { ok: false, error: `mailroom_${result.code}: ${result.message}`.slice(0, 300) };
        // A spent cap resets at a UTC boundary; waiting costs no attempt and cannot loop.
        if (result.code.startsWith("cap_") || result.code === "daily_limit") failed.deferUntil = nextUtcDay(t);
        return failed;
      }
      console.log(JSON.stringify({ event: "email_sent", category: m.category, via: "mailroom" }));
      await hitRateLimit(env, `email-sent:${m.category}`, Number.MAX_SAFE_INTEGER, { now: t, windowMs: DAY_MS }).catch(() => undefined);
      return { ok: true };
    },
  };
}

/** Resend, with the install's own key. */
export function resendTransport(env: Env): MailTransport {
  return {
    send: (m) => sendResendEmail(env, { from: m.from, to: m.to, subject: m.subject, html: m.html, text: m.text, headers: m.headers }),
  };
}

/** The next UTC midnight after `now`, when a daily email cap starts over. */
export function nextUtcDay(now: number): number {
  const next = new Date(now);
  next.setUTCHours(24, 0, 0, 0);
  return next.getTime();
}

/** The transport of the install's provider. */
export function mailTransport(env: Env): MailTransport {
  const provider = mailProvider(env);
  if (provider === "mailroom") return mailroomTransport(env);
  return provider === "resend" ? resendTransport(env) : cloudflareTransport(env);
}

/** Sends one email through the install's transport. */
export function sendEmail(env: Env, message: OutgoingEmail): Promise<SendResult> {
  return mailTransport(env).send(message);
}

/** Can this install send email at all? (Settings and sign-in options say so.) */
export function emailConfigured(env: Env): boolean {
  return mailProvider(env) !== null;
}
