# Backup & restore

OpenPing provides two complementary backup methods.

1. **API export/import** produces a portable JSON backup with credentials removed.
2. **Full D1 dump** captures the complete database for disaster recovery.

## 1. API export

OpenPing does not currently expose export or import controls in the web interface.
Use the authenticated API endpoints directly.

The simplest automation path is an [`API_TOKEN`](./CLI.md):

```bash
curl -L https://status.example.com/api/data/export \
  -H "Authorization: Bearer $OPENPING_TOKEN" \
  -o openping-backup.json
```

An authenticated browser session cookie also works for this read-only endpoint.

The export is a single JSON file named `openping-backup.json` with `version: 1`.
It contains monitors, maintenance windows, public-safe incident history, and non-secret settings.

### Exports remove credentials

The exporter applies these protections:

- HTTP authentication credentials are removed, although a basic-auth username is retained.
- Request header names are retained while their values are blanked.
- Request bodies are removed.
- Heartbeat shared secrets and ingestion tokens are removed.
- Secret-looking settings are excluded.
- Internal incident errors are excluded, and so are private notes, on incidents and on maintenance windows.
- Notification channels (Slack, Teams, Discord, Telegram, email and webhook) are not exported at all, so no webhook URL, signing secret or bot token leaves the install.
  Add them again after a restore; see [Alert channels](./ALERT_CHANNELS.md#backups).

An export contains no usable credentials, but it can still contain operationally sensitive metadata such as monitor URLs, names, schedules, usernames, incident history, and public messages.
Store it with access controls appropriate for that information.

You must re-enter monitor credentials and restore Worker secrets separately.

> **Category and status-page limitation:** Category records and status-page definitions are not exported.
> Portable exports clear each monitor's category assignment to avoid dangling references in another installation.
> Recreate categories and status pages, then reassign restored monitors.

## Restore / import

Import is validation-first, supports a dry run, and does not overwrite same-named monitors by default.

Send `POST /api/data/import` with Bearer authentication.
The following dry run uses `jq` to wrap the exported document in the import request envelope:

```bash
jq -n --slurpfile backup openping-backup.json \
  '{data: $backup[0], options: {dryRun: true, skipExisting: true}}' |
  curl https://status.example.com/api/data/import \
    -H "Authorization: Bearer $OPENPING_TOKEN" \
    -H "Content-Type: application/json" \
    --data-binary @-
```

The token needs the `backups:edit` permission, and for what the backup holds also `monitors:edit`, `maintenance:edit` and `incidents:edit`.
The `API_TOKEN` secret and a token with full access have them all.

Set `dryRun` to `false` only after reviewing the preview.
A cookie-authenticated request is also supported, but mutations made with a session cookie must include the session's CSRF token.

Import behaves as follows:

- The backup envelope and every monitor are validated before any writes occur.
- Invalid input returns `400 invalid_import` with specific errors.
- A token without one of the permissions above gets `403 insufficient_scope`, also for a dry run.
- All of it is written in one transaction: if the import fails, nothing was added, and you can run it again.
- One import takes at most 500 monitors, 500 maintenance windows, 5,000 incidents and 5 MB; see [Import a big backup in parts](#import-a-big-backup-in-parts).
- `dryRun: true` returns counts and same-name monitor collisions without writing data.
- `skipExisting` defaults to `true`, so a same-named monitor is left unchanged and reused when restoring relationships.
- Setting `skipExisting: false` creates another monitor with that name.
- Monitor credentials and settings are not imported.
- Incident monitor references are remapped to restored or reused monitors.
- Monitor-scoped maintenance references are remapped to restored or reused monitors.
- A monitor-scoped maintenance window is skipped when none of its target monitors survive the import.
- A maintenance window that the app itself would refuse, such as one that ends before it starts, is skipped too, and so is one this install already has (its private notes aside).
- The response reports how many monitors, maintenance windows and incidents were imported and skipped.
- An incident that was still open in the backup is imported as resolved at the time of the export. If the monitor is still down, its next check opens a new incident and alerts.
- A monitor limited to channels this install doesn't have alerts every enabled channel until you choose its channels again.

### Import a big backup in parts

Keep all monitors in every part, because incidents and maintenance windows refer to them.
With `skipExisting` (the default) they are created once and reused after that, and an incident or maintenance window that is already there is skipped, so parts may overlap.

The first command sends everything except the older incidents, and the second one sends the next 5,000; repeat it with `[10000:15000]` and so on until none are left:

```bash
jq '{data: (.incidents |= .[0:5000])}' openping-backup.json |
  curl https://status.example.com/api/data/import \
    -H "Authorization: Bearer $OPENPING_TOKEN" \
    -H "Content-Type: application/json" \
    --data-binary @-
```

```bash
jq '{data: (.incidents |= .[5000:10000])}' openping-backup.json |
  curl https://status.example.com/api/data/import \
    -H "Authorization: Bearer $OPENPING_TOKEN" \
    -H "Content-Type: application/json" \
    --data-binary @-
```

### Capture restored heartbeat tokens

Every newly imported heartbeat monitor receives a new ingestion token.
The import response returns these credentials once in `heartbeatMonitors`:

```json
{
  "heartbeatMonitors": [
    {
      "id": "mon_example",
      "name": "Nightly backup",
      "heartbeatToken": "one-time-token"
    }
  ]
}
```

Construct each new URL as `https://status.example.com/hb/<heartbeatToken>` and update the corresponding job immediately.
OpenPing stores only a hash after creation, so it cannot display the token again.
If you lose it, open the monitor detail screen and rotate the heartbeat URL.

Always perform a dry run first, then securely capture the real import response before closing the terminal or automation job.

## 2. Full database dump

Use Wrangler for a complete D1 snapshot:

```bash
npx wrangler d1 export DB --remote --no-data --output openping-schema.sql
npx wrangler d1 export DB --remote --no-schema --output openping-data.sql
```

Export the tables and the data as two files, as above, and keep them together.
A single-file export can't be loaded back: it fills some tables before creating the ones they refer to, and stops with `no such table`.


A full dump includes sessions, samples, summaries, encrypted values, and compatibility rows that may still be plaintext after an older upgrade.
Treat the SQL file as highly sensitive even when `MASTER_KEY` is configured.

The authoritative list of values protected by `MASTER_KEY` is maintained in [Security and secret storage](./SECURITY.md#d1-storage-inventory).
The `MASTER_KEY` that sealed the protected values is required to decrypt them after a restore, so back it up separately in a secret manager.
After a [key rotation](./SECURITY.md#rotating-master_key), an export taken before it can only be decrypted with the old key.
Keep the old key with those exports, and to restore one, set the old key as `MASTER_KEY_PREVIOUS` and run the re-encryption pass.
If the key for a backup is lost, see [If the old key is lost](./SECURITY.md#if-the-old-key-is-lost) for what becomes unreadable and how to start fresh.
Cloudflare Worker secrets such as `MASTER_KEY`, `SETUP_TOKEN`, OAuth credentials, `RESEND_API_KEY`, and `API_TOKEN` live outside D1 and are never included in either backup format.

Heartbeat ingestion tokens are stored as SHA-256 hashes.
A D1 dump preserves those hashes, so existing heartbeat URLs continue to work when the database is restored intact, but the raw token cannot be recovered from the dump.
Keep the active heartbeat URL in the calling job's secret store, or rotate it after recovery.

### Restore a full dump

To undo a recent mistake on a database that still exists, D1's own [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) is quicker and needs no dump: it takes the database back to any minute in the last 7 days (30 on Workers Paid).
It overwrites the database in place:

```bash
npx wrangler d1 time-travel restore DB --timestamp "2026-01-31T09:00:00Z"
```

To restore the two files, load them into a new, empty database.
Don't run migrations on it first: the dump already holds the tables and the list of applied migrations, and loading it over them fails with `UNIQUE constraint failed`.

1. Create the database, then load the tables and the data into it:

   ```bash
   npx wrangler d1 create open-ping-restored
   npx wrangler d1 execute open-ping-restored --remote --file openping-schema.sql
   npx wrangler d1 execute open-ping-restored --remote --file openping-data.sql
   ```

   If `create` offers to add the database to your configuration, decline.
2. Point OpenPing at it: set the `DB` binding's `database_name` to `open-ping-restored` in `wrangler.jsonc`.
   If you use `deploy.local.json`, set its `database_id` to the id `create` printed.
3. Make sure the Worker has the `MASTER_KEY` the dump was sealed with, then deploy as you do for an [upgrade](./UPGRADE.md), which also applies any migrations newer than the dump.
4. Check your monitors and channels in the app before you delete the old database.

`npm run test:restore` rehearses the export and restore against a throwaway local database.

## What to back up

| Item | Tool | Notes |
| --- | --- | --- |
| Portable configuration and public-safe history | `GET /api/data/export` | Credentials removed, but operational metadata remains sensitive |
| Complete database | `wrangler d1 export`, twice (tables, then data) | Sensitive snapshot containing encrypted and possibly legacy plaintext rows |
| `MASTER_KEY` and other Worker secrets | Your secret manager | Required separately because Worker secrets are outside D1; keep a rotated-out key as long as exports taken before the rotation |
| Active heartbeat URLs | The calling job's secret manager | Raw tokens cannot be recovered from their D1 hashes |

Take an API export before every upgrade and after significant configuration changes.
Take periodic full D1 dumps according to your recovery requirements.
See [Upgrading OpenPing](./UPGRADE.md) for the upgrade sequence.
