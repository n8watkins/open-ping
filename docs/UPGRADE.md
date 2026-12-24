# Upgrading OpenPing

An OpenPing upgrade consists of pulling code, applying pending database migrations, and deploying the Worker and SPA.
You control when each self-hosted installation is upgraded.

## Before you start

Take a backup even though migrations are designed to be additive.
See [Backup & restore](./BACKUP.md).

- Use `GET /api/data/export` for a portable, credential-free JSON backup.
- Optionally create a full D1 dump; it takes [two export commands](./BACKUP.md#2-full-database-dump).
- Preserve `MASTER_KEY`, other Worker secrets, and active heartbeat URLs separately because they are not recoverable from the portable export.

## Steps

```bash
git pull                 # get the latest code
npm install              # install updated dependencies
npm run deploy           # build, apply pending migrations to remote D1, deploy
```

The commands have these effects:

- `git pull` updates the working copy, so commit or stash local changes first.
- `npm install` installs dependency versions from the updated lockfile.
- `npm run deploy` builds, runs `wrangler d1 migrations apply DB --remote` (only pending migrations apply, before the new Worker goes live), then runs `wrangler deploy`, which also reapplies the Cron Trigger from `wrangler.jsonc`.
- `npm run db:migrate` applies pending migrations on their own; `npm run db:migrate:local` does the same for the local development database.
- If you keep your ids in `deploy.local.json` ([Install, "Keep your own ids out of git"](./INSTALL.md#keep-your-own-ids-out-of-git)), run `npm run db:migrate:prod` and `npm run deploy:prod` instead.

### Installed with the Deploy to Cloudflare button

Your repository is a copy of this one, so bring the new code into it and push; Workers Builds runs the same `npm run deploy`:

```bash
git clone https://github.com/<you>/<your-copy>.git && cd <your-copy>
git remote add upstream https://github.com/n8watkins/open-ping.git
git pull upstream main   # resolve any conflicts, for example in wrangler.jsonc
git push
```

If the push is refused with `push blocked`, or a commit with `release-kit`, your clone still has this repository's contributor hooks, which `npm install` turned on in v0.21.0 and earlier.
Turn them off once: `git config --unset core.hooksPath`.

If git refuses to merge unrelated histories (a copy may start without this repository's history), add `--allow-unrelated-histories` to that first pull.
GitHub's web interface can't sync a copy that isn't a fork, so this needs git; after the first time, `git pull upstream main && git push` is the whole upgrade.

## Email after v0.21.0

Later versions can also send email through Cloudflare Email Service, with no API key.
If you set `RESEND_API_KEY`, nothing changes: your email still goes through Resend.
To switch, set up a sending domain ([Install, "Email"](./INSTALL.md#email)) and set `EMAIL_TRANSPORT` to `cloudflare`.

## The waitlist and Hosted settings are gone

OpenPing is self-host only, so versions after v0.21.0 no longer have the Hosted waitlist or the hosted mode.
An install that still has their settings keeps working: nothing reads them, and you can remove them whenever you like.

- In `wrangler.jsonc` (or `deploy.local.json`), delete any of these vars: `WAITLIST_ENABLED`, `HOSTED_SIGNUP_URL`, `TURNSTILE`, `TURNSTILE_SITE_KEY`, `TURNSTILE_HOSTNAMES`, `HOSTED_MODE`, `TENANT_ID`, `HANDOFF_PUBLIC_KEY`, `HOSTED_TRANSPORT`, `PLATFORM_URL` and `HOSTED_DEV_TENANT`.
- If you set the `TURNSTILE_SECRET_KEY` secret, remove it with `npx wrangler secret delete TURNSTILE_SECRET_KEY`, and delete the Turnstile widget in the Cloudflare dashboard if nothing else uses it.
- The tables `waitlist`, `waitlist_tokens`, `used_handoff_nonces`, `used_platform_call_nonces` and `support_activity` stay in the database, unused.
  On almost every install they are empty.
  If yours collected waitlist sign-ups, the addresses are still there: export them if you need them, then delete them with `npx wrangler d1 execute DB --remote --command "DELETE FROM waitlist_tokens; DELETE FROM waitlist"`.
- Old links to `/waitlist` still open a page, which says the waitlist is closed.

Polled monitors are checked every 12 minutes, as before; an interval saved with a monitor by an older version or a backup is ignored.

## Security migrations in `0008` and `0009`

Migrations `0008_push_subscription_secrets.sql` and `0009_heartbeat_token_hash.sql` add lookup hashes that allow capability credentials to be protected without breaking existing installations.
The SQL migrations cannot encrypt or hash an unknown plaintext credential by themselves, so existing rows upgrade lazily.
See [Security and secret storage](./SECURITY.md#legacy-record-upgrades) for the authoritative inventory of protected storage and every lazy-upgrade trigger, including notification-channel capabilities and outbox payloads.

- New and updated monitor configurations are sealed as one AES-GCM document when `MASTER_KEY` is configured.
- A legacy monitor configuration remains readable and is sealed the next time that monitor is edited and saved.
- New Web Push subscriptions are encrypted when `MASTER_KEY` is configured.
- A legacy push subscription is encrypted the next time that browser or device registers the same endpoint.
- A legacy plaintext heartbeat ingestion token is replaced by its SHA-256 hash the next time the existing URL is used.
- Rotating a heartbeat URL immediately stores only the new token hash and invalidates the previous URL.

After upgrading an older installation, edit and save monitors that contain sensitive URLs, headers, query parameters, bodies, or credentials.
Re-enable push on each active device so its endpoint and key material are rewritten in encrypted form.
Use each existing heartbeat URL once or rotate it from the monitor detail screen.

Existing installations can continue to read legacy plaintext rows for compatibility.
Until each row is rewritten, a full D1 dump may contain those plaintext values.

## After upgrading

- Confirm that sign-in succeeds and the monitor list loads.
- Check **Alerts** for channel and push-device health warnings.
- Confirm that monitors containing secrets were saved after `MASTER_KEY` was configured.
- Send a test notification to each important channel and push device.
- Confirm that heartbeat jobs still receive `200` responses.
- If checks do not resume, see [Troubleshooting: Checks aren't running](./TROUBLESHOOTING.md#checks-arent-running).

## Worker secrets and configuration

Database migrations and deployments do not copy or rotate Cloudflare Worker secrets.
They find the D1 database by its name in `wrangler.jsonc` (or the `database_id` in `deploy.local.json`), so upgrades never need a database id.

If a release introduces a new secret, it is documented in [`.dev.vars.example`](../.dev.vars.example) and the `Env` interface in `src/worker/types.ts`.
Set it with `npx wrangler secret put <NAME>` for the target Worker.
Back up `MASTER_KEY` before changing it, and change it only with the [rotation runbook](./SECURITY.md#rotating-master_key), because a replacement key alone cannot decrypt previously encrypted values.

## Rolling back

Redeploy a previous commit if an application rollback is needed:

```bash
git checkout <previous-tag-or-commit>
npm install
npm run deploy
```

Migrations are additive, so older code generally tolerates a newer schema.
Do not assume that a rollback reverses data transformations or restores secrets.
Values encrypted by a release with key rotation use the `v2` ciphertext form, which earlier releases cannot read, so do not roll back below that release once it has written data.
Use the backup procedure when data restoration is required.

### Rolling back past migration 0027 (to v0.18.0 or earlier)

From migration 0027 on, a passing check that changes nothing is kept in its hour summary instead of a sample row of its own (`src/worker/history/check-log.ts`).
A build from before it reads only sample rows, so for a while after rolling back to v0.18.0 or earlier:

- The Overview's bar of each monitor's last 28 checks shows only the checks that have a sample row, mostly failures and state changes, so it over-shows failures (in one probe 22 of 144 checks were visible, 7 of them down where only 1 really was).
- The monitor page lists only those checks, and its 24-hour response time and the 24-hour chart's points and percentiles lean toward them (re-checks and recoveries).
- The bar heals after about 28 new checks, and the monitor page and the 24-hour charts after 24 hours, as the older build writes a sample row for every check again.
- Uptime, downtime, incidents, the 7-day to 90-day charts, status pages and the monthly report stay correct throughout: they come from the hourly and daily summaries, which every build keeps the same way.


### Rolling back past migration 0029 (scoped API tokens)

Migration 0029 adds scopes, an expiry and a revocation record to API tokens; every token that existed before it stays an admin token and keeps working.
An older build ignores scopes and expiry, so it does not accept tokens created after the upgrade at all: they get `401` until you upgrade again (or you create new tokens on the older build).
Tokens revoked after the upgrade stay revoked on the older build.
Tokens created before the upgrade, and the `API_TOKEN` secret, work on both.
