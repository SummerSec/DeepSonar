/**
 * 单任务按轮次（Job）上下文增长与 Prompt Cache 命中率观测投影（#1580）。
 * - 严格复用既有 Gateway `job_usage_ledger` 口径，不新建第二套账本，不混写 Session usage；
 * - 仅作只读趋势观测，缺失读数或分母为零时返回 `null`，不伪造 0% 或增长率。
 */
import type { UsageLedgerRow } from "./usage.js";

export interface TaskContextCachePoint {
  round_index: number;
  job_id: string;
  first_observed_at: string;
  last_observed_at: string;
  requests: number;
  input_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  prompt_tokens: number;
  /** Prompt Cache 命中率：cache_read / (input + cache_read + cache_creation)；无 prompt token 时为 null。 */
  cache_hit_rate: number | null;
  /** 相比本任务首轮的 prompt_tokens 倍数；首轮为 1，首轮分母为 0 时为 null。 */
  context_growth_ratio: number | null;
}

export interface TaskContextCacheTrend {
  canvas_id: string;
  rounds: TaskContextCachePoint[];
  overall_cache_hit_rate: number | null;
  peak_prompt_tokens: number;
  /** 末轮相对首轮的上下文增长倍数（仅首末均有效且首轮 > 0 时计算）。 */
  overall_growth_ratio: number | null;
}

function roundRatio(num: number, den: number): number | null {
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return null;
  return Math.round((num / den) * 10_000) / 10_000;
}

/** 按 Job 聚合单画布的上下文增长与 Prompt Cache 命中率（仅统计 main workload）。 */
export function buildTaskContextCacheTrend(
  canvasId: string,
  rows: readonly UsageLedgerRow[],
): TaskContextCacheTrend {
  const byJob = new Map<
    string,
    {
      job_id: string;
      first_observed_at: string;
      last_observed_at: string;
      requests: number;
      input_tokens: number;
      cache_read_input_tokens: number;
      cache_creation_input_tokens: number;
    }
  >();

  for (const row of rows) {
    if (row.canvas_id !== canvasId) continue;
    if ((row.workload ?? "main") !== "main") continue;
    const prev = byJob.get(row.job_id);
    if (!prev) {
      byJob.set(row.job_id, {
        job_id: row.job_id,
        first_observed_at: row.observed_at,
        last_observed_at: row.observed_at,
        requests: 1,
        input_tokens: Math.max(0, row.input_tokens),
        cache_read_input_tokens: Math.max(0, row.cache_read_input_tokens),
        cache_creation_input_tokens: Math.max(0, row.cache_creation_input_tokens),
      });
    } else {
      if (row.observed_at < prev.first_observed_at) prev.first_observed_at = row.observed_at;
      if (row.observed_at > prev.last_observed_at) prev.last_observed_at = row.observed_at;
      prev.requests += 1;
      prev.input_tokens += Math.max(0, row.input_tokens);
      prev.cache_read_input_tokens += Math.max(0, row.cache_read_input_tokens);
      prev.cache_creation_input_tokens += Math.max(0, row.cache_creation_input_tokens);
    }
  }

  const ordered = [...byJob.values()].sort(
    (a, b) => a.first_observed_at.localeCompare(b.first_observed_at) || a.job_id.localeCompare(b.job_id),
  );
  const firstPrompt =
    ordered.length > 0
      ? ordered[0]!.input_tokens + ordered[0]!.cache_read_input_tokens + ordered[0]!.cache_creation_input_tokens
      : 0;

  let totalPrompt = 0;
  let totalCacheRead = 0;
  let peakPrompt = 0;
  const rounds: TaskContextCachePoint[] = ordered.map((entry, idx) => {
    const promptTokens =
      entry.input_tokens + entry.cache_read_input_tokens + entry.cache_creation_input_tokens;
    totalPrompt += promptTokens;
    totalCacheRead += entry.cache_read_input_tokens;
    if (promptTokens > peakPrompt) peakPrompt = promptTokens;
    return {
      round_index: idx + 1,
      job_id: entry.job_id,
      first_observed_at: entry.first_observed_at,
      last_observed_at: entry.last_observed_at,
      requests: entry.requests,
      input_tokens: entry.input_tokens,
      cache_read_input_tokens: entry.cache_read_input_tokens,
      cache_creation_input_tokens: entry.cache_creation_input_tokens,
      prompt_tokens: promptTokens,
      cache_hit_rate: roundRatio(entry.cache_read_input_tokens, promptTokens),
      context_growth_ratio: idx === 0 ? (promptTokens > 0 ? 1 : null) : roundRatio(promptTokens, firstPrompt),
    };
  });

  const lastPrompt = rounds.length > 0 ? rounds[rounds.length - 1]!.prompt_tokens : 0;
  return {
    canvas_id: canvasId,
    rounds,
    overall_cache_hit_rate: roundRatio(totalCacheRead, totalPrompt),
    peak_prompt_tokens: peakPrompt,
    overall_growth_ratio: rounds.length > 0 ? roundRatio(lastPrompt, firstPrompt) : null,
  };
}
