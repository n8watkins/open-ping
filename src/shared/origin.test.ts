import { describe, expect, it } from "vitest";
import { sameOrigin } from "./origin";

describe("sameOrigin", () => {
  it("compares scheme, host and port, however they are written", () => {
    expect(sameOrigin("https://example.com/a?x=1", "https://EXAMPLE.com:443/b")).toBe(true);
    expect(sameOrigin("https://example.com", "http://example.com")).toBe(false);
    expect(sameOrigin("https://example.com", "https://example.com:8443")).toBe(false);
    expect(sameOrigin("https://example.com", "https://api.example.com")).toBe(false);
    // The host is what follows the @, not what looks like one before it.
    expect(sameOrigin("https://example.com", "https://example.com@evil.test/")).toBe(false);
  });

  it("is false when either is not a URL", () => {
    expect(sameOrigin(undefined, undefined)).toBe(false);
    expect(sameOrigin("https://example.com", "")).toBe(false);
  });
});
