/**
 * Five-field cron expressions (minute hour day-of-month month day-of-week) evaluated in an IANA time
 * zone with `Intl`, so schedules need no dependency and run on any host.
 *
 * Fields take `*`, numbers, ranges `a-b`, steps `*\/n` and `a-b/n`, and lists `a,b`. Months and days
 * also take names (`JAN`, `MON`); day-of-week 7 is Sunday, as 0 is. When both day fields are
 * restricted, a day matches either one, as in classic cron.
 */
export interface Cron {
  readonly source: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  /** Whether day-of-month and day-of-week were both restricted (either may match). */
  readonly eitherDay: boolean;
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const MINUTE = 60_000;
/** Far enough for any valid expression, including 29 February on a Monday. */
const SEARCH_DAYS = 366 * 28;

export class CronError extends Error {}

function parseField(field: string, min: number, max: number, names?: string[]): { values: Set<number>; star: boolean } {
  const values = new Set<number>();
  const value = (text: string): number => {
    const upper = text.toUpperCase();
    const named = names ? names.indexOf(upper) : -1;
    if (named >= 0) return named + (names === MONTHS ? 1 : 0);
    if (!/^\d+$/.test(text)) throw new CronError(`"${text}" is not a number`);
    const n = Number(text);
    if (n < min || n > max) throw new CronError(`${n} is outside ${min}-${max}`);
    return n;
  };
  for (const part of field.split(",")) {
    const [range, stepText, extra] = part.split("/");
    if (extra !== undefined || !range) throw new CronError(`"${part}" is not a valid field`);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new CronError(`"${stepText}" is not a valid step`);
    let from: number;
    let to: number;
    if (range === "*") {
      from = min;
      to = max;
    } else if (range.includes("-")) {
      const [a, b, more] = range.split("-");
      if (more !== undefined || !a || !b) throw new CronError(`"${range}" is not a valid range`);
      from = value(a);
      to = value(b);
      if (from > to) throw new CronError(`"${range}" runs backwards`);
    } else {
      from = value(range);
      to = stepText === undefined ? from : max;
    }
    for (let n = from; n <= to; n += step) values.add(n);
  }
  return { values, star: field === "*" || field.startsWith("*/") };
}

export function parseCron(source: string): Cron {
  const fields = source.trim().split(/\s+/);
  if (fields.length !== 5) throw new CronError("a cron expression has five fields: minute hour day month weekday");
  const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string];
  const where = (name: string, fn: () => { values: Set<number>; star: boolean }) => {
    try {
      return fn();
    } catch (error) {
      throw new CronError(`${name}: ${(error as Error).message}`);
    }
  };
  const days = where("day of month", () => parseField(day, 1, 31));
  const weekdays = where("day of week", () => parseField(weekday, 0, 7, WEEKDAYS));
  if (weekdays.values.delete(7)) weekdays.values.add(0);
  return {
    source: fields.join(" "),
    minutes: where("minute", () => parseField(minute, 0, 59)).values,
    hours: where("hour", () => parseField(hour, 0, 23)).values,
    days: days.values,
    months: where("month", () => parseField(month, 1, 12, MONTHS)).values,
    weekdays: weekdays.values,
    eitherDay: !days.star && !weekdays.star,
  };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    formatters.set(timeZone, format);
  }
  return format;
}

/** True if the host knows the IANA zone. */
export function isTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function wallTime(at: number, timeZone: string): WallTime {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(at)) if (part.type !== "literal") parts[part.type] = Number(part.value);
  return { year: parts.year!, month: parts.month!, day: parts.day!, hour: parts.hour! % 24, minute: parts.minute! };
}

function offsetAt(at: number, timeZone: string): number {
  const w = wallTime(at, timeZone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) - Math.floor(at / MINUTE) * MINUTE;
}

/** The instant a wall-clock time has in the zone, or undefined when a DST jump skips it. */
function instantOf(w: WallTime, timeZone: string): number | undefined {
  const guess = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  let at = guess - offsetAt(guess, timeZone);
  const second = guess - offsetAt(at, timeZone);
  if (second !== at) at = Math.min(at, second);
  const back = wallTime(at, timeZone);
  return back.hour === w.hour && back.minute === w.minute && back.day === w.day ? at : undefined;
}

const sorted = (set: ReadonlySet<number>) => [...set].sort((a, b) => a - b);

/** The first time strictly after `after` (ms) at which the expression fires in the zone. */
export function nextRun(cron: Cron, timeZone: string, after: number): number {
  const start = wallTime(after, timeZone);
  const hours = sorted(cron.hours);
  const minutes = sorted(cron.minutes);
  const dayStart = Date.UTC(start.year, start.month - 1, start.day);
  for (let offset = 0; offset < SEARCH_DAYS; offset++) {
    const date = new Date(dayStart + offset * 24 * 3600_000);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    if (!cron.months.has(month)) continue;
    const dayOk = cron.days.has(day);
    const weekdayOk = cron.weekdays.has(date.getUTCDay());
    if (cron.eitherDay ? !(dayOk || weekdayOk) : !(dayOk && weekdayOk)) continue;
    const today = offset === 0;
    for (const hour of hours) {
      if (today && hour < start.hour) continue;
      for (const minute of minutes) {
        if (today && hour === start.hour && minute <= start.minute) continue;
        const at = instantOf({ year, month, day, hour, minute }, timeZone);
        if (at !== undefined && at > after) return at;
      }
    }
  }
  throw new CronError(`"${cron.source}" never fires`);
}

/** The next `count` run times after `after`. */
export function nextRuns(cron: Cron, timeZone: string, after: number, count: number): number[] {
  const runs: number[] = [];
  let at = after;
  for (let i = 0; i < count; i++) {
    at = nextRun(cron, timeZone, at);
    runs.push(at);
  }
  return runs;
}

/** The shortest gap between the next runs, in minutes: the check behind a minimum interval. */
export function shortestGapMinutes(cron: Cron, timeZone: string, after: number, sample = 48): number {
  const runs = nextRuns(cron, timeZone, after, sample);
  let gap = Infinity;
  for (let i = 1; i < runs.length; i++) gap = Math.min(gap, (runs[i]! - runs[i - 1]!) / MINUTE);
  return gap;
}
