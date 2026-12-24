# Deploy your own OpenPing

Welcome! This guide takes you from a fresh clone to a live, working OpenPing
install on **your own Cloudflare account** - no prior context required. Every
step is copy-pasteable.

OpenPing is intentionally tiny to operate: a single Cloudflare Worker (a Hono
router plus a scheduled handler that runs every 12 minutes), one D1 database, and
the built React SPA served as static assets. There is **no external database and
no central service** - everything lives in your account, and you control it.

If you get stuck at any point, jump to
[Troubleshooting the common gotchas](#troubleshooting-the-common-gotchas) at the
bottom, or the full [`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md).

There are two ways to install it:

- **[The Deploy to Cloudflare button](#the-quick-way-deploy-to-cloudflare)**: about 5 minutes in the browser, no terminal needed.
- **[By hand](#1-prerequisites)**: clone → set a few secrets → deploy → finish the in-app setup wizard, where you create a passkey to sign in.
  Budget about 15 minutes the first time.

---

## The quick way: Deploy to Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/n8watkins/open-ping)

The button copies OpenPing into a new repository in your GitHub (or GitLab) account and deploys it to your Cloudflare account with [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/).
The D1 database is created for you, and the deploy script creates its tables.
Every later push to that repository's main branch deploys again, and applies any new migrations first.

The deploy form asks for:

- **The Worker and repository names.** The Worker name becomes your address, `https://<worker-name>.<your-subdomain>.workers.dev`.
- **The database (`DB`).** Let it create a new one; any name works.
- **`MASTER_KEY` and `SETUP_TOKEN`**, the two required secrets.
  Generate each with `openssl rand -base64 32`, or with the generator on [the install page](https://openping.n8builds.dev/install#generate), which makes them in your browser and sends them nowhere.
  **Save both in your password manager before you deploy**: Cloudflare never shows a secret again, `SETUP_TOKEN` unlocks the setup page, and `MASTER_KEY` is the only key to your encrypted data ([Backup & restore](./BACKUP.md)).
- **`WORKERS_PLAN`, `WAITLIST_ENABLED` and `HOME_PAGE`.** Keep the defaults (`free`, `false`, `status`), or set `WORKERS_PLAN` to `paid` on Workers Paid.

When the build finishes:

1. Open your new address.
   It shows the setup page: enter your `SETUP_TOKEN`, confirm the address, pick your timezone and create a passkey, which is how you sign in.
2. Sign in with the passkey and add your monitors ([step 8](#8-first-run-complete-setup-then-add-monitors)).
3. Optional: to also sign in with GitHub, create a GitHub OAuth app as in [step 3](#3-optional-create-a-github-oauth-app), with your new address.
   Add its Client ID and Client Secret to the Worker: in the Cloudflare dashboard, open **Workers & Pages**, your Worker, **Settings**, **Variables and Secrets**, then **Add**, choose type **Secret**, and save `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.
   Any optional secret from [step 5](#5-set-your-worker-secrets), such as `ADMIN_EMAIL`, is added the same way.

Good to know:

- **Upgrading.** The new repository is a copy, not a fork, so it doesn't follow this one by itself.
  To upgrade, pull this repository's `main` into your copy and push; Workers Builds migrates and deploys ([Upgrading](./UPGRADE.md)).
- **A missing secret.** If you skipped `MASTER_KEY` or `SETUP_TOKEN`, the setup page says which one is missing and how to add it in the dashboard.
- **Turnstile and the waitlist.** Only the canonical install collects the Hosted waitlist (`WAITLIST_ENABLED`), and its form is protected by Cloudflare Turnstile (`TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`).
  With `WAITLIST_ENABLED` on and either key missing, sign-ups are refused and the Worker logs `turnstile_not_configured`; it never silently skips the check.
  If you run a waitlist without Turnstile on purpose (local development, a private copy), set the var `TURNSTILE` to `off` in `wrangler.jsonc`.
  Optionally set `TURNSTILE_HOSTNAMES` to a comma-separated list of the hostnames Cloudflare may report back.
  A normal self-hosted install keeps `WAITLIST_ENABLED` at `false` and needs none of this.
- **Changing vars.** `WORKERS_PLAN`, `WAITLIST_ENABLED` and `HOME_PAGE` live in your copy's `wrangler.jsonc`; change them there and push, because each deploy resets vars to that file.
- **Limits.** The button needs a public repository on github.com or gitlab.com, and deploys Workers only ([Cloudflare's docs](https://developers.cloudflare.com/workers/platform/deploy-buttons/)).

---

## 1. Prerequisites

- **Node 22.19 or newer** - check with `node --version`. Wrangler, which runs and deploys
  OpenPing, refuses to start on anything older. If in doubt, install the current LTS release.
- **git** - to clone the repo.
- **A Cloudflare account** - the **free plan is enough** for a small install.
  See [`FREE_TIER.md`](./FREE_TIER.md) for how usage maps to the free tier.
- **Wrangler**, Cloudflare's CLI - it ships as a dev dependency, so the
  `npm run` scripts use the local copy automatically. You can also call it
  directly with `npx wrangler …`, or install it globally with `npm i -g wrangler`.

Optional, but recommended for a real install:

- **A GitHub account** - only for the optional GitHub sign-in (step 3) or to use the Deploy button.
- **A [Resend](https://resend.com) account** - for transactional email and
  email magic-link sign-in (a free tier is available).

> **First Wrangler command logs you in.** The first time you run a `wrangler`
> command it opens a browser to authorize against your Cloudflare account. You
> can also run it explicitly: `npx wrangler login`.

---

## 2. Clone and install

```bash
git clone https://github.com/<owner>/open-ping.git
cd open-ping
npm install
```

> **On npm 12?** Run `npm install --allow-git=root` instead: the release tooling
> (a development dependency) is installed from GitHub, which npm 12 asks you to allow.

---

## 3. (Optional) Create a GitHub OAuth app

OpenPing has a **single administrator**, who signs in with a **passkey** created in the setup wizard.
A passkey needs no third-party app or secret, so you can skip this step.
GitHub OAuth and email magic links are optional extra ways in, useful as a backup if you lose your passkeys (see [Passkeys](#passkeys) below).

1. Go to **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**
   (<https://github.com/settings/developers>).
2. **Application name:** anything you like (e.g. "OpenPing").
3. **Homepage URL:** your public app origin, supplied through the `APP_URL` Worker secret or the setup wizard
   (for example `https://status.example.com`, or your `*.workers.dev` URL).
4. **Authorization callback URL:**
   `https://<your-domain>/auth/github/callback`
   - for example `https://status.example.com/auth/github/callback`.
   OpenPing requests only the `read:user` scope.
5. Click **Register application**, then note the **Client ID** and use
   **Generate a new client secret** to get the **Client Secret**. Copy both -
   you'll set them as secrets in step 5.

> **Don't know your URL yet?** If you're going to deploy to a `*.workers.dev`
> URL and don't know it, you can deploy once (step 6) to learn it, then come
> back and fill in the Homepage/callback URLs and `APP_URL`. If you plan to use a
> custom domain, set everything to that domain from the start - see
> [`CUSTOM_DOMAIN.md`](./CUSTOM_DOMAIN.md).

### Passkeys

The setup wizard's Administrator step creates your first passkey (fingerprint, face, screen lock, a password manager or a security key); add more, or remove them, later in **Settings > Sign-in & security**.

- **A passkey is bound to one hostname**: the hostname of `APP_URL` (or the address saved in the wizard).
  A passkey made on `https://status.example.com` does not work on your `*.workers.dev` address, and the sign-in page there points to the right one.
  If you move to a custom domain, set `APP_URL` first, then create passkeys on the new address; passkeys from the old address stop working.
- **If you lose every passkey**, GitHub or email sign-in still work if you set them up.
  Otherwise set a new `SETUP_TOKEN` (`npx wrangler secret put SETUP_TOKEN`, or the dashboard) and open `/recover` on your address: it creates a new passkey and signs you in.
  Each `SETUP_TOKEN` works for this once, and the token you set the install up with never does.

### Admin identity: `ADMIN_GITHUB_LOGIN` vs `ADMIN_EMAIL`

OpenPing gates the single admin with an allowlist.
Before setup can finish you need a way in that works: a passkey created in the wizard, or having signed in once with an identity set as a Worker secret here or on the wizard's Administrator step:

- **`ADMIN_GITHUB_LOGIN`** - your GitHub **login (username)**, e.g. `octocat`
  (not your display name or email). Pairs with the GitHub OAuth app above.
- **`ADMIN_EMAIL`** - your email address. Enables **email magic-link** sign-in
  as an alternative or backup. This path also needs email set up (see "Email" below)
  so OpenPing can actually send the link.

A common, robust setup is a passkey for everyday sign-in plus GitHub or an email magic link as a fallback.
Worker-secret values take precedence over identities saved by the wizard, which makes them useful for configuration-as-code.

---

## 4. Generate your `MASTER_KEY`

`MASTER_KEY` is a base64-encoded **32-byte AES-GCM key** that enables
**encryption-at-rest** for sensitive values stored in D1 (monitor auth
credentials, channel secrets, VAPID keys, etc.). Generate one with:

```bash
openssl rand -base64 32
```

Copy the output - you'll set it as the `MASTER_KEY` secret in the next step.

> **What if I skip it?** OpenPing can boot for diagnostics, but the first-run wizard will not complete without a valid key.
> Existing installations created before this requirement display an administrator warning and may store new credentials in plaintext until `MASTER_KEY` is configured.
> **Back it up somewhere safe** - it is the only thing that can decrypt protected values in a full D1 dump (see [`BACKUP.md`](./BACKUP.md)).
> To change it later, follow [Rotating `MASTER_KEY`](./SECURITY.md#rotating-master_key); simply replacing it makes previously encrypted values unreadable.

---

## 5. Set your Worker secrets

Secrets are stored encrypted by Cloudflare and injected into the Worker at
runtime - they live **outside** `wrangler.jsonc` and are never committed. Set
each one with:

```bash
npx wrangler secret put <NAME>
```

You'll be prompted to paste the value. Here's every secret OpenPing recognizes:

| Secret | Required? | What it is / how to obtain it |
| --- | --- | --- |
| `MASTER_KEY` | **Yes** | Base64 32-byte AES-GCM key for encryption-at-rest. Generate with `openssl rand -base64 32` (step 4). |
| `MASTER_KEY_PREVIOUS` | Only while rotating | The old `MASTER_KEY` during a [key rotation](./SECURITY.md#rotating-master_key); read-only, and deleted once Settings > Sign-in & security says it is no longer needed. |
| `SETUP_TOKEN` | **Yes** | One-time credential that protects the first-run wizard before you can sign in. Generate with `openssl rand -base64 32`. |
| `APP_URL` | Recommended override | Public origin of this install, e.g. `https://status.example.com`; used for OAuth callbacks, magic links, and Web Push; must use `https://` with no path, query, fragment, credentials, or trailing slash; can instead be saved in the setup wizard. |
| `ADMIN_GITHUB_LOGIN` | Optional | Your GitHub login/username, which can instead be saved in the setup wizard. Needed only for GitHub sign-in. |
| `ADMIN_EMAIL` | Optional | Your email for magic-link sign-in, which can instead be saved in the setup wizard. Needed only for email sign-in. |
| `GITHUB_CLIENT_ID` | For GitHub sign-in | Client ID from the OAuth app (step 3). |
| `GITHUB_CLIENT_SECRET` | For GitHub sign-in | Client secret from the OAuth app (step 3). |
| `RESEND_API_KEY` | Optional | Optional: set your own `RESEND_API_KEY` to send through [Resend](https://resend.com) instead of Cloudflare Email. Without it, email goes through Cloudflare Email Service (see "Email" below). |
| `API_TOKEN` | Optional | Admin token for the CLI / automation. When set, `Authorization: Bearer <API_TOKEN>` is treated as full admin. Generate with `openssl rand -base64 32`. See [`CLI.md`](./CLI.md). |
| `VAPID_PUBLIC_KEY` | Optional | Web Push public key. You can instead generate VAPID keys in-app under **Alerts**. |
| `VAPID_PRIVATE_KEY` | Optional | Web Push private key. |
| `VAPID_SUBJECT` | Optional | Web Push subject - a `mailto:` address or URL. |

**The minimum Worker secrets for first-run setup:** a valid `MASTER_KEY` and a high-entropy `SETUP_TOKEN`.
The wizard can save `APP_URL` in D1 and creates your passkey.
GitHub sign-in additionally requires `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, while email sign-in requires email set up (see "Email" below).

For example:

```bash
npx wrangler secret put MASTER_KEY            # paste the openssl output
npx wrangler secret put SETUP_TOKEN           # paste another random value
npx wrangler secret put APP_URL               # e.g. https://status.example.com
# optional, for GitHub sign-in:
npx wrangler secret put ADMIN_GITHUB_LOGIN    # your github username
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
# optional, for email sign-in and email alerts:
npx wrangler secret put ADMIN_EMAIL
# optional, to send through your own Resend account instead of Cloudflare Email:
npx wrangler secret put RESEND_API_KEY
```

> **Two rules to remember:** (1) `MASTER_KEY` must decode to exactly 32 bytes, and setup will fail closed without it.
> (2) `SETUP_TOKEN` protects an incomplete public installation from being claimed by its first visitor.
> Ordinary `wrangler secret put` updates the deployed Worker's secret directly, so it does not require a follow-up deploy.
> The separate `wrangler versions secret put` workflow creates an undeployed version and does require an explicit versions deployment.

---

### Email

Use Cloudflare Email Service (recommended if you're on Workers Paid; it's built in, with no key) or bring your own Resend key (its free tier works: set `RESEND_API_KEY`).
OpenPing sends alerts, reports and sign-in links through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) by default.
It needs the Workers Paid plan and a domain onboarded for sending: run `npx wrangler email sending enable your-domain.com`, or onboard it in the dashboard.
The `send_email` binding named `EMAIL` is already in `wrangler.jsonc`, so there is no API key.
Set the sender under **Settings** (`email_from`, for example `OpenPing <alerts@your-domain.com>`), or set the `DEFAULT_EMAIL_FROM` variable.
The address must be on the onboarded domain.
`EMAIL_DAILY_CAP` (default 150) limits sends per UTC day; extra ones wait for the next day.

Or bring your own Resend key (its free tier works): set `RESEND_API_KEY`, and email goes through Resend instead of Cloudflare Email.
To keep the key but send through Cloudflare, set the `EMAIL_TRANSPORT` variable to `cloudflare`.

A `MAILROOM` service binding (a shared sending Worker, as the canonical install uses) wins over both: every email goes through its `send()` and its own caps apply as well as `EMAIL_DAILY_CAP`.
You do not need it.

## 6. Deploy

```bash
npm run deploy             # build, create the database if needed, migrate, deploy
```

`npm run deploy` runs `scripts/deploy.mjs`, which:

1. builds the SPA and the Worker (`vite build`),
2. applies any pending migrations in `migrations/` to the remote D1 database (`wrangler d1 migrations apply DB --remote`),
3. and publishes the Worker, then prints your deployed URL (something like `https://open-ping.<your-subdomain>.workers.dev`).

There is no database to create by hand.
`wrangler.jsonc` names the database `open-ping` but carries no `database_id`, because an id belongs to one Cloudflare account.
On the first deploy, Wrangler's [automatic provisioning](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning) creates the database (or binds an existing one with that name), so the script deploys first and migrates straight after; from then on it migrates before it deploys.
Wrangler then writes the new id into your `wrangler.jsonc`; keeping or discarding that change both work, because later deploys and `wrangler d1` commands find the database by name.
Migrations are additive and tracked by Wrangler, so only unapplied ones run, and Wrangler asks you to confirm before applying them.
To run them on their own, use `npm run db:migrate`.

Before it builds, the script also compares the vars your live Worker runs with against the ones in `wrangler.jsonc`.
If a deploy would change one (say `WORKERS_PLAN` from `paid` back to `free`), it lists them and asks before going on; without a terminal it stops, and `OPENPING_ALLOW_VAR_CHANGES=1 npm run deploy` deploys anyway.
Installs made with the button skip that check, because their repository is the source of truth.
To run a second OpenPing in the same Cloudflare account, change both `name` and `database_name` in `wrangler.jsonc` first, or the deploy binds the first install's database.

The Cron Trigger that runs the checker **every 12 minutes** (`*/12 * * * *`,
defined in `wrangler.jsonc`) is enabled automatically on deploy - you don't need
to configure anything for monitoring to start.

> If you deployed first to learn your `*.workers.dev` URL, enter that origin in the setup wizard or set `APP_URL` with `wrangler secret put`.
> Update the GitHub OAuth Homepage and callback URLs from step 3 to match it.

### Keep your own ids out of git

To pin your database id, or keep your own var values, without editing `wrangler.jsonc` (so `git pull` never conflicts), put them in a gitignored `deploy.local.json`; `npx wrangler d1 list` shows the id:

```json
{
  "database_id": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "vars": { "WORKERS_PLAN": "free" }
}
```

`vars` is optional and may override only vars that `wrangler.jsonc` already defines under `vars` (such as `WORKERS_PLAN`, `CONFIRM_REGIONS`, `EMAIL_TRANSPORT` or `DEFAULT_EMAIL_FROM`), so a typo fails loudly.
`workers_dev` and `preview_urls` are optional booleans too; set both to `false` to turn off the `*.workers.dev` address and version preview URLs once your own domain serves the install (see [`CUSTOM_DOMAIN.md`](./CUSTOM_DOMAIN.md)).
Then use the `:prod` scripts in place of the plain ones:

```bash
npm run db:migrate:prod    # instead of npm run db:migrate
npm run deploy:prod        # instead of npm run deploy
```

Each one first runs `scripts/prod-config.mjs`, which merges `deploy.local.json` into `wrangler.jsonc` and writes the gitignored `.wrangler.prod.jsonc`.
Because that file is regenerated on every run, new settings in `wrangler.jsonc` reach your deploy automatically.
Don't edit `.wrangler.prod.jsonc` by hand.
While `deploy.local.json` exists, plain `npm run deploy` refuses to run, so a deploy can't silently drop your values.

### Automatic deploys (the canonical install)

`n8watkins/open-ping` deploys itself: `.github/workflows/deploy.yml` runs `npm run deploy:prod` after CI passes on a push to main, then checks that `https://openping.n8builds.dev/api/health` reports `db: true`.
It runs only in that repository (`github.repository` check), so forks and self-hosters keep deploying their own way.
Its settings, set under Settings, Secrets and variables, Actions:

| Name | Kind | Holds |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | secret | the owner's shared deploy token (`shared/CLOUDFLARE_DEPLOY_TOKEN` in pass) |
| `CLOUDFLARE_ACCOUNT_ID` | variable | the Cloudflare account id |
| `DEPLOY_LOCAL_JSON` | variable | the exact content of `deploy.local.json` (D1 database id and the non-secret vars); the job writes it to that file before deploying |

A missing setting fails the run with an error annotation instead of skipping.
When you change `deploy.local.json`, update the variable too: `gh variable set DEPLOY_LOCAL_JSON -R n8watkins/open-ping < deploy.local.json`.

### What visitors see at `/`

Your install is yours alone, so a signed-out visitor who opens its address sees your own default status page, not OpenPing's marketing page.
If the status page is turned off, `/` shows a short "This OpenPing has no public status page" screen with a small owner sign-in link.
You, signed in, always get the dashboard at `/`, and `/login` always works.

The `HOME_PAGE` var in `wrangler.jsonc` sets this:

| Value | Signed-out visitors at `/` see |
|---|---|
| `"status"` (the default) | This install's default status page |
| `"landing"` | OpenPing's marketing page, with its click counts in Settings |

Leave it at `"status"`.
Only the canonical install, openping.n8builds.dev, sets `"landing"`, in its `deploy.local.json`.
The `ratelimits` entry named `EVENT_LIMITER` in `wrangler.jsonc` caps that page's click counter and does nothing on a `"status"` install.
The one named `PUBLIC_LIMITER` caps "Is it down?" and sign-in attempts on every install; keep it, and its limit of 3000, as it is.
Each `namespace_id` only has to be an integer no other Worker in your account uses for a rate limiter; Workers with the same one share their counts.

Leave `HOSTED_SIGNUP_URL` empty too.
On the canonical install it switches the marketing page from the OpenPing Hosted waitlist to the free trial, linking to the Hosted sign-up page; it must be an `https` address, and anything else leaves the waitlist in place.

---

## 7. (Optional) Add a custom domain

A custom domain (e.g. `https://status.example.com`) gives you a nicer public
status page and stable OAuth/push URLs. Full instructions are in
[`CUSTOM_DOMAIN.md`](./CUSTOM_DOMAIN.md); the short version:

1. Attach the domain to the Worker in the Cloudflare dashboard
   (**Workers & Pages → your worker → Settings → Domains & Routes → Add custom
   domain**). The domain must be on a zone in the **same Cloudflare account**.
2. Point `APP_URL` at it:
   ```bash
   npx wrangler secret put APP_URL    # enter https://status.example.com
   ```
3. If you use GitHub sign-in, update the GitHub OAuth app's **Homepage URL** and **Authorization callback
   URL** to the new domain (`https://status.example.com/auth/github/callback`).
   The client id/secret don't change - only the URLs.
4. Passkeys are bound to the old hostname: sign in on the new domain with GitHub or email and add a passkey in **Settings > Sign-in & security**, or recover with a new `SETUP_TOKEN` at `/recover` (see [Passkeys](#passkeys)).

---

## 8. First run: complete setup, then add monitors

Open the deployed public URL in a browser.

While setup is incomplete, the **first-run wizard** can be opened before signing in, but it requires the `SETUP_TOKEN` you configured in step 5.
This prevents an anonymous visitor from claiming a newly deployed instance before you reach it.
The wizard saves:

- confirming your public app URL,
- choosing a **timezone** (required - schedules and reports use it),
- and creating your **passkey** on the Administrator step.
  You can add a GitHub username or email address too, but without a passkey the wizard finishes only once you have signed in with one of them, because finishing locks it.

The wizard configures only the prerequisites needed to secure and identify the installation.
After setup, sign in to create monitors under **Monitors** and configure delivery channels under **Alerts**.

When you finish, **setup locks** and that setup token stops working, including for passkey recovery, which needs a new one.
Further changes require signing in as the admin.
Sign in with your **passkey** (or **GitHub** or an **email magic link**, if you set them up), then:

- **Configure notification channels** under **Alerts** (email via Resend,
  Web Push, Slack, Microsoft Teams, Discord, Telegram, signed webhooks) and send
  a test event from each; [Alert channels](./ALERT_CHANNELS.md) has the setup steps.
- **Add your monitors** - OpenPing supports six check types (HTTP/API,
  heartbeat/cron, DNS record, TCP port, domain expiry and SSL certificate), each with an
  operating schedule if you want schedule-aware monitoring. See
  [`MONITOR_TYPES.md`](./MONITOR_TYPES.md) for every type, its config, and its
  limits.

> **Prefer automation?** Once you've set an `API_TOKEN` secret, you can manage
> monitors entirely from a terminal with the admin CLI (`scripts/op.mjs`) - see
> [`CLI.md`](./CLI.md). Handy for scripting, bulk setup, or CI. The same token
> connects Claude Code or another MCP client to `/mcp` - see [`MCP.md`](./MCP.md).

---

## 9. Verify it's working

A quick checklist to confirm a healthy install:

- **Health endpoint** - `GET /api/health` should return JSON with `ok: true`
  and `db: true`:
  ```bash
  curl https://status.example.com/api/health
  # {"ok":true,"name":"OpenPing","version":"…","time":"…","db":true,"monitoringDelayed":false}
  ```
  (`db: true` means the database answers and has its tables. Otherwise both are `false` and the status is `503`.
  `monitoringDelayed: true` means no cron run has finished for 40 minutes, so checks have stopped.)
- **Cron is firing** - after ~12 minutes, **Settings > System** in the app
  (and the `scheduler_runs` table) should show recent scheduled runs. You can
  also see the Cron Trigger in the Cloudflare dashboard under **Workers → your
  worker → Triggers → Cron Triggers**.
- **A test notification** - add a monitor and a channel, then use the channel's
  **test** action under **Alerts**; watch it arrive (and watch live logs
  with `npx wrangler tail` if it doesn't).

That's it - your install is live. 🎉

---

## Troubleshooting the common gotchas

A few things trip up almost everyone on a first deploy. See
[`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md) for the full list; the greatest
hits:

- **"Database not found" / `no such table` on deploy or in the app.** The migrations didn't run: run `npm run db:migrate`, or check the deploy log.
  If you set a `database_id` yourself, check it points at the right database (`npx wrangler d1 list`).
- **GitHub sign-in fails with a state / callback / "redirect URI" error.** The
  OAuth app's **Authorization callback URL** must be **exactly**
  `<configured-app-origin>/auth/github/callback`. A mismatch between the configured app origin and the
  registered callback (e.g. after switching to a custom domain) breaks the
  OAuth state check. Re-check both, then redeploy.
- **"Not authorized" after a successful GitHub login.** The administrator GitHub login saved in the wizard or overridden by `ADMIN_GITHUB_LOGIN` must match your GitHub **login/username** exactly, not your display name or email.
- **Setup reports that `MASTER_KEY` is required, or the dashboard warns that encryption is disabled.**
  Configure a valid base64-encoded 32-byte `MASTER_KEY` secret (step 4).
- **Magic-link / notification emails don't arrive.** Check that your sending domain
  is onboarded for Cloudflare Email Service and that the sender (`email_from` or
  `DEFAULT_EMAIL_FROM`) is on it. If you chose Resend with your own `RESEND_API_KEY`,
  make sure its sending domain is verified; Resend only lets `onboarding@resend.dev`
  send to your own account email.
- **Every HTTP monitor on one site reports 403 at once.** That site's firewall or bot rule is probably challenging the checker.
  OpenPing's requests come from Cloudflare's IP addresses, which change, and carry the User-Agent `OpenPing/<version> (+https://openping.n8builds.dev/bot)`.
  Allow that User-Agent (starts with `OpenPing/`) in the rule, rather than an IP range.
  To name your own install instead, set the `CHECKER_USER_AGENT` var (a monitor's own `User-Agent` request header still wins for that monitor).
  Every install explains its checker at `/bot`.
- **Setup reports `app_url_required`.** Enter the public origin in the wizard or set `APP_URL`; it must be an HTTPS origin with no path, query, fragment, or embedded credentials.

---

## Local development quickstart

You don't need to deploy to develop or try OpenPing locally.

```bash
npm install
cp .dev.vars.example .dev.vars   # then fill in values
npm run db:migrate:local         # local D1 schema
npm run dev                      # http://localhost:5173
```

- `.dev.vars` uses the **same names** as the production secrets above and is gitignored.
  At minimum set a valid `MASTER_KEY` and `SETUP_TOKEN`.
  You may preconfigure an admin identity and `APP_URL=http://localhost:5173`, or enter them in the local setup wizard.
  See [`.dev.vars.example`](../.dev.vars.example).
- **Scheduled checks don't run by themselves locally.** A new monitor is checked when you save it; to run the 12-minute job, trigger it while `npm run dev` is running:
  ```bash
  curl "http://localhost:5173/cdn-cgi/handler/scheduled?cron=*/12+*+*+*+*"
  ```
- To try monitors and alerts, use public addresses: `localhost` and private addresses can't be monitored, locally or deployed.
- For GitHub OAuth locally, set the OAuth app's callback to
  `http://localhost:5173/auth/github/callback`.
- `npm run test` runs both the fast Node unit suite and the workerd/D1 route integration suite.
- Other handy scripts are `npm run typecheck`, `npm run test:unit`, `npm run test:integration`, and `npm run build`.

---

## Next steps

- [CLI](./CLI.md) - manage your instance from a terminal/automation
- [Upgrading](./UPGRADE.md) - pull, migrate, redeploy
- [Uninstalling](./UNINSTALL.md) - remove the Worker, the database and what you set up around them
- [Backup & restore](./BACKUP.md) - JSON export/import and full D1 dumps
- [Custom domain](./CUSTOM_DOMAIN.md) - put OpenPing on your own hostname
- [Free-tier budget](./FREE_TIER.md) - how usage maps to Cloudflare's free plan
- [Troubleshooting](./TROUBLESHOOTING.md) - common issues and fixes
