import { expect, test as base, type Browser, type Page } from "@playwright/test";
import { SITE_URL, startFreshInstall, WEBHOOK_URL } from "./fresh-install";

// A brand-new install, end to end, the way a person meets it: the setup wizard, a first alert
// channel, a first monitor, the site going down and coming back with an alert each time, and what
// a visitor sees meanwhile. It runs its own server (e2e/fresh-install.ts), not e2e/serve.mjs.

const test = base.extend<{ install: Awaited<ReturnType<typeof startFreshInstall>> }>({
  // eslint-disable-next-line no-empty-pattern
  install: async ({}, use, testInfo) => {
    const install = await startFreshInstall();
    await use(install);
    if (testInfo.status !== testInfo.expectedStatus) await testInfo.attach("worker-logs", { body: install.logs(), contentType: "text/plain" });
    await install.close();
  },
});

// A control that never shows up fails within seconds, not at the end of the long test timeout.
test.use({ actionTimeout: 10_000 });

/** A device with a fingerprint reader that always says yes, so the page can create and use a passkey. */
async function addPasskeyDevice(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}

/** Opens the public status page as someone new, with no cookies and nothing cached, and checks what it says. */
async function expectVisitorSees(browser: Browser, origin: string, overall: string, state: string) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/status`);
    await expect(page.getByText(overall, { exact: true })).toBeVisible({ timeout: 3_000 });
    const service = page.locator("div", { has: page.getByText("Corner shop", { exact: true }), hasText: "90 days ago" }).last();
    await expect(service.getByText(state, { exact: true })).toBeVisible({ timeout: 3_000 });
    expect(await context.cookies()).toEqual([]);
  } finally {
    await context.close();
  }
}

test("a new install, from the setup wizard to a recovered outage", async ({ page, browser, install }) => {
  // Starting a server, OpenPing's own 5 second pause before it confirms a failure, and the 20
  // seconds the public page may be behind all count toward this.
  test.setTimeout(120_000);
  const { origin, alerts } = install;

  await test.step("finish setup with the setup token", async () => {
    await addPasskeyDevice(page);
    await page.goto(`${origin}/login`);
    await expect(page).toHaveURL(`${origin}/setup`);
    await page.getByLabel("Setup token").fill("not-the-token");
    await page.getByRole("button", { name: "Continue securely" }).click();
    await expect(page.getByRole("alert")).toHaveText("That setup token is not valid.");
    await page.getByLabel("Setup token").fill(install.setupToken);
    await page.getByRole("button", { name: "Continue securely" }).click();

    const next = page.getByRole("button", { name: "Continue", exact: true });
    await expect(page.getByRole("heading", { name: "Welcome to OpenPing" })).toBeVisible();
    await next.click();
    await expect(page.getByLabel("Installation URL")).toHaveValue(origin);
    await next.click();
    await page.getByLabel("Installation timezone").selectOption("America/New_York");
    await next.click();
    await page.getByRole("button", { name: "Create a passkey" }).click();
    await expect(page.getByRole("status")).toContainText("Passkey created.");
    await next.click();
    await expect(page.getByRole("heading", { name: "You're all set" })).toBeVisible();
    await page.getByRole("button", { name: "Finish setup" }).click();

    await expect(page).toHaveURL(`${origin}/login`);
    await page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await expect(page).toHaveURL(`${origin}/`);
  });

  await test.step("add a webhook as the first alert channel", async () => {
    await page.getByRole("link", { name: "Alerts" }).first().click();
    await page.getByRole("button", { name: "Add channel", exact: true }).first().click();
    const form = page.locator("form", { has: page.getByLabel("Type") });
    await form.getByLabel("Type").selectOption("webhook");
    await form.getByLabel("Name").fill("On-call webhook");
    await form.getByLabel("Webhook URL").fill(WEBHOOK_URL);
    await form.getByRole("button", { name: "Add channel" }).click();
    await expect(form).toHaveCount(0);
    await expect(page.getByText("On-call webhook")).toBeVisible();
  });

  await test.step("add the first monitor, shown to the public", async () => {
    await page.getByRole("link", { name: "Monitors" }).first().click();
    await page.getByRole("link", { name: "New", exact: true }).click();
    await page.getByLabel(/^Name/).fill("Corner shop");
    await page.getByLabel(/^URL/).fill(SITE_URL);
    await page.getByLabel("Show on public status pages").check();
    await page.getByRole("button", { name: "Create monitor" }).click();
    await expect(page.getByRole("heading", { name: "Corner shop" })).toBeVisible();
    await expect(page.getByText("Up", { exact: true }).first()).toBeVisible();
  });

  await test.step("turn the public status page on", async () => {
    await page.getByRole("link", { name: /^Status pages?$/ }).first().click();
    await page.getByRole("link", { name: "Edit" }).click();
    await page.getByLabel("Enabled").check();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Enabled", { exact: true })).toBeVisible();
  });

  await test.step("a run that finds the site up alerts nobody", async () => {
    const visits = install.siteVisits();
    await install.nextScheduledRun();
    expect(install.siteVisits()).toBe(visits + 1);
    expect(alerts).toEqual([]);
  });

  await test.step("the site goes down: the next run notices, and the alert arrives", async () => {
    install.setSiteStatus(503);
    await install.nextScheduledRun();
    await expect.poll(() => alerts).toEqual([expect.objectContaining({ event: "down", monitorName: "Corner shop", statusCode: 503 })]);
    await expectVisitorSees(browser, origin, "Major outage", "Down");
  });

  await test.step("the site comes back: the next run notices, and the recovery alert arrives", async () => {
    install.setSiteStatus(200);
    await install.nextScheduledRun();
    await expect.poll(() => alerts.slice(1)).toEqual([expect.objectContaining({ event: "recovered", monitorName: "Corner shop", incidentId: alerts[0]!.incidentId })]);
    // The public page may be up to 20 seconds old (STATUS_CACHE_SECONDS in routes/public.ts).
    await expect(() => expectVisitorSees(browser, origin, "All systems operational", "Operational")).toPass({ timeout: 40_000 });
  });
});
