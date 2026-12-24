import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { E2E_CSRF, E2E_PORT, E2E_SESSION_TOKEN } from "./env.mjs";

// What the forms say before the server refuses something: a monitor's saved token stays with
// its site (docs/SECURITY.md, "Monitor credentials"), and a Discord channel only takes a
// Discord address.

const headers = { cookie: `op_session=${E2E_SESSION_TOKEN}`, "x-csrf-token": E2E_CSRF, "content-type": "application/json" };

test.beforeEach(async ({ context }) => {
  await context.addCookies([
    { name: "op_session", value: E2E_SESSION_TOKEN, url: `http://localhost:${E2E_PORT}`, secure: true, httpOnly: true },
  ]);
});

test("a monitor's saved token is not sent to another site until it is entered again", async ({ page, request }) => {
  const created = await request.post("/api/monitors", {
    headers,
    data: {
      name: `Billing API ${Date.now().toString(36)}`,
      type: "http",
      config: { url: "https://example.com/health", auth: { type: "bearer", token: "saved-token" } },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { monitor } = (await created.json()) as { monitor: { id: string } };

  await page.goto(`/monitors/${monitor.id}/edit`);
  const url = page.getByLabel(/^URL/);
  const token = page.getByLabel(/^Token/);
  const keep = page.getByText("Leave blank to keep the saved token.");
  const again = page.getByText("The saved token is not sent to a different site. Enter it again.");
  await expect(token).toHaveValue("");
  await expect(keep).toBeVisible();
  await url.fill("https://example.com/another/page");
  await expect(keep).toBeVisible();

  await url.fill("https://example.org/health");
  await expect(again).toBeVisible();
  const axe = await new AxeBuilder({ page }).include("main").analyze();
  expect(axe.violations).toEqual([]);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("alert")).toContainText("the saved token is not sent there. Enter it again, or remove it.");

  await token.fill("another-token");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(new RegExp(`/monitors/${monitor.id}$`));
  const saved = (await (await request.get(`/api/monitors/${monitor.id}`, { headers })).json()) as { monitor: { config: { url: string } } };
  expect(saved.monitor.config.url).toBe("https://example.org/health");
});

test("a Discord channel only takes a Discord address, and says what to use instead", async ({ page }) => {
  await page.goto("/integrations");
  await page.getByRole("button", { name: "Add channel" }).first().click();
  await page.getByLabel("Type").selectOption("discord");
  await page.getByLabel("Discord webhook URL").fill("https://example.com/api/webhooks/1/abc");
  await page.getByRole("button", { name: /^(Add|Save)/ }).last().click();
  await expect(page.getByText("For any other address, add a Webhook channel.")).toBeVisible();
});
