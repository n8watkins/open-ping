# Uninstalling OpenPing

Everything OpenPing stores is in your own Cloudflare account, so removing it means deleting a few things there.
Deleting the database can't be undone: take a [backup](./BACKUP.md) first if you may want the data again, and keep the `MASTER_KEY` with it.

## 1. Tell the things that depend on it

- **Cron jobs that ping a heartbeat URL.** Remove the ping from each job, or it starts failing once the Worker is gone.
- **Your status page's visitors and any [embed or badge](./WIDGET.md).** Both stop loading.
- **Scripts, the [CLI](./CLI.md) and [MCP](./MCP.md) clients.** Remove `OPENPING_URL` and `OPENPING_TOKEN` from them.
  Their tokens are stored in the database and go with it.

## 2. Delete the Worker

From your clone of the repository:

```bash
npx wrangler delete
```

If you deploy with `deploy.local.json`, add `-c .wrangler.prod.jsonc`.
Without a clone, open **Workers & Pages** in the Cloudflare dashboard, choose the Worker, then **Settings**, and delete it at the bottom of the page.

This stops the checks and alerts, and deletes the Worker's secrets with it.
It does **not** delete the database.

## 3. Delete the database

```bash
npx wrangler d1 list                # find its name; open-ping unless you chose another
npx wrangler d1 delete open-ping
```

If you ever restored into a second database, delete that one too.

## 4. Remove what you set up around it

Only the ones you used:

- **Deploy to Cloudflare button:** the repository it created in your GitHub or GitLab account. Delete the Worker first: a push to that repository would otherwise deploy OpenPing again.
- **Custom domain:** check that its DNS record is gone, and delete its certificate under **SSL/TLS > Edge Certificates**. Cloudflare [keeps the certificate](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) when a custom domain is removed.
- **Email:** the sending domain in Cloudflare Email Service and its DNS records, or the API key and domain in Resend.
- **GitHub sign-in:** the OAuth app, under **GitHub > Settings > Developer settings > OAuth Apps**.
- **Alert channels:** the Slack, Teams or Discord webhooks and the Telegram bot you made for it.
- **Firewall rules** on your own sites that let OpenPing's checks through.
- **Your devices:** the installed app and its notification permission, and the passkey in your password manager.
- **Local files:** your clone, with `.dev.vars` and `deploy.local.json`, and any backups you no longer need. They hold secrets or monitoring data.
