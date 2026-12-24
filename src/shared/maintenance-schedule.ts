/**
 * Maintenance-window activity rules, shared by the Worker (incident
 * suppression, the public status page) and the dashboard (active, upcoming and
 * past lists). PURE: no I/O. Timestamps are epoch milliseconds.
 *
 * TIME ZONE: a weekly rule's `weekday` (0=Sun..6=Sat) and `start` ("HH:MM")
 * are wall-clock values in its `timezone`, so a window at 02:00 stays at 02:00
 * when the clocks change. A rule without one is in UTC, as every rule was
 * before the field existed. A window lasts its `durationMinutes` of real time.
 */

/** A weekly recurrence rule (the only recurrence type supported in v1). */
export type Recurrence = {
  type: "weekly";
  /** 0 = Sunday .. 6 = Saturday, in `timezone`. */
  weekday: number;
  /** Start time in `timezone`, "HH:MM" 24h. */
  start: string;
  /** IANA time zone ("Europe/Berlin"); UTC when absent. */
  timezone?: string;
  /** Window length in minutes (may cross midnight / the week boundary). */
  durationMinutes: number;
};

/** The fields the activity rules read from a window. */
export interface ScheduledWindow {
  startsAt: number;
  endsAt: number;
  recurrence: Recurrence | null;
}

const DAY_MS = 24 * 60 * 60_000;

/** How far a zone's wall-clock time is ahead of UTC at an instant, in ms. */
type Clock = (at: number) => number;

const clocks = new Map<string, Clock | null>([["UTC", () => 0]]);

/** The clock of `zone`, or null for a zone that doesn't exist. */
function clockIn(zone: string): Clock | null {
  let clock = clocks.get(zone);
  if (clock === undefined) {
    try {
      const format = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });
      clock = (at) => {
        const p: Record<string, number> = {};
        for (const { type, value } of format.formatToParts(at)) p[type] = Number(value);
        const wall = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
        return wall - Math.floor(at / 1000) * 1000;
      };
    } catch {
      clock = null;
    }
    clocks.set(zone, clock);
  }
  return clock;
}

/** Is this an IANA time zone name this runtime knows? */
export function isTimeZone(zone: string): boolean {
  return zone !== "" && clockIn(zone) !== null;
}

/**
 * The instant a wall-clock time (given as if it were UTC) happens in the zone.
 * A time the spring change skips starts when the clocks have moved on, as far
 * past the change as it was into the gap; one that happens twice in autumn is
 * the first of the two.
 */
function instantOf(wall: number, clock: Clock): number {
  // The offsets on either side of any change near this time.
  const before = clock(wall - DAY_MS);
  const after = clock(wall + DAY_MS);
  const early = wall - before;
  if (before === after || clock(early) === before) return early;
  const late = wall - after;
  return clock(late) === after ? late : early;
}

/**
 * The rule's occurrences that start in (from, to], oldest first, whatever the
 * window's own range is. Empty for a malformed rule.
 */
function occurrenceStarts(r: Recurrence, from: number, to: number): number[] {
  if (r.type !== "weekly" || !(r.durationMinutes > 0)) return [];
  const [h, m] = r.start.split(":").map(Number);
  if (h === undefined || m === undefined || !Number.isFinite(h) || !Number.isFinite(m)) return [];
  const clock = clockIn(r.timezone ?? "UTC");
  if (!clock) return [];
  const starts: number[] = [];
  // Days as the zone sees them, a day to spare on both sides.
  const firstDay = Math.floor((from + clock(from)) / DAY_MS) - 1;
  const lastDay = Math.floor((to + clock(to)) / DAY_MS) + 1;
  // 1970-01-01 was a Thursday (4).
  let day = firstDay + ((((r.weekday - (firstDay + 4)) % 7) + 7) % 7);
  for (; day <= lastDay; day += 7) {
    const at = instantOf(day * DAY_MS + (h * 60 + m) * 60_000, clock);
    if (at > from && at <= to) starts.push(at);
  }
  return starts;
}

/**
 * When the weekly occurrence running at `now` started, or null when none is.
 * Ignores the window's own range (isWindowActiveAt checks it).
 */
export function currentOccurrenceStart(r: Recurrence, now: number): number | null {
  return occurrenceStarts(r, now - r.durationMinutes * 60_000, now).at(-1) ?? null;
}

/**
 * Whether a maintenance window is active at instant `now` (epoch ms).
 *
 * One-time (recurrence === null): `startsAt <= now < endsAt`.
 *
 * Weekly recurrence: first gated on the window's [startsAt, endsAt) validity
 * range - a bounded recurring window does not recur before it starts or after it
 * ends. Within range it is active from each occurrence's start for its duration,
 * across midnight and the week boundary alike.
 */
export function isWindowActiveAt(w: ScheduledWindow, now: number): boolean {
  if (now < w.startsAt || now >= w.endsAt) return false;
  return w.recurrence == null || currentOccurrenceStart(w.recurrence, now) !== null;
}

/**
 * For a weekly recurring window, the next occurrence STRICTLY AFTER `now` that
 * still falls within the window's [startsAt, endsAt) validity range - or null if
 * there is none (not weekly, zero duration, malformed start, or no future
 * occurrence before the range ends). Returns the occurrence's absolute start/end
 * in epoch ms, used to surface recurring windows in the public "upcoming" list.
 */
export function nextRecurringOccurrence(
  w: ScheduledWindow,
  now: number,
): { startsAt: number; endsAt: number } | null {
  const r = w.recurrence;
  if (r == null) return null;
  // If the validity range opens in the future, the first valid occurrence is
  // the first one at or after startsAt; otherwise the first strictly after now.
  const from = Math.max(now, w.startsAt - 1);
  const startsAt = occurrenceStarts(r, from, from + 8 * DAY_MS)[0];
  if (startsAt === undefined || startsAt >= w.endsAt) return null; // beyond the validity range
  return { startsAt, endsAt: startsAt + r.durationMinutes * 60_000 };
}

/** Where a window stands at `now`. */
export function maintenanceStatus(w: ScheduledWindow, now: number): "active" | "upcoming" | "ended" {
  if (isWindowActiveAt(w, now)) return "active";
  if (now >= w.endsAt) return "ended";
  if (w.recurrence) return nextRecurringOccurrence(w, now) ? "upcoming" : "ended";
  return "upcoming";
}
