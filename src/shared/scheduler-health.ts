/**
 * Whether monitoring has stopped. Everything OpenPing shows comes from its
 * scheduled runs, so when those stop (the cron trigger was removed, or every
 * run fails) the last results would stay on screen and read as "all good".
 */

/** Three missed 12-minute runs and a little: past any one slow or failed run. */
export const MONITORING_DELAYED_AFTER_MS = 40 * 60_000;

/**
 * Has it been too long since a run finished well? Before the first one, counts
 * from when the oldest monitor was added; with no monitors nothing is late.
 */
export function monitoringDelayed(
  lastGoodRunAt: number | null,
  oldestMonitorAt: number | null,
  now: number,
): boolean {
  if (oldestMonitorAt === null) return false;
  return now - Math.max(lastGoodRunAt ?? 0, oldestMonitorAt) > MONITORING_DELAYED_AFTER_MS;
}
