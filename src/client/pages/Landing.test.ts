import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import Landing from "./Landing";

/** The landing page, rendered to HTML the way a first paint shows it. */

// Build-time constant (vite.config.ts): the GitHub star count. Set before the
// describe block below renders the page while collecting.
vi.stubGlobal("__OP_STARS__", 12);

function render(): string {
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Landing)));
}

/** Visible text only, with tags stripped and whitespace collapsed. */
function text(html: string): string {
  return html
    .replace(/<style>[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

describe("the landing page", () => {
  const html = render();
  const copy = text(html);

  it("describes a tool people run in their own Cloudflare account", () => {
    expect(copy).toContain("Uptime monitoring on your own Cloudflare");
    expect(copy).toContain("free, in your own Cloudflare account");
    expect(copy).toContain("who signs in with a passkey, GitHub or an email link");
    expect(copy).toContain("OpenPing (your own account)");
  });

  it("offers nothing but running it yourself: no hosted plan, price or waitlist", () => {
    expect(copy).not.toMatch(/waitlist|free trial|OpenPing Hosted|hosted version|let me run it|a year/i);
    expect(html).not.toContain('id="pricing"');
    expect(html).not.toContain("<form");
  });

  it("sends every deploy button to the install guide", () => {
    // Header (desktop and phone), hero and the closing call to action, then the
    // guide links in Quick start, the FAQ and the footer.
    expect(html.match(/href="\/install"/g)!.length).toBeGreaterThanOrEqual(6);
    expect(copy).toContain("Deploy free to your Cloudflare");
  });

  // src/worker/lib/budget.test.ts holds these to what the scheduler does.
  it("states the Free plan's limits from docs/FREE_TIER.md", () => {
    expect(copy).toContain("About 37 Monitors on at once, Free plan");
    expect(copy).toContain("about 37 monitors fit at once");
    expect(copy).toContain("Up to 200 Per run on Workers Paid");
    expect(copy).toContain("50 outbound requests per run on Free");
    expect(copy).not.toMatch(/about 24\b|database queries/i);
  });

  it("links only to sections the page has", () => {
    const targets = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
    expect(targets).toContain("free-plan");
    for (const id of targets) expect(html).toContain(`id="${id}"`);
  });
});
