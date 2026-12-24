#!/usr/bin/env node
// `npm run test:restore`: rehearses the full-dump backup and restore of
// docs/BACKUP.md on throwaway local D1 databases. It migrates one, adds rows
// that refer to each other, exports it as the docs say (tables, then data),
// loads both files into an empty database, and compares every table.

import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const WRANGLER = join(ROOT, "node_modules/wrangler/bin/wrangler.js");
const run = promisify(execFile);
const work = mkdtempSync(join(tmpdir(), "openping-restore-"));

/** A folder with its own config, so its local database is its own too. */
function install(name) {
  const dir = join(work, name);
  mkdirSync(dir);
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "restore-check",
      compatibility_date: "2026-01-01",
      d1_databases: [
        { binding: "DB", database_name: "open-ping", database_id: "restore-check", migrations_dir: join(ROOT, "migrations") },
      ],
    }),
  );
  return dir;
}

async function d1(dir, ...args) {
  const { stdout } = await run(process.execPath, [WRANGLER, "d1", ...args, "--local"], {
    cwd: dir,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
  });
  return stdout;
}

const query = async (dir, sql) => JSON.parse(await d1(dir, "execute", "DB", "--json", "--command", sql));

/** Every table's rows, as one comparable string per table. */
async function contents(dir) {
  const [names] = await query(
    dir,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
  );
  const tables = names.results.map((t) => t.name);
  const sql = tables.map((t) => `SELECT * FROM "${t}" ORDER BY rowid`).join("; ");
  const results = await query(dir, sql);
  return new Map(tables.map((t, i) => [t, JSON.stringify(results[i].results)]));
}

const SEED = `
INSERT INTO categories (id, name, slug, created_at, updated_at) VALUES ('cat_1', 'Web; it''s "ours"', 'web', 1, 1);
INSERT INTO monitors (id, type, name, config, category_id, created_at, updated_at) VALUES ('mon_1', 'http', 'Site', '{"url":"https://example.com"}', 'cat_1', 1, 1);
INSERT INTO monitor_state (monitor_id, state, updated_at) VALUES ('mon_1', 'up', 1);
INSERT INTO incidents (id, monitor_id, status, started_at, created_at, updated_at) VALUES ('inc_1', 'mon_1', 'resolved', 1, 1, 1);
`;

try {
  const source = install("source");
  await d1(source, "migrations", "apply", "DB");
  writeFileSync(join(work, "seed.sql"), SEED);
  await d1(source, "execute", "DB", "--file", join(work, "seed.sql"));

  const schema = join(work, "openping-schema.sql");
  const data = join(work, "openping-data.sql");
  await d1(source, "export", "DB", "--no-data", "--output", schema);
  await d1(source, "export", "DB", "--no-schema", "--output", data);

  const target = install("target");
  await d1(target, "execute", "DB", "--file", schema);
  await d1(target, "execute", "DB", "--file", data);

  const [before, after] = await Promise.all([contents(source), contents(target)]);
  const wrong = [...new Set([...before.keys(), ...after.keys()])].filter((t) => before.get(t) !== after.get(t));
  if (wrong.length) throw new Error(`these tables differ after the restore: ${wrong.join(", ")}`);
  for (const t of ["categories", "monitors", "monitor_state", "incidents", "d1_migrations"]) {
    if (!before.has(t) || before.get(t) === "[]") throw new Error(`${t} was empty, so the check proved nothing`);
  }
  const pending = await d1(target, "migrations", "list", "DB");
  if (!pending.includes("No migrations to apply")) throw new Error(`the restored database wants migrations:\n${pending}`);
  console.log(`Restored ${after.size} tables from the two-file dump; every row matches.`);
} catch (e) {
  console.error(e.stderr ? `${e.message}\n${e.stdout}` : e.message);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
