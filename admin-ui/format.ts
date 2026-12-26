import cronstrue from "cronstrue";
import type { ScheduleRunView, ScheduleView, TriggerRunView } from "./api.js";

export function cronText(cron: string): string | undefined {
  try {
    return cronstrue.toString(cron, { use24HourTimeFormat: true });
  } catch {
    return undefined;
  }
}

export function timingText(schedule: ScheduleView): string {
  if (schedule.cron) return cronText(schedule.cron) ?? schedule.cron;
  if (schedule.everyMinutes) return `Every ${Math.round(schedule.everyMinutes / 60)} hours`;
  return "—";
}

export function formatTime(iso: string | null, timeZone?: string | null): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(iso));
}

export const formatDay = (iso: string): string => new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" }).format(new Date(iso));

/** Without the weekday and year, for places that show many times. */
export function formatShort(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
}

export function formatSeconds(value: number, digits = 0): string {
  if (value < 59.5) return `${Number(value.toFixed(digits))} s`;
  const seconds = Math.round(value);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

export function formatDuration(run: Pick<ScheduleRunView, "startedAt" | "finishedAt">): string {
  if (!run.finishedAt) return "—";
  return formatSeconds(Math.max(0, Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000);
}

export function formatAgo(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const [value, unit] = seconds < 60 ? [seconds, "second"] : seconds < 3600 ? [Math.floor(seconds / 60), "minute"] : seconds < 86_400 ? [Math.floor(seconds / 3600), "hour"] : [Math.floor(seconds / 86_400), "day"];
  return `${value} ${unit}${value === 1 ? "" : "s"} ago`;
}

export const SOURCES: Record<ScheduleView["source"], string> = { code: "In code", api: "Made here", chat: "From chat" };

export const EFFORTS: Record<string, string> = { none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

export const effortText = (effort: string | null): string => (effort === null ? "Model default" : (EFFORTS[effort] ?? effort));

export const STATUSES: Record<ScheduleRunView["status"] | TriggerRunView["status"], string> = {
  running: "Running",
  answered: "Answered",
  posted: "Posted",
  quiet: "Nothing to report",
  refused: "Refused",
  failed: "Failed",
};

export const PRESETS = [
  { label: "Every hour", cron: "0 * * * *" },
  { label: "Daily 09:00", cron: "0 9 * * *" },
  { label: "Weekdays 09:00", cron: "0 9 * * 1-5" },
  { label: "Mondays 09:00", cron: "0 9 * * 1" },
];

export const TIME_ZONES = Intl.supportedValuesOf("timeZone");
