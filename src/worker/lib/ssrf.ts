/**
 * Best-effort SSRF protection for outbound HTTP checks (PRD §19).
 *
 * Cloudflare Workers cannot perform DNS resolution at validation time, so this
 * guard is intentionally conservative and string/literal-based: it rejects
 * non-http(s) schemes, embedded credentials, loopback/`.local` hostnames, cloud
 * metadata endpoints, and IP literals that fall inside private/reserved ranges.
 * A determined attacker can still point a public DNS name at an internal address
 * (DNS rebinding); that residual risk is documented and accepted in the PRD.
 *
 * Pure functions only: no I/O, no Node APIs, relies on the global `URL`.
 */

export type SsrfResult = { ok: true; url: URL } | { ok: false; reason: string };

/** IPv4 CIDR ranges that must never be reached from a check. */
const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // RFC1918 private
  ["100.64.0.0", 10], // RFC6598 CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (incl. cloud metadata)
  ["172.16.0.0", 12], // RFC1918 private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1 documentation
  ["192.88.99.0", 24], // deprecated 6to4 relay anycast
  ["192.168.0.0", 16], // RFC1918 private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2 documentation
  ["203.0.113.0", 24], // TEST-NET-3 documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved/future use (incl. 255.255.255.255 broadcast)
];

/** IPv6 ranges whose addresses stand for an IPv4 one, the 32 bits after the prefix. */
const IPV4_IN_IPV6: ReadonlyArray<readonly [string, number]> = [
  ["::", 96], // IPv4-compatible (deprecated); `::` and `::1` are 0.0.0.0 and 0.0.0.1 here
  ["::ffff:0:0", 96], // IPv4-mapped
  ["64:ff9b::", 96], // NAT64
  ["2002::", 16], // 6to4
];

/**
 * The only IPv6 range handed out for the public internet. Outside it are the
 * private (fc00::/7), link-local (fe80::/10), old site-local (fec0::/10),
 * multicast (ff00::/8), discard (100::/64) and local NAT64 (64:ff9b:1::/48)
 * ranges, and space nobody has.
 */
const PUBLIC_IPV6: readonly [string, number] = ["2000::", 3];

/** IPv6 ranges inside PUBLIC_IPV6 that must never be reached from a check. */
const BLOCKED_IPV6_CIDRS: ReadonlyArray<readonly [string, number]> = [
  ["2001::", 23], // IETF protocol assignments (Teredo, benchmarking, ORCHID)
  ["2001:db8::", 32], // documentation
  ["3fff::", 20], // documentation
];

/** Parse a dotted-quad IPv4 string into a uint32, or null if not a valid IPv4. */
function ipv4ToUint32(host: string): number | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    result = result * 256 + n;
  }
  return result >>> 0;
}

/** True if `ipUint` falls within `baseStr`/`bits`. */
function cidrContains(ipUint: number, baseStr: string, bits: number): boolean {
  const base = ipv4ToUint32(baseStr);
  if (base === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((ipUint & mask) >>> 0) === ((base & mask) >>> 0);
}

/** True if `host` is a syntactically valid dotted-quad IPv4 literal. */
export function isIPv4(host: string): boolean {
  return ipv4ToUint32(host) !== null;
}

function isBlockedUint32(ip: number): boolean {
  return BLOCKED_IPV4_CIDRS.some(([base, bits]) => cidrContains(ip, base, bits));
}

/** True if `host` is an IPv4 literal inside a blocked/private range. */
export function isBlockedIPv4(host: string): boolean {
  const ip = ipv4ToUint32(host);
  return ip !== null && isBlockedUint32(ip);
}

/**
 * The 128 bits of an IPv6 literal, or null for anything else. Takes every
 * spelling (`::1`, `0:0:0:0:0:0:0:1`, `::ffff:127.0.0.1`), with or without the
 * surrounding `[ ]` and a `%zone`.
 */
function ipv6ToBigInt(host: string): bigint | null {
  const literal = host.replace(/^\[|\]$/g, "").split("%", 1)[0]!;
  // Every IPv6 literal has a colon and no host name does, however much names
  // such as fedoraproject.org, feedly.com or ffmpeg.org start like one.
  if (!literal.includes(":")) return null;
  let canonical: string;
  try {
    // The URL parser writes every spelling the same way: hex groups, one `::`.
    canonical = new URL(`http://[${literal}]`).hostname;
  } catch {
    return null;
  }
  if (!canonical.startsWith("[")) return null;
  const [left = [], right] = canonical
    .slice(1, -1)
    .split("::")
    .map((half) => half.split(":").filter(Boolean));
  const groups = right ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right] : left;
  return groups.reduce((ip, group) => (ip << 16n) | BigInt(`0x${group}`), 0n);
}

/** True if `ip` falls within `baseStr`/`bits`. */
function cidr6Contains(ip: bigint, [baseStr, bits]: readonly [string, number]): boolean {
  const shift = BigInt(128 - bits);
  return ip >> shift === ipv6ToBigInt(baseStr)! >> shift;
}

/**
 * True if `host` is an IPv6 literal that isn't on the public internet. One that
 * stands for an IPv4 address is judged by that address.
 */
export function isBlockedIPv6(host: string): boolean {
  const ip = ipv6ToBigInt(host);
  if (ip === null) return false;
  const embedded = IPV4_IN_IPV6.find((range) => cidr6Contains(ip, range));
  if (embedded) return isBlockedUint32(Number((ip >> BigInt(96 - embedded[1])) & 0xffffffffn));
  return !cidr6Contains(ip, PUBLIC_IPV6) || BLOCKED_IPV6_CIDRS.some((range) => cidr6Contains(ip, range));
}

/** Host-level SSRF verdict: safe, or blocked with a machine-readable reason. */
export type HostResult = { ok: true } | { ok: false; reason: string };

/**
 * Host-only SSRF check, shared by `assertSafeUrl` (HTTP/DNS/domain URLs) and the
 * raw-socket TCP executor (which has a bare host, no URL). Rejects loopback /
 * `.local` / `.localhost` names, cloud-metadata endpoints, and IP literals that
 * fall inside private/reserved ranges. Accepts the host with or without the
 * `[ ]` brackets the WHATWG parser adds to IPv6 literals.
 */
export function assertSafeHost(host: string): HostResult {
  const rawHost = host.trim();
  if (!rawHost) {
    return { ok: false, reason: "invalid_host" };
  }
  // Strip a single trailing dot (FQDN root): "localhost." resolves the same as
  // "localhost" but would otherwise slip past the literal hostname checks below.
  const normalized = rawHost.toLowerCase().replace(/\.$/, "");

  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local")
  ) {
    return { ok: false, reason: "loopback_host" };
  }

  // Cloud metadata: GCE name, or any encoding that normalizes to 169.254.169.254.
  const hostUint = ipv4ToUint32(normalized);
  if (
    normalized === "metadata.google.internal" ||
    (hostUint !== null && hostUint === ipv4ToUint32("169.254.169.254"))
  ) {
    return { ok: false, reason: "metadata_host" };
  }

  if (
    normalized.endsWith(".internal") ||
    normalized.endsWith(".lan") ||
    normalized.endsWith(".home")
  ) {
    return { ok: false, reason: "private_hostname" };
  }

  if (isIPv4(normalized) && isBlockedIPv4(normalized)) {
    return { ok: false, reason: "private_ipv4" };
  }

  // IPv6 literal, bracketed (URL hostname) or bare (TCP host), in any spelling.
  if (isBlockedIPv6(rawHost)) {
    return { ok: false, reason: "private_ipv6" };
  }

  return { ok: true };
}

/**
 * Validate an outbound URL before it is fetched. Returns `{ ok: true, url }`
 * with the parsed URL on success, or `{ ok: false, reason }` with a short
 * machine-readable reason on rejection.
 */
export function assertSafeUrl(rawUrl: string): SsrfResult {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "bad_scheme" };
  }

  if (url.username || url.password) {
    return { ok: false, reason: "embedded_credentials" };
  }

  const rawHost = url.hostname;
  if (!rawHost) {
    return { ok: false, reason: "invalid_host" };
  }

  const hostCheck = assertSafeHost(rawHost);
  if (!hostCheck.ok) return hostCheck;

  return { ok: true, url };
}
