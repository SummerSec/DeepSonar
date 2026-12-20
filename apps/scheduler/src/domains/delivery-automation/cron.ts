/**
 * Deterministic 5-field cron evaluator with IANA timezone & misfire grace support (#1689).
 * Uses Node built-in Intl.DateTimeFormat (zero external timezone/cron packages).
 */

import type { DeliveryBatchMode } from "@deepsonar/shared-types";

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

const MAX_SCAN_MINUTES = 4 * 366 * 24 * 60;
const MAX_MISSED_SLOTS_RECORDED = 5;

function parseField(raw: string, min: number, max: number, normalizeSeven = false): { values: Set<number>; wildcard: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("cron 字段不能为空");
  const wildcard = trimmed === "*";
  const values = new Set<number>();

  for (const segment of trimmed.split(",")) {
    const part = segment.trim();
    if (!part) throw new Error(`无效 cron 片段：${raw}`);
    const stepParts = part.split("/");
    if (stepParts.length > 2) throw new Error(`无效 cron 步进：${part}`);
    const [rangePart, stepRaw] = stepParts;
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`cron 步进必须为正整数：${part}`);
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) throw new Error(`无效 cron 区间：${part}`);
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
        throw new Error(`无效 cron 区间：${part}`);
      }
    } else {
      const single = Number(rangePart);
      if (!Number.isInteger(single)) throw new Error(`无效 cron 数值：${part}`);
      start = single;
      end = stepRaw === undefined ? single : max;
    }

    if (start < min || end > max) {
      throw new Error(`cron 数值超出范围 [${min}, ${max}]：${part}`);
    }
    for (let current = start; current <= end; current += step) {
      values.add(normalizeSeven && current === 7 ? 0 : current);
    }
  }
  if (values.size === 0) throw new Error(`cron 字段未匹配任何值：${raw}`);
  return { values, wildcard };
}

export function parseCronExpression(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error("cron_expr 必须为标准 5 段表达式（分 时 日 月 周）");
  }
  const minute = parseField(fields[0], 0, 59);
  const hour = parseField(fields[1], 0, 23);
  const dom = parseField(fields[2], 1, 31);
  const month = parseField(fields[3], 1, 12);
  const dow = parseField(fields[4], 0, 7, true);
  return {
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  };
}

export function assertValidTimeZone(timezone: string): string {
  const trimmed = timezone.trim();
  if (!trimmed) throw new Error("timezone 不能为空");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
  } catch {
    throw new Error(`不支持的 IANA 时区：${trimmed}`);
  }
  return trimmed;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  dayOfWeek: number;
  hour: number;
  minute: number;
}

export function zonedParts(date: Date, timezone: string): ZonedDateParts {
  const parts = getFormatter(timezone).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dayOfWeek = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "weekday") dayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { year, month, day, dayOfWeek, hour, minute };
}

function matchesCron(parsed: ParsedCron, parts: ZonedDateParts): boolean {
  if (!parsed.months.has(parts.month)) return false;
  if (!parsed.hours.has(parts.hour)) return false;
  if (!parsed.minutes.has(parts.minute)) return false;
  const domMatch = parsed.daysOfMonth.has(parts.day);
  const dowMatch = parsed.daysOfWeek.has(parts.dayOfWeek);
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  // Standard Vixie cron: if both DOM and DOW are restricted, either match fires.
  return domMatch || dowMatch;
}

/**
 * Find the earliest UTC instant strictly AFTER `after` matching `cronExpr` in `timezone`.
 * Scans at minute granularity (and jumps entire non-matching hours/days for speed).
 */
export function nextCronOccurrence(cronExpr: string, timezone: string, after: Date): Date {
  const parsed = parseCronExpression(cronExpr);
  const tz = assertValidTimeZone(timezone);
  // Start at the next whole minute boundary strictly after `after`.
  const startMs = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  let cursorMs = startMs;
  const limitMs = startMs + MAX_SCAN_MINUTES * 60_000;

  while (cursorMs <= limitMs) {
    const parts = zonedParts(new Date(cursorMs), tz);
    if (!parsed.months.has(parts.month)) {
      // Jump ahead by 1 day (minus current hour/minute, staying safe across DST).
      cursorMs += 24 * 60 * 60_000;
      continue;
    }
    const domMatch = parsed.daysOfMonth.has(parts.day);
    const dowMatch = parsed.daysOfWeek.has(parts.dayOfWeek);
    const dayOk = parsed.domWildcard && parsed.dowWildcard
      ? true
      : parsed.domWildcard
        ? dowMatch
        : parsed.dowWildcard
          ? domMatch
          : domMatch || dowMatch;
    if (!dayOk) {
      // Jump safely to near next day without risking skipping DST transition midnight.
      const remainingMinutesInDay = Math.max(1, (23 - parts.hour) * 60 + (60 - parts.minute) - 60);
      cursorMs += Math.min(remainingMinutesInDay, 60) * 60_000;
      continue;
    }
    if (!parsed.hours.has(parts.hour)) {
      const remainingMinutesInHour = Math.max(1, 60 - parts.minute);
      cursorMs += remainingMinutesInHour * 60_000;
      continue;
    }
    if (matchesCron(parsed, parts)) {
      return new Date(cursorMs);
    }
    cursorMs += 60_000;
  }
  throw new Error(`cron_expr 在未来 4 年内无合法触发时刻：${cronExpr}`);
}

export interface DueCronSlotsResult {
  /** At most one latest due slot within misfireGraceSeconds; null if none or expired. */
  dueSlot: Date | null;
  /** Up to 5 most recent missed slots (chronological) for explicit missed_slot receipts. */
  missedSlots: Date[];
  /** Total number of missed slots since sinceExclusive (may exceed missedSlots.length). */
  totalMissedCount: number;
  /** Next future scheduled instant strictly after `now`. */
  nextFireAt: Date;
}

/**
 * Evaluate due slots in (sinceExclusive, now] without burst catch-up (#1689).
 * - Earlier slots before the latest due slot are always classified as missed.
 * - The latest slot L <= now fires ONLY when (now - L) <= misfireGraceSeconds * 1000.
 *   When misfireGraceSeconds === 0, only exact-minute slots (now - L === 0) fire.
 */
export function enumerateDueCronSlots(input: {
  cronExpr: string;
  timezone: string;
  sinceExclusive: Date;
  now: Date;
  misfireGraceSeconds: number;
}): DueCronSlotsResult {
  const parsed = parseCronExpression(input.cronExpr);
  const tz = assertValidTimeZone(input.timezone);
  const graceMs = Math.max(0, input.misfireGraceSeconds) * 1000;
  const nowMs = input.now.getTime();
  const nextFireAt = nextCronOccurrence(input.cronExpr, tz, input.now);

  // Collect slots in (sinceExclusive, now]. Cap enumeration to prevent CPU DoS on huge downtime.
  const allDue: Date[] = [];
  let totalFound = 0;
  let cursor = input.sinceExclusive;
  const MAX_ITERATIONS = 5000;
  let iterations = 0;

  // For massive downtime (> 30 days), fast-forward near now so we don't spin millions of iterations.
  const maxBackScanMs = 30 * 24 * 60 * 60_000;
  let fastForwarded = false;
  if (nowMs - cursor.getTime() > maxBackScanMs) {
    cursor = new Date(nowMs - maxBackScanMs);
    fastForwarded = true;
  }

  while (iterations < MAX_ITERATIONS) {
    iterations++;
    let next: Date;
    try {
      next = nextCronOccurrence(input.cronExpr, tz, cursor);
    } catch {
      break;
    }
    if (next.getTime() > nowMs) break;
    totalFound++;
    allDue.push(next);
    if (allDue.length > MAX_MISSED_SLOTS_RECORDED + 1) {
      allDue.shift();
    }
    cursor = next;
    // Double-check matchesCron to keep parsed referenced and avoid lint issues.
    if (!matchesCron(parsed, zonedParts(next, tz))) break;
  }

  if (totalFound === 0) {
    return {
      dueSlot: null,
      missedSlots: [],
      totalMissedCount: fastForwarded ? 1 : 0,
      nextFireAt,
    };
  }

  const latest = allDue[allDue.length - 1];
  const lagMs = nowMs - latest.getTime();
  if (lagMs <= graceMs) {
    const missed = allDue.slice(0, -1);
    const totalMissed = Math.max(0, totalFound - 1) + (fastForwarded ? 1 : 0);
    return {
      dueSlot: latest,
      missedSlots: missed.slice(-MAX_MISSED_SLOTS_RECORDED),
      totalMissedCount: totalMissed,
      nextFireAt,
    };
  }

  const totalMissed = totalFound + (fastForwarded ? 1 : 0);
  return {
    dueSlot: null,
    missedSlots: allDue.slice(-MAX_MISSED_SLOTS_RECORDED),
    totalMissedCount: totalMissed,
    nextFireAt,
  };
}

/** Format ISO-8601 week (YYYY-Www) or calendar date (YYYY-MM-DD) in rule timezone. */
export function formatDeliveryBatch(
  mode: DeliveryBatchMode,
  staticBatch: string | undefined,
  at: Date,
  timezone: string,
): string | null {
  if (mode === "static") {
    return staticBatch?.trim() ? staticBatch.trim() : null;
  }
  const tz = assertValidTimeZone(timezone);
  const parts = zonedParts(at, tz);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (mode === "iso_date") {
    return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
  }
  // ISO-8601 week calculation from local calendar date.
  const utcDate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const dayNum = utcDate.getUTCDay() || 7;
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utcDate.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((utcDate.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${utcDate.getUTCFullYear()}-W${pad2(weekNo)}`;
}

/** Safe literal {{key}} placeholder substitution; never evaluates expressions. */
export function renderAutomationTemplate(
  template: string,
  variables: Record<string, string | null | undefined>,
  maxLength: number,
): string {
  const rendered = template.replace(/\{\{([a-z0-9_]+)\}\}/gi, (_match, key: string) => {
    const value = variables[key];
    return value !== undefined && value !== null && value.length > 0 ? value : "";
  }).trim();
  const fallback = rendered.length > 0 ? rendered : template.trim();
  return fallback.length <= maxLength ? fallback : fallback.slice(0, maxLength);
}
