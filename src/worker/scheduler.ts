import type { Env } from "./types";
import {
  listMonitorsStatement,
  monitorsFromRows,
  type MonitorRecord,
  type MonitorRow,
} from "./db/monitors";
import { isActiveAt, nextCheckAt } from "./lib/schedule";
import {
  alignNextCheck,
  effectiveIntervals,
  CRON_CADENCE,
  dueSlackMs,
  isUpkeepRun,
  nextDueAt,
  PLATFORM_RUN_RECORD_DAYS,
  runBaseTime,
  upkeepSlot,
  type Cadence,
} from "./lib/cadence";
import { probeFetchLimit, runMonitorCheck } from "./checks/runner";
import { parseDomainCache } from "./checks/domain";
import { parseCertCache } from "./checks/cert";
import {
  regionalRechecker,
  REMOTE_RECHECK_OVERHEAD,
  supportsRemoteRecheck,
  type RegionalOptions,
} from "./checks/region";
import { pacer } from "./lib/pace";
import {
  checkNeedsIncident,
  planAlertRepair,
  planCheckResult,
  planHeartbeatMissed,
  planMaintenanceState,
  planScheduledOff,
  planWarmHeartbeat,
  HEARTBEAT_DOWN_SLICE_SECONDS,
  scheduledOffUntil,
  readWriteContext,
  STATE_COLUMNS,
  type StateRow as CheckStateRow,
} from "./checks/state";
import type { CheckOutcome } from "./checks/types";
import { rowToIncident, unnotifiedIncidentsStatement, type IncidentRow } from "./db/incidents";
import { activeWindowsFromRows, listMaintenanceStatement, type MaintenanceRow } from "./db/maintenance";
import { compactionStatements, resolveRetention, type RetentionConfig } from "./history/rollups";
import { CLAIM_LIMIT, outboxTake, processOutbox } from "./notifications/dispatcher";
import { sendWeeklySummary, WEEKLY_GATE_SETTINGS } from "./notifications/weekly";
import { MONTHLY_GATE_SETTINGS, sendMonthlyReport } from "./notifications/monthly";
import {
  acquireLeaseStatement,
  lastCompactedRunStatement,
  lastRecordedRunStatement,
  runStartedAt,
  leaseHolderStatement,
  recordFailedRunStatement,
  recordRunStartStatement,
  recordRunFinishStatement,
  releaseLease,
  releaseLeaseStatement,
  type RunStats,
} from "./lib/lease";
import { expiredAuthCleanupStatements } from "./lib/sessions";
import { expiredWaitlistCleanupStatements } from "./db/waitlist";
import {
  countingD1,
  MONTHLY_REPORT_D1,
  NOTIFICATION_D1_COST,
  WEEKLY_SUMMARY_D1,
  planBudget,
  RunBudget,
  type PlanBudget,
  type UsageCounter,
} from "./lib/budget";
import { DOWNTIME_STATES } from "../shared/states";
import { runWritePlan, type GroupOutcome, type WriteGroup } from "./lib/batch";
import {
  claimDueStatement,
  outboxEntriesFromRows,
  supersedeStaleStatement,
  type OutboxRow,
} from "./db/outbox";
import { parseJSONSetting, settingsFromRows, settingsStatement, type SettingRow } from "./db/settings";
import { newId } from "./lib/ids";
import { checkerUserAgent } from "./lib/user-agent";

const LEASE_NAME = "scheduler";
// Longer than a run may take (the two limits below), so a slow run is never
// joined by a second one, and shorter than the 12-minute cadence, so a run that
// died never costs the next one.
const LEASE_TTL_MS = 11 * 60 * 1000;
// The platform calls every minute, so a run that died must free it sooner.
const PLATFORM_LEASE_TTL_MS = 5 * 60 * 1000;
// Cloudflare lets an invocation wait on six connections at a time; more would
// queue there and eat into each check's own timeout.
const CONCURRENCY = 6;
/**
 * No check starts later than this into a run. What the checks found is written
 * once they end, and Cloudflare stops a cron run at 15 minutes, so many
 * monitors timing out at once must never use up the whole run: the ones left
 * are first in line next time.
 */
const CHECKS_START_BY_MS = 6 * 60 * 1000;
/** No alert is sent later than this into a run; the rest wait for the next. */
const DELIVER_BY_MS = 10 * 60 * 1000;
// How many polled checks (http/dns/tcp/domain/cert) one tick runs is set by the
// plan's per-invocation budget (lib/budget.ts): on the Free plan a run may make
// only 50 outbound fetches, so it checks about 37
// monitors and defers the rest (oldest next_check_at first) to the next tick.
// The plan's maxChecks also bounds a Paid run, so a backlog can't overrun the
// 12-min cadence.
// A monitor whose next check lands within a short window after the run is run
// now rather than slipping to the following tick (which would otherwise
// double its effective interval whenever a run takes a moment to reach it):
// half the gap between runs (6 minutes on the 12-minute cron), lib/cadence.ts.
// Space a run's RDAP lookups (domain monitors) this far apart: rdap.org and the
// registries rate limit bursts (lib/pace.ts). Most domain cycles are judged from
// the cached read and make no lookup, so this rarely costs a run any time.
const RDAP_SPACING_MS = 2_000;

/** The preloaded row: what the scheduler needs, plus what a check reads (STATE_COLUMNS). */
interface SchedulerStateRow extends CheckStateRow {
  monitor_id: string;
  next_check_at: number | null;
  last_checked_at: number | null;
}

/** Run async work over items with a bounded concurrency limit. */
async function mapLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx]!); // idx < items.length by the loop guard
    }
  });
  await Promise.all(workers);
}

/**
 * How a run ended, for the hosted scheduler entry (routes/platform.ts), which
 * answers the platform with it. The cron handler ignores it.
 */
export type RunResult =
  | { outcome: "lease_busy"; startedAt: number; d1Queries: number }
  | {
      outcome: "ran" | "failed";
      startedAt: number;
      stats: RunStats;
      deferred: number;
      /** When this install next has work (lib/cadence.ts nextDueAt); the platform calls then. */
      nextDueAt: number;
      /** Whether this run did the 12-minute upkeep and kept a run record (lib/cadence.ts isUpkeepRun). */
      upkeep: boolean;
    };

/** Settings a run reads up front, in its first round trip. */
const RUN_SETTINGS = [
  ...new Set(["retention", ...WEEKLY_GATE_SETTINGS, ...MONTHLY_GATE_SETTINGS]),
] as const;

/**
 * One check cycle (PRD §9): every 12 minutes on the cron, and whenever the
 * platform calls on OpenPing Hosted (lib/cadence.ts). Acquires an execution lease, evaluates
 * each enabled monitor against its schedule, runs due polled checks
 * (http/dns/tcp/domain/cert) concurrently (with warm-up + retries via the runner),
 * detects missed heartbeats, applies
 * the incident lifecycle, flushes queued notifications, runs history rollups +
 * retention/cleanup, and records run diagnostics.
 *
 * Round trips, not queries, set how long a run takes. Cron Triggers run on
 * whichever Cloudflare machine has spare capacity, often far from the database,
 * and a D1 round trip from there measured about 160 ms in production (about 12
 * ms on a good tick). So a run sends its work in as few round trips as it can,
 * however many monitors it checks: one to take the lease, open its run record
 * and read everything it needs; one, only when a check may open or resolve an
 * incident, for the reads that depends on; one for every monitor's writes and
 * the end-of-run work (the outbox claim, rollups, retention, auth cleanup); and
 * one to record the finish and release the lease. A run that checks nothing
 * makes exactly three, and so does a run whose checks all pass. Each delivered
 * alert adds its own queries (lib/budget.ts counts them), and the run record
 * keeps the total as `d1_queries` next to its wall-clock `duration_ms`.
 */
export async function runScheduled(
  controller: ScheduledController,
  baseEnv: Env,
  /**
   * `cadence`: how this install is scheduled (lib/cadence.ts); the 12-minute
   * cron unless the platform calls (routes/platform.ts). Tests only: a
   * different budget than the plan's, a shorter re-check pause or RDAP
   * spacing, regional stand-ins.
   */
  opts: {
    cadence?: Cadence;
    budget?: PlanBudget;
    confirmDelayMs?: number;
    checksStartByMs?: number;
    rdapSpacingMs?: number;
    regional?: RegionalOptions;
  } = {},
): Promise<RunResult> {
  // Every D1 query this run makes is counted against the plan's budget.
  const usage: UsageCounter = { d1: 0 };
  const env: Env = { ...baseEnv, DB: countingD1(baseEnv.DB, usage) };
  const budget = new RunBudget(opts.budget ?? planBudget(baseEnv), usage);
  const lease = { name: LEASE_NAME, holder: newId("lease") };
  const run = { id: newId("run"), startedAt: Date.now() };
  const now = run.startedAt;
  const cadence = opts.cadence ?? CRON_CADENCE;
  // What due checks are measured from (the platform's tick, lib/cadence.ts).
  const base = runBaseTime(now, controller.scheduledTime, cadence);
  // On the platform, one run per 12-minute slot keeps a record and does the
  // upkeep (lib/cadence.ts); the record's insert tests the same thing in SQL.
  const slot = cadence.kind === "platform" ? upkeepSlot(now) : undefined;

  // Round trip 1: take the lease, open the run record (only if the lease was
  // won), and read what the run needs. A batch is one transaction, so the run
  // record can never exist without the lease. Losing the lease wastes only the
  // reads; nothing is written.
  const [, holderRes, , monitorsRes, statesRes, maintenanceRes, settingsRes, unnotifiedRes, recordedRes, compactedRes] =
    await env.DB.batch([
      acquireLeaseStatement(env, lease.name, lease.holder, now, cadence.kind === "platform" ? PLATFORM_LEASE_TTL_MS : LEASE_TTL_MS),
      leaseHolderStatement(env, lease.name),
      recordRunStartStatement(env, run, controller.cron ?? null, lease, slot),
      listMonitorsStatement(env),
      env.DB.prepare(`SELECT monitor_id, next_check_at, last_checked_at, ${STATE_COLUMNS} FROM monitor_state`),
      listMaintenanceStatement(env),
      settingsStatement(env, RUN_SETTINGS),
      unnotifiedIncidentsStatement(env, now),
      lastRecordedRunStatement(env),
      lastCompactedRunStatement(env),
    ]);
  const holder = (holderRes?.results?.[0] as { holder?: string } | undefined)?.holder;
  if (holder !== lease.holder) {
    console.log("[scheduler] another run holds the lease; skipping");
    return { outcome: "lease_busy", startedAt: run.startedAt, d1Queries: usage.d1 };
  }

  const tally = {
    checked: 0,
    skipped: 0,
    failures: 0,
    confirmations: 0,
    confirmationsCleared: 0,
    confirmationsDeferred: 0,
    /** Due monitors left for the next run (the budget, or a re-check it couldn't afford). */
    deferred: 0,
  };
  const lastRecordedAt = runStartedAt(recordedRes);
  const upkeep = isUpkeepRun(now, lastRecordedAt, cadence);
  // Times this install next has work, one or more per monitor (nextDueAt).
  const wakes: number[] = [];
  let stats: RunStats;
  try {
    // Each polled monitor at the interval this cadence checks it at
    // (lib/cadence.ts): 12 minutes on the cron, its own on the platform, and
    // never more fast monitors than the plan allows (active ones, then the oldest, keep their
    // speed, shared/check-interval.ts).
    // The API reports the same numbers (effectiveIntervals), so a monitor's
    // page says how often it really runs.
    const stored = await monitorsFromRows(env, (monitorsRes?.results ?? []) as MonitorRow[]);
    const effective = effectiveIntervals(stored, cadence);
    const monitors = stored.map((m) => {
      const intervalSeconds = effective.get(m.id)?.seconds ?? m.intervalSeconds;
      return intervalSeconds === m.intervalSeconds ? m : { ...m, intervalSeconds };
    });
    const settings = await settingsFromRows(
      env,
      RUN_SETTINGS,
      (settingsRes?.results ?? []) as (SettingRow & { key: string })[],
    );
    const states = new Map<string, SchedulerStateRow>(
      ((statesRes?.results ?? []) as SchedulerStateRow[]).map((st) => [st.monitor_id, st]),
    );

    // Active maintenance windows (checked in-memory per monitor).
    const windows = activeWindowsFromRows((maintenanceRes?.results ?? []) as MaintenanceRow[], now);
    const globalMaintenance = windows.some((w) => w.scope === "global");
    const maintenanceMonitorIds = new Set(
      windows.filter((w) => w.scope === "monitors").flatMap((w) => w.monitorIds ?? []),
    );

    const duePolled: MonitorRecord[] = [];
    // Every write this run makes, collected and sent at the end in one batch
    // with the end-of-run work (checks/state.ts plans them). `done` tallies a
    // monitor once its writes landed, or counts the failure when they couldn't.
    const writes: { group: WriteGroup; done: (o: GroupOutcome) => void }[] = [];
    const skippedOnceWritten = (what: string) => (o: GroupOutcome) => {
      if (o === "none") tally.failures++;
      else tally.skipped++;
      if (o === "none") console.error(`[scheduler] ${what} could not be written`);
    };
    const missedHeartbeats: MonitorRecord[] = [];

    for (const m of monitors) {
      if (!m.enabled || m.paused) {
        tally.skipped++;
        continue;
      }
      if (globalMaintenance || maintenanceMonitorIds.has(m.id)) {
        // Looked at again one interval on, to notice the window ending.
        wakes.push(now + Math.min(m.intervalSeconds, HEARTBEAT_DOWN_SLICE_SECONDS) * 1000);
        // Already in maintenance: nothing to write until the window ends (its
        // past next_check_at then makes it due at once).
        if (states.get(m.id)?.state === "maintenance") {
          tally.skipped++;
          continue;
        }
        writes.push({
          group: planMaintenanceState(env, m, now, states.get(m.id) ?? null),
          done: skippedOnceWritten(`maintenance ${m.id}`),
        });
        continue;
      }
      if (!isActiveAt(m.schedule, new Date(now))) {
        // Already off with its next window recorded: nothing changes until then,
        // so spend no queries on it (off-hours monitors would otherwise cost
        // every run several D1 queries each).
        const off = states.get(m.id);
        if (off?.state === "scheduled_off" && (off.next_check_at ?? 0) > now) {
          wakes.push(off.next_check_at!);
          tally.skipped++;
          continue;
        }
        wakes.push(scheduledOffUntil(m, now));
        writes.push({
          group: planScheduledOff(env, m, now, off ?? null),
          done: skippedOnceWritten(`scheduled-off ${m.id}`),
        });
        continue;
      }

      const st = states.get(m.id);

      if (m.type === "heartbeat") {
        // First in-window tick after an off-schedule gap (or a never-beaten cold
        // start): the pre-gap last_beat_at is stale - potentially hours/days old
        // - so the deadline below would be instantly overdue → a false miss the
        // moment monitoring resumes. Grant one warm-up cycle that re-bases the
        // deadline on `now`; genuine misses are detected from the next tick on.
        // The same holds when a maintenance window ends: the job may have been
        // stopped for all of it.
        if (!st || st.state === "scheduled_off" || st.state === "maintenance" || st.state === "unknown") {
          wakes.push(now + (m.intervalSeconds + (m.graceSeconds ?? 0)) * 1000);
          writes.push({
            group: planWarmHeartbeat(env, m, now, st ?? null),
            done: skippedOnceWritten(`heartbeat warm-up ${m.id}`),
          });
          continue;
        }
        // Base the deadline on the last beat ACTUALLY RECEIVED (success OR
        // failure). Keying off last_success_at would wrongly declare an
        // on-schedule but failing heartbeat "missed", clobbering its real error
        // and double-counting downtime.
        const lastBeat = st.last_beat_at ?? m.createdAt;
        const deadline = lastBeat + (m.intervalSeconds + (m.graceSeconds ?? 0)) * 1000;
        if (now > deadline) {
          // Overdue: (re)mark missed every cycle while it stays overdue so the
          // ongoing downtime accrues in the rollups. planHeartbeatMissed dedupes
          // the incident + the notification, so this does not spam alerts. It
          // re-reads the monitor's state first (below, with the other reads).
          // Each mark credits one 12-minute slice of downtime, so on the
          // platform, which may call every minute, one already marked missed
          // is marked again only a slice later (the cron's runs are a slice
          // apart already).
          // Measured from the tick, with the same slack as a polled check, so a
          // call delivered a few seconds late still marks it on time and the
          // marks stay 12 minutes apart.
          const slice = HEARTBEAT_DOWN_SLICE_SECONDS * 1000;
          const slack = dueSlackMs(HEARTBEAT_DOWN_SLICE_SECONDS, cadence);
          const markedAt = st.state === "down" && st.last_error === "heartbeat_missed" ? st.last_checked_at : null;
          const nextMark = cadence.kind === "platform" && markedAt != null ? markedAt + slice : base;
          if (nextMark - slack > base) {
            wakes.push(nextMark - slack);
            tally.skipped++;
            continue;
          }
          wakes.push(base + slice - slack);
          missedHeartbeats.push(m);
        } else {
          // A beat after `now` would move the deadline, but only later.
          wakes.push(deadline + 1);
          tally.skipped++;
        }
        continue;
      }

      // Polled monitor (http/dns/tcp/domain/cert): due if next_check_at lands within
      // this cycle (+slack).
      const slack = dueSlackMs(m.intervalSeconds, cadence);
      if ((st?.next_check_at ?? 0) > base + slack) {
        wakes.push(st!.next_check_at! - slack);
        tally.skipped++;
        continue;
      }
      duePolled.push(m);
    }

    // Run the most-overdue monitors first (oldest next_check_at), then cap the
    // batch: an unbounded fan-out at CONCURRENCY can exceed the Worker
    // subrequest/CPU budget and overrun the 12-min cadence. The
    // remainder carries over to the next tick, where its already-past
    // next_check_at keeps it due - logged, never silently dropped.
    duePolled.sort(
      (a, b) =>
        (states.get(a.id)?.next_check_at ?? 0) - (states.get(b.id)?.next_check_at ?? 0),
    );
    let deferred = 0;
    const results: { m: MonitorRecord; outcome: CheckOutcome; st: SchedulerStateRow | null }[] = [];
    const paceLookup = pacer(opts.rdapSpacingMs ?? RDAP_SPACING_MS);
    const userAgent = checkerUserAgent(env);
    // Second-region confirmation (checks/region.ts): null when this install
    // confirms where the check ran.
    const remoteRecheck = regionalRechecker(env, opts.regional);
    const checksStartBy = run.startedAt + (opts.checksStartByMs ?? CHECKS_START_BY_MS);
    const leaveForNextRun = () => {
      deferred++;
      wakes.push(now);
    };
    await mapLimit(duePolled, CONCURRENCY, async (m) => {
      if (Date.now() >= checksStartBy) return leaveForNextRun();
      const st = states.get(m.id);
      // A domain or cert cycle judged from its cached read (checks/domain.ts,
      // checks/cert.ts) makes no request, so it reserves no fetch; plannedAt keeps that decision and the
      // check's own the same.
      const plannedAt = Date.now();
      const domainCache = m.type === "domain" ? parseDomainCache(st?.domain_cache) : null;
      const certCache = m.type === "cert" ? parseCertCache(st?.cert_cache) : null;
      // Warm-up applies on a cold start (never checked) or the first check after
      // the monitor comes back on schedule or out of maintenance. A monitor
      // already in `warming_up` is NOT warmed up again: the next check is a
      // normal one whose failure opens a real incident, so warm-up grants exactly
      // one grace cycle rather than masking outages.
      const warmup =
        !st ||
        st.state === "scheduled_off" ||
        st.state === "unknown" ||
        st.state === "maintenance";
      // Confirm before alerting (checks/runner.ts): a failure re-checks once
      // before it can open an incident, unless the monitor turned that off or
      // is already down. While down there is nothing to confirm (the incident
      // is open), and a recovery counts on the first passing check.
      const alreadyDown = !!st && (DOWNTIME_STATES.has(st.state) || !!st.active_incident_id);
      const confirm = m.confirmFailures !== "off" && !alreadyDown;
      const remote = confirm && remoteRecheck && supportsRemoteRecheck(m.type) ? remoteRecheck : undefined;
      // Out of budget for this run: leave it due for the next tick. A check
      // that may confirm holds its re-check's fetches too (a fresh probe, so no
      // cached read), so a failure it finds can always be confirmed.
      const ticket = await budget.startCheck(
        probeFetchLimit(
          m,
          m.type === "domain"
            ? { cache: domainCache, now: plannedAt }
            : m.type === "cert"
              ? { cache: certCache, now: plannedAt }
              : undefined,
        ),
        confirm ? probeFetchLimit(m) + (remote ? REMOTE_RECHECK_OVERHEAD : 0) : 0,
      );
      if (!ticket) return leaveForNextRun();
      let fetchesSpent: number | undefined;
      try {
        const outcome = await runMonitorCheck(m, {
          warmup,
          confirm,
          ...(opts.confirmDelayMs !== undefined ? { confirmDelayMs: opts.confirmDelayMs } : {}),
          // The re-check costs another probe. When the run can't afford it (or
          // RDAP rate limited the lookup, so a re-check now would be refused
          // too) the failure is not written at all (no state, sample or alert):
          // the monitor stays due and is first in line next run, so an
          // unconfirmed failure never alerts.
          allowConfirm: () => ticket.tryConfirm(),
          ...(remote ? { remoteRecheck: remote } : {}),
          domainCache,
          certCache,
          plannedAt,
          paceLookup,
          userAgent,
          now: Date.now(),
        });
        fetchesSpent = outcome.fetches;
        if (outcome.confirmation === "deferred") {
          tally.confirmationsDeferred++;
          deferred++;
          wakes.push(now);
          return;
        }
        if (outcome.confirmation) tally.confirmations++;
        if (outcome.confirmation === "cleared") tally.confirmationsCleared++;
        // Written with the rest at the end of the run.
        results.push({ m, outcome, st: st ?? null });
      } catch (e) {
        tally.failures++;
        wakes.push(now);
        console.error(`[scheduler] check ${m.id} failed`, e);
      } finally {
        ticket.end(fetchesSpent);
      }
    });
    tally.deferred = deferred;
    if (deferred > 0) {
      tally.skipped += deferred;
      console.log(
        `[scheduler] ${duePolled.length} polled checks due; ran ${duePolled.length - deferred} within the ${budget.limits.plan} plan's budget and the time a run has, deferring ${deferred} to the next tick`,
      );
    }

    // The reads the writes depend on, in one round trip, only when some check
    // may open or resolve an incident or a heartbeat is overdue: each such
    // monitor's open incident, recent incidents (flap detection) and recent
    // alerts (cooldown), the alert channels, and a fresh state row for each
    // overdue heartbeat (a beat may have arrived since the run started).
    // Retries after a failed batch are paid from what the budget has left.
    const retryRoom = () => budget.canSpendD1(2);
    // Open incidents whose alert a failed write left out (planAlertRepair).
    const unnotified = ((unnotifiedRes?.results ?? []) as IncidentRow[]).map(rowToIncident);
    const ctx = await readWriteContext(
      env,
      {
        // ...and for a certificate warning, which alerts without an incident.
        notify: unnotified.length > 0 || results.some((r) => r.outcome.certWarning),
        incidents: [
          ...results
            .filter((r) => checkNeedsIncident(r.outcome, r.st))
            .map((r) => ({ monitorId: r.m.id, at: r.outcome.at })),
          ...missedHeartbeats.map((m) => ({ monitorId: m.id, at: now })),
        ],
        states: missedHeartbeats.map((m) => m.id),
      },
      { canSpend: retryRoom },
    );

    for (const { m, outcome, st } of results) {
      try {
        // On the platform, the next check is one interval after this tick, on
        // the grid the tenant's monitors share (lib/cadence.ts); on the cron,
        // one interval after the check, as it always was.
        const nextAt =
          cadence.kind === "platform" ? platformNextCheck(m, base) : undefined;
        const planned = await planCheckResult(env, m, outcome, st, ctx, { nextAt });
        const slack = dueSlackMs(m.intervalSeconds, cadence);
        writes.push({
          group: planned.group,
          done: (o) => {
            if (o === "none") {
              tally.failures++;
              wakes.push(now);
              console.error(`[scheduler] check ${m.id} could not be written`);
              return;
            }
            if (planned.nextCheckAt !== undefined) wakes.push(planned.nextCheckAt - slack);
            tally.checked++;
            if (!outcome.ok) tally.failures++;
          },
        });
      } catch (e) {
        tally.failures++;
        wakes.push(now);
        console.error(`[scheduler] check ${m.id} failed`, e);
      }
    }
    const byId = new Map(monitors.map((m) => [m.id, m]));
    // A monitor that recovers in this very run gets its recovery alert, not a
    // late down alert first.
    const recovering = new Set(results.filter((r) => r.outcome.ok).map((r) => r.m.id));
    for (const incident of unnotified) {
      try {
        const monitor = recovering.has(incident.monitorId) ? null : (byId.get(incident.monitorId) ?? null);
        const group = await planAlertRepair(env, monitor, incident, ctx);
        if (group) {
          writes.push({
            group,
            done: (o) => {
              if (o === "none") console.error(`[scheduler] alert for ${incident.id} still not queued`);
            },
          });
        }
      } catch (e) {
        console.error(`[scheduler] alert repair ${incident.id} failed`, e);
      }
    }
    for (const m of missedHeartbeats) {
      if (!ctx.states.has(m.id)) {
        tally.failures++;
        console.error(`[scheduler] heartbeat ${m.id}: its state could not be read`);
        continue;
      }
      try {
        const planned = await planHeartbeatMissed(env, m, now, ctx.states.get(m.id) ?? null, ctx);
        const counted = () => {
          tally.checked++;
          tally.failures++;
        };
        // A beat arrived after the snapshot: nothing to write.
        if (!planned) counted();
        else {
          writes.push({
            group: planned.group,
            done: (o) => {
              if (o === "none") {
                tally.failures++;
                console.error(`[scheduler] heartbeat ${m.id} could not be written`);
              } else counted();
            },
          });
        }
      } catch (e) {
        tally.failures++;
        console.error(`[scheduler] heartbeat ${m.id} failed`, e);
      }
    }

    // Round trip 2 (3 when the reads above ran): every monitor's writes, then
    // the end-of-run work, in one batch (lib/batch.ts runWritePlan, which
    // retries in smaller parts if it fails, so a bad statement only costs its
    // own monitor's unit). The outbox is claimed after the writes queued their
    // alerts, in the same batch, and delivered below.
    const take = outboxTake(budget.notificationAllowance(25));
    const retention = resolveRetention(
      parseJSONSetting<Partial<RetentionConfig>>(settings.get("retention")),
    );
    const claimAt = Date.now();
    const claim =
      take > 0
        ? [
            { label: "outdated alerts", stmt: supersedeStaleStatement(env, claimAt) },
            { label: "outbox claim", stmt: claimDueStatement(env, claimAt, CLAIM_LIMIT) },
          ]
        : [];
    // The upkeep, once per 12 minutes on the platform (lib/cadence.ts): only
    // what changed since the last run whose rollups landed (history/rollups.ts).
    const compaction = upkeep
      ? compactionStatements(env, now, retention, runStartedAt(compactedRes), {
          ...(cadence.kind === "platform" ? { runRecordsMs: PLATFORM_RUN_RECORD_DAYS * 86_400_000 } : {}),
        })
      : [];
    const plan = await runWritePlan(
      env,
      "scheduler",
      writes.map((w) => w.group),
      [...claim, ...compaction, ...(upkeep ? [...expiredAuthCleanupStatements(env), ...expiredWaitlistCleanupStatements(env)] : [])],
      // Keep room for the run record and the deliveries just claimed.
      { canSpend: () => budget.canSpendD1(1 + take * NOTIFICATION_D1_COST) },
    );
    writes.forEach((w, i) => w.done(plan.groups[i]!));
    const tailResults = plan.tail;
    // Recorded on the run, so the next one starts from here only if all of it landed.
    const compacted =
      compaction.length > 0 && tailResults.slice(claim.length, claim.length + compaction.length).every((r) => r != null);

    // Deliver what was claimed (independent; never fails the run).
    let notificationFailures = 0;
    const claimed = claim.length > 0 ? tailResults[1] : null;
    if (claimed) {
      try {
        const entries = await outboxEntriesFromRows(env, (claimed.results ?? []) as OutboxRow[]);
        // Each delivery goes only if its worst case still fits (it never
        // pushes the run past its plan); the rest wait for the next run.
        const r = await processOutbox(env, Date.now(), take, entries, {
          canSpend: (d1) => budget.canSpendD1(d1),
          until: run.startedAt + DELIVER_BY_MS,
        });
        notificationFailures = r.failed;
      } catch (e) {
        console.error("[scheduler] notification dispatch failed", e);
      }
    }

    // Weekly summary (self-guards on enabled/recipient/due, from the settings
    // read up front, so a run where it isn't due costs no queries). When
    // retries above left too little of the budget for it, it waits for a later
    // run: it stays due until it is sent.
    let weeklyAttempted = false;
    if (budget.canSpendD1(WEEKLY_SUMMARY_D1)) {
      try {
        const weekly = await sendWeeklySummary(env, Date.now(), settings);
        weeklyAttempted =
          weekly.sent || !["disabled", "no_recipient", "not_due"].includes(weekly.reason ?? "");
      } catch (e) {
        weeklyAttempted = true;
        console.error("[scheduler] weekly summary failed", e);
      }
    } else {
      // Counted as tried, so the monthly report doesn't take its place either.
      weeklyAttempted = true;
      console.log("[scheduler] out of D1 budget; the weekly summary and monthly report wait for a later run");
    }

    // Monthly report (opt-in, from the 1st; notifications/monthly.ts). It costs
    // two queries when it tries and none otherwise. One email job per run: if
    // the weekly summary already tried this run, the report waits for a later
    // one (it catches up any day until last month's report is sent), so the
    // tail reserve never has to hold both.
    if (!weeklyAttempted && budget.canSpendD1(MONTHLY_REPORT_D1)) {
      try {
        await sendMonthlyReport(env, Date.now(), settings, retention);
      } catch (e) {
        console.error("[scheduler] monthly report failed", e);
      }
    }

    stats = {
      ok: true,
      monitorsChecked: tally.checked,
      monitorsSkipped: tally.skipped,
      checkFailures: tally.failures,
      notificationFailures,
      confirmations: tally.confirmations,
      confirmationsCleared: tally.confirmationsCleared,
      confirmationsDeferred: tally.confirmationsDeferred,
      compacted,
    };
  } catch (err) {
    console.error("[scheduler] run failed", err);
    stats = {
      ok: false,
      monitorsChecked: tally.checked,
      monitorsSkipped: tally.skipped,
      checkFailures: tally.failures,
      notificationFailures: 0,
      confirmations: tally.confirmations,
      confirmationsCleared: tally.confirmationsCleared,
      confirmationsDeferred: tally.confirmationsDeferred,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // Round trip 3: record the finish and release the lease together. The count
  // includes this last batch, so it is the run's total.
  stats.d1Queries = usage.d1 + 1;
  // A platform run that kept no record (lib/cadence.ts) still records a failure.
  const finish = upkeep
    ? [recordRunFinishStatement(env, run.id, run.startedAt, stats)]
    : stats.ok
      ? []
      : [recordFailedRunStatement(env, run, controller.cron ?? null), recordRunFinishStatement(env, run.id, run.startedAt, stats)];
  try {
    await env.DB.batch([...finish, releaseLeaseStatement(env, lease.name, lease.holder)]);
  } catch (e) {
    console.error("[scheduler] could not record the run's finish", e);
    // Still release the lease, or the next tick stalls until its TTL expires.
    await releaseLease(env, lease.name, lease.holder).catch((err: unknown) =>
      console.error("[scheduler] lease release failed", err),
    );
  }
  console.log(
    `[scheduler] cron=${controller.cron} checked=${stats.monitorsChecked} skipped=${stats.monitorsSkipped} failures=${stats.checkFailures} confirmations=${stats.confirmations ?? 0} cleared=${stats.confirmationsCleared ?? 0} deferred=${stats.confirmationsDeferred ?? 0} d1=${stats.d1Queries} ms=${Date.now() - run.startedAt}`,
  );
  return {
    outcome: stats.ok ? "ran" : "failed",
    startedAt: run.startedAt,
    stats,
    deferred: tally.deferred,
    nextDueAt: nextDueAt(run.startedAt, wakes),
    upkeep,
  };
}

/** A polled monitor's next check on the platform: one interval after `base`, aligned (lib/cadence.ts). */
function platformNextCheck(m: MonitorRecord, base: number): number {
  const next = nextCheckAt(m.schedule, new Date(base), m.intervalSeconds).getTime();
  // Outside its schedule window it waits for the window to open, as on the cron.
  return next === base + m.intervalSeconds * 1000 ? alignNextCheck(base, m.intervalSeconds) : next;
}
