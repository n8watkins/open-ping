# Project status

Where OpenPing stands, and what the owner has left to do.
The step-by-step owner checklists live in [DEFERRED_INPUTS.md](./DEFERRED_INPUTS.md); this page is the overview and the order to tackle them in.
Last updated: 2026-11-01.

## Overview

### Self-hosted OpenPing (free, in your own Cloudflare): done and running

- v0.20.0 is live at https://openping.n8builds.dev, with migrations through 0028 applied.
- No failed scheduler runs, no open incidents and an empty alert outbox as of 2026-11-01.
- D1 use is about 6,000 rows read and 1,000 written a day, down from 2.69 million reads a day before the leaner writes; the Free plan allows 5 million and 100,000.
- The three monitors (GeminiGPT, Echo and Scout) check on weekdays from 08:00 to 17:00 Los Angeles time.
- Features: HTTP, heartbeat (cron job), TCP, DNS, domain and SSL certificate checks, status pages, a second-region check before alerting, email and push alerts, the MCP server ([MCP.md](./MCP.md)) and the CLI ([CLI.md](./CLI.md)).
- The waitlist form links the privacy notice (#80); this reaches the live site with the next release.

### OpenPing Hosted: dropped

- OpenPing is self-host only. The paid hosting code never went live and is removed; the last version is in git at [`24f85f7`](https://github.com/n8watkins/open-ping/tree/24f85f7f7c75459733d438e663633c2b51e92c1b/platform).
- Still to remove: the waitlist, the pricing and landing copy, `docs/legal/`, and the hosted mode in the Worker.

### Legal: drafted

- The Terms of Service and the Privacy Policy were written for Hosted, whose code served them, with data deleted 60 days after checks stop (decision D12).
- Both still have `[TO FILL]` blanks (legal name, postal address, retention periods, mailbox provider, EU and UK, minimum age, analytics) and need a review.

### Android app: built, not yet tried on a phone

- Sign-in through the phone's browser and push alerts are built; CI builds a debug APK on every change ([ANDROID.md](./ANDROID.md)).
- The latest APK is at `Downloads\openping-android\app-debug.apk`.
- It works with any self-hosted install.
- Later: a notification relay so self-hosted installs get push without their own Firebase project ([MOBILE_PLAN.md](./MOBILE_PLAN.md)).

## Owner to-do list, in order

1. [ ] Install the debug APK on your phone and try signing in (section 8, first item).
       If sign-in fails, note which browser opened.
2. [ ] Fill in the `[TO FILL]` blanks in the Privacy Policy and Terms, and review them (section 7).
3. [ ] Optional, any time: own-domain alert email, Web Push, a real outage drill, and the Deploy to Cloudflare click test (sections 2 to 5).
4. [ ] Later: Google Play and Firebase for the app (section 8).

Done:

- [x] Saved the new `MASTER_KEY` in your password manager (2026-10-28).
- [x] Deleted `openping-MASTER_KEY.txt` from Downloads (2026-11-01).

## Agent follow-ups (no owner input needed)

- [x] Cut a release and deploy, so the waitlist privacy link (#80) reaches the live site (v0.21.0, 2026-11-02).
- [x] Dependabot #51 and #52: update the dev-only `minimatch` to 11.0.1 or later in `package-lock.json` and `apps/android/package-lock.json` (done 2026-11-02, with `glob` 14 for the Android app).
- [x] Refresh [HANDOFF.md](./HANDOFF.md) (2026-11-02).
- [ ] Android, from [MOBILE_PLAN.md](./MOBILE_PLAN.md): the home-screen status widget and biometric unlock.
- [ ] Later: the notification relay for self-hosted installs ([MOBILE_PLAN.md](./MOBILE_PLAN.md#later-a-notification-relay-for-self-hosted-installs)).

## Keys

Checked 2026-11-09 against the secret names on the Worker and in GitHub Actions (names only, no values).
New values go into the owner's pass-env store and are sent with `pass-env pipe <entry> -- <command>`; never commit or paste a value.

- [ ] `API_TOKEN` (the CLI and MCP connector token, `OPENPING_TOKEN` locally): needs a new value. Make it in the app, then update the CLI file and the MCP connector header.
- [ ] Stripe webhook secret: confirm whether OpenPing uses Stripe webhooks; if it does, roll the secret in Stripe.
- [x] `MASTER_KEY`, `GITHUB_CLIENT_SECRET`, `RESEND_API_KEY`: set on the Worker.
