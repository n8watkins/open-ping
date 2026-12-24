import { expect, test } from "@playwright/test";

/**
 * The landing page (e2e/serve.mjs serves it at `/`, as the project's own site
 * does): it loads clean, and addresses from when it had a waitlist and a
 * pricing section still lead somewhere.
 */

test("the landing page loads with no console errors and leads to the install guide", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Uptime monitoring on your own Cloudflare" })).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Deploy free to your Cloudflare" }).first().click();
  await expect(page).toHaveURL(/\/install$/);
  expect(errors).toEqual([]);
});

for (const path of ["/pricing", "/#pricing", "/#waitlist-email"]) {
  test(`${path} shows what the Free plan covers`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "What Cloudflare's free plan covers" })).toBeInViewport();
  });
}

test("a link from an old waitlist email says the list is closed", async ({ page }) => {
  await page.goto("/waitlist/leave?t=old-token");
  await expect(page.getByRole("heading", { name: "The waitlist is closed" })).toBeVisible();
  await page.getByRole("link", { name: "Run OpenPing yourself" }).click();
  await expect(page).toHaveURL(/\/install$/);
});
