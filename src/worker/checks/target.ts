import type { CreateMonitorInput } from "../../shared/schemas";
import { assertSafeHost, assertSafeUrl } from "../lib/ssrf";

/** The part of a monitor a check connects to, with its config key. */
type Target = { key: "url" | "host"; value: string };

function targetOf(type: string, config: object): Target | null {
  const c = config as { url?: unknown; host?: unknown };
  if (type === "http" && typeof c.url === "string") return { key: "url", value: c.url };
  if ((type === "tcp" || type === "cert") && typeof c.host === "string") return { key: "host", value: c.host };
  return null;
}

/** Why the checker's SSRF guard would refuse a target, or null when it wouldn't. */
function blockedReason({ key, value }: Target): string | null {
  if (key === "url") {
    const safe = assertSafeUrl(value);
    return safe.ok ? null : safe.reason;
  }
  // The same canonicalization as checks/tcp.ts, so 127.1 is seen as 127.0.0.1.
  let host = value;
  try {
    host = new URL(`http://${value}`).hostname;
  } catch {
    // Not URL-parseable (a bare IPv6): check it as written.
  }
  const safe = assertSafeHost(host);
  return safe.ok ? null : safe.reason;
}

/**
 * The issue to refuse a monitor with when its target can never be checked: a
 * local or private address, or a URL with a username and password in it. Saved
 * anyway, it would fail every check and alert about an outage that isn't one.
 * A monitor that already has the target can still be edited.
 */
export function blockedTargetIssue(
  input: CreateMonitorInput,
  existing?: { type: string; config: object },
): { code: "custom"; path: string[]; message: string; input: string } | null {
  const target = targetOf(input.type, input.config);
  if (!target) return null;
  if (existing && targetOf(existing.type, existing.config)?.value === target.value) return null;
  const reason = blockedReason(target);
  if (!reason) return null;
  return {
    code: "custom",
    path: ["config", target.key],
    message:
      reason === "embedded_credentials"
        ? "must not contain a username and password: use the monitor's authentication settings"
        : "must be a public address: OpenPing checks from Cloudflare's network, which can't reach localhost or private addresses",
    input: target.value,
  };
}
