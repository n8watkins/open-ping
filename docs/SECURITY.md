# Security and secret storage

OpenPing runs inside your Cloudflare account and uses Cloudflare Worker secrets plus a D1 database.
Encryption at rest protects selected D1 values, but it does not make the entire database opaque.
This document describes what is stored, how it is protected, and what must be backed up separately.

## Worker secrets

The following values can be configured with `wrangler secret put` or in the Cloudflare dashboard and are injected into the Worker at runtime:

- `MASTER_KEY` encrypts sensitive values stored in D1.
- `MASTER_KEY_PREVIOUS` is set only while rotating `MASTER_KEY`: it holds the old key, which OpenPing then uses to read but never to write.
- `SETUP_TOKEN` protects the unauthenticated first-run setup flow and stops working after setup is complete.
  A new value, different from the one setup finished with, can be used once to recover access with a new passkey ([Passkeys](#passkeys)).
- `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` configure GitHub OAuth.
- `RESEND_API_KEY` authorizes email delivery.
- `ADMIN_GITHUB_LOGIN` and `ADMIN_EMAIL` identify the single allowed administrator.
- `APP_URL` defines the canonical public origin used for links and authentication callbacks.
- `API_TOKEN` is an optional administrator bearer token for the CLI, automation and the `/mcp` endpoint.
  Named tokens created under **Developers** do the same job and live in D1 as hashes (see [API tokens](#api-tokens)).
- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` optionally provide the Web Push identity.

Worker secrets are not written to D1 and are not included in a D1 export or OpenPing JSON export.
Keep a separate backup of every Worker secret that is required to restore the installation.
Although some values such as `APP_URL` are not confidential, they use the same Worker binding mechanism.
The setup wizard can instead write `APP_URL`, `ADMIN_GITHUB_LOGIN`, and `ADMIN_EMAIL` to plaintext D1 settings, with a Worker binding taking precedence when both exist.

Local development secrets live in the gitignored `.dev.vars` file.
The Cloudflare Vite production build can copy that file into the gitignored `dist/open_ping/.dev.vars` output for local Worker tooling.
The `postbuild` script restricts that generated copy to owner-only permissions.
Do not archive, publish, or share `dist`, and remove old build output when it is no longer needed.
Wrangler deploys configured Worker secrets separately rather than using local development values as the production secret store.

## `MASTER_KEY` and AES-GCM

`MASTER_KEY` must be a base64-encoded 32-byte key.
OpenPing uses it as an AES-256-GCM key with a fresh random 12-byte nonce for every encrypted value.
Ciphertext is stored in the versioned form `v2:<key id>:<base64 nonce>:<base64 ciphertext and tag>`.
The key id is 8 hex characters derived from the key with HMAC-SHA-256 over a fixed label.
It is not secret, it cannot be used to recover the key, and it tells OpenPing which key sealed a value without trying each one.
Settings > Sign-in & security shows the id of the current key, so you can tell keys apart without ever displaying one.

Releases before key ids wrote `v1:<base64 nonce>:<base64 ciphertext and tag>`.
Those values stay readable: OpenPing tries `MASTER_KEY` first and then `MASTER_KEY_PREVIOUS`.
Every new write uses the `v2` form and `MASTER_KEY`.
An older release cannot read `v2` values, so do not roll back below the release that introduced them (see [Upgrading](./UPGRADE.md#rolling-back)).
OpenPing does not bind a ciphertext to its row with AES-GCM additional data, because some write paths do not know the row's final identity when they encrypt.

A valid `MASTER_KEY` is required to complete setup on a new installation.
Older installations can still boot without one for compatibility, but writes that use compatibility mode can remain plaintext and the administrator receives a warning.

Never simply replace `MASTER_KEY` on an existing installation.
Follow [Rotating `MASTER_KEY`](#rotating-master_key), which keeps the old key readable until every value has been re-encrypted and verified.
Cloudflare does not expose the current value of a deployed Worker secret, so a rotation needs your own backed-up copy of the current key as well as the new key.
Replacing the key without the old one makes everything sealed under it unreadable, and protected notification deliveries fail closed.
Back up the key separately from D1 and restrict access to every copy.

## D1 storage inventory

### Encrypted values

The protections in this section apply when a valid `MASTER_KEY` is configured.

- The complete monitor `config` document is sealed as one AES-GCM value on create and update.
- Complete monitor configuration includes target URLs and query strings, custom headers, request bodies, authentication credentials, and heartbeat shared secrets.
- Discord, Slack and Microsoft Teams webhook URLs, the Telegram bot token, generic webhook destination URLs, and generic webhook HMAC secrets are encrypted inside notification-channel configuration.
- A Telegram chat id is not a credential and stays plaintext.
- Web Push subscription endpoints, `p256dh` keys, and browser authentication secrets are encrypted.
- A Web Push endpoint also has a SHA-256 digest for indexed lookup without exposing the endpoint.
- An in-app generated VAPID private key is encrypted in the settings table when `MASTER_KEY` is configured.
- Notification outbox payload bodies are encrypted before they are written to D1.
- The dispatcher rejects unreadable ciphertext, invalid JSON, and structurally invalid notification payloads before calling an external provider.

Email channel addresses and other non-secret notification-channel fields are not encrypted unless listed above.
Normal monitor and channel API responses redact modeled secret fields, even though authenticated checks and delivery workers can decrypt them internally.
[Monitor credentials](#monitor-credentials) says who gets to see what.

### One-way hashes

- The random session cookie token is stored only as a SHA-256 session identifier.
- GitHub OAuth state, email magic-link tokens and passkey challenges are stored only as SHA-256 identifiers and are single use.
- The `SETUP_TOKEN` that finished setup, or last recovered access, is stored as a SHA-256 hash (`setup_token_spent_hash`) so it can't be used again.
- New heartbeat ingestion tokens are stored only as SHA-256 hashes.
- A heartbeat token is returned in plaintext once when the monitor is created or the token is rotated.
- Normal monitor API responses do not reveal a heartbeat ingestion token.
- API tokens created under **Developers** are stored only as SHA-256 hashes, with their first eight characters (`opk_` and four more) kept to tell them apart.
  The token is returned once, when it is created.

Hashes are not encryption and cannot be reversed during restore.
If the original heartbeat URL is lost, rotate the monitor token and update the sending system.

### Plaintext operational data

D1 necessarily retains operational and account metadata in plaintext, including:

- Monitor names, types, schedules, assertions, notification preferences, public settings, and current state.
- Check samples, response status and timing, error summaries, incidents, incident notes, maintenance windows, and scheduler diagnostics.
- Categories, status-page configuration, non-secret application settings, and usage counters.
- Notification-channel names, non-secret configuration, delivery health, and last-error text.
- Notification outbox routing targets, event types, retry state, and errors.
- Session administrator identity, CSRF secret, expiry, last-seen time, IP address, and user agent.
- Passkey public keys (COSE), credential ids, names, signature counters, hostnames and timestamps, and the admin's random WebAuthn user handle (`passkey_user_handle`).
  A public key can only verify signatures; it can't be used to sign in.
- The key that signs the state of a sign-in in progress (`signin_state_key`), never returned by the API or exported.
  It can't sign anyone in: that still takes the passkey, the email link or GitHub.
- Authentication-token metadata such as a magic-link email address, even though the bearer token itself is hashed.
- Rate-limit keys and counters, which can include client IP addresses.
- On OpenPing Hosted only, the nonces of used sign-in hand-offs (`used_handoff_nonces`), kept about two minutes ([OpenPing Hosted sign-in](#openping-hosted-sign-in)).
- Push device labels, user agents, platform names, timestamps, and delivery health.

Treat D1 exports as sensitive records even when encrypted fields remain sealed.
Notification routing targets and operational errors can contain URLs, email addresses, or other deployment-specific information.

## Legacy record upgrades

Migrations `0008_push_subscription_secrets.sql` and `0009_heartbeat_token_hash.sql` add the lookup columns needed by the newer storage model, but SQL migrations cannot transform secrets without application context.
Compatibility upgrades therefore happen as records are used:

- An older unsealed monitor configuration is sealed the next time the monitor is updated.
- An older Web Push subscription is hashed and encrypted when the browser registers the same subscription again.
- An older plaintext heartbeat token is replaced by its hash after a successful heartbeat or an administrator token rotation.
- An older notification-channel capability URL or secret is encrypted the next time that channel is read or updated with `MASTER_KEY` configured.
- An older plaintext notification outbox payload is encrypted when the dispatcher claims it for delivery.

For immediate hardening after an upgrade, configure `MASTER_KEY` and click **Re-encrypt now** in Settings > Sign-in & security (or call `POST /api/admin/rekey`, below).
The pass encrypts every legacy plaintext value in the classes above at once.
That includes an unsealed monitor configuration, a plaintext VAPID private key generated before `MASTER_KEY` was configured, and a Web Push subscription from before migration 0008, which also receives its endpoint digest.
Heartbeat tokens are hashes rather than ciphertext, so rotate any legacy plaintext heartbeat token from the monitor detail screen.

## Rotating `MASTER_KEY`

A rotation replaces the key that protects stored values without downtime and without losing data.
It has three parts: a dual-key window in which both keys can read, a re-encryption pass that moves every value onto the new key, and a check that proves nothing needs the old key any more.

### What is covered

The re-encryption pass and the status report cover every value that `MASTER_KEY` protects:

| Storage class | Where | What |
| --- | --- | --- |
| Encrypted settings | `settings` rows with `encrypted = 1`, plus `vapid_private_key` | The generated VAPID private key |
| Monitor configuration | `monitors.config` | The whole sealed configuration, including legacy field-level values inside it |
| Notification channel secrets | `notification_channels.config` | Discord, Slack and Teams webhook URLs, Telegram bot tokens, generic webhook URLs and HMAC secrets |
| Web Push subscriptions | `push_subscriptions` | Endpoint, `p256dh` and `auth` |
| Notification outbox payloads | `notification_outbox.payload` | Every payload, including delivered and dead history (cleared 30 days after it finishes) |

Worker secrets such as `VAPID_PRIVATE_KEY` or `API_TOKEN` live outside D1 and are not affected.
Hashed values (sessions, sign-in tokens, heartbeat tokens) do not depend on `MASTER_KEY`.

### The API

Both endpoints are administrator-only: a signed-in session (with the CSRF header on the `POST`) or the `API_TOKEN` bearer.
Neither ever returns a stored value, encrypted or not.

- `GET /api/admin/rekey/status` counts the values in each storage class by key: `current`, `previous`, `legacy` (a `v1` value), `unsealed` (legacy plaintext) and `unreadable`.
  It opens up to 50 `legacy` and `previous` values to prove which key they need, lists unreadable values by storage class, row id and field, and returns `safeToRemovePreviousKey`.
- `POST /api/admin/rekey` with `{"cursor": null}` runs one batch of the re-encryption pass and returns `stats`, the `unreadable` values it found and the next `cursor`.
  Send the returned `cursor` back until `done` is `true`.
  A batch reads at most 25 rows by default (`limit` up to 35) and makes one D1 query per storage class it reaches plus one batched update per changed row.
  That keeps each call well under the Workers Free limit of 1,000 D1 queries, and the cryptography for 35 rows is a small fraction of the 10 ms CPU limit.

The pass is idempotent and safe to run beside normal traffic.
It rewrites a value only when it is not already a `v2` value under the current key, and every write is a compare-and-swap on the exact stored value, so a concurrent save from the app wins.
A value that no configured key can open is reported and left exactly as it is: the pass never drops or overwrites data it cannot read.
If a call fails, run the pass again; resuming or restarting is harmless.

### Runbook

These steps rotate a production install deployed with `npm run deploy:prod`.
Run `node scripts/prod-config.mjs` first, so the gitignored `.wrangler.prod.jsonc` exists, and pass `-c .wrangler.prod.jsonc` to every Wrangler command.
A template install without `deploy.local.json` can drop the `-c` flag.

1. Deploy a release that includes key rotation, and confirm that Settings > Sign-in & security shows a current key id.
2. Back up D1 and keep the file with the current key, because only that key can decrypt it:

   ```bash
   npx wrangler d1 export DB --remote -c .wrangler.prod.jsonc --output openping-before-key-rotation.sql
   ```

3. Find your backed-up copy of the current `MASTER_KEY` and generate the new one:

   ```bash
   openssl rand -base64 32
   ```

   Save the new key in your secret manager next to the old one, clearly labelled, before you set it anywhere.
4. Set `MASTER_KEY_PREVIOUS` to the **old** key first:

   ```bash
   npx wrangler secret put MASTER_KEY_PREVIOUS -c .wrangler.prod.jsonc
   ```

   Settings > Sign-in & security should now show the same id for the current and the previous key.
   Setting the previous key first means there is never a moment in which stored values are unreadable.
5. Set `MASTER_KEY` to the **new** key:

   ```bash
   npx wrangler secret put MASTER_KEY -c .wrangler.prod.jsonc
   ```

   The current key id changes, the badge reads "Rotation in progress", and everything keeps working through the previous key.
6. Run the re-encryption pass: click **Re-encrypt now** in Settings > Sign-in & security, or loop the API:

   ```bash
   cursor=null
   while :; do
     res=$(curl -s https://status.example.com/api/admin/rekey \
       -H "Authorization: Bearer $OPENPING_TOKEN" -H "Content-Type: application/json" \
       --data "{\"cursor\": $cursor}")
     echo "$res" | jq -c '{stats, unreadable}'
     cursor=$(echo "$res" | jq '.cursor')
     [ "$cursor" = "null" ] && break
   done
   ```

7. Check the status, and continue only when `safeToRemovePreviousKey` is `true` and the summary says it is safe to delete `MASTER_KEY_PREVIOUS`:

   ```bash
   curl -s https://status.example.com/api/admin/rekey/status \
     -H "Authorization: Bearer $OPENPING_TOKEN" | jq '{safeToRemovePreviousKey, dependsOnPreviousKey, unreadable, summary}'
   ```

   If values are still listed as depending on the previous key, run the pass again (something wrote with the old key mid-pass, or the pass was interrupted).
   Unreadable values were already unreadable before the rotation.
   They do not block removing the previous key; fix them as described under [If the old key is lost](#if-the-old-key-is-lost).
8. Delete the previous key:

   ```bash
   npx wrangler secret delete MASTER_KEY_PREVIOUS -c .wrangler.prod.jsonc
   ```

9. Confirm that the status now reads "Every protected value is encrypted with the current key", open a monitor's edit page, and send a test notification to a webhook, Discord, Slack, Teams or Telegram channel.
10. Keep the old key and the pre-rotation D1 export together for at least one full backup cycle (30 days is a reasonable minimum), because the export can only be decrypted with the old key.
    Then destroy both together.

Never set `MASTER_KEY` to the new key before `MASTER_KEY_PREVIOUS` holds the old one.
In that window every protected value fails closed: monitors lose their configuration, notifications to protected channels are not sent, and pending deliveries can be retried until they are marked dead.

### If the old key is lost

Without the old key, the values sealed under it cannot be recovered by anyone, including OpenPing.
Everything else in D1 is unaffected: monitor names, schedules, history, incidents, status pages, categories, email channels and settings stay as they are.

Set a fresh key so that new values are protected again:

1. Back up D1 as in step 2 above, even though some of it is unreadable.
2. Generate a new key, save it in your secret manager, and set it as `MASTER_KEY` without setting `MASTER_KEY_PREVIOUS`.
3. Open Settings > Sign-in & security, or `GET /api/admin/rekey/status`, for the list of unreadable values by storage class, row id and field.
4. Fix each storage class that is listed:

   - **Monitor configuration:** the whole configuration of each listed monitor is unreadable, so its checks fail until it is fixed.
     Open the monitor's edit page, enter the URL again along with its headers, body and credentials, and save.
     History, schedule and notification settings are kept.
   - **Notification channel secrets:** in Alerts, edit each listed Discord, Slack, Teams or webhook channel and enter the URL again, or a Telegram channel's bot token.
     Until then its deliveries fail with `channel_secret_unreadable` and nothing is sent.
     Re-enter a webhook's HMAC secret as well, because a blank secret keeps the unreadable one, which the status still lists.
   - **VAPID private key:** Web Push cannot sign messages, and existing browser subscriptions belong to the old key pair.
     Delete the stored key pair, generate a new one under Alerts, and subscribe each device again.
   - **Web Push subscriptions:** the device list fails to load while an unreadable subscription exists, so delete the listed rows directly.
   - **Notification outbox payloads:** a pending delivery fails closed and is never sent, and delivered history is unreadable but harmless.
     Delete the listed rows if you want the status to read clean.

   Delete the rows that cannot be fixed from the app with Wrangler, using the ids from the status report:

   ```bash
   npx wrangler d1 execute open-ping --remote -c .wrangler.prod.jsonc --command \
     "DELETE FROM settings WHERE key IN ('vapid_public_key', 'vapid_private_key');
      DELETE FROM push_subscriptions WHERE id IN ('psub_...');
      DELETE FROM notification_outbox WHERE id IN ('out_...');"
   ```

5. Run **Re-encrypt now** once to seal any legacy plaintext values under the new key, and confirm that the status reports no unreadable values.

## Passkeys

The administrator can sign in with passkeys (WebAuthn) as well as, or instead of, GitHub and email.
Verification is implemented with Web Crypto only, in `src/worker/lib/webauthn.ts` and `src/worker/lib/cbor.ts`, with no third-party WebAuthn library.

- **Relying party.** The RP ID is the hostname of `APP_URL` (or the wizard's `app_url`; before either exists, the request's own host) and the expected origin is that origin exactly.
  A passkey therefore works only on that hostname: one made on `openping.n8builds.dev` does not work on `open-ping.<subdomain>.workers.dev`, and changing `APP_URL` strands every existing passkey (sign in another way, or recover, and add new ones).
  Each passkey records the RP ID it was made for.
- **Challenges** are 32 random bytes, valid for 5 minutes, and work once.
  One for adding a passkey is stored in `auth_tokens` only as a SHA-256 id and consumed with one `DELETE ... RETURNING`; a failed answer spends it too.
  One for signing in is kept in a signed cookie, so asking for it writes nothing, and its id is recorded when a genuine passkey answers it, which refuses a replay.
  They are also bound to the browser that asked for them with an HttpOnly, Secure, `SameSite=Strict` cookie that must match in constant time.
- **Checks on every ceremony:** client data type, challenge and origin (and not `crossOrigin`); the RP ID hash; user presence **and user verification** (a PIN, biometric or device unlock); ES256 (P-256) or RS256 (2048-bit or larger) keys only.
  Sign-in and recovery POSTs from another `Origin` are refused before any work.
- **Attestation** is requested as `none` and never trusted: a `none` statement must be empty, and any other format's statement is ignored, because OpenPing doesn't restrict which authenticators an admin uses.
- **Sign-in** is usernameless (discoverable credentials); the browser may also offer passkeys in the email field's autofill.
  The returned user handle must be this install's.
  A signature counter must increase whenever either side is non-zero, and the update is a compare-and-swap, so a cloned authenticator or a replayed counter is refused; synced passkeys report 0 and are allowed.
  A successful sign-in creates exactly the same session as GitHub and email (cookie, CSRF secret, 30 days).
- **Rate limits:** sign-in options and verification share 30 a minute per IP and 600 a minute in total; recovery allows 5 a minute per IP and 20 in total ([Limits on public routes](#limits-on-public-routes)).
- **Registration** needs a signed-in browser session with its CSRF token (not the `API_TOKEN`), or, during first-run setup, the `SETUP_TOKEN`.
- **Removal** of a passkey ends every session signed in with it.
  A passkey for the current hostname can't be removed while it is the only working way in (no other passkey for that hostname, no GitHub app plus admin login, and no admin email plus `RESEND_API_KEY`).
  Passkeys for another hostname can't sign in, so they never count as a way in and can always be removed.
  "Sign out everywhere" ends every session, whichever way it signed in.

### Recovery

If every passkey is lost, GitHub or email sign-in still work where they are set up.
Otherwise the Cloudflare account is the root of trust:

1. Set a new random `SETUP_TOKEN`: `npx wrangler secret put SETUP_TOKEN`, or the dashboard's Variables and Secrets.
2. Open `/recover` on the install's own address, enter the token, and create a passkey; you are signed in.
   Recovery signs out every other session first, whichever way it signed in, so a device that lost control or a stolen cookie no longer works.
3. Review Settings > Sign-in & security and remove every passkey you no longer have or don't recognize: a lost device's passkey still works until it is removed.

Recovery accepts only a token whose hash differs from `setup_token_spent_hash` and stores the new hash together with the new passkey, in one transaction, so each token works once, even for two requests at the same moment, and the token that set the install up never does.
On installs finished before passkeys existed nothing is recorded yet: the first passkey registration records the token set at that time, and recovery refuses until a new one is set.
Anyone who can set Worker secrets can already change everything about the install, so this adds no new way in.

Passkeys are not part of the JSON backup export (they are tied to a hostname); a D1 export includes them.

## Monitor credentials

An HTTP monitor can hold a password or bearer token, custom header values and a request body, and sends them with every check.

- **Reading them.** Passwords, bearer tokens and heartbeat shared secrets are never sent back to anyone: responses have a blank value, and sending the blank back leaves the stored one alone.
  The owner's signed-in editor does get custom header values and the request body, because it shows them.
  An API token or MCP client doesn't: each header keeps its name with a blank value, and `bodySet: true` stands in for the body.
- **Moving them.** They belong to the site the monitor points at.
  An edit that points it at another one (scheme, host or port) has to send each of them again or remove it; until then it is refused with `400 validation`, which names them.
  So whoever can edit a monitor can't read what is saved in it by pointing it at a server of their own.
- **Redirects.** A check that is redirected to another site leaves the credentials, every custom header and the body behind.

A Basic auth user name is not treated as a secret.

## Outbound alert destinations

Chat-app channels can only be saved with an address of their provider:

- Slack: `https://hooks.slack.com/services/...` or `https://hooks.slack-gov.com/services/...`.
- Microsoft Teams: an https host ending in `.environment.api.powerplatform.com` or `.logic.azure.com`, with `/workflows/` in the path.
- Discord: `https://discord.com/api/webhooks/...`, or the same path on `discordapp.com` or a `canary.` or `ptb.` host of either.
- Telegram: always `https://api.telegram.org`, and the bot token must match the BotFather format, so it cannot alter the request path.

For Slack, Teams and Telegram this is checked again before every delivery, so a hand-edited row cannot redirect a capability.
A Discord channel saved with another address before this check existed keeps sending there, so that an update never silences its alerts; it can reach nothing that a generic webhook can't.

Discord, Slack, Teams and generic webhook URLs and Web Push endpoints also pass the same SSRF guard as monitor checks (no private, loopback, link-local or metadata addresses, no embedded credentials).
The receiver can't get around it with a redirect, which is a failed delivery (`redirect_not_followed`).
The one exception is a generic webhook that answers `307` or `308`: that is followed, at most 3 times, to an https address that passes the guard.

Error text from the other side is shown and stored in `last_error`, so the webhook URL (also just its path, or a key out of it), the signing secret, the push endpoint and the bot token are taken out of it first.
See [Alert channels](./ALERT_CHANNELS.md) for the URL patterns and the sources they were checked against.

## Backups and restores

The in-app JSON export is designed to omit modeled secrets.
It leaves out notification channels entirely (so no webhook URL, signing secret or bot token), and it removes monitor authentication credentials, custom header values, request bodies, heartbeat shared secrets, heartbeat ingestion tokens, secret-named settings, internal incident errors, and the private notes on incidents and maintenance windows.
It still includes target URLs and query strings, monitor assertions, schedules, public history, and other non-secret configuration.
Do not embed credentials in a target URL or assertion value if the JSON export will leave your trusted environment.

An import adds monitors, maintenance windows and incidents, so an API token needs `backups:edit` and also the `edit` permission of each kind of item in the backup (`monitors:edit`, `maintenance:edit`, `incidents:edit`).
It is written as one database transaction of a limited size, so it either finishes or leaves the install as it was.

A Wrangler D1 export contains encrypted values, one-way hashes, and all plaintext operational data described above.
It does not contain Worker secrets.
Restoring encrypted D1 values requires the key they were sealed with.
For an export taken before a rotation that is the old key: set it as `MASTER_KEY_PREVIOUS` after the restore and run the re-encryption pass.
Hashed heartbeat tokens remain usable only if the calling system still has the original raw token.
If the raw token is unavailable after a restore, rotate it.

Back up these items separately:

1. The D1 database export.
2. `MASTER_KEY` and all other required Worker secrets in a secret manager.
3. External service configuration such as the GitHub OAuth callback, Resend domain, custom domain, and Cloudflare routes.
4. Heartbeat URLs in the systems that call them, or a plan to rotate those tokens after recovery.

See [Backup and restore](./BACKUP.md) for export and import commands.

## Limits on public routes

"Is it down?", GitHub, email, passkey and Android app sign-in, and passkey recovery can be called by anyone, so they are limited per client IP (for IPv6, its /64) and in total.
These counters use Cloudflare's Rate Limiting binding (`PUBLIC_LIMITER`), never D1, and starting a sign-in keeps its state in a signed, expiring cookie instead of a row: the free plan stops all database queries, and so monitoring, after 100,000 rows written in a day, and a stranger must not be able to cause that.
The binding is approximate and counts per Cloudflare location; without it, the limits are counted in the Worker's memory.
Asking for an email link writes only for the administrator's own address, at most once a minute.

Until setup is finished, tries of the `SETUP_TOKEN` are limited the same way, to 60 a minute per IP and 600 in total.
Past that even the right token is refused until the minute is over, so guessing on tells a caller nothing.

## The `/mcp` endpoint

The [MCP server](./MCP.md) at `/mcp` is a second way in with the same administrator power as the REST API.
It exists only while `API_TOKEN` is set or at least one [API token](#api-tokens) exists; otherwise it answers `404`.

- It accepts only `Authorization: Bearer <token>` (the `API_TOKEN` secret, checked in constant time, or a stored token, looked up by its hash), through the same function as the REST API, and never a session cookie.
- A request whose `Origin` header names another site is refused with `403`, and no CORS headers are sent, so a web page cannot drive it through a visitor's browser (including by DNS rebinding).
- Unauthenticated requests never write to D1.
  A bearer value that starts with `opk_` costs one indexed read to look up, and on an install without the `API_TOKEN` secret so does deciding whether `/mcp` exists.
- Authenticated requests are capped at 120 a minute per token through the `rate_limits` table, and bodies at 256 KB.
- `tools/list` offers only the tools the token's permissions allow (`TOOL_SCOPES` in `src/worker/lib/scopes.ts`; a tool missing there is admin only), and each tool re-checks the permission when called.
- It is stateless: nothing about an MCP client is stored between requests.
- Tool results go to the client's model provider, so they never hold a modeled secret (HTTP auth passwords and tokens, heartbeat shared secrets, webhook URLs and secrets, Telegram bot tokens), a custom header value or a request body, exactly like REST responses to an API token.
- Heartbeat ping tokens are returned only by `create_monitor` and `rotate_heartbeat_token`, matching the API's one-time disclosure.
- Plaintext operational data does reach the model provider: monitor names and target URLs (with query strings), schedules, incident errors and private notes, maintenance notes and status page settings.
- Destructive tools (`delete_monitor`, `delete_maintenance_window`, `rotate_heartbeat_token`) are annotated as destructive and refuse to act without `confirm: true`.

Rotating `API_TOKEN` cuts off every client that uses the secret at once; revoking a stored token cuts off only the clients that use it.

## API tokens

The **Developers** page creates named, scoped tokens for the CLI, MCP clients and scripts, beside the optional `API_TOKEN` secret.

- A token is `opk_` followed by 32 random bytes in base64url.
- Each token has `resource:action` permissions, or `admin`, and an optional expiry of 7, 30 or 90 days (see [CLI.md](./CLI.md#permissions); the list lives in `src/shared/scopes.ts`).
  `API_TOKEN` and tokens created before scopes existed are `admin`.
  Tokens stored with the older scopes (`read`, `monitors:write`, `incidents:write`, `maintenance:write`) are expanded when read to the matching read and edit permissions (CLI.md lists them); a write scope now also allows deleting, which edit covers.
- One table, `ROUTE_SCOPES` in `src/worker/lib/scopes.ts`, maps every authenticated route to exactly one permission, and `requireScope` (run by `requireAuth`) enforces it.
  A route missing from the table is admin only (default deny), and a unit test fails when a route is registered without a row.
  A refused call gets `403 insufficient_scope` naming the permission it needed.
- Only its SHA-256 hash is stored (`api_tokens.token_hash`); the token is shown once, in the response that creates it, which is sent with `Cache-Control: no-store`.
- Listing, creating and revoking tokens need a signed-in browser session (with its CSRF token for changes), so no token, not even an admin one or `API_TOKEN`, can mint a broader or longer-lived replacement, see the others or revoke them.
  A token can only describe itself (`GET /api/api-tokens/self`).
- A token never sees or moves a monitor's saved credentials, whatever its permissions ([Monitor credentials](#monitor-credentials)).
- Changing the installation URL (`app_url`) needs a signed-in browser session too: sign-in links are built on it, so whoever sets it would receive the administrator's next one.
- Each token may make 120 REST calls a minute (`rate_limits`); more get `429` with `Retry-After`.
- Revoking keeps the row as an audit record (`revoked_at`) and overwrites its hash, so the token stops working on the next request.
- Rollback safety: tokens created since migration 0029 store their hash as `v2:<hex>`, and a revoked token's hash is replaced, so an older OpenPing, which ignores scopes and expiry, matches neither and refuses them instead of treating them as admin.
  No permission id reuses an older scope word (apart from `admin`, which means the same), so an OpenPing from before permissions reads a newer token's permissions as unknown and refuses its calls.
- `last_used_at` is updated at most every five minutes per token.
- Tokens are not in the JSON export, and signing out everywhere or recovering access does not revoke them: revoke any you no longer trust under **Developers**.

## OpenPing Hosted sign-in

A self-hosted install never uses this: it applies only when the platform runs OpenPing with `HOSTED_MODE` set to `"1"` (`src/shared/hosted-contract.ts`).

- First-run setup, `SETUP_TOKEN` recovery, GitHub OAuth and the email magic link answer 404 `managed_by_platform`, so neither a setup token nor a GitHub app can be used to take over a hosted install.
- The customer signs in on the platform, which redirects to `/auth/hosted?t=<token>`.
  The token is Ed25519-signed by the platform and verified with the `HANDOFF_PUBLIC_KEY` var, so the tenant holds no signing secret.
  It must name this tenant (`aud` equals `TENANT_ID`), come from the platform (`iss`), and be at most 60 seconds old, with 5 seconds of clock skew allowed.
- Each token works once: its nonce is inserted into `used_handoff_nonces` only after the signature checks out, with an insert that does nothing for a nonce already there, so a replay (or two racing requests) can't sign in twice.
  Nonces are deleted 65 seconds after the token expires, by the scheduler's expired-auth cleanup.
- Every refusal shows the same page with no reason on it; the reason goes to the Worker's logs.
  The page and the redirect carry `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, and a successful sign-in redirects to `/`, so the token leaves the address bar.
- A sign-in creates the same session as every other method (`identity_kind` `hosted`, the account's email as the identity).
  A support sign-in by the owner (`hosted_support`) lasts an hour and is refused unless the platform's audit log recorded it.
- Props from the platform are read per request and never stored; in hosted mode a request without valid props for this tenant gets 503 and nothing else.
- Customers' own passkeys work as on a self-hosted install, and signing out also signs out of the platform.

## Response headers

Every page, the offline page and every API response carry one security policy, defined once in `src/worker/security-headers.ts`.
It is a strict Content-Security-Policy (scripts from this origin and Cloudflare Web Analytics only, requests to this origin, Web Analytics and the canonical install's waitlist endpoint, plus Cloudflare Turnstile's script and frame for the waitlist form), `X-Frame-Options: DENY` with `frame-ancestors 'none'`, `nosniff`, `Referrer-Policy: no-referrer` and HSTS.
The `/embed` widget is the only framable page; it allows the install itself (`'self'`, for the embed preview under **Developers**), `https://n8builds.dev` and `https://*.n8builds.dev` ([WIDGET.md](./WIDGET.md)).
`assets.run_worker_first` in `wrangler.jsonc` sends every request except the hashed `/assets/*` bundles through the Worker, so no page can be served straight from static assets without the policy.
`public/_headers` only covers those bundles, and `src/static-headers.test.ts` checks that it agrees with the Worker.

## Operational recommendations

- Use independent randomly generated values for `MASTER_KEY`, `SETUP_TOKEN`, and `API_TOKEN`.
- Keep `.dev.vars` out of version control and never copy production secrets into test fixtures or issue reports.
- Restrict `.dev.vars` permissions and treat local `dist` output as sensitive when it contains a copied development-secret file.
- Apply every D1 migration before deploying new application code.
- Restrict Cloudflare account and D1 access with least privilege and multifactor authentication.
- Rotate a heartbeat token immediately if its URL is logged, shared, or otherwise exposed.
- Revoke all administrator sessions after suspected account or session compromise.
- Review Worker logs and notification payloads before sharing them because they can contain operational metadata.
