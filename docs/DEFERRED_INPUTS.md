# Deferred operator inputs

This is the owner's to-do list: things that need a person, a decision, a device or an account, not code.
It intentionally contains no secret values.
When you finish an item, tick it here (or tell the agent, who will).
Last reviewed: 2026-11-01.
The overview and the order to tackle these in: [STATUS.md](./STATUS.md).

## To do

### 1. Save the new `MASTER_KEY` in your password manager

- [x] A fresh `MASTER_KEY` was set on 2026-10-28 (key id `641eb0c9`), because no copy of the original existed.
  The only values the old key protected were the Web Push signing key (no devices were subscribed) and four copies of already-sent alerts; they were deleted, and the three monitors' settings were re-encrypted under the new key.
- [x] Saved in your password manager (2026-10-28).
- [x] Deleted `openping-MASTER_KEY.txt` from your Windows Downloads folder (2026-11-01).

Why: Cloudflare never shows a secret again after it is set, so your password manager holds the only readable copy.
You need it to restore a database backup onto a new install, or if the Worker's secret is ever lost; without it, the encrypted values in a backup can't be read.
Do not paste the key into an issue, pull request, chat or repository file.
See [Rotating `MASTER_KEY`](./SECURITY.md#rotating-master_key) and [Backup and restore](./BACKUP.md).

### 2. Optional: send alert emails from your own domain

- [ ] In Resend, add and verify `n8builds.dev` (Resend shows the DNS records to add in Cloudflare).
- [ ] Tell the agent, which will change the email channel's sender from `onboarding@resend.dev` to an address such as `alerts@n8builds.dev`.

Why: Resend's test sender only delivers to the Resend account's own address.
That works today because the alerts go to you, but it would fail for anyone else and looks less trustworthy.

### 3. Optional: phone notifications (Web Push)

- [ ] On your phone or desktop browser, open https://openping.n8builds.dev, sign in and turn on notifications in Settings.
- [ ] Tell the agent, which will send a test push and check that tapping it opens the right page.

### 4. Optional: a real outage drill

- [ ] Pick a time when an app can be briefly broken (for example a test endpoint that returns an error), and tell the agent.

The drill checks, with a real failure: detection, the incident, the down and recovery emails, uptime accounting and what the public page shows.

### 5. Click the Deploy to Cloudflare button once

- [ ] Open https://github.com/n8watkins/open-ping (after this change is merged) and click **Deploy to Cloudflare** in the README.
- [ ] In the form, keep the suggested names (or add `-test` to the Worker, repository and database names), and paste a `MASTER_KEY` and `SETUP_TOKEN` made with `openssl rand -base64 32`.
  Note what the form shows: does it list exactly those two secrets plus the vars, with the descriptions from `package.json`, and a D1 database to create?
- [ ] Watch the build log (Workers & Pages, the new Worker, Deployments, or the build link the form shows).
  It should run `npm ci`, `npm run build`, then `npm run deploy`, and print either migrations applied before the deploy or "The D1 database does not exist yet", then the deploy, then the migrations.
- [ ] Open the new `*.workers.dev` address: the setup page should ask for the setup token, and the welcome step should show "Encryption at rest configured".
  Finish setup with your GitHub username; you don't need to sign in, so you can skip the GitHub OAuth app.
- [ ] Check the new repository in your GitHub account: did the button change `wrangler.jsonc` (a `database_id`, a new `name`), and does it carry this repository's history or start fresh?
- [ ] Tell the agent what you saw, especially anything that failed or differed, and whether the new repository is public or private.
- [ ] Delete the test install: in the Cloudflare dashboard, delete the new Worker (Workers & Pages) and its D1 database (Storage & Databases, D1), then delete the new GitHub repository.

Why: everything the button runs was checked locally on 2026-10-28 (a clean clone, `npm ci` with npm 11, the build, `wrangler deploy --dry-run`, and the deploy script's order with and without an existing database), but only a real click shows what the deploy form asks and what it writes into the new repository.
The test creates a separate Worker and D1 database in your account, so it can't touch openping.n8builds.dev, and both can be deleted afterwards.
Cloudflare's docs (Deploy buttons page, updated 2026-10-12) say the button provisions D1 and runs the `deploy` script; they don't say how it treats a config without a `database_id`, which is the main thing this click confirms.

### 6 and 7. Nothing to do

These were the owner's setup for a paid hosted version and the review of its legal pages; both were dropped, because OpenPing is self-host only.
The numbers stay so the section below keeps its own.

### 8. Later: the Android app in Google Play

The app is built and CI makes a debug APK you can install now ([ANDROID.md](./ANDROID.md#ci-and-installing-a-build-on-your-phone)).
These are for the store and for notifications; the agent walks you through each one and never needs a key in chat.

- [ ] Try the debug APK on your phone: add openping.n8builds.dev, sign in, switch to a second install and back, open a link to another site, and turn on airplane mode for the offline screen.
- [ ] Create a Google Play developer account ($25 once) and verify your identity.
  A new personal account must run a closed test with at least 12 testers for 14 days before the first public release.
- [ ] Create a Firebase project, add the Android app `dev.n8builds.openping`, and put its four values in the repository's Actions variables (`FIREBASE_PROJECT_ID`, `FIREBASE_APP_ID`, `FIREBASE_API_KEY`, `FIREBASE_SENDER_ID`).
- [ ] Generate a Firebase service account key and set it on openping.n8builds.dev as the `FCM_SERVICE_ACCOUNT` secret; keep the file in your password manager and delete the download.
- [ ] Make the upload key (`keytool`, in ANDROID.md, "Signing") and save the file and its passwords in your password manager.
- [ ] Store listing: descriptions, a feature graphic, phone screenshots, category Tools, a contact email, and a link to a privacy policy on a public page, which still has to be written ([ANDROID.md](./ANDROID.md)).
- [ ] Optional: after the first upload, set `ANDROID_APP_LINKS` to the app signing certificate's SHA-256 so passkeys also work inside the app.

Why: Google charges the developer account once; FCM is free.
Until the Firebase steps are done the app works fully except notifications, which come by email, chat or webhook as today.

## Not needed

- **Discord alerts.** Email alerts work, so Discord is not set up and not required.
  If you ever want a Discord channel too, create a channel webhook and add it on the Integrations page.

## The agent handles these

- Checking during weekday hours (08:00 to 17:00 Los Angeles) that Echo, GeminiGPT and Scout return to "operational".
- Dependency upkeep (release-kit 2.0.1, the renamed Cloudflare test package).
