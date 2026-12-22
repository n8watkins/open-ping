# Releasing

This repo follows the n8 release standard (release-kit).
Commits use Conventional Commits, versions follow SemVer, and a pushed `vX.Y.Z` tag publishes a GitHub Release.

## Commit messages

```
type(scope): subject
```

- `feat`: something a user can see or do that they couldn't before.
- `fix`: a bug fix a user would notice.
- `perf`: faster or lighter, same behavior.
- `security`: hardening a user would want to know about (a checksum, a tighter policy).
- `revert`: takes back an earlier change users saw (`revert: dark mode`); it is listed in the notes under Reverted.
- `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `style`: everything else; these stay out of the release notes.
- Add `!` after the type (`feat!: ...`) or a `BREAKING CHANGE:` line in the body for a breaking change.
- The scope is optional: `fix(popup): ...`.
- Write the subject as a change, lowercase, no trailing period: `feat: add dark mode`, not `Added dark mode.`.

The `commit-msg` hook checks this locally, and the Commit messages workflow checks every pushed commit and every pull request title. In a repo that allows only squash merges (`.release.json` `squashOnly`, which apply sets from GitHub's settings), a pull request is checked by its title alone, because a squash merge discards its own commit messages.

### Pull requests

A squash merge turns the pull request into one commit whose message is the pull request's title, so the Commit messages workflow checks the title too, and checks it again when it is edited.
Write the title like a commit subject: `feat: add dark mode`.
GitHub adds ` (#12)` to it when it squashes, and the check counts that too.
A header over 100 characters is only a warning, on titles and commits alike; a wrong type or format fails.
Put any `Release-note:` or `BREAKING CHANGE:` line in the description, and set the repo to use the title and description for squash commits (Settings, General, "Default commit message": "Pull request title and description"), or with the gh CLI:

```sh
gh api -X PATCH repos/{owner}/{repo} -f squash_merge_commit_title=PR_TITLE -f squash_merge_commit_message=PR_BODY
```

GitHub's own default uses the commit message instead of the title when a pull request has one commit, and the commit list as the description, where a stray `Release-note:` line from one commit could reword the whole change.

## Writing for the release notes

`feat`, `fix`, `perf` and `security` subjects become the release notes, the changelog and the public build log.
Write them as patch notes: what a user can now do, or what works better, in plain words.

| Instead of | Write |
|---|---|
| `fix(marquee): debounce ResizeObserver` | `fix: the logo strip no longer stutters when you resize the window` |
| `feat: owner round 10` | `feat: a dino game in the AI kit, and a rebuilt Loadout` |
| `perf: lazy Sentry and LazyMotion` | `perf: pages load about a second faster on phones` |

- Say what changed for the user, not which file, library or test changed.
- A change no user would notice (a flaky test, a CI fix) isn't a `fix`: use `test`, `ci` or `chore`.
- When the subject has to stay technical, add a `Release-note:` line to the body; the notes use it instead:

  ```
  fix(marquee): debounce ResizeObserver

  Release-note: the logo strip no longer stutters when you resize the window
  ```

- `Release-note: skip` keeps a `feat` or `fix` out of the notes (a breaking change is always listed).
- `npm run release -- --summary "Dark mode, and a faster homepage."` puts a line in your words at the top of the release.

### How the notes look

Set `notes` in `.release.json`:

- The default style: headings New, Fixed, Faster and Safer, and no scope labels.
- `"style": "classic"`: the commit-type headings Features, Fixes, Performance and Security, with scope labels.
- `"headings": { "Features": "What's new" }`: rename any heading.
- `"scopes": "hide"`, or `{ "a11y": "Accessibility", "ci": false }` to rename some scopes and drop others.

Pull request numbers like `(#12)` link to the pull request.
The GitHub Release shows exactly the section the release wrote to `CHANGELOG.md`, summary and all.

## Cutting a release

```bash
npm run release -- --dry-run   # preview the version and the notes
npm run release -- --push      # check, bump, changelog, commit, have GitHub check it, tag, push
```

- Without `--dry-run` it writes: the bump, the changelog, the commit and the tag.
  First it shows the version and the notes and asks you to confirm (`y`); anything else stops it with nothing written.
  Where nobody can answer (CI, a script, a pipe) it stops instead of asking, unless `--yes` says to go ahead.
  `--dry-run` never asks.
  An option it doesn't know (a typo like `--dryrun`) stops it before it changes anything, and `npm run release -- --help` (or `npx release-kit <command> --help`, for any command) prints the options.
- With no release tag yet it stops instead of listing the whole history as the first release: baseline first (below), or pass `--whole-history` when that is what you want (a new project's first release).
  `--dry-run` only warns.
- With no bump given it picks one: major for a breaking change, minor for a feature, otherwise patch.
- Below 1.0 (a `0.y.z` version) a breaking change is a minor bump instead: 0.13.0 goes to 0.14.0.
- Force one with `npm run release -- minor` (or `patch`, `major`, or an exact `1.4.0`).
- Going from `0.y.z` to 1.0.0 is a decision, never a side effect: `npm run release -- --stable` cuts 1.0.0, and `major` or a `1.x` version is refused without `--stable`.
  `"stable": true` in `.release.json` does the same for every release, so a breaking change then bumps major.
- It bumps `package.json`, `package-lock.json` and any file listed in `.release.json` `versionFiles` (a path, or `{ "path": "...", "pattern": "..." }` with one capture group for the version), adds a section to `CHANGELOG.md` and an entry to `releases.json` (the same notes as data; `"releases": { "feed": true }` adds an Atom feed, `releases.xml`), commits `chore(release): vX.Y.Z` and tags it.
- With `--push` it first makes sure `main` isn't behind `origin/main` and runs `npm run release:check` here, a quick look that `--no-check` skips.
  Then, before anything is public, the release commit is checked from scratch (see [The check before the tag](#the-check-before-the-tag)).
  If that fails, or the push is rejected, the release commit and tag are undone.
  On a branch that takes changes only through pull requests, it releases through one instead (see [Protecting the branch and the tags](#protecting-the-branch-and-the-tags)).
- Releases are cut from `main` or `master`; a repo that ships from another long-lived branch lists it in `.release.json` `branches` (for example `["master", "release/1.x"]`).
  The Commit messages workflow checks pushes to those branches as well as `main` and `master`: rerun apply after changing the list (`npx release-kit apply .`; `npm run release:check` warns until you do).
- The changelog date is today in `.release.json` `timeZone` (for example `"America/Los_Angeles"`), or in the machine's time zone.
- To reword a line, fix it in the commit's `Release-note:` or add a `--summary` before you release; `npm run release -- --dry-run` shows the result.
  Never move a tag after it is pushed: the next release would start from the wrong place, and the kit stops when it finds one moved.

### The check before the tag

A public tag can't be taken back, so a tag goes out only for a commit that has already passed everything the Release workflow does:

1. The release commit is pushed to a `release/vX.Y.Z` branch.
2. `.github/workflows/release.yml` runs there as a rehearsal, on the runner the real release will use: a clean `npm ci`, `npm run release:check`, `npm run release:artifacts` and the notes.
   It publishes nothing.
3. When it passes, `main` and the tag are pushed together and the release branch is deleted.
   When it fails, never starts (within 3 minutes) or doesn't finish (`--pr-timeout`, default 30 minutes), the release commit, the local tag and the release branch are removed, and the command prints the failing step and the run's address.

It needs the gh CLI, signed in.
Without it, or when origin isn't on GitHub, the same checks run in a fresh clone on this machine instead, and the command says so: that catches a broken lock file or a missing dependency, but not something only the runner lacks.
Nothing turns the check off.

#### A Release workflow of your own

A repo that builds its release in a workflow of its own gets the check on GitHub too once that workflow also runs on the release branches and publishes nothing there:

```yaml
on:
  push:
    tags: ["v[0-9]*"]
    branches: ["release/v[0-9]+.[0-9]+.[0-9]+"]
jobs:
  build: # clean install, checks and builds: runs on both
    # ...
  publish:
    needs: build
    if: github.ref_type == 'tag'
```

In that run `github.ref_name` is `release/vX.Y.Z`, not the tag.
The file has to be `.github/workflows/release.yml`; without the branch trigger the check runs in a fresh clone on the releasing machine.

### What the tag does

Pushing the tag runs `.github/workflows/release.yml`:

1. The tag must be a plain `vX.Y.Z` and match every version file.
2. The repo's checks, `npm run release:check`, must pass.
3. `npm run release:artifacts`, if defined, writes shippable files into `release-artifacts/`; they get SHA-256 checksums.
4. The GitHub Release is created with the generated notes and the files (`releases.json`, and `releases.xml` with the feed on, among them), and the uploaded files are re-downloaded and checked.

If a Release run fails after the tag is pushed (a flaky check, an outage), fix the cause and retry; the workflow is safe to run again:

- **Re-run failed jobs** on the failed run is the usual retry.
  It keeps the run's build, and a release that a failed run already created is finished (notes refreshed, missing files uploaded), not duplicated.
- **Run workflow** from `main` with the tag in the "tag" box is for when the fix is in the workflow itself, or the run is older than its 14-day build artifacts.
- If the release already has files that differ from the new build, the run stops instead of replacing files people may have downloaded; delete those files (or the release) first.

Don't delete and re-push the tag.

## Protecting the branch and the tags

Set it up once, as an admin, with the gh CLI signed in:

```sh
npx release-kit protect --dry-run   # what it will do
npx release-kit protect
```

It writes two GitHub rulesets:

- **`release-kit: branches`**, on the default branch and any other branch in `.release.json` `branches`: no deletion, no force push, changes only through a pull request (no approvals needed), and the repo's CI checks must pass.
- **`release-kit: release tags`**, on `refs/tags/v*`: anyone who can push may create a release tag, nobody may delete or move one.

The required checks are, in order: `--checks "CI result,check / check"`, `"protect": { "checks": [...] }` in `.release.json`, the ones the ruleset already requires (a rerun keeps them), or else the GitHub Actions checks that passed on the latest merged pull request.
That last way leaves out workflows that run on only some pull requests (a `paths` filter, like the security scan's, or auto-merge), and in a workflow with a `CI result` job (see CI lanes) only that job is required, since it stands for the others.

When it requires checks, protect also allows auto-merge on the repo, so `.github/workflows/auto-merge.yml` can merge release-kit updates and Dependabot patch and minor updates once those checks pass; a major update waits for a person, and so does a minor update of a dependency below 1.0.0 (labeled `needs-review: 0.x minor`), since SemVer lets a 0.x minor break.
A Dependabot minor update first waits 3 days after its pull request opens (labeled `auto-merge: waiting`), and an update of a held package (`next`, `wrangler`, `@opennextjs/*`, `@cloudflare/*`, ...) or of a GitHub Action not pinned to a commit SHA waits for a person (labeled `needs-review: held dependency`); `.release.json` `autoMerge` changes both.
The required checks should cover all of CI: GitHub's auto-merge waits for nothing else.

Nobody bypasses the branch rules, admins included, so a coding agent signed in as an admin can't push to `main` either.
Releases still work:

- `npm run release -- --push` tries its usual push; when the rules reject it, it pushes the release commit to a `release/vX.Y.Z` branch, opens a pull request, merges it once its checks pass (up to `--pr-timeout`, default 30 minutes), and tags the merged commit.
  It waits for and judges only what gates the merge: the branch's required checks (from its rulesets and branch protection), or, when it requires none, every GitHub Actions check.
  Commit statuses and other apps' checks (a Vercel deploy, GitGuardian) that the rules don't require are printed and ignored, so a rate-limited preview deploy doesn't stop a release.
  If a gating check fails, or a required check never reports before `--pr-timeout`, it closes the pull request and undoes the release commit, so nothing is tagged.
  `--via-pr` goes straight to the pull request, and `npm run release -- --dry-run --push` says which path it will take.
- `--admin-bypass` lets repository admins push straight to the branch again, for a repo that wants that trade-off.

`npm run release:check` warns when the rulesets drift from what protect would set (a rule removed by hand, a different bypass list, other required checks than `.release.json` names), whenever gh can read them.
It also names what the release train, retired in v3.0.0, left on GitHub (a deploy key, an environment and a secret), with the command that deletes each.
Rulesets need a public repo, or GitHub Pro for a private one.

### A private repo on GitHub Free

There protect sets up the free safeguards instead, and says what GitHub still lets through (see release-kit's [docs/PRIVATE_REPOS.md](https://github.com/n8watkins/release-kit/blob/main/docs/PRIVATE_REPOS.md)):

- **The pre-push guard** (`.githooks/pre-push`) refuses, before anything is sent, a push straight to `main` or a release branch, a force push or deletion of one, and a moved or deleted `v*` tag.
  Push a branch and open a pull request instead.
  `npm run release -- --push` still works: the guard recognizes its one release commit, and when the release would carry unpushed work along it goes through a release pull request.
  In an emergency, `RELEASE_KIT_ALLOW_DIRECT_PUSH=1 git push ...` lets a push through and logs it to `.git/release-kit/direct-push.log`.
- **The Direct push alarm** (`.github/workflows/direct-push.yml`, in any repo whose branch rules don't already refuse direct pushes) checks every push to those branches on GitHub; a commit that came from no merged pull request, a force push or a moved tag fails the run and opens an issue labeled `release-kit: direct push`.
- **Merge when green** (`.github/workflows/auto-merge.yml`) merges update pull requests once every check has passed.

## Baselines and backfills

- `npm run release -- --baseline` tags the version this repo is already at, without a GitHub Release, so the first real release lists only new work.
- `npm run release -- --baseline <commit> --publish` tags a past milestone with the version its `package.json` had, and publishes it.
  For a commit whose `package.json` has no version (or that has no `package.json`), name the version: `npm run release -- --baseline <commit> --as 1.6.0`.
  `--as` never overrides a version that is there: it is refused when that commit's `package.json` says another one.
  The tag carries the same baseline marker either way, and a baseline asks before it tags, like a release (`--yes` skips the question).
  Pushing a tag on a commit older than the repo's `release.yml` starts no workflow (GitHub reads the workflow from the tagged commit), so nothing verifies or publishes it: that is harmless for a baseline, and for `--publish` run the Release workflow from `main` with the tag as its input.
- `npx release-kit backfill` adds release tags from before the kit wrote `releases.json` to it, from their commits: a dry run that prints the plan, `--write` to write the file, `--edit-releases` to fill in GitHub Release notes that are empty or only GitHub's generated list.
  Commits that aren't Conventional Commits are counted as `unattributed`, never guessed at, and baseline tags are skipped.

## When to release

- Release when something worth telling a user about has landed: a feature, a fix they would notice, or a batch of either.
- Before 1.0, minor versions carry features and breaking changes, and patch versions carry fixes.
- Version 1.0.0 means "ready for people who aren't me": cut it with `npm run release -- --stable`.
