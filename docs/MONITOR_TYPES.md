# Monitor types

OpenPing supports several kinds of monitor. Most are **polled** - the scheduled
Worker runs them on a cadence and records `up` / `degraded` / `down`. One
(**Heartbeat**) is **push-based** - your job pings OpenPing, and OpenPing alerts
you when the ping *stops* arriving.

Every polled check runs **inside the Cloudflare Workers runtime**, from the edge
location near the cron isolate. That keeps the whole thing free and
zero-infrastructure, but it also sets some hard boundaries on what a check *can*
observe - see [Not supported (and why)](#not-supported-and-why) at the bottom for
the honest list.

| Type | What it watches | How it runs |
| --- | --- | --- |
| [HTTP / API](#http--api) | An HTTP(S) endpoint's status, body, latency | Polled (`fetch`) |
| [Heartbeat / cron](#heartbeat--cron) | A job that should check in on a schedule | Push (you ping us) |
| [DNS record](#dns-record) | A DNS record resolves (and optionally matches) | Polled (DNS-over-HTTPS) |
| [TCP port](#tcp-port) | A `host:port` accepts a connection | Polled (`connect()`) |
| [Domain expiry](#domain-expiry) | A domain's registration isn't lapsing | Polled (RDAP) |
| [SSL certificate](#ssl-certificate) | A site's certificate isn't about to expire | Polled (TLS 1.2 handshake over `connect()`) |

Every monitor also shares the common settings - a **name**, an optional
**operating schedule** (schedule-aware monitoring), **notification** channels,
**public status-page** visibility, and an **enabled** toggle. Polled monitors
also have **Confirm failures** (below). This page focuses on the per-type
`config` that makes each kind distinct.

## First check right away

A new monitor is checked as soon as you create it, from the web editor, the API (`POST /api/monitors`), MCP `create_monitor` or `op monitors create`.
The dashboard shows a real state within seconds instead of after the next cron run, up to 12 minutes later.
It makes the same decision the scheduler would: inside a maintenance window it shows Maintenance, outside its schedule it shows Scheduled off, and a polled monitor is checked once and the result stored (an SSL certificate monitor that can't be read shows Can't check).
That first check is a warm-up cycle, like the first check of any monitor: if it fails, the monitor shows Warming up, no incident opens and nothing alerts, and the next scheduled check is a normal one.
A heartbeat monitor waits for its first ping.
The create request waits up to 5 seconds for the check and returns it as `firstCheck` (`checked`, `scheduled_off`, `maintenance`, `skipped` or `running`); a slower check finishes in the background and the monitor page refreshes until its state arrives.
Imported backups are not checked on import; the next cron run checks them.

## Confirm before alerting

One failed request shouldn't page anyone.
When a polled check fails on a monitor that was up, OpenPing checks it once more about 5 seconds later, bypassing Cloudflare's cache (`cache: "no-store"`).
Only if that second check fails too does the monitor go down, open an incident and send alerts; the incident then shows "Confirmed by a second check before alerting".
For HTTP, DNS and TCP monitors the second check runs from another Cloudflare region when the install has it on, and the incident says where ("Confirmed from Atlanta"); see [Second-region confirmation](./SECOND_REGION.md).
If the second check passes, the monitor stays up and the sample is recorded as a blip (`retry_recovered`, and `"confirmation": "cleared"` in the sample's meta), with no incident and no alert.

The setting is **Confirm failures** in the monitor editor (`confirmFailures` in the API and MCP, `--confirm` in the CLI):

- **Retry once** (`retry`, the default): the behaviour above.
- **Off** (`off`): the first failed check opens the incident and alerts, one fetch per check.

Details:

- **Recovery isn't delayed.**
  A monitor that is already down gets no second check: one failure is enough to keep the incident open, and the first passing check resolves it.
- **Heartbeats aren't confirmed.**
  A missed heartbeat is the absence of a ping, so there is nothing to re-check; the grace period is the heartbeat's confirmation.
- **SSRF-blocked targets** (`blocked_url`, `blocked_host`) aren't re-checked: the answer can't change.
- **SSL certificate monitors** re-check only a failed read with no recent read to fall back on, and never an expired or not-yet-valid date, which the server itself sent.
  "Can't check" is not a failure, so it is never re-checked.
- **Domain monitors** re-check only a failed lookup with no recent read to fall back on, and not a rate-limited one (HTTP 429), which waits for the next run instead; an expired date isn't re-checked.
  See [Domain expiry](#when-a-lookup-fails).
- **It fits the free plan.**
  The re-check costs one more outbound fetch and no database queries.
  If a run has no fetch left for it, the failure is not recorded at all and the monitor stays due, so the next run (12 minutes later) checks and confirms it first; an unconfirmed failure never alerts.
  See [FREE_TIER.md](./FREE_TIER.md).
- **Where it's counted.**
  Settings > System shows each scheduler run's re-checks ("Re-checks", with how many cleared and, in the tooltip, how many waited for budget); `/api/diagnostics` returns `confirmations`, `confirmationsCleared` and `confirmationsDeferred` per run.
- **Same location.**
  Both checks run from the same Cloudflare location, so a problem only on the path from that location still alerts.
  A check from a second location is possible on Workers (a Durable Object created with a `locationHint` makes its fetch from where it lives) and fits the Free plan, but it needs a Durable Object binding and migration in every install and can't be tested locally, so it is left for Hosted stage 2 ([HOSTED_PLAN.md](https://github.com/n8watkins/open-ping/blob/24f85f7f7c75459733d438e663633c2b51e92c1b/docs/HOSTED_PLAN.md)).

---

## HTTP / API

The classic uptime check: OpenPing sends an HTTP request and decides health from
the response status, its body, and how long it took.

**What it does.** Issues a request with your chosen method/headers/body/auth,
follows redirects (optionally), and evaluates the response against an expected
status range, optional keyword / JSON assertions, and optional latency
thresholds.

**Config fields.**

- `url` - the http(s) URL to check (required).
- `method` - HTTP method (default `GET`).
- `headers` - array of request headers.
- `body` - optional request body (replayed on every check).
- `auth` - `none`, or basic/bearer/header credentials (stored encrypted).
- `followRedirects` - follow 3xx (default `true`).
- `expectedStatus` - `{ min, max }` status range considered healthy
  (default `200`–`399`).
- `timeoutMs` - request timeout (default `30000`, max `120000`; monitors made before the default changed keep their `60000`).
- `warmupTimeoutMs` - a longer timeout applied on the first check after a
  schedule warm-up, for hosts that cold-start (default `120000`).
- `degradedResponseMs` / `failResponseMs` - optional latency thresholds
  (`degradedResponseMs` must be `<=` `failResponseMs`).
- **Assertions** (separate from `config`) - keyword `contains` / `not_contains`
  and `json_path_equals` / `json_path_contains` checks on the response body.

**How up / degraded / down is decided.**

- **Down** - the request errored/timed out, the status fell outside
  `expectedStatus`, an assertion failed, or latency crossed `failResponseMs`.
  OpenPing also raises a distinct **Suspended** status when a host signals
  free-tier suspension (e.g. Render).
- **Degraded** - the request succeeded but latency crossed `degradedResponseMs`
  (and not `failResponseMs`).
- **Up** - status in range, all assertions pass, latency under any thresholds.

---

## Heartbeat / cron

Heartbeat monitors cover jobs that report their own completion, such as backups, cron jobs, queue workers, and batch pipelines.
OpenPing gives the job an ingestion URL and alerts when an expected ping is late.

**What it does.** OpenPing records each accepted ping and compares the current time with the last ping plus the configured interval and grace window.

**Config fields.**

- `intervalSeconds` - how often you expect a ping, with a default of `3600` seconds and a minimum of 60 seconds.
- `graceSeconds` - slack before a missing ping counts as late (default `300`).
- `acceptedMethods` - HTTP methods accepted by the endpoint.
- `secret` - optional shared secret that must accompany the ping.

### Copy and protect the ingestion URL

The full ingestion URL is shown once when a heartbeat monitor is created.
OpenPing stores only a SHA-256 hash of its token, so the URL cannot be recovered from the database or displayed again later.
Store it in the calling job's secret manager before leaving the monitor detail screen.

If the URL is lost or exposed, select **Generate new URL** or **Rotate** on the monitor detail screen.
Rotation shows the replacement once and immediately invalidates the previous URL.

An imported heartbeat monitor also receives a new token.
The data import API returns it once in the response's `heartbeatMonitors` array.

### Send a heartbeat

`POST` and `HEAD` are accepted when `acceptedMethods` is omitted or empty.
`GET` is intentionally rejected by default because link previews, browser prefetching, and address-bar visits could otherwise record false successes.
Add `GET` to `acceptedMethods` only when a client cannot send `POST` or `HEAD`.

Send a basic successful heartbeat with:

```bash
curl -X POST "https://status.example.com/hb/<token>"
```

Use `HEAD` when the caller does not need a response body:

```bash
curl --head "https://status.example.com/hb/<token>"
```

An accepted heartbeat returns HTTP `200` with an `ok` JSON response for ordinary requests.
Requests using a method outside the allowlist return `405`.

### Authenticate with an optional shared secret

The ingestion token in the URL is already a bearer capability.
The optional `secret` adds a second credential and can be supplied in one of three ways:

```bash
# Recommended header
curl -X POST "https://status.example.com/hb/<token>" \
  -H "X-Heartbeat-Secret: $HEARTBEAT_SECRET"

# Bearer header
curl -X POST "https://status.example.com/hb/<token>" \
  -H "Authorization: Bearer $HEARTBEAT_SECRET"

# Query parameter, which may be exposed in logs and history
curl -X POST "https://status.example.com/hb/<token>?secret=$HEARTBEAT_SECRET"
```

Prefer a header because query strings are commonly retained in access logs, shell history, and monitoring systems.
A missing or incorrect configured secret returns `401`.

### Report job metadata and failures

A JSON `POST` can include execution metadata:

```bash
curl -X POST "https://status.example.com/hb/<token>" \
  -H "Content-Type: application/json" \
  -d '{
    "durationMs": 1842,
    "exitStatus": 0,
    "message": "Backup completed",
    "runId": "backup-2026-07-15",
    "metrics": {
      "files": 4821,
      "bytesMb": 913.4
    }
  }'
```

- `durationMs` records the job duration.
- `exitStatus` marks the beat up when omitted or `0`, and down when nonzero.
- `message` stores a short diagnostic message with the sample.
- `runId` associates the sample with an external execution identifier.
- `metrics` accepts finite numeric values for up to 50 named metrics.

The same scalar fields can be supplied as query parameters for simple clients.
Supported aliases include `duration`, `durationMs`, or `ms`; `status`, `exitStatus`, or `exit`; `message` or `msg`; and `runId`, `run_id`, or `rid`.
JSON body values take precedence over query values.

**How up / degraded / down is decided.**

- **Up** - a ping arrived within `intervalSeconds + graceSeconds`.
- **Down (missed)** - no ping arrived by the deadline, and OpenPing keeps it marked missed each cycle until a ping resumes.

After a maintenance window, a pause or being turned off, the job gets a full interval plus grace to ping before it can count as missed.
A ping within 5 seconds of the last one is ignored, unless it changes the result (a failure right after a success, or the reverse).

> Heartbeats are not affected by the Workers outbound connection limits below because OpenPing does not dial the monitored job.

---

## DNS record

Confirms that a name resolves, and (optionally) that it resolves to the value
you expect - handy for catching a blown DNS change, a dropped `MX`, or a `TXT`
verification record that vanished.

**What it does.** Resolves the record over **Cloudflare's public
DNS-over-HTTPS** JSON API and, if you set an assertion, checks the resolved
values against it.

**Config fields.**

- `hostname` - the name to resolve, e.g. `example.com` or `_dmarc.example.com`
  (underscore labels are allowed for records like `_dmarc` / `_acme-challenge`).
- `recordType` - one of `A`, `AAAA`, `CNAME`, `MX`, `TXT`.
- `expected` (optional) - `{ mode, value }` where `mode` is `equals` or
  `contains`. The assertion passes if **any** resolved record matches.
- `timeoutMs` - query timeout (default `10000`, max `30000`).

Values are normalized before comparison: `TXT` payloads are unquoted, and
`CNAME`/`MX` targets have their trailing root dot stripped, so you can write
`equals` assertions naturally (`mail.example.com`, not `mail.example.com.`).

**How up / degraded / down is decided.**

- **Down** - the query timed out or errored, the name didn't resolve
  (NXDOMAIN / SERVFAIL), there were no records of the requested type, or your
  `expected` assertion didn't match any resolved value.
- **Up** - records of the requested type were returned and (if set) the
  assertion matched.
- DNS checks don't produce a `degraded` state.

> **Trusted resolver.** The resolver host is a **fixed constant**
> (`cloudflare-dns.com`), never your input, so this can't be turned into an SSRF
> vector - you're choosing the *name to look up*, not the server to query. Note
> that results reflect what Cloudflare's public resolver sees, which may differ
> from a split-horizon / internal DNS view.

---

## TCP port

The lowest-level reachability check: can something accept a TCP connection on a
given port? Good for databases, SMTP-submission ports, game servers, or any
service where "the socket opens" is a meaningful signal.

**What it does.** Opens a raw socket to `host:port` via the Workers
`cloudflare:sockets` `connect()` API and reports whether the connection is
**accepted** within the timeout. It does not send or read any bytes - success is
purely "the port accepted the connection."

**Config fields.**

- `host` - hostname or IP to connect to.
- `port` - TCP port, `1`–`65535` (but **not 25** - see below).
- `timeoutMs` - connection timeout (default `10000`, max `30000`).

**How up / degraded / down is decided.**

- **Up** - the connection opened within `timeoutMs`.
- **Down** - the connection was refused, or the timeout elapsed with no accepted
  connection (e.g. a filtered port silently dropping the SYN).
- TCP checks don't produce a `degraded` state.

> **Port 25 is blocked.** Outbound port 25 (SMTP) is blocked by the Cloudflare
> Workers runtime, so a check against it can never succeed. OpenPing rejects
> port 25 at validation time rather than let it fail forever. (For mail, monitor
> the submission ports - 465 / 587 - instead.)
>
> **Private / internal hosts are rejected.** Before dialing, OpenPing runs an
> SSRF guard that refuses loopback (`localhost`, `127.0.0.0/8`, `::1`),
> `.local` / `.localhost` names, cloud-metadata endpoints
> (`169.254.169.254`, `metadata.google.internal`), and private/reserved IP
> ranges (RFC1918, link-local, etc.), however the address is written. The runtime
> independently blocks the same internal destinations as defense-in-depth. TCP
> monitors are for **public** services.

---

## Domain expiry

Warns you *before* a domain silently lapses - the kind of outage that takes a
whole site down and is painful to recover from.

**What it does.** Looks up the domain's registration record over **RDAP** (the modern, structured successor to WHOIS) via `rdap.org`, which redirects to the authoritative registry's RDAP server, then reads the `expiration` event date.
The date it read is cached on the monitor, so most checks are judged from that read without asking RDAP again (below).

**Config fields.**

- `domain` - a registrable domain such as `example.com` (must have at least one
  dot; underscores aren't allowed here, unlike DNS `hostname`).
- `warnDays` - how many days before expiry to flag the domain as **degraded**
  (default `30`, range `1`–`365`).
- `timeoutMs` - RDAP query timeout (default `15000`, max `30000`).

**How up / degraded / down is decided** - based on the expiration date:

- **Down** - the domain has already expired (`daysUntil <= 0`), or there is no usable expiry date at all: the lookup failed or returned no parseable expiration event, and there is no read from the last 7 days to fall back on.
- **Degraded** - expiry is within `warnDays` (your early warning).
  On a public status page that shows on the domain's own row only, not in the page banner ([STATUS_PAGES.md](./STATUS_PAGES.md#expiry-warnings)).
- **Up** - expiry is further out than `warnDays`.

Each result carries the `expiresAt` timestamp and `daysUntil` count for display, plus `checkedAt` (when the date was read from RDAP) and `source` (`rdap` when it was read on this check, `cache` when an earlier read was used).

### How often RDAP is asked

An expiration date rarely changes, so asking RDAP every 12 minutes would only spend subrequests and invite rate limits.
Each domain monitor keeps its last successful read (`monitor_state.domain_cache`), and each check judges the date from it, making no request, while it is fresh:

- **Every 6 hours** normally: a read older than that is refreshed on the next check.
- **Every hour** while the domain is within `warnDays` of expiry, so a renewal clears the warning within the hour.
- **At once** when the cached date passes, since the registry may have renewed it at the last minute.
- **At once** when the monitor's `domain` changes, and on the monitor's first check right after it is created.
- **Test** in the monitor page always asks RDAP.

Days left are recomputed from the cached date on every check, so `daysUntil` and the up / degraded / down state stay current between lookups.
A check judged from the cache costs no outbound fetch: the scheduler reserves none for it, and it adds no database queries, because the cache rides on the state row every check already reads and writes.
Such a check records no response time, so the latency chart only shows real lookups.

### When a lookup fails

A failed lookup says nothing about the domain itself, so it does not take the monitor down while a recent read exists:

- If a refresh fails (HTTP 429 or another non-2xx answer, a timeout, a network error, or no parseable expiration event) and the monitor has a read from the last **7 days**, the check is judged from that read: no state change, no incident, no alert.
  The sample's meta carries `lookupError` (`code`, `message`, `at`), and the monitor page shows "Last lookup failed (...), using the expiry read 3h ago".
- After a failed refresh, RDAP is not asked again for an hour, or for as long as a `Retry-After` header asks (up to a day); checks in between use the cached read.
- Only with no usable read (never read, a different domain, or older than 7 days) does a failed lookup count as a failed check, with [Confirm before alerting](#confirm-before-alerting) as for any monitor.
  A 429 is not re-checked 5 seconds later, since it would only be refused again: the confirmation waits for the next run instead, so a rate limit alone never alerts.
- An expired date is down whatever the source, and isn't re-checked: RDAP already said so.

**Rate limits.** `rdap.org` and the registries behind it rate limit bursts: about 16 lookups at once from Cloudflare's network drew HTTP 429s from both `rdap.org` (Cloudflare error 1015) and Google's registry, while lookups a few seconds apart all succeeded.
Besides caching, each scheduler run spaces its RDAP lookups 2 seconds apart.

> **Trusted RDAP endpoint.** Like the DNS resolver, `rdap.org` is a **fixed
> constant** (never your input) - you supply the *domain to look up*, not the
> server. Redirects to the authoritative registry are followed within the
> runtime's hop cap. Coverage depends on the registry: most gTLDs (`.com`,
> `.net`, `.org`, Google's `.dev` and `.app`, and many others) publish RDAP with
> an expiration event; some ccTLDs expose limited or no RDAP data, in which case
> the check reports `rdap_no_expiry`.

---

## SSL certificate

Warns you before a site's SSL/TLS certificate expires, while there is still time to renew it.
An HTTP monitor already goes down once a certificate has expired (`tls_error`); this one warns weeks before that.

**What it does.** Opens a plain TCP socket to `host:port` with `connect()` and sends a TLS 1.2 ClientHello that names the host (SNI) and offers no TLS 1.3.
In TLS 1.2 the server answers with its certificate in the clear, so OpenPing reads the leaf certificate's issuer, subject, validity and subjectAltNames from it and closes the socket without finishing the handshake.
No key exchange, no cryptography and no third-party service are involved; it connects only to your server, like any HTTPS client.
The design and its measurement on Cloudflare's network are in [SSL_EXPIRY_SPIKE.md](./SSL_EXPIRY_SPIKE.md).

**Config fields.**

- `host` - the host name whose certificate to read, such as `example.com` (no scheme or path; the editor takes a pasted URL apart for you).
- `port` - the TLS port (default `443`; not 25, which the runtime blocks).
- `warnDays` - up to 5 warning thresholds in days before expiry (default `[30, 14, 7]`, each `1`-`365`), stored largest first.
- `timeoutMs` - how long to wait for the certificate (default `10000`, max `30000`).

**How up / degraded / down is decided.**

- **Down** - the certificate has expired, or isn't valid yet; or the server couldn't be read at all (refused, timed out, not TLS) and there is no read from the last 7 days to fall back on.
- **Degraded** - the certificate expires within the largest of `warnDays` (whole days left).
- **Up** - it expires further out than that.
- **Can't check** - the certificate can't be read from a Worker (below).

The monitor page shows the last read: days left, the expiry date, the issuer (for example "Let's Encrypt (R11)"), who it was issued to, the validity dates, the names it covers and its serial number.
When the certificate doesn't list the monitored host, the page says so: browsers would refuse it for that name.
Each sample carries `expiresAt`, `daysUntil`, `issuer`, `coversHost`, `checkedAt` and `source` (`tls` when read this cycle, `cache` when an earlier read was used).

### Alerts

- **Each threshold alerts once.** When the days left reach a threshold (30, then 14, then 7 by default), OpenPing sends one `cert_expiring` alert, "Shop: certificate expires in 14 days", to every channel by default.
  A new monitor whose certificate is already inside the window gets one alert for the smallest threshold it is under.
  A renewed certificate starts over.
  No incident opens: the site is still up.
- **Expiry is an outage.** An expired certificate is down, opens an incident and sends the down alert, exactly like an expired domain; the renewal resolves it with the recovered alert.

### Can't check (never Down)

Two kinds of host can't be read from a Cloudflare Worker, and the monitor says so instead of guessing:

- **Behind Cloudflare's proxy.** Workers can't open TCP sockets to Cloudflare's own IP ranges, so a proxied host (every Render app, for example, and about a fifth of the hosts measured) can't be reached.
  Cloudflare issues and renews those edge certificates itself.
  OpenPing knows by the runtime's "cannot connect to the specified address" error, and, for any other connection failure, by checking whether the host resolves into Cloudflare's published IPv4 ranges.
- **TLS 1.3 only.** In TLS 1.3 the certificate is encrypted, so a server that refuses TLS 1.2 (protocol_version alert) can't be read.
  A server that turns the hello down with another fatal alert OpenPing can't blame on the server (internal_error, decode_error, and so on) is treated the same way.

Two fatal alerts are a failed read instead, which alerts once confirmed (or falls back to a recent read): handshake_failure and unrecognized_name.
To a broad TLS 1.2 hello that names the host, they mean the server is misconfigured for that name (no certificate for it, or no usable cipher); the spike's 160 hosts never answered that way.
Warning-level alerts (an unrecognized_name warning, say) don't end the handshake: OpenPing reads on.

Such a monitor shows **Can't check** with the reason in plain words on its page.
It is neutral: never down, no incident, no alert, and no uptime or downtime counted.
If the monitor had an open incident (an expired certificate, then the site moved behind Cloudflare), the incident is closed without a "recovered" alert.
On the public status page it shows as unknown.
Inside the warning window, the public status page shows the monitor as degraded on its own row but keeps the page banner as it would be without it, since the site still works ([STATUS_PAGES.md](./STATUS_PAGES.md#expiry-warnings)); domain monitors behave the same way.

### How often the certificate is read

A certificate changes rarely, so each monitor keeps its last read (`monitor_state.cert_cache`) and judges most checks from it, with no connection:

- **Once a day** normally, and once a day for a host that can't be checked (it may have moved).
- **Every hour** inside the warning window and once expired, so a renewal clears the warning within the hour.
- **At once** when the cached expiry passes, and when the host or port changes.
- **Test now** on the monitor page always reads the server.

Days left are recomputed on every check.
A read costs one socket (plus one DNS-over-HTTPS lookup when the connection fails without the runtime saying why); a check judged from the cache costs no fetch and no database query, because the cache rides on the state row every check already reads and writes ([FREE_TIER.md](./FREE_TIER.md)).

### When a read fails

As for domain monitors, a failed read says little about the certificate:
with a read from the last **7 days**, the check is judged from it, the sample's meta carries `lookupError`, the page says "The last read failed", and the server isn't read again for an hour.
With no usable read, a failed read is a failed check, confirmed by a second read 5 seconds later like any monitor.
The re-check runs where the check did, not from a [second region](./SECOND_REGION.md).

**Limits.**

- It reads what one Cloudflare location is served; behind a load balancer or CDN, other locations may be served other certificates (HTTP checks share this).
- It checks the expiry date and the host name, not the chain of trust or revocation.
- `wrangler dev` connects from your own machine, so locally a Cloudflare-proxied host is read (its edge certificate) instead of showing Can't check.

> **Private / internal hosts are rejected**, with the same SSRF guard as TCP monitors.

---

## Not supported (and why)

OpenPing runs its checks inside the Cloudflare Workers runtime. That's what makes
it free and infrastructure-free - but the runtime genuinely can't do a few things
other monitoring tools offer. We'd rather be upfront than pretend:

- **SSL certificates of Cloudflare-proxied and TLS 1.3-only hosts.** The
  Workers `fetch()` and TLS `connect()` APIs don't expose the peer certificate,
  so the [SSL certificate](#ssl-certificate) monitor reads it with its own
  TLS 1.2 handshake. Workers can't connect to Cloudflare's own IPs, and TLS 1.3
  encrypts the certificate, so those hosts show "Can't check"
  ([SSL_EXPIRY_SPIKE.md](./SSL_EXPIRY_SPIKE.md)).

- **ICMP ping.** Classic `ping` uses ICMP echo, which needs a **raw socket**.
  Workers can't send ICMP or open raw sockets, so there's no true ICMP ping. Use
  a [TCP port](#tcp-port) check for reachability, or an [HTTP](#http--api) check
  for an actual service, instead.

- **UDP monitoring.** The runtime provides no **raw UDP egress**, so UDP-based
  services (e.g. plain DNS over UDP, QUIC probes, game protocols over UDP) can't
  be checked directly. DNS is covered via [DNS-over-HTTPS](#dns-record) instead;
  other UDP services aren't monitorable here.

- **User-selectable multi-region probes.** Checks originate from Cloudflare's
  edge **near the cron isolate that runs them** - not from arbitrary regions you
  pick. There's no "check from Frankfurt and Sydney" control. The one
  exception is the confirmation re-check, which runs from another region
  ([Second-region confirmation](./SECOND_REGION.md)); every first check still
  runs where the cron does.

> The short version: OpenPing is honest about being an edge-Worker monitor. What
> it does - HTTP, heartbeat, DNS-over-HTTPS, TCP `connect()`, RDAP domain
> expiry and SSL certificate expiry - it does well and for free. What needs raw sockets, the peer TLS cert,
> or region control lives outside the runtime, and we don't paper over that.
