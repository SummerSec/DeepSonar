/**
 * #954：模块源保鲜。
 *
 * 刷新是**周期行为**，不是启动副作用：启动同步（`DEEPSONAR_SKILL_SOURCE_BOOT_SYNC`）
 * 只管进程起来那一次，周期性一致性由本模块的定时器保证。两者都为 0 / false 时，
 * 模块源只能靠人工 `POST /skill-sources/:id/sync` 更新，启动时明确 warn。
 *
 * 设计边界：
 * - Only refresh trusted+enabled sources; different bytes stage a candidate, never publish.
 * - Same-source manual/boot/scheduled work shares the service's cross-instance session lock.
 * - A matching remote SHA skips clone only with healthy CAS evidence. Only the exact
 *   effective live manifest may advance live synced_at; pending candidates cannot refresh it.
 */
import { config } from "./config.js";
import { sql } from "./db.js";
import { inc } from "./metrics.js";
import { skillSourceAgeSeconds } from "./skill-freshness.js";
import { probeSkillSourceRemoteHead } from "./skill-source-drift.js";
import { runWithTimeout, syncSkillSource } from "./skill-sources.js";
import {
  OFFICIAL_RATE_LIMIT_DEFAULT_BACKOFF_MS,
  OFFICIAL_RATE_LIMIT_MAX_SAFE_EPOCH_MS,
  OfficialCatalogError,
} from "./domains/skill-source/official-catalog-release.js";

export interface SkillSourceRefreshTarget {
  id: string;
  name: string;
  repo_url: string;
  branch: string;
  last_commit_sha: string | null;
}

export interface SkillSourceSyncOutcome {
  modules: number;
  changed: boolean;
  skipped: boolean;
  candidate_hash?: string | null;
}

export type SkillSourceRefreshStatus = "unchanged" | "updated" | "failed";

export interface SkillSourceRefreshOutcome {
  source_id: string;
  source: string;
  status: SkillSourceRefreshStatus;
  modules: number | null;
  attempts: number;
  error: string | null;
  /** Observation only; neither updated nor unchanged means a candidate was published. */
  source_update_pending?: boolean;
  /** Earliest next retry timestamp (ISO-8601) when backed off due to upstream rate limit. */
  next_check_at?: string | null;
  /** True when the pass skipped downloading because an active rate-limit window had not expired. */
  skipped_rate_limit?: boolean;
  /** True when an unrepresentable upstream reset window paused automatic checks for this source. */
  auto_check_paused?: boolean;
}

export interface SkillSourceRateLimitWindow {
  untilMs: number;
  warnedWindowUntilMs: number | null;
  sourceName?: string;
  pausedAutoCheck?: boolean;
}

export interface SkillSourceRefreshDeps {
  listSources?: () => Promise<SkillSourceRefreshTarget[]>;
  sync?: (
    id: string,
    syncedBy: string,
    signal: AbortSignal,
  ) => Promise<SkillSourceSyncOutcome>;
  probe?: (input: {
    repoUrl: string;
    branch: string;
    signal?: AbortSignal;
  }) => Promise<string | null>;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  warn?: (message: string) => void;
  now?: () => number;
  rateLimitWindows?: Map<string, SkillSourceRateLimitWindow>;
}

const DEFAULT_RETRY_DELAYS_MS = [5_000, 15_000] as const;
const defaultRateLimitWindows = new Map<string, SkillSourceRateLimitWindow>();
/** 连续失败到该次数即视为需要人工介入的告警条件。 */
export const SKILL_SOURCE_FAILURE_ALERT_THRESHOLD = 3;

const SAFE_SYNC_ERRORS = new Set(["sync_failed", "sync_cancelled", "source_changed", "source_disabled", "manifest_invalid", "lock_lost"]);
function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (SAFE_SYNC_ERRORS.has(message) || /^official_(release_unverified|download_failed|rate_limited|response_too_large|digest_invalid|format_invalid|version_conflict|check_timeout)$/.test(message)) return message;
  if (/ 在 [0-9]+ms 后超时$/.test(message)) return "sync_timeout";
  return "sync_failed";
}

function defaultListSources(): Promise<SkillSourceRefreshTarget[]> {
  return (async () => {
    const rows = await sql`
      SELECT id, name, repo_url, branch, last_commit_sha FROM skill_sources
      WHERE enabled = true AND trust_status = 'trusted' AND auto_update <> 'off'
      ORDER BY created_at ASC, id ASC`;
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      repo_url: String(row.repo_url),
      branch: String(row.branch),
      last_commit_sha: typeof row.last_commit_sha === "string" ? row.last_commit_sha : null,
    }));
  })();
}

const defaultSleep = (ms: number): Promise<void> => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref();
});

interface RefreshContext {
  sync: (id: string, syncedBy: string, signal: AbortSignal) => Promise<SkillSourceSyncOutcome>;
  timeoutMs: number;
  maxAttempts: number;
  delays: readonly number[];
  sleep: (ms: number) => Promise<void>;
  warn: (message: string) => void;
  now: () => number;
  rateLimitWindows: Map<string, SkillSourceRateLimitWindow>;
  signal?: AbortSignal;
}

function computeRateLimitWindow(error: OfficialCatalogError, nowMs: number): { untilMs: number; pausedAutoCheck: boolean } {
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

/** 单源刷新：有界重试后落成三态（unchanged / updated / failed）。 */
async function refreshOneSource(
  source: SkillSourceRefreshTarget,
  ctx: RefreshContext,
): Promise<SkillSourceRefreshOutcome> {
  const nowMs = ctx.now();
  const activeWindow = ctx.rateLimitWindows.get(source.id);
  if (activeWindow) {
    if (nowMs < activeWindow.untilMs) {
      return {
        source_id: source.id,
        source: source.name,
        status: "failed",
        modules: null,
        attempts: 0,
        error: "official_rate_limited",
        next_check_at: Number.isFinite(activeWindow.untilMs) ? new Date(activeWindow.untilMs).toISOString() : null,
        skipped_rate_limit: true,
        ...(activeWindow.pausedAutoCheck ? { auto_check_paused: true } : {}),
      };
    }
    ctx.rateLimitWindows.delete(source.id);
  }
  let attempts = 0;
  let lastError: string | null = null;
  while (attempts < ctx.maxAttempts) {
    attempts += 1;
    try {
      const settled = await runWithTimeout(
        (signal) => ctx.sync(source.id, "scheduled", signal),
        ctx.timeoutMs,
        `skill-source ${source.name} scheduled sync`,
        ctx.signal,
      );
      ctx.rateLimitWindows.delete(source.id);
      const status: SkillSourceRefreshStatus = settled.skipped || !settled.changed ? "unchanged" : "updated";
      const catalogState = typeof settled.candidate_hash === "string" ? "candidate_pending"
        : settled.candidate_hash === null ? "live_verified" : "unknown";
      console.log(
        `[skills] scheduled sync source=${source.name} status=${status} catalog=${catalogState} live_publication_changed=${settled.changed && settled.candidate_hash === null} modules=${settled.modules} attempts=${attempts}`,
      );
      return {
        source_id: source.id,
        source: source.name,
        status,
        modules: settled.modules,
        attempts,
        error: null,
        ...(settled.candidate_hash !== undefined ? { source_update_pending: typeof settled.candidate_hash === "string" } : {}),
      };
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      lastError = errorMessage(error);
      inc("deepsonar_skill_source_sync_failures_total", { source: source.name, reason: lastError });
      if (error instanceof OfficialCatalogError && error.code === "official_rate_limited") {
        const { untilMs, pausedAutoCheck } = computeRateLimitWindow(error, ctx.now());
        const nextCheckAt = Number.isFinite(untilMs) ? new Date(untilMs).toISOString() : null;
        const prev = ctx.rateLimitWindows.get(source.id);
        const alreadyWarned = prev?.warnedWindowUntilMs === untilMs;
        ctx.rateLimitWindows.set(source.id, {
          untilMs,
          warnedWindowUntilMs: untilMs,
          sourceName: source.name,
          pausedAutoCheck,
        });
        if (!alreadyWarned) {
          ctx.warn(
            pausedAutoCheck
              ? `[skills] 模块源 ${source.name} 触发上游限流（official_rate_limited），上游返回的限流重置时间无法安全表示；已保留已批准目录并暂停该源自动检查，不影响其他模块源`
              : `[skills] 模块源 ${source.name} 触发上游限流（official_rate_limited），将在 ${nextCheckAt} 后恢复检查；当前已批准目录保持不变`,
          );
        }
        return {
          source_id: source.id,
          source: source.name,
          status: "failed",
          modules: null,
          attempts,
          error: "official_rate_limited",
          next_check_at: nextCheckAt,
          ...(pausedAutoCheck ? { auto_check_paused: true } : {}),
        };
      }
      ctx.warn(
        `[skills] 模块源 ${source.name} 周期刷新失败（attempt ${attempts}/${ctx.maxAttempts}）: ${lastError}`,
      );
      if (attempts < ctx.maxAttempts) await ctx.sleep(ctx.delays[Math.min(attempts - 1, ctx.delays.length - 1)] ?? 15_000);
    }
  }
  if (attempts >= SKILL_SOURCE_FAILURE_ALERT_THRESHOLD) {
    ctx.warn(
      `[skills][alert] 模块源 ${source.name} 连续 ${attempts} 次刷新失败，需要人工检查（${lastError ?? "unknown"}）`,
    );
  }
  return {
    source_id: source.id,
    source: source.name,
    status: "failed",
    modules: null,
    attempts,
    error: lastError,
  };
}

/** 一轮周期刷新：逐源串行，单源有界重试；单个源失败不影响其它源。 */
export async function refreshTrustedSkillSourcesOnce(
  deps: SkillSourceRefreshDeps = {},
): Promise<SkillSourceRefreshOutcome[]> {
  const listSources = deps.listSources ?? defaultListSources;
  const sync = deps.sync ?? ((id: string, syncedBy: string, signal: AbortSignal) =>
    syncSkillSource(id, syncedBy, signal, {
      skipIfUnchanged: true,
      probeHead: deps.probe ?? probeSkillSourceRemoteHead,
    }));
  const ctx: RefreshContext = {
    sync,
    timeoutMs: deps.timeoutMs ?? config.skillSources.refreshTimeoutSec * 1000,
    maxAttempts: Math.max(1, deps.maxAttempts ?? 3),
    delays: deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
    sleep: deps.sleep ?? defaultSleep,
    warn: deps.warn ?? ((message: string) => console.warn(message)),
    now: deps.now ?? Date.now,
    rateLimitWindows: deps.rateLimitWindows ?? defaultRateLimitWindows,
    signal: deps.signal,
  };
  const sources = await listSources();
  const outcomes: SkillSourceRefreshOutcome[] = [];
  for (const source of sources) {
    if (deps.signal?.aborted) break;
    outcomes.push(await refreshOneSource(source, ctx));
  }
  return outcomes;
}

function isInActiveRateLimitWindow(
  row: { id?: string; name: string },
  nowMs: number,
  rateLimitWindows?: ReadonlyMap<string, SkillSourceRateLimitWindow>,
): boolean {
  if (!rateLimitWindows || rateLimitWindows.size === 0) return false;
  if (row.id) {
    const byId = rateLimitWindows.get(row.id);
    if (byId) return nowMs < byId.untilMs;
  }
  for (const window of rateLimitWindows.values()) {
    if (window.sourceName === row.name && nowMs < window.untilMs) return true;
  }
  return false;
}

/**
 * 陈旧告警：`age > 2 × refreshIntervalSec` 的 trusted+enabled 源打 warn。
 * 阈值与指标 `deepsonar_skill_source_age_seconds` 同源（都以 `synced_at` 为准），
 * 便于「指标告警」和「日志告警」给出同一个判断。
 * 处于有效限流退避窗口内的源保留真实 `stale` 目录年龄统计，但在同一限流窗口内不重复发 `[skills][alert]` 人工告警。
 */
export async function warnStaleSkillSources(input: {
  intervalSec: number;
  db?: typeof sql;
  warn?: (message: string) => void;
  now?: () => number;
  rateLimitWindows?: ReadonlyMap<string, SkillSourceRateLimitWindow>;
}): Promise<{ stale: string[]; checked: number }> {
  const db = input.db ?? sql;
  const warn = input.warn ?? ((message: string) => console.warn(message));
  const now = input.now ?? Date.now;
  const nowMs = now();
  const rows = await db`
    SELECT id, name, synced_at FROM skill_sources
    WHERE enabled = true AND trust_status = 'trusted'
    ORDER BY name ASC` as Array<{ id?: string; name: string; synced_at: string | Date | null }>;
  const thresholdSec = Math.max(1, input.intervalSec) * 2;
  const stale: string[] = [];
  for (const row of rows) {
    const ageSec = skillSourceAgeSeconds(row.synced_at, nowMs);
    if (ageSec !== null && ageSec <= thresholdSec) continue;
    stale.push(row.name);
    if (isInActiveRateLimitWindow(row, nowMs, input.rateLimitWindows)) continue;
    warn(
      `[skills][alert] 模块源 ${row.name} 的已批准目录 ${
        ageSec === null ? "从未成功同步" : `已 ${Math.round(ageSec)}s 未刷新`
      }（告警阈值 ${thresholdSec}s = 2×refreshIntervalSec）`,
    );
  }
  return { stale, checked: rows.length };
}

/** 执行完整一轮周期刷新与陈旧告警检查，共享同一份限流退避窗口与时钟。 */
export async function runSkillSourceRefreshPass(deps: SkillSourceRefreshDeps & {
  intervalSec: number;
  runStaleAlert?: boolean;
  staleDb?: typeof sql;
}): Promise<{ outcomes: SkillSourceRefreshOutcome[]; stale: { stale: string[]; checked: number } | null }> {
  const now = deps.now ?? Date.now;
  const rateLimitWindows = deps.rateLimitWindows ?? defaultRateLimitWindows;
  const outcomes = await refreshTrustedSkillSourcesOnce({ ...deps, now, rateLimitWindows });
  const stale = deps.runStaleAlert !== false
    ? await warnStaleSkillSources({
      intervalSec: deps.intervalSec,
      db: deps.staleDb,
      warn: deps.warn,
      now,
      rateLimitWindows,
    })
    : null;
  return { outcomes, stale };
}

/** 启动校验：启动同步与周期刷新全关时明确 warn（不阻塞启动）。 */
export function warnIfSkillSourcesNeverRefresh(input: {
  bootSync: boolean;
  refreshIntervalSec: number;
  warn?: (message: string) => void;
}): boolean {
  if (input.bootSync || input.refreshIntervalSec > 0) return false;
  const warn = input.warn ?? ((message: string) => console.warn(message));
  warn(
    "[boot] 模块源既没有启动同步也没有周期刷新（DEEPSONAR_SKILL_SOURCE_BOOT_SYNC=false 且 " +
      "DEEPSONAR_SKILL_SOURCE_REFRESH_INTERVAL_SEC=0）：仅人工检查候选，发布仍需显式审批",
  );
  return true;
}

/**
 * 注册周期刷新定时器。与 boot sync 相互独立；`intervalSec <= 0` 表示关闭。
 * 单轮未结束时不会重入，停止时中止正在进行的一轮。
 */
export function startSkillSourceRefreshLoop(deps: SkillSourceRefreshDeps & {
  intervalSec?: number;
  enabled?: boolean;
  runStaleAlert?: boolean;
  staleDb?: typeof sql;
} = {}): () => void {
  const intervalSec = deps.intervalSec ?? config.skillSources.refreshIntervalSec;
  const enabled = deps.enabled ?? true;
  if (!enabled || intervalSec <= 0) {
    console.log("[skills] 周期刷新未启用（DEEPSONAR_SKILL_SOURCE_REFRESH_INTERVAL_SEC=0）");
    return () => {};
  }
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const rateLimitWindows = deps.rateLimitWindows ?? defaultRateLimitWindows;
  const controller = new AbortController();
  let running = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const pass = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await runSkillSourceRefreshPass({
        ...deps,
        intervalSec,
        rateLimitWindows,
        signal: controller.signal,
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        warn(`[skills] 周期刷新本轮失败（不影响调度主循环）: ${errorMessage(error)}`);
      }
    } finally {
      running = false;
    }
  };

  // 不在启动瞬间跑第一轮：启动同步（若开启）正在克隆同一批源，立刻再跑会并发写同一行。
  // 首轮在第一个周期到达时开始；关掉启动同步时也最多等一个 refreshIntervalSec。
  timer = setInterval(() => void pass(), intervalSec * 1000);
  timer.unref?.();
  console.log(`[skills] 模块源周期刷新已启用：每 ${intervalSec}s 检查一次`);

  return () => {
    stopped = true;
    if (timer) clearInterval(timer);
    controller.abort(new Error("模块源周期刷新已停止"));
  };
}