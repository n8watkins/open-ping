# Staying within Cloudflare's free tier

OpenPing is designed to run comfortably on Cloudflare's **free plan** for a
small install. This page explains where the usage comes from so you can reason
about your own setup.

## Where usage comes from

OpenPing's footprint has three parts:

1. **Scheduled Worker invocations.** One Cron Trigger fires every 12 minutes
   (`*/12 * * * *`). That's `60 / 12 = 5` runs per hour, or **120 scheduled runs
   per day**, regardless of how many monitors you have.
2. **Outbound checks.** Each scheduled run checks the monitors that are due. For
   **3 HTTP monitors** at the 12-minute cadence that's ~3 checks per run, i.e.
   roughly **360 outbound checks per day** (≈ `120 runs × 3`). More monitors, or
   shorter intervals, scale this up proportionally - but schedule-aware monitors
   are only checked during their operating hours, which reduces it.

   The newer check types behave the same way, just with a different transport:
   **DNS** and **domain-expiry** checks are ordinary outbound `fetch`
   subrequests (to Cloudflare's DNS-over-HTTPS resolver and to RDAP,
   respectively), and **TCP** checks open a `connect()` socket instead of a
   `fetch`. A domain-expiry monitor asks RDAP only every 6 hours (hourly
   near expiry) and judges the checks in between from the date it last read,
   with no fetch at all ([MONITOR_TYPES.md](./MONITOR_TYPES.md#how-often-rdap-is-asked)).
   An **SSL certificate** monitor works the same way: it opens one `connect()`
   socket (plus one DNS-over-HTTPS lookup when the connection fails without
   saying why) about once a day, hourly inside its warning window, and judges
   the checks in between from the certificate it last read, with no socket,
   no fetch and no extra D1 query
   ([MONITOR_TYPES.md](./MONITOR_TYPES.md#how-often-the-certificate-is-read)).
   Each still counts as roughly one check, and each run checks only as
   many monitors as fit its plan's per-run budget (about 37 on Free, up to 200 on
   Paid; see below), most overdue first, with the rest deferred to the next tick.
3. **D1 reads/writes.** Each run does light database work.
   It reads which monitors are due and their state, then writes state updates, the hourly summaries, a sample for each check with more to say than its numbers (a failure or a state change), the status timeline when a state changes, and any queued notifications.
   The rows written grow with the number of checks, but the round trips don't: every check's writes go out together in one batch.

There's also occasional traffic from you loading the dashboard and from visitors
viewing the public status page, plus notification deliveries (email/push/Slack/Teams/
Discord/Telegram/webhook) when incidents happen - all typically minor for a small install.

## How this maps to the free tier

Cloudflare's free plan has limits on, broadly:

- **Workers requests per day** (your scheduled runs + dashboard/status-page hits),
- **D1 rows read and rows written per day**,
- **D1 storage**.

**Those numbers are set by Cloudflare, live on Cloudflare's side, and change over
time** - so this doc deliberately does **not** hard-code them. Check the current
limits on Cloudflare's pricing pages:

- Workers pricing & limits: <https://developers.cloudflare.com/workers/platform/pricing/>
- Workers Free plan limits: <https://developers.cloudflare.com/workers/platform/limits/>
- D1 pricing & limits: <https://developers.cloudflare.com/d1/platform/pricing/>

### The per-run limits (the ones that decide how many monitors fit)

The daily limits are rarely the problem. The tighter limits are **per invocation**:
every cron run is one Worker invocation, and on the Free plan it may make only
(checked 2026-12-24):

| Limit | Workers Free | Workers Paid |
| --- | --- | --- |
| Outbound fetches (subrequests) per invocation | 50 | 10,000 |
| D1 queries per invocation (a `batch()` counts as one) | 1,000 | 10,000 |
| CPU time per Cron Trigger | 10 ms | 30 s |
| Requests per day | 100,000 | No limit |
| D1 rows read / written per day | 5 million / 100,000 | Billed |

Sources: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[D1 limits](https://developers.cloudflare.com/d1/platform/limits/),
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/).

A run that goes past the per-invocation limits fails with "Too many API requests by single Worker invocation", so OpenPing budgets each run (`src/worker/lib/budget.ts`).
It counts its D1 queries as it goes.
It counts every fetch a check makes: Cloudflare counts each redirect hop as its own subrequest, so an HTTP check that follows redirects holds room for up to six while it runs and is then charged what it really made.
A check that would confirm a failure holds the same again for its re-check, and gives it back if it passes.
An SSL certificate check that reads the server holds two (the socket and a possible DNS lookup) and is charged one in the common case; one judged from its cached read holds none.
It keeps room for the work every run ends with (rollups, cleanup, the run record) and for a few alert deliveries.
Any monitor that doesn't fit stays due for the next tick, most overdue first.
Nothing is dropped; it just waits 12 minutes.

### Confirm before alerting and the budget

A failed check on a monitor that was up is checked once more about 5 seconds later before it can open an incident ([MONITOR_TYPES.md](./MONITOR_TYPES.md#confirm-before-alerting)).
The re-check costs another probe's fetches (one, plus any redirects it follows) and no D1 queries.
A check that may need one holds room for it from the start, so a failure a run finds can always be confirmed in that run; a passing check gives the room back and is charged only its own fetches.
Holding that room means fewer checks run at the same moment, not fewer checks per run: a check that passes gives the room back.
Only the last few checks of a run that is nearly out of fetches start without the hold, one at a time, so the end of the budget isn't wasted.
If one of those fails with no fetch left for its re-check, the run does not record the failure at all: the monitor keeps its state, no incident opens, and it stays due, so the next run checks it first and confirms it then.
OpenPing chooses a 12-minute delay over an alert that wasn't confirmed; Settings > System counts these as deferred re-checks.
A domain monitor whose RDAP lookup was rate limited (HTTP 429), with no recent read to fall back on, is handled the same way: a re-check 5 seconds later would only be refused again, so the failure isn't recorded and the next run asks first; it counts as a deferred re-check too.
A monitor that is already down gets no re-check, so a long outage costs one fetch per run, and heartbeats are never re-checked.
With [second-region confirmation](./SECOND_REGION.md) on, a re-check from another region holds 2 more fetches (the hop to the Durable Object and the run's one location lookup); the Durable Object's own requests count against its own invocation, not the run.
A run with a re-check takes about 5 seconds longer (it waits before the second check); that is wall-clock time, not CPU time.

### How many monitors fit

Measured in `test/integration/scheduler-budget.test.ts` (60 HTTP monitors):

- **Free plan: about 37 checks per run** when checks pass, and about 17 per run while checks are failing, confirming and opening incidents.
  Polled monitors are checked every 12 minutes, so the Free plan comfortably runs **about 37 monitors that are on at the same time**.
- With more than that on at once, they take turns, and each is checked every second run (or third, and so on).
  The app, API, CLI and MCP server show the interval that results, with the reason `run_capacity`.
- Monitors outside their operating hours cost nothing, so a set of business-hours monitors that don't all overlap goes further, and a monitor that misses a tick is simply checked on the next one.
- **Workers Paid** (`"WORKERS_PLAN": "paid"` in `wrangler.jsonc`): up to 200 checks per run.

Each check keeps one D1 query back for the whole run, though it normally spends none: if the run's batch of writes fails, that query pays for retrying the check's writes on their own.
On Free it is the 50 fetches that limit a run: each check makes at least one, and a few are kept for alerts and for the redirects the last check might follow.
Until Cloudflare raised Free's D1 queries from 50 to 1,000 per invocation, they were the limit, at about 24 checks.
If a failed batch's retries use up the room kept for the weekly summary or the monthly report, the run skips it; it is still due, so a later run sends it.

### D1 round trips per run, before and after batching

Measured in `test/integration/scheduler-writes.test.ts`, which runs the scheduler with N due HTTP monitors and one alert channel and counts every D1 round trip (a query, or a whole batch).
Builds before this change wrote each check on its own, about 3 round trips per passing check and about 13 per check that opened or resolved an incident.

| Due monitors | Passing, before | Passing, now | Opening incidents, before | Opening incidents, now |
| --- | --- | --- | --- | --- |
| 1 | 6 | 3 | 17 | 9 |
| 3 | 12 | 3 | 45 | 9 |
| 10 | 33 | 3 | 143 | 9 |
| 30 | 93 | 3 | 408 | 9 |

A run of passing checks now costs the same three round trips as a run that checks nothing, however many monitors it checks.
A run that opens or resolves incidents adds one shared read batch, so its checks cost four round trips together.
What remains in the "opening incidents" column is alert delivery, and a run delivers at most 25.
Each channel is read once per run, and so is what each channel was sent in the last 10 minutes (the alert cap), then each alert to it costs three queries (holding it so no other run sends it too, marking it sent or failed, and the channel's result).
Three or more monitors going down (or recovering) together are one grouped alert per channel ([Many monitors at once](./ALERT_CHANNELS.md#many-monitors-at-once)), so from 3 due monitors up the column stays at 9.
A Web Push alert also reads its device (four queries), and the VAPID keys are read once per run.
Before an alert goes, the run checks that its worst case still fits; one that doesn't waits for the next run.
If an incident opens but the write that queues its alert doesn't land, a later run queues it, with the same event keys, so it is never sent twice.
The checks per Free run went from about 8 to about 24 while passing (37 now that D1 allows more queries), and from about 3 to about 17 while failing.

The CPU limit (10 ms per cron run on Free) counts only time spent computing, not
waiting on the network or D1, so it isn't usually the constraint for a few
checks; watch the Worker's logs in the Cloudflare dashboard if you push the
Free plan hard.

### What the public status page costs

A status page makes the same few D1 queries however many monitors are on it, and a built page is kept in memory for 20 seconds, so a burst of visitors during an outage is mostly served without reading D1 again.
Turning a page off, or changing which monitors it shows, takes effect at once.

### How long a run takes

A run's **Duration** (in Settings > System, and `durationMs` in `/api/diagnostics`) is wall-clock time, not CPU time.
Almost all of it is spent waiting on D1, so it is set by how many round trips the run makes and how far each one travels.
Cron Triggers run on whichever Cloudflare machine has spare capacity, which is often far from your database.
In production a D1 round trip from a cron run measured about 160 ms on most ticks and about 12 ms on a good one, while the same queries from a dashboard request take a few milliseconds.

So the scheduler sends its work in as few round trips as it can (`src/worker/scheduler.ts`):

1. one batch takes the lease, opens the run record and reads the monitors, their state, maintenance windows and settings;
2. only when a check may open or resolve an incident, or a heartbeat is overdue, one batch reads what that depends on: each such monitor's open incident, recent incidents (flap detection), recent alerts (the alert cooldown) and the alert channels;
3. one batch writes every monitor's results (state, sample, incident, rollup, status interval, queued alerts) and does the end-of-run work: claiming queued notifications, the rollups, retention and expired-login cleanup;
4. one batch records the finish and releases the lease.

A run starts no new checks after 6 minutes, so targets that all time out can't keep it from saving its results; the monitors it didn't reach stay due and go first in the next run.
Its lease lasts 11 minutes, and it sends no alerts after 10, so two runs never check or alert at the same time.

A monitor's state, sample and incident change land together or not at all, so its incident pointer always matches its incidents.
If the batch fails, it is retried in smaller parts (each monitor's writes on their own, then a failing monitor's state without the part that failed), so one bad write costs only its own monitor, and the retries stop when the run's budget is spent.
A run that checks nothing (every monitor paused or outside its hours) makes exactly 3 round trips and finishes in well under a second even at 160 ms each, and so does a run whose checks all pass.
Each alert delivered adds its own queries.
The **DB calls** column (`d1Queries`) shows each run's count, so duration divided by DB calls is roughly that run's latency to D1.
Builds before this change rolled history up with one query per monitor and day, about 160 round trips per run, which is why off-hours runs on those builds took 25 to 40 seconds while checking nothing.

### Rows read and written per run

D1 counts rows as well as queries: on Free, 5 million rows read and 100,000 rows written a day across the account, and on Paid every row past the monthly allowance is billed.
Every run ends by rolling the hour summaries up into day and month summaries and pruning what is past its retention (`src/worker/history/rollups.ts`).
Earlier builds recomputed every day and month bucket still open on every run, so the cost grew with the install's age: measured in `test/integration/history-compaction.test.ts`, a run on an install with 20 monitors and 63 days of history read about 160,000 rows and wrote 1,347, even when it checked nothing.
At the 12-minute cadence that is about 19 million rows read and 160,000 written a day, past both Free limits.
Now a run recomputes only the days and months that may have changed since the last run whose rollups all landed (the run record's `compacted` flag, migration 0022), writes only the buckets that really changed, and reaches every row through an index.
A run can finish while its rollups failed, so a streak of failed passes, however long, is made up by the next pass that lands.
The first run on this build has no such run to start from, so it recomputes everything once, which also repairs anything an older build left stale: on the same install that pass read about 66,000 rows and wrote 7.
The same run reads about 2,600 rows and writes 7.

A passing check that changes nothing writes 3 rows of its own: its state (with its next-check index entry) and its count in its hour summary, which also keeps its time, response time and status code for the 24-hour views (`src/worker/history/check-log.ts`).
Until 2026-10-31 it wrote about 7: a sample row (3 rows with its two indexes), the same state and hour summary, and the open status interval, and the sample's delete a day later cost one more.
A failing check, one that changes the state, a warm-up and a blip a re-check cleared still keep a full sample row, and the status timeline is written only when the state changes, so every chart, percentile and list of recent checks shows the same checks as before.
Measured in `test/integration/hosted-cadence.test.ts` with 20 monitors on the 12-minute cron, a run writes about 119 rows (it was 199): about 60 for the checks, 40 for the day and month rollups (each monitor's current day and month, rewritten on every run), and the rest for the first check of each hour, the lease and the run record.
The upkeep also clears each hour's logged checks once they are a day old, a row for each monitor and hour, where every sample used to be deleted on its own.
That is about 15,000 rows written a day for 20 monitors (it was about 26,000), well inside Free's 100,000.
The all-monitors views (the history, the Overview, the Monitors list and the uptime figures) read only the rows in their range: on an install with 20 monitors and two months of history, from about 700 rows (24 hours) to 14,000 (30 days, whose percentiles read every hour), where each used to read the whole summaries table, about 30,000.

### Telling OpenPing your plan

Set `WORKERS_PLAN` in `wrangler.jsonc` (`"free"`, the default, or `"paid"`) and
redeploy. Leaving it on `"free"` on a Paid account is safe; it just checks fewer
monitors per run than it could.

## The in-app Usage estimates

OpenPing shows a **Usage** view with its own estimates of requests and D1
activity. Treat these as **OpenPing's own approximations to help you plan** -
they are **not** authoritative billing figures. Always rely on the **Cloudflare
dashboard** for actual usage and on Cloudflare's pricing pages for the
authoritative limits.

## Keeping usage low

- Polled monitors run every 12 minutes, so each one that is on costs one check
  per run.
- Lean on **schedule-aware monitoring**: outside operating hours a monitor is
  `Scheduled off` and isn't checked.
- Pause monitors you don't currently need.
- Keep the monitor count modest on the Free plan (about 37 on at once); each added monitor adds up to 120 checks a day.
