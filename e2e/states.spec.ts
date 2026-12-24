import AxeBuilder from "@axe-core/playwright";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { E2E_CSRF, E2E_PORT, E2E_SESSION_TOKEN } from "./env.mjs";

// What a screen does when something isn't the usual case: the server fails, a
// name is very long on a phone, only the keyboard is used, the theme is light.

const base = `http://localhost:${E2E_PORT}`;
const headers = {
  cookie: `op_session=${E2E_SESSION_TOKEN}`,
  "x-csrf-token": E2E_CSRF,
  "content-type": "application/json",
};

// Requests made through the service worker would get past page.route.
test.use({ serviceWorkers: "block" });

test.beforeEach(async ({ context }) => {
  await context.addCookies([{ name: "op_session", value: E2E_SESSION_TOKEN, url: base, secure: true, httpOnly: true }]);
});

async function createMonitor(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.post("/api/monitors", { headers, data: { name, type: "http", config: { url: "https://example.com" } } });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { monitor: { id: string } }).monitor.id;
}

/** Fails the API calls whose path matches until the returned function is called. */
async function failing(page: Page, path: RegExp): Promise<() => void> {
  let broken = true;
  await page.route(
    (url) => path.test(url.pathname),
    (route) => (broken ? route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"internal"}' }) : route.fallback()),
  );
  return () => (broken = false);
}

test("a monitor that can't be loaded says so, and Try again brings it back", async ({ page, request }) => {
  const id = await createMonitor(request, "Payments API");
  const fix = await failing(page, new RegExp(`^/api/monitors/${id}(/detail)?$`));
  await page.goto(`/monitors/${id}`);
  await expect(page.getByText("Couldn't load this monitor")).toBeVisible();
  await expect(page.getByText(/not found/i)).toHaveCount(0);
  await expect(page.getByText("internal", { exact: true })).toHaveCount(0);
  fix();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Payments API" })).toBeVisible();
});

test("incidents that can't be loaded are never shown as none", async ({ page }) => {
  const fix = await failing(page, /^\/api\/incidents/);
  await page.goto("/incidents");
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(page.getByText(/no incidents/i)).toHaveCount(0);
  fix();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText(/no incidents/i).first()).toBeVisible();
});

test("adding a channel keeps the keyboard: into the form, and back to the button", async ({ page }) => {
  await page.goto("/alerts");
  const add = page.getByRole("button", { name: "Add channel", exact: true });
  await add.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("select:focus, input:focus")).toHaveCount(1);
  await page.getByRole("button", { name: "Cancel" }).first().focus();
  await page.keyboard.press("Enter");
  await expect(add).toBeFocused();
});

test("a monitor's actions menu opens over the row below it", async ({ page, request }) => {
  for (const name of ["Menu one", "Menu two", "Menu three"]) await createMonitor(request, name);
  await page.goto("/monitors");
  const menus = page.locator('summary[aria-label^="Actions for"]').filter({ visible: true });
  await expect(menus.nth(2)).toBeVisible();
  for (const row of [0, 1]) {
    await menus.nth(row).click();
    // A click on it would land on whatever is drawn on top.
    await page.locator("details[open]").getByRole("button", { name: "Delete" }).click({ trial: true });
    await menus.nth(row).click();
  }
});

test("the Overview fits a phone, whatever a monitor is called", async ({ page, request }) => {
  await createMonitor(request, "https://a-very-long-unbroken-hostname-without-spaces.internal.example-company.com/health/live");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByText(/a-very-long-unbroken-hostname/).first()).toBeAttached();
  const wide = await page.evaluate(() =>
    [...document.querySelectorAll("main *")]
      .filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .filter((el) => {
        for (let p = el.parentElement; p; p = p.parentElement) if (getComputedStyle(p).overflowX !== "visible") return false;
        return true;
      })
      .map((el) => el.className),
  );
  expect(wide).toEqual([]);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`screens pass axe in the ${colorScheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    for (const path of ["/", "/alerts", "/maintenance", "/settings/system", "/developers/webhooks", "/developers/cli", "/status"]) {
      await page.goto(path);
      await page.waitForLoadState("networkidle");
      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(violations.map((v) => `${path} ${v.id}: ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
    }
  });
}
