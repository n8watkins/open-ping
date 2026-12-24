/**
 * How often the scheduler runs, and what that means for each monitor
 * (scheduler.ts). Pure, so every rule here is unit tested.
 *
 * The 12-minute Cron Trigger (wrangler.jsonc) checks every polled monitor on
 * each run, whatever interval is stored.
 */

import { POLLED_INTERVAL_SECONDS } from "../../shared/schemas";
import type { IntervalReason } from "../../shared/check-interval";

/** How far apart runs are. */
export const RUN_EVERY_MS = POLLED_INTERVAL_SECONDS * 1000;

/** The fields of a monitor its real check interval depends on. */
export interface IntervalCandidate {
  id: string;
  type: string;
  intervalSeconds: number;
  /** A paused or disabled monitor isn't checked, so it takes no place in a run. */
  paused?: boolean;
  enabled?: boolean;
}

/** How often a monitor is really checked, and why (shared/check-interval.ts, IntervalReason). */
export interface EffectiveInterval {
  seconds: number;
  reason: IntervalReason;
}

/**
 * How often a monitor is checked: the cron's 12 minutes, whatever is stored. A
 * heartbeat's interval is how often its job pings, and never changes.
 */
export function checkIntervalSeconds(m: Pick<IntervalCandidate, "type" | "intervalSeconds">): number {
  return m.type === "heartbeat" ? m.intervalSeconds : POLLED_INTERVAL_SECONDS;
}

/**
 * Every monitor's real check interval, by id, as people are shown it. An
 * install with more monitors on than one cron run can check (`runCapacity`,
 * lib/budget.ts checksPerRun) gets to each one only every second run, or every
 * third: that is planned for (the most overdue go first) but slower than the
 * 12 minutes the cron alone says. Not for the scheduler, which must keep them
 * all due. Monitors with operating hours count as on, so when their hours
 * don't overlap the real interval is shorter.
 */
export function shownIntervals(
  monitors: readonly IntervalCandidate[],
  runCapacity?: number,
): Map<string, EffectiveInterval> {
  const intervals = new Map<string, EffectiveInterval>();
  for (const m of monitors) {
    const seconds = checkIntervalSeconds(m);
    intervals.set(m.id, { seconds, reason: seconds === m.intervalSeconds ? "set" : "install_schedule" });
  }
  if (!runCapacity) return intervals;
  const on = monitors.filter((m) => m.type !== "heartbeat" && !m.paused && m.enabled !== false);
  const runs = Math.ceil(on.length / runCapacity);
  if (runs > 1) for (const m of on) intervals.set(m.id, { seconds: POLLED_INTERVAL_SECONDS * runs, reason: "run_capacity" });
  return intervals;
}

/**
 * How early a polled monitor may be checked: half the gap between runs, 6
 * minutes, so a check due just after a run happens in that run rather than 12
 * minutes late.
 */
export const DUE_SLACK_MS = RUN_EVERY_MS / 2;
