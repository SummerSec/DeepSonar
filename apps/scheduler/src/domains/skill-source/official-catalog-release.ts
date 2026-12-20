import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { parseOfficialCatalog, type OfficialCatalog } from "./official-catalog.js";

const REPO = "SummerSec/DeepSonar";
const REPO_ID = 1242501120;
const WORKFLOW_ID = 325183280;
const GITHUB_ACTIONS_ID = 41898282;
const CATALOG_PATH = "agent-harness/official-skill-catalog.json";
const BUNDLED_SHA256 = "3a5d5099a346e0240bd156ea8d1acf4974bab3682c13da1de55239cfbcfb2f49";
const MAX_BYTES = 2 * 1024 * 1024;
/** 缺少或收到过期/非时间值时的本地有界默认退避（15 分钟）。 */
export const OFFICIAL_RATE_LIMIT_DEFAULT_BACKOFF_MS = 15 * 60_000;
/** 标准 4 位年份 ISO-8601 可安全表示的最大 epoch 毫秒值（9999-12-31T23:59:59.999Z）。 */
export const OFFICIAL_RATE_LIMIT_MAX_SAFE_EPOCH_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export type OfficialCatalogErrorCode = "official_release_unverified" | "official_download_failed"
  | "official_rate_limited" | "official_response_too_large"
  | "official_digest_invalid" | "official_format_invalid" | "official_version_conflict" | "official_check_timeout";
export type OfficialCatalogErrorDetail = "rate_limited" | "http_error" | "network_error" | "empty_body" | "response_too_large";
export interface OfficialCatalogErrorDetails {
  http_status?: number;
  retry_after_ms?: number | null;
  next_check_at?: string | null;
  pause_auto_check?: boolean;
  detail?: OfficialCatalogErrorDetail;
}
export class OfficialCatalogError extends Error {
  readonly httpStatus?: number;
  readonly retryAfterMs?: number | null;
  readonly nextCheckAt?: string | null;
  readonly pauseAutoCheck?: boolean;
  readonly detail?: OfficialCatalogErrorDetail;
  constructor(readonly code: OfficialCatalogErrorCode, details: OfficialCatalogErrorDetails = {}) {
    super(code);
    this.httpStatus = details.http_status;
    this.retryAfterMs = details.retry_after_ms;
    this.nextCheckAt = details.next_check_at;
    this.pauseAutoCheck = details.pause_auto_check;
    this.detail = details.detail;
  }
}

function isRateLimitedResponse(status: number, headers: Headers): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  const remaining = headers.get("x-ratelimit-remaining")?.trim();
  if (remaining === "0") return true;
  const retryAfter = headers.get("retry-after")?.trim();
  return Boolean(retryAfter);
}

/**
 * 解析上游 Retry-After / x-ratelimit-reset：
 * - 格式有效且可安全表示为标准 ISO-8601 的未来重置时间原样保留为最早允许联网时间，不截短（即使超过 24 小时）；
 * - 无法安全表示的正未来时间（如溢出整数或超 4 位年份时间戳）标记 pause_auto_check=true，绝不绕回 15 分钟提前联网；
 * - 缺失、非日期文本、非正值或过期时间回落到本地 15 分钟有界退避。
 */
export function resolveOfficialRateLimitBackoff(headers: Headers, nowMs: number): {
  retry_after_ms: number | null;
  next_check_at: string | null;
  source: "upstream" | "local_fallback" | "unrepresentable_upstream_window";
  pause_auto_check: boolean;
} {
  const safeNowMs = Math.floor(nowMs);
  const maxWaitBig = BigInt(Math.max(0, OFFICIAL_RATE_LIMIT_MAX_SAFE_EPOCH_MS - safeNowMs));
  let upstreamWaitMs: number | null = null;
  let sawUnrepresentable = false;

  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) {
      const secsBig = BigInt(retryAfter);
      if (secsBig > 0n) {
        const waitBig = secsBig * 1000n;
        if (waitBig <= maxWaitBig) {
          upstreamWaitMs = Math.max(1_000, Number(waitBig));
        } else {
          sawUnrepresentable = true;
        }
      }
    } else {
      const parsed = Date.parse(retryAfter);
      if (Number.isFinite(parsed) && parsed > nowMs) {
        if (parsed <= OFFICIAL_RATE_LIMIT_MAX_SAFE_EPOCH_MS) {
          upstreamWaitMs = Math.max(1_000, Math.ceil(parsed - nowMs));
        } else {
          sawUnrepresentable = true;
        }
      }
    }
  }

  // 仅在 Retry-After 缺失、过期或非有效时间值时回退 x-ratelimit-reset；
  // 若 Retry-After 已是明确正值但不可安全表示，必须优先遵守 Retry-After 直接暂停自动检查，不得回退更早的 reset。
  if (upstreamWaitMs === null && !sawUnrepresentable) {
    const reset = headers.get("x-ratelimit-reset")?.trim();
    if (reset && /^\d+$/.test(reset)) {
      const epochBig = BigInt(reset) * 1000n;
      const nowBig = BigInt(safeNowMs);
      if (epochBig > nowBig) {
        const waitBig = epochBig - nowBig;
        if (epochBig <= BigInt(OFFICIAL_RATE_LIMIT_MAX_SAFE_EPOCH_MS) && waitBig <= maxWaitBig) {
          upstreamWaitMs = Math.max(1_000, Number(waitBig));
        } else {
          sawUnrepresentable = true;
        }
      }
    }
  }

  if (upstreamWaitMs !== null) {
    return {
      retry_after_ms: upstreamWaitMs,
      next_check_at: new Date(nowMs + upstreamWaitMs).toISOString(),
      source: "upstream",
      pause_auto_check: false,
    };
  }
  if (sawUnrepresentable) {
    return {
      retry_after_ms: null,
      next_check_at: null,
      source: "unrepresentable_upstream_window",
      pause_auto_check: true,
    };
  }
  return {
    retry_after_ms: OFFICIAL_RATE_LIMIT_DEFAULT_BACKOFF_MS,
    next_check_at: new Date(nowMs + OFFICIAL_RATE_LIMIT_DEFAULT_BACKOFF_MS).toISOString(),
    source: "local_fallback",
    pause_auto_check: false,
  };
}

function decode(bytes: Buffer, expectedHash: string): OfficialCatalog {
  if (sha256(bytes) !== expectedHash) throw new OfficialCatalogError("official_digest_invalid");
  let json: unknown;
  try { json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new OfficialCatalogError("official_format_invalid"); }
  const parsed = parseOfficialCatalog(json);
  if (!parsed.ok) throw new OfficialCatalogError("official_format_invalid");
  return parsed.catalog;
}

export async function readBundledOfficialCatalog(): Promise<OfficialCatalog> {
  const bytes = await readFile(new URL(`../../../../../${CATALOG_PATH}`, import.meta.url));
  return decode(bytes, BUNDLED_SHA256);
}

async function download(url: string, get: typeof fetch, signal: AbortSignal | undefined, now: () => number): Promise<Buffer> {
  let response: Response;
  try {
    response = await get(url, { redirect: "error", signal, headers: { Accept: "application/json" } });
  } catch (error) {
    if (signal?.aborted) throw new OfficialCatalogError("official_check_timeout");
    throw new OfficialCatalogError("official_download_failed", { detail: "network_error" });
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (isRateLimitedResponse(response.status, response.headers)) {
      const backoff = resolveOfficialRateLimitBackoff(response.headers, now());
      throw new OfficialCatalogError("official_rate_limited", {
        http_status: response.status,
        retry_after_ms: backoff.retry_after_ms,
        next_check_at: backoff.next_check_at,
        pause_auto_check: backoff.pause_auto_check,
        detail: "rate_limited",
      });
    }
    throw new OfficialCatalogError("official_download_failed", { http_status: response.status, detail: "http_error" });
  }
  if (!response.body) {
    throw new OfficialCatalogError("official_download_failed", { http_status: response.status, detail: "empty_body" });
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > MAX_BYTES) throw new OfficialCatalogError("official_response_too_large", { http_status: response.status, detail: "response_too_large" });
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
}

const releaseShape = z.object({ tag_name: z.string().regex(/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/),
  draft: z.literal(false), prerelease: z.literal(false), author: z.object({ id: z.literal(GITHUB_ACTIONS_ID), login: z.literal("github-actions[bot]") }),
  assets: z.array(z.object({ name: z.string(), state: z.string(), digest: z.string().nullable().optional() })) });
const runShape = z.object({
  id: z.number().int().positive(), run_attempt: z.number().int().positive(), workflow_id: z.literal(WORKFLOW_ID), path: z.literal(".github/workflows/release.yml"),
  event: z.enum(["push", "workflow_dispatch"]), head_branch: z.string(), head_sha: z.string().regex(/^[a-f0-9]{40}$/),
  status: z.literal("completed"), repository: z.object({ id: z.literal(REPO_ID) }), head_repository: z.object({ id: z.literal(REPO_ID) }),
});

/** GitHub 的正式发布记录证明来源。只按已成功发布的固定提交取字节，谢绝分支、跳转与可替换附件。 */
export async function fetchOfficialCatalog(signal?: AbortSignal, get: typeof fetch = fetch, now: () => number = Date.now): Promise<{ catalog: OfficialCatalog; release: string; commit: string }> {
  const api = `https://api.github.com/repos/${REPO}`;
  const json = async (suffix: string): Promise<unknown> => JSON.parse((await download(`${api}${suffix}`, get, signal, now)).toString("utf8"));
  const release = releaseShape.safeParse(await json("/releases/latest"));
  if (!release.success) throw new OfficialCatalogError("official_release_unverified");
  const tag = release.data.tag_name;
  const assets = release.data.assets.filter(asset => asset.name === "official-skill-catalog.json");
  const digest = assets.length === 1 && assets[0]?.state === 'uploaded' ? assets[0].digest : null;
  if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new OfficialCatalogError("official_release_unverified");
  // 解引用轻量及附注 tag，核对发布工作流运行仍绑定同一提交。
  const commitSchema = z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) });
  const ref = commitSchema.safeParse(await json(`/commits/refs%2Ftags%2F${tag}`));
  if (!ref.success) throw new OfficialCatalogError("official_release_unverified");
  const commit = ref.data.sha;
  const runs = z.object({ workflow_runs: z.array(z.unknown()) }).safeParse(await json(
    `/actions/workflows/${WORKFLOW_ID}/runs?branch=${tag}&head_sha=${commit}&status=completed&per_page=10`,
  ));
  const run = runs.success && runs.data.workflow_runs.map(value => runShape.safeParse(value))
    .find(result => result.success && result.data.head_sha === commit && result.data.head_branch === tag);
  if (!run || !run.success) throw new OfficialCatalogError("official_release_unverified");
  const jobShape = z.object({ name: z.string(), head_sha: z.string(), conclusion: z.string().nullable(),
    steps: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })).nullable() });
  const jobs = z.object({ jobs: z.array(jobShape) }).safeParse(await json(
    `/actions/runs/${run.data.id}/attempts/${run.data.run_attempt}/jobs?per_page=100`,
  ));
  if (!jobs.success) throw new OfficialCatalogError("official_release_unverified");
  const completedStep = (name: string, stepName: string) => jobs.data.jobs.some(job => job.name === name
    && job.head_sha === commit && job.conclusion === "success" && job.steps?.some(step => step.conclusion === "success" && step.name === stepName));
  // 恢复流程也要用已经冻结、签名的原产物创建正式 Release。
  if (!completedStep("prepare-release", "Freeze exact validated release payload")
    || !completedStep("platform-signatures", "Sign frozen GHCR indexes and verify positive and tampered metadata")) {
    throw new OfficialCatalogError("official_release_unverified");
  }
  const bytes = await download(`https://raw.githubusercontent.com/${REPO}/${commit}/${CATALOG_PATH}`, get, signal, now);
  return { catalog: decode(bytes, digest.slice(7)), release: tag, commit };
}
