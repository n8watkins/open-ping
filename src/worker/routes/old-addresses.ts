import { Hono, type Context } from "hono";
import type { AppEnv } from "../types";
import { homePage } from "../lib/home-page";
import { renderPlainPage } from "../lib/plain-page";

/**
 * Addresses the project's own site (HOME_PAGE="landing") used to have, so an
 * old link or bookmark still leads somewhere:
 *
 * - /pricing goes to what running OpenPing costs, on the landing page.
 * - /waitlist and the links from its emails (/waitlist/confirm and
 *   /waitlist/leave, which a mail app's unsubscribe button also POSTs to) say
 *   the list is closed. They read and change nothing.
 *
 * Every other install never had them, and answers its usual 404.
 */
export const oldAddresses = new Hono<AppEnv>();

oldAddresses.get("/pricing", async (c, next) => {
  if (homePage(c.env) !== "landing") return next();
  return c.redirect("/#free-plan", 302);
});

async function waitlistClosed(c: Context<AppEnv>, next: () => Promise<void>) {
  if (homePage(c.env) !== "landing") return next();
  c.header("Cache-Control", "no-store");
  c.header("X-Robots-Tag", "noindex");
  return c.html(
    renderPlainPage({
      title: "The waitlist is closed",
      heading: "The waitlist is closed",
      body: [
        "OpenPing is a tool you run yourself, in your own Cloudflare account, and a hosted version is no longer planned.",
        "The list won't be emailed, so there is nothing you need to do. To have your address deleted from it, write to support@n8builds.dev.",
      ],
      action: { href: "/install", label: "Run OpenPing yourself" },
      secondary: { href: "/", label: "Back to OpenPing" },
    }),
  );
}
oldAddresses.all("/waitlist", waitlistClosed);
oldAddresses.all("/waitlist/*", waitlistClosed);
