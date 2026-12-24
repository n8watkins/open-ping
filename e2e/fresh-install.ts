import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";

// A brand-new OpenPing for one test: the built Worker (`npm run build` first) with the config an
// install ships with, an empty in-memory database that only has its tables, and setup unfinished.
// It takes a free port and keeps nothing on disk, so it never meets the server e2e/serve.mjs runs
// for the other specs.
//
// OpenPing refuses to check or alert internal addresses (src/worker/lib/ssrf.ts), so the stand-ins
// can't be entered as localhost. They have public names instead, and the test plays the internet:
// the harness hands every request the Worker sends out to this process's fetch, which takes those
// names to the local servers and answers 502 for everything else. The Worker runs unchanged, and
// its address checks see the names a person typed.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist", "open_ping");

export const SITE_URL = "https://shop.example.com/";
export const WEBHOOK_URL = "https://alerts.example.net/openping";

/** The parts of a webhook alert the test reads (src/worker/notifications/payload.ts). */
export interface Alert {
  event: string;
  monitorName: string;
  statusCode?: number | null;
  incidentId?: string;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  return body;
}

function stop(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

/** The built Worker's config, with absolute paths so it can be started from another folder. */
function workerConfig(vars: Record<string, string>) {
  const { configPath: _source, userConfigPath: _user, ...config } = JSON.parse(readFileSync(path.join(dist, "wrangler.json"), "utf8"));
  return {
    ...config,
    main: path.join(dist, config.main),
    assets: { ...config.assets, directory: path.resolve(dist, config.assets.directory) },
    d1_databases: config.d1_databases.map((db: { migrations_dir: string }) => ({ ...db, migrations_dir: path.resolve(dist, db.migrations_dir) })),
    vars: { ...config.vars, ...vars },
  };
}

export async function startFreshInstall() {
  const alerts: Alert[] = [];
  let siteStatus = 200;
  let siteVisits = 0;
  const site = createServer((req, res) => {
    if (req.url === new URL(SITE_URL).pathname) siteVisits += 1;
    res.writeHead(siteStatus, { "content-type": "text/plain" }).end(siteStatus === 200 ? "Open for business" : "Out of order");
  });
  const receiver = createServer((req, res) => {
    void readBody(req).then((body) => {
      if (req.method === "POST" && req.url === new URL(WEBHOOK_URL).pathname) alerts.push(JSON.parse(body) as Alert);
      res.writeHead(204).end();
    });
  });
  const standIns = new Map([
    [new URL(SITE_URL).origin, await listen(site)],
    [new URL(WEBHOOK_URL).origin, await listen(receiver)],
  ]);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const local = standIns.get(url.origin);
    if (!local) return new Response("no internet in this test", { status: 502 });
    return realFetch(new URL(url.pathname + url.search, local), init ?? (input instanceof Request ? input : undefined));
  };

  const setupToken = randomBytes(24).toString("base64url");
  // Started from e2e/, not dist/, so a .dev.vars of your own is never read.
  const server = createTestHarness({
    root: here,
    workers: [{ config: workerConfig({ MASTER_KEY: randomBytes(32).toString("base64"), SETUP_TOKEN: setupToken }) }],
  });
  const close = async () => {
    await server.close();
    globalThis.fetch = realFetch;
    await Promise.all([stop(site), stop(receiver)]);
  };

  try {
    const { url } = await server.listen();
    const worker = server.getWorker();
    await worker.applyD1Migrations("DB");
    return {
      // Passkeys and the session cookie need a host name the browser trusts without https.
      origin: `http://localhost:${url.port}`,
      setupToken,
      alerts,
      setSiteStatus: (status: number) => void (siteStatus = status),
      /** How many times the site's page has been requested. */
      siteVisits: () => siteVisits,
      /** The next scheduled run, as if the 12 minutes until the monitors are due had passed. */
      async nextScheduledRun() {
        const { DB } = await worker.getEnv();
        await DB.prepare("UPDATE monitor_state SET next_check_at = ?").bind(Date.now()).run();
        await worker.scheduled({ cron: "*/12 * * * *", scheduledTime: new Date() });
      },
      logs: () => server.getLogs().map((log) => `${log.level}: ${log.message}`).join("\n"),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
