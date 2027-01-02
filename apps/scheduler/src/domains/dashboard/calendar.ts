export const DASHBOARD_CALENDAR_TIMEZONE = "Asia/Shanghai";
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export interface DashboardWindow {
  now: Date;
  todayStart: Date;
  last7Start: Date;
  days: string[];
}

export function shanghaiYmd(date: Date): string {
  return new Date(date.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function shanghaiStartUtc(ymd: string): Date {
  return new Date(`${ymd}T00:00:00+08:00`);
}

export function shiftYmd(ymd: string, deltaDays: number): string {
  return shanghaiYmd(new Date(shanghaiStartUtc(ymd).getTime() + deltaDays * 86_400_000));
}

export function dashboardWindow(now: Date = new Date()): DashboardWindow {
  const today = shanghaiYmd(now);
  const days = Array.from({ length: 7 }, (_, index) => shiftYmd(today, index - 6));
  return {
    now,
    todayStart: shanghaiStartUtc(today),
    last7Start: shanghaiStartUtc(days[0]!),
    days,
  };
}

export function inRange(iso: string | null | undefined, start: Date, end: Date): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= start.getTime() && ms <= end.getTime();
}

export function dayKey(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? shanghaiYmd(new Date(ms)) : null;
}
