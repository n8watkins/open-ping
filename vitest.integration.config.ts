import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { openpingBundle } from "./scripts/bundle-module.ts";

const TEST_MASTER_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";

export default defineConfig({
  plugins: [
    // The Worker imports virtual:openping-bundle (its version and migrations).
    openpingBundle(),
    cloudflareTest(async () => ({
      main: "./src/worker/index.ts",
      miniflare: {
        compatibilityDate: "2024-12-30",
        compatibilityFlags: ["nodejs_compat"],
        // FRESH_DB stays empty until a test migrates it (hosted self-migration).
        d1Databases: ["DB", "FRESH_DB"],
        // Second-region confirmation's re-checkers (wrangler.jsonc durable_objects).
        // CONFIRM_REGIONS stays unset, so only the tests that turn it on use them.
        durableObjects: { REGION_PROBE: { className: "RegionProbe", useSQLite: true } },
        // The landing click counter's per-visitor limit (wrangler.jsonc ratelimits).
        // ...and the one for every route anyone can call.
        ratelimits: {
          EVENT_LIMITER: { namespace_id: "4271", simple: { limit: 30, period: 60 } },
          PUBLIC_LIMITER: { namespace_id: "4272", simple: { limit: 3000, period: 60 } },
        },
        bindings: {
          API_TOKEN: "integration-api-token",
          APP_URL: "https://openping.test",
          MASTER_KEY: TEST_MASTER_KEY,
          // The integration install plays the canonical one, so the waitlist is on.
          WAITLIST_ENABLED: "true",
          // The explicit Turnstile opt-out; the Turnstile tests switch it on with setKeys().
          TURNSTILE: "off",
          // ...and its home page is the marketing page, so click counts are on.
          HOME_PAGE: "landing",
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    include: ["test/integration/**/*.test.ts"],
    setupFiles: ["test/integration/setup.ts"],
  },
});
