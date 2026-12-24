import { describe, expect, it } from "vitest";
import { isCanonicalRemote } from "./git-hooks.mjs";

describe("isCanonicalRemote", () => {
  it("is true for the OpenPing repository, over https or ssh", () => {
    for (const url of [
      "https://github.com/n8watkins/open-ping.git",
      "https://github.com/n8watkins/open-ping",
      "https://token@github.com/n8watkins/open-ping/\n",
      "git@github.com:n8watkins/open-ping.git",
      "ssh://git@github.com/n8watkins/open-ping.git",
    ]) expect(isCanonicalRemote(url), url).toBe(true);
  });

  it("is false for someone's own copy, whose owner pushes to main to upgrade", () => {
    for (const url of [
      "https://github.com/someone/open-ping.git",
      "git@github.com:someone/my-status.git",
      "https://github.com/n8watkins/open-ping-fork.git",
      "https://github.com/notn8watkins/open-ping.git",
    ]) expect(isCanonicalRemote(url), url).toBe(false);
  });
});
