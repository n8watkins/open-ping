import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../types";
import { emailConfigured, sendEmail, type OutgoingEmail } from "./mail";

const message: OutgoingEmail = {
  from: "OpenPing <alerts@example.com>",
  to: "owner@example.com",
  subject: "API is down",
  html: "<p>down</p>",
  text: "down",
  category: "alert",
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sendEmail", () => {
  it("uses Resend when the install has its own key", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    const env = { RESEND_API_KEY: "re_test" } as unknown as Env;
    expect(await sendEmail(env, message)).toMatchObject({ ok: true });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://api.resend.com/emails");
    expect(emailConfigured(env)).toBe(true);
    expect(emailConfigured({} as Env)).toBe(false);
  });
});
