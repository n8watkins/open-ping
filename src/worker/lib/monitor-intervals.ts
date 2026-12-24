import type { Env } from "../types";
import { listIntervalCandidates } from "../db/monitors";
import type { IntervalReason } from "../../shared/check-interval";
import { checksPerRun, planBudget } from "./budget";
import { shownIntervals, type IntervalCandidate } from "./cadence";

/**
 * How often each monitor is really checked, as the API, the CLI and MCP show
 * it: from shownIntervals, the scheduler's own rule (lib/cadence.ts) and what
 * one run can check, so a monitor stored with another interval, or one that
 * has to take turns, says so instead of showing a speed it never runs at.
 */

/** Added to every monitor the API returns. */
export interface IntervalFields {
  /** How often it is really checked, in seconds; a heartbeat's is its own interval. */
  effectiveIntervalSeconds: number;
  /** Why that differs from `intervalSeconds`, or "set" when it doesn't (shared/check-interval.ts). */
  intervalReason: IntervalReason;
}

/** About how many monitors one run of this install can check. */
export function runCapacity(env: Pick<Env, "WORKERS_PLAN">): number {
  return checksPerRun(planBudget(env));
}

/** `list` with each monitor's real interval, judged among `all` (every monitor; `list` when it is all of them). */
export function withIntervals<T extends IntervalCandidate>(
  list: readonly T[],
  capacity: number,
  all: readonly IntervalCandidate[] = list,
): (T & IntervalFields)[] {
  const effective = shownIntervals(all, capacity);
  return list.map((m) => {
    const e = effective.get(m.id) ?? shownIntervals([m], capacity).get(m.id)!;
    return { ...m, effectiveIntervalSeconds: e.seconds, intervalReason: e.reason };
  });
}

/** One monitor with its real interval. Reads the other monitors, which a polled one's answer depends on. */
export async function withInterval<T extends IntervalCandidate>(env: Env, monitor: T): Promise<T & IntervalFields> {
  const all = monitor.type === "heartbeat" ? [monitor] : await listIntervalCandidates(env);
  return withIntervals([monitor], runCapacity(env), all)[0]!;
}
