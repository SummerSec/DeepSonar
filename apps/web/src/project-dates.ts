import type { ListTimeRange } from "./api";

export type DateKey = "task_date" | "report_date" | "risk_date";
export type DateRange = { start: string; end: string };
export const datePresets = { today: "今天", week: "近 7 天", month: "近一个月" };

function localDay(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}-${String(date.getDate()).padStart(2, "0")}`;
}

export function presetDates(preset: keyof typeof datePresets, today = new Date()): DateRange {
  const start = new Date(today);
  if (preset === "week") start.setDate(today.getDate() - 6);
  if (preset === "month") {
    start.setDate(0);
    start.setDate(Math.min(today.getDate(), start.getDate()));
  }
  return { start: localDay(start), end: localDay(today) };
}

function isDay(value: string): boolean {
  return /^\d{4}-\d\d-\d\d$/.test(value) && value >= "0001-01-01" && value < "9999-12-31"
    && localDay(new Date(value + "T00:00:00")) === value;
}

export function readDates(value: string | null): DateRange | null {
  const [start, end, extra] = value?.split("..") ?? [];
  return extra == null && isDay(start) && isDay(end) && start <= end ? { start, end } : null;
}

export function timeQuery(range: DateRange | null): ListTimeRange | undefined {
  if (!range) return undefined;
  const from = new Date(range.start + "T00:00:00");
  const before = new Date(range.end + "T00:00:00");
  // Calendar increment, not a fixed 24 hours on a daylight saving change.
  before.setDate(before.getDate() + 1);
  // Some zones skip midnight on the end date, normalizing it to 01:00.
  before.setHours(0, 0, 0, 0);
  return { time_from: from.toISOString(), time_before: before.toISOString() };
}

export function writeDates(params: URLSearchParams, key: DateKey, range: DateRange | null) {
  const next = new URLSearchParams(params);
  if (range) next.set(key, range.start + ".." + range.end);
  else next.delete(key);
  if (key === "risk_date") next.delete("cursor");
  return next;
}
