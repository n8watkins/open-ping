// The `prepare` script: turns on the release-kit hooks in .githooks, but only in
// a clone of the OpenPing repository itself. They block pushes to main and plain
// commit messages, which is how everyone else's copy (the Deploy to Cloudflare
// button makes one) is upgraded: docs/UPGRADE.md.
//
// Called as `node scripts/git-hooks.mjs core.hooksPath .githooks`: release-kit
// reads those two words in package.json to know the hooks are set up.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Whether a git remote URL (https or ssh) is n8watkins/open-ping. */
export function isCanonicalRemote(url) {
  return /[/:]n8watkins\/open-ping(\.git)?\/?$/i.test(url.trim());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  try {
    const [key, value] = process.argv.slice(2);
    if (key && value && isCanonicalRemote(git("remote", "get-url", "origin"))) git("config", key, value);
  } catch {
    // No git, no repository or no origin (a source archive): nothing to set up.
  }
}
