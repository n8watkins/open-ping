/**
 * How often a monitor is checked, in words. Pure, so the server, the app and
 * the CLI say the same thing.
 *
 * Every polled monitor is checked on each 12-minute cron run
 * (src/worker/lib/cadence.ts).
 */

/** "1 minute", "12 minutes", "1 hour", for a whole number of minutes. */
export function intervalLabel(minutes: number): string {
  if (minutes % 60 === 0 && minutes >= 60) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** "every minute", "every 12 minutes", "every hour". */
export function everyLabel(minutes: number): string {
  if (minutes === 1) return "every minute";
  if (minutes === 60) return "every hour";
  return `every ${intervalLabel(minutes)}`;
}

/**
 * Why a monitor is checked at the speed it is (shownIntervals in
 * src/worker/lib/cadence.ts), in every monitor the API returns as
 * `intervalReason` beside `effectiveIntervalSeconds`:
 *
 * - "set": at its own interval (a heartbeat always is).
 * - "install_schedule": every 12 minutes, the install's cron, although another
 *   interval is stored.
 * - "run_capacity": every second or third cron run, because more monitors are
 *   on than one run of this install can check.
 */
export const INTERVAL_REASONS = ["set", "install_schedule", "run_capacity"] as const;
export type IntervalReason = (typeof INTERVAL_REASONS)[number];

/** The few words in brackets after "Checked every ...", or null when it runs as set. */
export function intervalReasonNote(reason: IntervalReason): string | null {
  switch (reason) {
    case "install_schedule":
      return "this install's schedule";
    case "run_capacity":
      return "more monitors than one run can check";
    default:
      return null;
  }
}

/** Whole minutes, at least one, for the labels. */
function minutesOf(seconds: number): number {
  return Math.max(1, Math.round(seconds / 60));
}

/**
 * How often a polled monitor is checked, for the monitor's page and the CLI:
 * "Checks every 12 minutes", or, when that differs from its setting,
 * "Checked every 24 minutes (more monitors than one run can check)".
 */
export function checkedEveryText(effectiveSeconds: number, reason: IntervalReason): string {
  const note = intervalReasonNote(reason);
  const every = everyLabel(minutesOf(effectiveSeconds));
  return note ? `Checked ${every} (${note})` : `Checks ${every}`;
}

/** The sentence that explains a difference, or null when the monitor runs as set. */
export function intervalReasonDetail(
  storedSeconds: number,
  effectiveSeconds: number,
  reason: IntervalReason,
): string | null {
  const set = everyLabel(minutesOf(storedSeconds));
  const actual = everyLabel(minutesOf(effectiveSeconds));
  switch (reason) {
    case "install_schedule":
      return `Set to ${set}, but this install checks every monitor on its ${minutesOf(effectiveSeconds)}-minute schedule.`;
    case "run_capacity":
      return `Set to ${set}, but more monitors are on than one run can check on your Cloudflare plan, so they take turns: about ${actual} each when all are on at once. Pause some, or use Workers Paid (docs/FREE_TIER.md).`;
    default:
      return null;
  }
}
