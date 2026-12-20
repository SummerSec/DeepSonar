import {
  OFFICIAL_RATE_LIMIT_DEFAULT_BACKOFF_MS,
  OFFICIAL_RATE_LIMIT_MAX_SAFE_EPOCH_MS,
  type OfficialCatalogError,
} from "./official-catalog-release.js";

export interface SkillSourceRateLimitWindow {
  untilMs: number;
  warnedWindowUntilMs: number | null;
  sourceName?: string;
  pausedAutoCheck?: boolean;
}

/** 启动与周期自动检查在同一进程内共享每个来源的退避时间。 */
export const defaultRateLimitWindows = new Map<string, SkillSourceRateLimitWindow>();

export function computeRateLimitWindow(error: OfficialCatalogError, nowMs: number): { untilMs: number; pausedAutoCheck: boolean } {
  if (error.pauseAutoCheck === true) {
    return { untilMs: Number.POSITIVE_INFINITY, pausedAutoCheck: true };
  }
  const parsedNext = error.nextCheckAt ? Date.parse(error.nextCheckAt) : NaN;
  if (Number.isFinite(parsedNext) && parsedNext > nowMs) {
    if (parsedNext <= OFFICIAL_RATE_LIMIT_MAX_SAFE_EPOCH_MS) {
      return { untilMs: Math.max(nowMs + 1_000, Math.ceil(parsedNext)), pausedAutoCheck: false };
    }
    return { untilMs: Number.POSITIVE_INFINITY, pausedAutoCheck: true };
  }
  if (typeof error.retryAfterMs === "number" && error.retryAfterMs > 0) {
    const targetMs = nowMs + error.retryAfterMs;
    if (Number.isFinite(targetMs) && targetMs <= OFFICIAL_RATE_LIMIT_MAX_SAFE_EPOCH_MS) {
      return { untilMs: Math.max(nowMs + 1_000, Math.ceil(targetMs)), pausedAutoCheck: false };
    }
    return { untilMs: Number.POSITIVE_INFINITY, pausedAutoCheck: true };
  }
  return { untilMs: nowMs + OFFICIAL_RATE_LIMIT_DEFAULT_BACKOFF_MS, pausedAutoCheck: false };
}
