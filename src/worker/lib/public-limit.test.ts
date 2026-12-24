import { describe, expect, it } from "vitest";
import type { Env } from "../types";
import { allowPublic, callerKey, PUBLIC_LIMITER_UNITS } from "./public-limit";

describe("callerKey", () => {
  it("keeps an IPv4 address and groups IPv6 by /64, however it is written", () => {
    expect(callerKey("203.0.113.9")).toBe("203.0.113.9");
    expect(callerKey(undefined)).toBe("unknown");
    expect(callerKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(callerKey("2001:0DB8:0001:0002::1")).toBe("2001:db8:1:2::/64");
    expect(callerKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(callerKey("::1")).toBe("0:0:0:0::/64");
  });
});

describe("allowPublic", () => {
  it("weighs each call so one binding gives every cap", async () => {
    const deltas: (number | undefined)[] = [];
    const PUBLIC_LIMITER = { limit: async (o: RateLimitOptions) => (deltas.push(o.delta), { success: true }) };
    const env = { PUBLIC_LIMITER } as unknown as Env;
    const caps = [5, 10, 15, 20, 30, 200, 300, 500, 600];
    for (const cap of caps) await allowPublic(env, "k", cap);
    expect(deltas).toEqual(caps.map((cap) => PUBLIC_LIMITER_UNITS / cap));
    expect(deltas.every(Number.isInteger)).toBe(true);
  });
});
