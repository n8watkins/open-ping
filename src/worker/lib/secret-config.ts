import type { Env } from "../types";
import type { MonitorType } from "../../shared/states";
import {
  encryptValue,
  decryptValue,
  decryptWithKeyring,
  isCiphertext,
  type Keyring,
} from "./crypto";

export { isCiphertext };

/**
 * Encryption-at-rest helpers for monitor configuration.
 *
 * New writes seal the entire config document because credentials can appear in
 * URLs, query parameters, custom headers, and request bodies in addition to the
 * explicitly modelled authentication fields. Reads also support the older
 * format where only known secret fields were encrypted.
 *
 * Encryption remains best-effort when `MASTER_KEY` is not configured so an
 * existing no-key deployment keeps working, but it emits an operational warning.
 */

/** Every known sensitive location, scanned when the type is unknown. */
const ALL_SECRET_PATHS: readonly string[] = ["secret", "auth.password", "auth.token"];

export const SEALED_CONFIG_KEY = "__openping_sealed_config_v1";

type SealedConfig = { [SEALED_CONFIG_KEY]: string };

/**
 * Guards the "encryption-at-rest disabled" warning so it is emitted at most once
 * per isolate. Best-effort encryption stays silent on the happy path, but a
 * deploy with no `MASTER_KEY` should not unknowingly persist secrets in cleartext
 * without leaving any operational signal.
 */
let encryptionDisabledWarned = false;

/** Identify the intentionally narrow envelope used for whole-config encryption. */
export function isSealedConfig(config: Record<string, unknown>): config is SealedConfig {
  const keys = Object.keys(config);
  return (
    keys.length === 1 &&
    keys[0] === SEALED_CONFIG_KEY &&
    isCiphertext(config[SEALED_CONFIG_KEY])
  );
}

/** True for a non-empty string value (a secret worth protecting). */
export function secretValuePresent(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/** Read a dotted path (e.g. `auth.token`); undefined if any segment is missing. */
function getPath(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Write a dotted path. Does NOT create missing intermediate objects - if the
 * parent container is absent (e.g. no `auth` object), the write is a no-op.
 */
function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]!]; // i < parts.length - 1, so parts[i] exists
    if (next === null || typeof next !== "object") return;
    cur = next as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value; // split() yields ≥1 element
}

/**
 * Deep-clone and seal the complete config as one encrypted JSON document.
 * Existing sealed documents are returned unchanged, making the operation
 * idempotent. When `MASTER_KEY` is unset, the plaintext clone is returned.
 */
export async function encryptConfig(
  env: Env,
  _type: MonitorType,
  config: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const clone = structuredClone(config);
  if (!env.MASTER_KEY) {
    if (!encryptionDisabledWarned && Object.keys(clone).length > 0) {
      encryptionDisabledWarned = true;
      console.warn(
        "[openping] MASTER_KEY is not configured: encryption-at-rest is DISABLED. " +
          "Monitor configuration and other secrets may be stored in PLAINTEXT in D1. " +
          "Set the MASTER_KEY Worker secret to enable encryption.",
      );
    }
    return clone;
  }

  if (isSealedConfig(clone)) {
    return clone;
  }

  return {
    [SEALED_CONFIG_KEY]: await encryptValue(env, JSON.stringify(clone)),
  };
}

/**
 * Decrypt a sealed config document, then decrypt legacy field-level ciphertext.
 * Plaintext legacy rows remain readable. A failed decrypt does not throw outward
 * so a missing or rotated key does not make every monitor query fail.
 */
export async function decryptConfig(
  env: Env,
  config: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let clone = structuredClone(config);

  if (isSealedConfig(clone)) {
    try {
      const plaintext = await decryptValue(env, clone[SEALED_CONFIG_KEY]);
      const parsed: unknown = JSON.parse(plaintext);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return clone;
      }
      clone = parsed as Record<string, unknown>;
    } catch {
      return clone;
    }
  }

  for (const path of ALL_SECRET_PATHS) {
    const value = getPath(clone, path);
    if (isCiphertext(value)) {
      try {
        setPath(clone, path, await decryptValue(env, value));
      } catch {
        // Leave the value as-is (missing/wrong key, corrupt ciphertext) and
        // continue scanning the remaining sensitive fields.
      }
    }
  }
  return clone;
}

/**
 * A monitor config opened for re-encryption: the plaintext document plus what
 * it took to open it. Unlike {@link decryptConfig}, nothing is swallowed.
 */
export interface OpenedConfig {
  config: Record<string, unknown>;
  /** True when the stored document was already one sealed value. */
  sealed: boolean;
  /** True when every ciphertext in it is a `v2:` value under the current key. */
  current: boolean;
  /** How many ciphertexts it held (the seal plus any legacy field values). */
  ciphertexts: number;
}

/** Thrown by {@link openConfigStrict}; `field` names the location, never a value. */
export class ConfigOpenError extends Error {
  readonly field: string;
  readonly code: string;
  constructor(field: string, code: string) {
    super(`Cannot open monitor config field ${field}: ${code}`);
    this.name = "ConfigOpenError";
    this.field = field;
    this.code = code;
  }
}

/**
 * Strictly open a stored monitor config for the key-rotation pass: the seal and
 * every legacy field-level ciphertext must decrypt with a configured key, or a
 * {@link ConfigOpenError} says which one did not. Callers re-seal the result
 * with {@link encryptConfig} when it is not already current.
 */
export async function openConfigStrict(
  keyring: Keyring,
  stored: Record<string, unknown>,
): Promise<OpenedConfig> {
  let config = structuredClone(stored);
  const sealed = isSealedConfig(config);
  let current = true;
  let ciphertexts = 0;

  const open = async (field: string, value: string): Promise<string> => {
    try {
      const out = await decryptWithKeyring(keyring, value);
      ciphertexts += 1;
      if (out.version !== "v2" || out.keyRole !== "current") current = false;
      return out.plaintext;
    } catch (e) {
      throw new ConfigOpenError(field, (e as { code?: string }).code ?? "decrypt_failed");
    }
  };

  if (sealed) {
    const plaintext = await open("config", (config as SealedConfig)[SEALED_CONFIG_KEY]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext);
    } catch {
      throw new ConfigOpenError("config", "invalid_json");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ConfigOpenError("config", "invalid_json");
    }
    config = parsed as Record<string, unknown>;
  }

  for (const path of ALL_SECRET_PATHS) {
    const value = getPath(config, path);
    if (isCiphertext(value)) {
      setPath(config, path, await open(path, value));
      // A field-level value inside a document is a legacy layout: re-seal it.
      current = false;
    }
  }
  return { config, sealed, current: sealed && current, ciphertexts };
}

/**
 * Deep-clone `config` with every sensitive field value blanked to `""` so API
 * responses never expose secrets. The editor treats an empty value as
 * "unchanged" (see {@link keepStoredSecrets}).
 */
export function redactConfig(config: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(config);
  for (const path of ALL_SECRET_PATHS) {
    if (typeof getPath(clone, path) === "string") {
      setPath(clone, path, "");
    }
  }
  return clone;
}

/**
 * {@link redactConfig} for a reader other than the owner's own browser: an API
 * token or an MCP client. Custom header values and the request body go too,
 * because they often carry API keys or session cookies. Each header keeps its
 * name with a blank value, and `bodySet: true` stands in for the body; sending
 * both back leaves the stored ones alone ({@link keepStoredSecrets}).
 */
export function redactConfigForToken(config: Record<string, unknown>): Record<string, unknown> {
  const clone = redactConfig(config);
  if (Array.isArray(clone.headers)) {
    clone.headers = (clone.headers as { name?: unknown }[]).map((h) => ({
      name: typeof h?.name === "string" ? h.name : "",
      value: "",
    }));
  }
  if (typeof clone.body === "string") {
    delete clone.body;
    clone.bodySet = true;
  }
  return clone;
}

/** A stored credential an edit did not send again: where it is, and what to call it. */
export interface KeptSecret {
  path: (string | number)[];
  label: string;
}

export interface KeepSecretsOptions {
  /**
   * The config keys the edit sent (a partial update); every other key was
   * copied from the stored config. Leave out when the edit sent a whole config.
   */
  sent?: ReadonlySet<string>;
  /** The edit says the stored request body is unchanged: `bodySet: true`, no body. */
  bodyUnchanged?: boolean;
  /**
   * A blank header value means "unchanged", because the caller is never shown
   * header values (an API token). In the editor, which shows them, blank is blank.
   */
  blankHeaderIsUnchanged?: boolean;
}

/**
 * Update-flow merge: a deep clone of `incoming` with every credential the edit
 * left unchanged filled in from the stored config, so a redacted-then-
 * resubmitted config keeps its secrets. A password or token is only kept by the
 * same kind of auth, so one the owner switched away from never comes back.
 *
 * `kept` lists each of them, because they belong to the site the monitor
 * already points at: an edit that also moves the monitor must send them again
 * (routes/monitors.ts). Otherwise whoever can edit a monitor could read its
 * credentials by pointing it at a server of their own.
 */
export function keepStoredSecrets(
  incoming: Record<string, unknown>,
  existing: Record<string, unknown>,
  opts: KeepSecretsOptions = {},
): { config: Record<string, unknown>; kept: KeptSecret[] } {
  const config = structuredClone(incoming);
  const kept: KeptSecret[] = [];
  const wasSent = (key: string) => !opts.sent || opts.sent.has(key);

  for (const [type, field] of [["basic", "password"], ["bearer", "token"]] as const) {
    if (getPath(config, "auth.type") !== type || getPath(existing, "auth.type") !== type) continue;
    const stored = getPath(existing, `auth.${field}`);
    if (!secretValuePresent(stored)) continue;
    if (wasSent("auth") && secretValuePresent(getPath(config, `auth.${field}`))) continue;
    setPath(config, `auth.${field}`, stored);
    kept.push({ path: ["auth", field], label: field });
  }

  if (Array.isArray(config.headers) && Array.isArray(existing.headers)) {
    // Header names are case-insensitive. A name used twice keeps its order.
    const storedValues = new Map<string, unknown[]>();
    for (const h of existing.headers as { name?: unknown; value?: unknown }[]) {
      const name = String(h?.name).toLowerCase();
      storedValues.set(name, [...(storedValues.get(name) ?? []), h?.value]);
    }
    (config.headers as { name: string; value: string }[]).forEach((h, i) => {
      const stored = storedValues.get(h.name.toLowerCase())?.shift();
      if (!secretValuePresent(stored)) return;
      if (wasSent("headers") && !(opts.blankHeaderIsUnchanged && h.value === "")) return;
      h.value = stored;
      kept.push({ path: ["headers", i, "value"], label: `value of the ${h.name} header` });
    });
  }

  if (secretValuePresent(existing.body) && (!wasSent("body") || (config.body === undefined && opts.bodyUnchanged))) {
    config.body = existing.body;
    kept.push({ path: ["body"], label: "request body" });
  }

  // A heartbeat's shared secret. A partial update that sent the key and has no
  // value for it removed it (null); anywhere else, missing or blank is unchanged.
  const removed = opts.sent?.has("secret") === true && config.secret === undefined;
  if (secretValuePresent(existing.secret) && !secretValuePresent(config.secret) && !removed) {
    config.secret = existing.secret;
    kept.push({ path: ["secret"], label: "shared secret" });
  }

  return { config, kept };
}
