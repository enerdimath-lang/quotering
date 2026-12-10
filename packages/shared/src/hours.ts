/**
 * Opening hours. Pure functions with no dependency on the machine's own time zone, so the API,
 * the worker and the browser all give the same answer for the same instant.
 */

/** 0 is Sunday, matching `Date.prototype.getDay`. */
export const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

export const MINUTES_PER_DAY = 24 * 60;

/** A span on one weekday, in minutes from local midnight. `closes` may be 1440 for midnight. */
export interface HoursInterval {
  weekday: Weekday;
  opens: number;
  closes: number;
}

/** A dated exception to the weekly hours. Dates are local calendar dates, `YYYY-MM-DD`, inclusive. */
export interface HolidayPeriod {
  startDate: string;
  endDate: string;
  /** Null means closed all day. Otherwise the reduced hours for each day of the period. */
  hours: { opens: number; closes: number } | null;
}

export interface Schedule {
  timeZone: string;
  intervals: readonly HoursInterval[];
  holidays: readonly HolidayPeriod[];
}

/** `"09:30"` to 570. Accepts `"24:00"` as the end of the day. Returns null when malformed. */
export function parseTimeOfDay(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours === 24 && minutes === 0) return MINUTES_PER_DAY;
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function formatTimeOfDay(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** True for a real calendar date written `YYYY-MM-DD`. */
export function isValidLocalDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toISOString().slice(0, 10) === value;
}

export interface LocalTime {
  /** `YYYY-MM-DD` in the given time zone. */
  date: string;
  weekday: Weekday;
  /** Minutes since local midnight. */
  minutes: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAY_INDEX: Record<string, Weekday> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** The wall-clock date and time of an instant in a time zone, including across daylight saving. */
export function localTimeIn(timeZone: string, instant: Date): LocalTime {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    });
    formatters.set(timeZone, formatter);
  }
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(instant)) parts[part.type] = part.value;
  const weekday = WEEKDAY_INDEX[parts.weekday ?? ''];
  if (weekday === undefined) throw new Error(`Could not resolve local time in ${timeZone}`);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

export type OpenReason = 'open' | 'closed' | 'holiday_closed' | 'holiday_hours' | 'not_configured';

export interface OpenStatus {
  open: boolean;
  reason: OpenReason;
  /** The local date and time the answer was computed for. */
  local: LocalTime;
}

/**
 * Whether the business is open at an instant.
 *
 * A holiday period overrides the weekly hours for every date it covers. A span is open from
 * `opens` up to, but not including, `closes`. With no weekly hours configured the answer is
 * closed with reason `not_configured`, so callers can tell "closed" from "never set up".
 */
export function openStatusAt(schedule: Schedule, instant: Date): OpenStatus {
  const local = localTimeIn(schedule.timeZone, instant);
  const within = (span: { opens: number; closes: number }) =>
    local.minutes >= span.opens && local.minutes < span.closes;

  const holiday = schedule.holidays.find(
    (period) => period.startDate <= local.date && local.date <= period.endDate,
  );
  if (holiday) {
    if (!holiday.hours) return { open: false, reason: 'holiday_closed', local };
    return { open: within(holiday.hours), reason: 'holiday_hours', local };
  }
  if (schedule.intervals.length === 0) return { open: false, reason: 'not_configured', local };
  const open = schedule.intervals.some(
    (interval) => interval.weekday === local.weekday && within(interval),
  );
  return { open, reason: open ? 'open' : 'closed', local };
}

export function isOpenAt(schedule: Schedule, instant: Date): boolean {
  return openStatusAt(schedule, instant).open;
}

/** Problems that make a set of weekly hours unusable. Empty when the set is valid. */
export function weeklyHoursProblems(intervals: readonly HoursInterval[]): string[] {
  const problems: string[] = [];
  for (const interval of intervals) {
    const day = WEEKDAY_NAMES[interval.weekday];
    if (interval.opens < 0 || interval.closes > MINUTES_PER_DAY) {
      problems.push(`${day}: times must be within the day`);
    } else if (interval.opens >= interval.closes) {
      problems.push(`${day}: closing time must be after opening time`);
    }
  }
  for (const weekday of WEEKDAYS) {
    const day = intervals
      .filter((interval) => interval.weekday === weekday)
      .sort((x, y) => x.opens - y.opens);
    for (let i = 1; i < day.length; i += 1) {
      const previous = day[i - 1];
      const current = day[i];
      if (previous && current && current.opens < previous.closes) {
        problems.push(`${WEEKDAY_NAMES[weekday]}: hours overlap`);
        break;
      }
    }
  }
  return problems;
}

/** True when two inclusive date ranges share at least one day. */
export function dateRangesOverlap(
  a: { startDate: string; endDate: string },
  b: { startDate: string; endDate: string },
): boolean {
  return a.startDate <= b.endDate && b.startDate <= a.endDate;
}
