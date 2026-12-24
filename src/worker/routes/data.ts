import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../types";
import { callerHasScope, insufficientScope, requireAuth } from "../middleware/auth";
import { createMonitorSchema } from "../../shared/schemas";
import type { CreateMonitorInput } from "../../shared/schemas";
import {
  createMonitorStatements,
  listMonitors,
  type MonitorRecord,
} from "../db/monitors";
import {
  createMaintenanceStatement,
  listMaintenanceWindows,
  type MaintenanceWindow,
} from "../db/maintenance";
import { importIncidentsStatements, type ImportedIncident } from "../db/incidents";
import { maintenanceCreateSchema } from "./maintenance";
import { getExportableSettings } from "../db/settings";
import {
  hostedPlan,
  importedCheckInterval,
  importedFastIntervals,
  intervalLimit,
  monitorLimit,
  tolerantBackupInterval,
} from "../lib/plan-limits";

/**
 * Data import/export API mounted at /api/data (PRD §23).
 *
 * Export produces a single JSON backup that NEVER contains secrets: monitor
 * configs are passed through `redactMonitorForExport` (auth credentials, request
 * bodies, header values and heartbeat secrets stripped, ingestion token dropped),
 * settings are filtered to non-secret keys, and incidents and maintenance
 * windows leave out what is only for the owner (internal error text, private notes).
 *
 * Import is validation-first and preview-able: `validateImport` checks the
 * envelope, its size and every monitor against `createMonitorSchema` without
 * throwing, a `dryRun` reports what *would* happen (including name collisions),
 * and the real import defaults to skipping monitors whose name already exists so
 * a restore can't silently overwrite live config. Everything it adds is written
 * in one transaction, so a failed import leaves nothing behind. An API token
 * needs the edit permission of each kind of item in the backup too, or
 * `backups:edit` would stand in for them. Secrets are never imported (they aren't
 * present in backups) and settings are intentionally not imported in v1.
 *
 * The redaction + validation helpers are kept PURE so they're unit-testable and
 * reused without a live D1 binding. All routes require an authenticated session;
 * the auth middleware also enforces CSRF on mutations.
 */
export const data = new Hono<AppEnv>();

data.use("*", requireAuth);

// ---------------------------------------------------------------------------
// Pure export redaction.
// ---------------------------------------------------------------------------

/** A monitor as it appears in a backup: secrets stripped, no ingestion token. */
export type ExportedMonitor = Omit<MonitorRecord, "heartbeatToken" | "config"> & {
  config: Record<string, unknown>;
};

/**
 * Redact an HTTP `auth` block: keep the auth type (and basic username, which is
 * an identifier not a secret) but blank the password / drop the bearer token.
 */
function redactAuth(auth: unknown): Record<string, unknown> {
  if (auth == null || typeof auth !== "object") return { type: "none" };
  const a = auth as Record<string, unknown>;
  if (a.type === "basic") {
    return { type: "basic", username: a.username ?? "", password: "" };
  }
  if (a.type === "bearer") {
    return { type: "bearer", token: "" };
  }
  return { type: a.type ?? "none" };
}

/** Blank every header value while preserving header names (names aren't secret). */
function blankHeaders(headers: unknown): Array<{ name: string; value: string }> {
  if (!Array.isArray(headers)) return [];
  return headers.map((h) => {
    const obj = (h ?? {}) as Record<string, unknown>;
    return { name: typeof obj.name === "string" ? obj.name : "", value: "" };
  });
}

/**
 * Strip secrets from a monitor's config. HTTP: drop the request body, blank
 * header values, redact auth credentials (all other fields - url, method,
 * timeouts, thresholds, expectedStatus - are kept). Heartbeat: drop the secret.
 * Defensive against malformed/partial config blobs.
 */
function redactConfig(monitor: MonitorRecord): Record<string, unknown> {
  const source = (monitor.config ?? {}) as Record<string, unknown>;

  if (monitor.type === "heartbeat") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(source)) {
      if (k === "secret") continue;
      out[k] = v;
    }
    return out;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if (k === "body" || k === "headers" || k === "auth") continue;
    out[k] = v;
  }
  out.headers = blankHeaders(source.headers);
  out.auth = redactAuth(source.auth);
  return out;
}

/**
 * PURE. Map a stored monitor to its export shape: strip secrets from config and
 * drop `heartbeatToken` entirely. Keeps url/method/schedule/assertions/public/
 * name/type/intervalSeconds (and the remaining non-secret config + metadata).
 */
export function redactMonitorForExport(monitor: MonitorRecord): ExportedMonitor {
  return {
    id: monitor.id,
    type: monitor.type,
    name: monitor.name,
    enabled: monitor.enabled,
    paused: monitor.paused,
    intervalSeconds: monitor.intervalSeconds,
    graceSeconds: monitor.graceSeconds,
    confirmFailures: monitor.confirmFailures,
    config: redactConfig(monitor),
    schedule: monitor.schedule,
    assertions: monitor.assertions,
    notify: monitor.notify,
    public: monitor.public,
    // Categories are not part of the portable backup format. Carrying an id
    // into another installation can violate the category foreign key.
    categoryId: null,
    sortOrder: monitor.sortOrder,
    createdAt: monitor.createdAt,
    updatedAt: monitor.updatedAt,
  };
}

/** A maintenance window as it appears in a backup: without the owner's private notes. */
export function redactMaintenanceForExport({ privateNotes: _private, ...window }: MaintenanceWindow) {
  return window;
}

/**
 * Defensive settings filter: drop any key starting with "vapid" or containing
 * "secret"/"key" (case-insensitive). `getExportableSettings` already excludes
 * encrypted values; this is belt-and-suspenders for non-secret-but-sensitive
 * keys that may have been stored in plaintext.
 */
function redactSettingsForExport(
  settings: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(settings)) {
    const lower = key.toLowerCase();
    if (lower.startsWith("vapid")) continue;
    if (lower.includes("secret")) continue;
    if (lower.includes("key")) continue;
    out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pure import validation.
// ---------------------------------------------------------------------------

/**
 * The most items of each kind one import takes, so that it fits one request and
 * a part of the free plan's 100,000 written rows a day: a monitor costs about 9
 * rows, a window 3 and an incident 5, indexes included. A bigger backup goes in
 * parts (docs/BACKUP.md).
 */
export const IMPORT_LIMITS = { monitors: 500, maintenance: 500, incidents: 5000 } as const;

/** A valid monitor from a backup, with the id it has there: its incidents and maintenance refer to it. */
export interface ImportedMonitor {
  oldId: string | null;
  /** Apart from `input`, because creating a monitor takes no such field. */
  paused: boolean;
  input: CreateMonitorInput;
}

export interface ImportValidation {
  ok: boolean;
  errors: string[];
  counts: { monitors: number; maintenance: number; incidents: number };
  /** The VALID monitors, parsed. */
  monitors: ImportedMonitor[];
}

/**
 * Resolve monitor ids from a backup to ids in the receiving installation, each
 * once. Unknown ids are dropped so restored maintenance windows cannot point at
 * monitors that do not exist in this database.
 */
export function remapImportedMonitorIds(
  monitorIds: string[] | null | undefined,
  monitorIdMap: ReadonlyMap<string, string>,
): string[] | null {
  if (monitorIds == null) return null;
  const mapped = monitorIds.flatMap((id) => monitorIdMap.get(id) ?? []);
  return [...new Set(mapped)];
}

/**
 * PURE. Validate a backup envelope without throwing. Checks the version, that
 * the monitors/maintenance/incidents arrays are present and within
 * {@link IMPORT_LIMITS}, and that every monitor parses against
 * `createMonitorSchema` (errors are collected, never thrown).
 * `counts.monitors` is the number of VALID monitors; maintenance/incidents are
 * the array lengths.
 */
export function validateImport(raw: unknown): ImportValidation {
  const errors: string[] = [];
  const counts = { monitors: 0, maintenance: 0, incidents: 0 };
  const valid: ImportedMonitor[] = [];

  if (raw == null || typeof raw !== "object") {
    errors.push("Backup must be a JSON object.");
    return { ok: false, errors, counts, monitors: valid };
  }
  const obj = raw as Record<string, unknown>;

  if (obj.version !== 1) {
    errors.push(
      `Unsupported backup version: ${String(obj.version)} (expected 1).`,
    );
  }

  /** One of the three arrays, or null with the reason noted. */
  const list = (kind: keyof typeof IMPORT_LIMITS): unknown[] | null => {
    const items = obj[kind];
    if (!Array.isArray(items)) {
      errors.push(`Missing or invalid "${kind}" array.`);
      return null;
    }
    if (items.length > IMPORT_LIMITS[kind]) {
      errors.push(
        `Too many items in "${kind}": ${items.length}, and one import takes at most ${IMPORT_LIMITS[kind]}. Import it in parts.`,
      );
      return null;
    }
    return items;
  };

  list("monitors")?.forEach((m, i) => {
    const parsed = createMonitorSchema.safeParse(tolerantBackupInterval(m));
    if (parsed.success) {
      counts.monitors++;
      const { id, paused } = m as { id?: unknown; paused?: unknown };
      valid.push({
        oldId: typeof id === "string" ? id : null,
        paused: paused === true,
        // Categories are not part of a backup, and an id from elsewhere would break the category foreign key.
        input: { ...parsed.data, categoryId: null },
      });
    } else {
      const detail = parsed.error.issues
        .map((iss) => `${iss.path.join(".") || "(root)"}: ${iss.message}`)
        .join("; ");
      errors.push(`Monitor at index ${i} failed validation: ${detail}`);
    }
  });
  counts.maintenance = list("maintenance")?.length ?? 0;
  counts.incidents = list("incidents")?.length ?? 0;

  return { ok: errors.length === 0, errors, counts, monitors: valid };
}

/** An export writes null for what a window doesn't have, where the normal rules leave it out. */
const maintenanceImportSchema = z.preprocess(
  (w) =>
    w !== null && typeof w === "object" ? Object.fromEntries(Object.entries(w).filter(([, v]) => v !== null)) : w,
  maintenanceCreateSchema,
);

/**
 * What makes two maintenance windows the same one: everything but their id,
 * dates of creation and private notes, which a backup doesn't have.
 */
function windowKey(w: Parameters<typeof createMaintenanceStatement>[1]): string {
  const r = w.recurrence;
  return JSON.stringify([
    w.title ?? null,
    w.scope,
    w.scope === "monitors" ? [...(w.monitorIds ?? [])].sort() : null,
    w.startsAt,
    w.endsAt,
    r ? Object.entries(r).sort(([a], [b]) => (a < b ? -1 : 1)) : null, // its time zone too
    w.publicMessage ?? null,
  ]);
}

/**
 * Minimal validation for the public-safe incident rows produced by `/export`
 * (no internal error text / private notes are present in a backup). The texts
 * are as long as an edit allows (routes/incidents.ts).
 */
const incidentImportSchema = z.object({
  id: z.string().min(1).max(100),
  monitorId: z.string(),
  status: z.enum(["open", "resolved"]),
  title: z.string().max(2000).nullable().default(null),
  startedAt: z.number().int(),
  resolvedAt: z.number().int().nullable().default(null),
  durationSeconds: z.number().nullable().default(null),
  rootCause: z.string().max(2000).nullable().default(null),
  publicMessage: z.string().max(2000).nullable().default(null),
});

// ---------------------------------------------------------------------------
// Routes.
// ---------------------------------------------------------------------------

interface ExportedIncident {
  id: string;
  monitorId: string;
  status: string;
  title: string | null;
  startedAt: number;
  resolvedAt: number | null;
  durationSeconds: number | null;
  rootCause: string | null;
  publicMessage: string | null;
}

// GET /export - full, secret-free JSON backup as a downloadable attachment.
data.get("/export", async (c) => {
  const [monitorsList, maintenanceList, settings] = await Promise.all([
    listMonitors(c.env),
    listMaintenanceWindows(c.env),
    getExportableSettings(c.env),
  ]);

  const incidentsRes = await c.env.DB.prepare(
    `SELECT id,
            monitor_id      AS monitorId,
            status,
            title,
            started_at      AS startedAt,
            resolved_at     AS resolvedAt,
            duration_seconds AS durationSeconds,
            root_cause      AS rootCause,
            public_message  AS publicMessage
     FROM incidents
     ORDER BY started_at DESC`,
  ).all<ExportedIncident>();

  const backup = {
    version: 1,
    exportedAt: Date.now(),
    monitors: monitorsList.map(redactMonitorForExport),
    maintenance: maintenanceList.map(redactMaintenanceForExport),
    incidents: incidentsRes.results ?? [],
    settings: redactSettingsForExport(settings),
  };

  c.header("Content-Type", "application/json; charset=utf-8");
  c.header(
    "Content-Disposition",
    'attachment; filename="openping-backup.json"',
  );
  return c.body(JSON.stringify(backup));
});

interface ImportRequest {
  data?: unknown;
  options?: { dryRun?: boolean; skipExisting?: boolean };
}

// POST /import - validate, optionally preview (dryRun), else selectively import.
data.post("/import", async (c) => {
  const body = (await c.req.json().catch(() => undefined)) as
    | ImportRequest
    | undefined;
  const raw = body?.data;
  const options = body?.options ?? {};

  const result = validateImport(raw);
  if (!result.ok) {
    return c.json({ error: "invalid_import", errors: result.errors }, 400);
  }

  // Safe after validateImport.ok: maintenance/incidents are arrays.
  const backup = raw as { maintenance: unknown[]; incidents: unknown[] };

  // An import adds what these permissions guard, so a token needs them too.
  // A preview answers the same, so it never promises an import that would fail.
  for (const kind of ["monitors", "maintenance", "incidents"] as const) {
    const scope = `${kind}:edit` as const;
    if (result.counts[kind] > 0 && !callerHasScope(c, scope)) {
      return insufficientScope(c, scope, `this backup has ${kind === "maintenance" ? "maintenance windows" : kind}`);
    }
  }

  const existing = await listMonitors(c.env);
  const idByName = new Map(existing.map((m) => [m.name, m.id]));

  if (options.dryRun) {
    const duplicateMonitors = result.monitors
      .map((m) => m.input.name)
      .filter((name) => idByName.has(name));
    return c.json({
      preview: { counts: result.counts, duplicateMonitors },
    });
  }

  // Default to skipping name collisions (also within the backup) so a restore
  // can't silently overwrite.
  const skipExisting = options.skipExisting !== false;
  const seen = new Set(idByName.keys());
  const creating: ImportedMonitor[] = [];
  const reusing: ImportedMonitor[] = [];
  for (const m of result.monitors) {
    if (skipExisting && seen.has(m.input.name)) {
      reusing.push(m);
    } else {
      seen.add(m.input.name);
      creating.push(m);
    }
  }

  // In hosted mode the restore must fit the plan as a whole: count the monitors
  // it would create and refuse before creating any (lib/plan-limits.ts). A
  // skipped one is never checked, so it doesn't count. Fast monitors past the
  // plan's allowance are restored at 12 minutes instead (importedFastIntervals).
  const plan = hostedPlan(c);
  const inputs = await importedFastIntervals(
    c.env,
    plan,
    creating.map((m) => importedCheckInterval(m.input, plan)),
  );
  const refused =
    inputs.map((input) => intervalLimit(plan, input)).find((r) => r !== null) ??
    (await monitorLimit(c.env, plan, inputs.length));
  if (refused) return c.json(refused.body, refused.status);

  // Every write goes into one batch, which D1 runs as one transaction and
  // counts as one query: a failed import leaves nothing behind, and a big one
  // stays within the free plan's queries per request.
  const statements: D1PreparedStatement[] = [];
  const now = Date.now();

  const heartbeatMonitors: Array<{
    id: string;
    name: string;
    heartbeatToken: string;
  }> = [];
  // Maps each backup monitor id to the id it resolves to in THIS instance, so
  // imported incidents reference a monitor that actually exists (avoids a
  // foreign-key failure / orphaned rows on restore into a fresh instance).
  const monitorIdMap = new Map<string, string>();
  for (const [i, { oldId, paused }] of creating.entries()) {
    const input = inputs[i]!; // one for each of `creating`
    const created = await createMonitorStatements(c.env, input, { now: now + i, paused }); // keeps the backup's order
    statements.push(...created.statements);
    idByName.set(input.name, created.id);
    if (oldId) monitorIdMap.set(oldId, created.id);
    if (created.heartbeatToken) {
      heartbeatMonitors.push({
        id: created.id,
        name: input.name,
        heartbeatToken: created.heartbeatToken,
      });
    }
  }
  // A skipped monitor's incidents and maintenance go to the same-named one.
  for (const { oldId, input } of reusing) {
    if (oldId) monitorIdMap.set(oldId, idByName.get(input.name)!); // skipped because the name is there
  }

  // Importing the same backup twice must not add its windows twice.
  const existingWindows = new Set((await listMaintenanceWindows(c.env)).map(windowKey));
  let importedMaintenance = 0;
  for (const w of backup.maintenance) {
    const parsed = maintenanceImportSchema.safeParse(w);
    if (!parsed.success) continue;
    const monitorIds =
      parsed.data.scope === "global" ? null : remapImportedMonitorIds(parsed.data.monitorIds, monitorIdMap);
    if (monitorIds?.length === 0) continue; // none of its monitors is in this instance
    const window = { ...parsed.data, monitorIds };
    const key = windowKey(window);
    if (existingWindows.has(key)) continue;
    existingWindows.add(key);
    statements.push(createMaintenanceStatement(c.env, window).statement);
    importedMaintenance++;
  }

  // Incidents whose monitor isn't in this instance are skipped (no dangling
  // foreign key), and one already here is left as it is, which keeps a
  // re-import idempotent.
  //
  // One still open in the backup is stored as resolved when the backup was
  // taken: nothing here is checking that outage, and an open incident would
  // swallow the monitor's next real one (no alert for an incident already open).
  // If the monitor is still down, its next check opens and alerts a new one.
  const exportedAt = (raw as { exportedAt?: unknown }).exportedAt;
  const backupAt = typeof exportedAt === "number" ? Math.min(exportedAt, now) : now;
  const incidents: ImportedIncident[] = [];
  for (const inc of backup.incidents) {
    const parsed = incidentImportSchema.safeParse(inc);
    const monitorId = parsed.success ? monitorIdMap.get(parsed.data.monitorId) : undefined;
    if (!parsed.success || !monitorId) continue;
    const { status, ...incident } = parsed.data;
    if (status === "open") {
      incident.resolvedAt = Math.max(backupAt, incident.startedAt);
      incident.durationSeconds = Math.round((incident.resolvedAt - incident.startedAt) / 1000);
    }
    incidents.push({ ...incident, monitorId });
  }
  const incidentStatements = importIncidentsStatements(c.env, incidents, now);
  statements.push(...incidentStatements);

  const written = statements.length > 0 ? await c.env.DB.batch(statements) : [];
  const importedIncidents = written
    .slice(written.length - incidentStatements.length)
    .reduce((n, r) => n + r.meta.changes, 0);

  return c.json({
    imported: {
      monitors: creating.length,
      maintenance: importedMaintenance,
      incidents: importedIncidents,
    },
    skipped: {
      monitors: reusing.length,
      maintenance: backup.maintenance.length - importedMaintenance,
      incidents: backup.incidents.length - importedIncidents,
    },
    // These bearer credentials are generated during restore and cannot be read
    // from D1 later. Return them once, just like the monitor creation endpoint.
    heartbeatMonitors,
  });
});
