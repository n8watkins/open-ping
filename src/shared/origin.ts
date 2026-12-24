/**
 * Whether two URLs share a scheme, host and port: what a monitor's saved
 * credentials are bound to (worker lib/secret-config.ts), and what the editor
 * compares to say so before saving. False when either is not a URL.
 */
export function sameOrigin(a: unknown, b: unknown): boolean {
  try {
    return new URL(String(a)).origin === new URL(String(b)).origin;
  } catch {
    return false;
  }
}
