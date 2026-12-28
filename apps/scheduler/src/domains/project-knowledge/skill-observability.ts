/**
 * #1850 业务 Skill 加载记录与状态展示只读可观测统计（零 Schema 变更）。
 *
 * 硬边界：
 * - 严格只读，不新增强制读取、自动选择、派发或重放；
 * - 绝不把去重使用记录等同于请求次数，缺失请求证据时显式返回 null / "unknown"；
 * - `project-memory:*` 与内置控制说明严格与业务 Skill 分列；
 * - 缺失归档不等于未读，缺失反馈不等于未采用；
 * - 权限撤销立即拒绝（403），统计不可用返回 503，绝不回填 0。
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import rateLimit from "@fastify/rate-limit";
import {
  SkillObservabilityFiltersSchema,
  type JobPlatformApiCall,
  type JobSkillObservabilitySummary,
  type JobSkillRecord,
  type PlatformApiOperationSummary,
  type SkillObservabilityClientReadEvidence,
  type SkillObservabilityCountOrUnknown,
  type SkillObservabilityDetailsSummary,
  type SkillObservabilityFeedbackStatus,
  type SkillObservabilityFilters,
  type SkillObservabilityLoadedSections,
  type SkillObservabilityPullStatus,
  type SkillObservabilityQueryStatus,
  type SkillObservabilityReadability,
  type SkillObservabilitySection,
  type SkillObservabilitySkillCounts,
  type SkillObservabilitySkillItem,
  type SkillObservabilitySummary,
  type SkillOptimizationSignal,
} from "@deepsonar/shared-types";
import { actorHasScope, type Actor } from "../../auth.js";
import { sql } from "../../db.js";
import { validationHttpError } from "../../http-validation-error.js";
import { projectScopeAllows } from "../../project-scope.js";
import type { KnowledgeDb } from "./types.js";
import {
  canReadGlobalSkillObservability,
  isBrowseQueryAudit,
  readGlobalSkillObservability,
  readGlobalSkillObservabilityDetails,
  readLiveCatalogEntries,
  resolveSkillDisplayMeta,
  type ObservabilityCatalogEntry,
} from "./skill-observability-global.js";
import {
  formatMalformedAuditDataNote,
  isPlainAuditObject,
  readAuditRequestCount,
  readMalformedSkillAndPlatformAuditSummaryWithActions,
  summarizeMalformedAuditRows,
  type MalformedAuditSummary,
} from "./skill-observability-audit.js";

export { type MalformedAuditSummary } from "./skill-observability-audit.js";

const ProjectIdSchema = z.string().uuid();
const PROJECT_MEMORY_PREFIX = "project-memory:";

export const SKILL_AUDIT_ACTIONS = {
  pullRequested: "project_knowledge.skill_pull_requested",
  queryNoMatch: "project_knowledge.skill_query_no_match",
  queryMatched: "project_knowledge.skill_query_matched",
  pullDenied: "project_knowledge.skill_pull_denied",
  pullFailed: "project_knowledge.skill_pull_failed",
  clientReadConfirmed: "project_knowledge.skill_client_read_confirmed",
  builtinRead: "project_knowledge.builtin_instruction_read",
} as const;

export const PLATFORM_API_CALLED_ACTION = "platform_api.operation_called";

export const SKILL_OBSERVABILITY_DATA_NOTES: readonly string[] = Object.freeze([
  "统计仅覆盖当前筛选范围与已有审计记录。",
  "去重使用记录按 (job_id, attempt_id, selector, content_sha256) 去重；缺少请求级审计证据时请求次数保持未知。",
  "project-memory:* 与内置控制说明与业务 Skill 分开统计。",
  "历史审计缺少 returned_selectors 时，搜索命中与搜中未用保持未知（—）。",
  "平台 API 统计仅反映已落盘的异步审计记录；0 条表示暂无记录，未证实实际调用次数。",
]);

function toIsoStringOrNull(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function maxIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return b > a ? b : a;
}

function isUnhelpfulFeedback(feedback: Record<string, unknown> | null): boolean {
  if (!feedback || typeof feedback !== "object") return false;
  const outcome = typeof feedback.outcome === "string" ? feedback.outcome.toLowerCase() : "";
  if (outcome === "unhelpful" || outcome === "harmful" || outcome === "ineffective") return true;
  if (feedback.helpful === false || feedback.useful === false) return true;
  return false;
}

function readFeedbackOutcome(feedback: Record<string, unknown> | null): string | null {
  if (!feedback || typeof feedback !== "object") return null;
  if (typeof feedback.outcome === "string" && feedback.outcome.trim()) return feedback.outcome.trim();
  if (feedback.adopted === true) return "已采用";
  if (feedback.helpful === true || feedback.useful === true) return "有帮助";
  if (feedback.helpful === false || feedback.useful === false) return "无帮助";
  return null;
}

const SKILL_AUDIT_ACTION_SET: ReadonlySet<string> = new Set(Object.values(SKILL_AUDIT_ACTIONS));

export function readMalformedSkillAndPlatformAuditSummary(
  db: KnowledgeDb,
  scope: { projectId?: string | null; jobId?: string | null } = {},
): Promise<MalformedAuditSummary> {
  return readMalformedSkillAndPlatformAuditSummaryWithActions(db, scope, {
    platformApiAction: PLATFORM_API_CALLED_ACTION,
    skillActions: Object.values(SKILL_AUDIT_ACTIONS),
  });
}

function readReturnedSelectors(after: unknown): string[] | null {
  if (!isPlainAuditObject(after)) return null;
  const raw = after.returned_selectors;
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .filter(isBusinessSkillSelector);
}

function readAuthorizedAuditSelector(
  after: unknown,
  knownAuthorizedSelectors: ReadonlySet<string>,
): string | null {
  if (!isPlainAuditObject(after)) return null;
  const raw = after.selector;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const selector = raw.trim();
  if (!isBusinessSkillSelector(selector)) return null;
  // 纵深防御：仅投影已通过目录/权限校验的 selector，拒绝任意或伪造输入进入观测列表。
  if (after.selector_verified === true || knownAuthorizedSelectors.has(selector)) {
    return selector;
  }
  return null;
}

export function loadedSectionsFor(section: SkillObservabilitySection): SkillObservabilityLoadedSections {
  switch (section) {
    case "summary":
      return { core: true, skill_items: false, platform_api: false };
    case "core":
      return { core: true, skill_items: true, platform_api: false };
    case "details":
      return { core: false, skill_items: false, platform_api: true };
    case "full":
    default:
      return { core: true, skill_items: true, platform_api: true };
  }
}

export function computeSkillItemCounts(
  skillItems: readonly SkillObservabilitySkillItem[],
): SkillObservabilitySkillCounts {
  let pullErrorsCount = 0;
  let unhelpfulFeedbackCount = 0;
  let highDropOffCount = 0;
  let unusedCount = 0;
  for (const item of skillItems) {
    switch (item.optimization_signal) {
      case "pull_errors":
        pullErrorsCount += 1;
        break;
      case "unhelpful_feedback":
        unhelpfulFeedbackCount += 1;
        break;
      case "high_drop_off":
        highDropOffCount += 1;
        break;
      case "unused_in_catalog":
        unusedCount += 1;
        break;
      default:
        break;
    }
  }
  return {
    total_count: skillItems.length,
    attention_count: pullErrorsCount + unhelpfulFeedbackCount + highDropOffCount,
    unused_count: unusedCount,
    pull_errors_count: pullErrorsCount,
    unhelpful_feedback_count: unhelpfulFeedbackCount,
    high_drop_off_count: highDropOffCount,
  };
}

export function aggregatePlatformApiCalls(
  auditRows: readonly ObservabilityAuditInput[],
): { calls: JobPlatformApiCall[]; summary: PlatformApiOperationSummary[] } {
  const calls: JobPlatformApiCall[] = [];
  const buckets = new Map<string, {
    operation: string;
    total: number;
    ok: number;
    denied: number;
    error: number;
    durationSum: number;
    durationCount: number;
    lastAt: string | null;
  }>();

  for (const row of auditRows) {
    if (row.action !== PLATFORM_API_CALLED_ACTION) continue;
    const after = isPlainAuditObject(row.after_json) ? row.after_json : null;
    const operation = after && typeof after.operation === "string" && after.operation.trim()
      ? after.operation.trim()
      : null;
    if (!operation) continue;
    const rawCode = after && typeof after.status_code === "number" && Number.isFinite(after.status_code)
      ? Math.round(after.status_code)
      : null;
    const statusCode = rawCode !== null && rawCode >= 100 && rawCode <= 599 ? rawCode : null;
    const status: "ok" | "denied" | "error" =
      row.result === "ok" || (statusCode !== null && statusCode >= 200 && statusCode < 300)
        ? "ok"
        : row.result === "denied" || statusCode === 403
          ? "denied"
          : "error";
    const rawDuration = after && typeof after.duration_ms === "number" && Number.isFinite(after.duration_ms)
      ? Math.max(0, Math.round(after.duration_ms))
      : null;
    const at = toIsoStringOrNull(row.at) ?? new Date(0).toISOString();
    const errorCode = typeof row.error_code === "string" && row.error_code.trim() ? row.error_code.trim() : null;

    calls.push({ operation, status, status_code: statusCode, error_code: errorCode, duration_ms: rawDuration, at });

    let bucket = buckets.get(operation);
    if (!bucket) {
      bucket = { operation, total: 0, ok: 0, denied: 0, error: 0, durationSum: 0, durationCount: 0, lastAt: null };
      buckets.set(operation, bucket);
    }
    bucket.total += 1;
    if (status === "ok") bucket.ok += 1;
    else if (status === "denied") bucket.denied += 1;
    else bucket.error += 1;
    if (rawDuration !== null) {
      bucket.durationSum += rawDuration;
      bucket.durationCount += 1;
    }
    bucket.lastAt = maxIso(bucket.lastAt, toIsoStringOrNull(row.at));
  }

  calls.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const summary: PlatformApiOperationSummary[] = [...buckets.values()]
    .map((b) => ({
      operation: b.operation,
      total_calls: b.total,
      ok_calls: b.ok,
      denied_calls: b.denied,
      error_calls: b.error,
      avg_duration_ms: b.durationCount > 0 ? Math.round(b.durationSum / b.durationCount) : null,
      last_called_at: b.lastAt,
    }))
    .sort((a, b) => b.total_calls - a.total_calls || a.operation.localeCompare(b.operation));

  return { calls: calls.slice(0, 200), summary };
}

const SIGNAL_PRIORITY: Record<SkillOptimizationSignal, number> = {
  pull_errors: 0,
  unhelpful_feedback: 1,
  high_drop_off: 2,
  evidence_insufficient: 3,
  healthy: 4,
  unused_in_catalog: 5,
};

export function isBusinessSkillSelector(selector: string): boolean {
  return !selector.startsWith(PROJECT_MEMORY_PREFIX);
}

export function isSkillCatalogAuthorized(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false;
  const tools = (snapshot as { platform_tools?: unknown }).platform_tools;
  if (!Array.isArray(tools)) return false;
  const toolSet = new Set(tools.map(String));
  return toolSet.has("pull_skill") && (toolSet.has("search_skills") || toolSet.has("list_available_skills"));
}

export interface SnapshotCatalogCounts {
  project_skill_count: number;
  project_memory_count: number;
  external_source_count: number;
  external_module_count: number;
  snapshot_at: string | null;
}

export function countSnapshotCatalogScope(snapshot: unknown): SnapshotCatalogCounts {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return {
      project_skill_count: 0,
      project_memory_count: 0,
      external_source_count: 0,
      external_module_count: 0,
      snapshot_at: null,
    };
  }
  const record = snapshot as Record<string, unknown>;
  let projectSkillCount = 0;
  let projectMemoryCount = 0;
  const pkCatalog = record.project_knowledge_catalog;
  if (pkCatalog && typeof pkCatalog === "object" && !Array.isArray(pkCatalog)) {
    const entries = (pkCatalog as { entries?: unknown }).entries;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const kind = (entry as { kind?: unknown }).kind;
        if (kind === "skill") projectSkillCount += 1;
        else if (kind === "memory") projectMemoryCount += 1;
      }
    }
  }
  let externalSourceCount = 0;
  let externalModuleCount = 0;
  let latestSyncedAt: string | null = null;
  const skillCatalog = record.job_skill_catalog;
  if (skillCatalog && typeof skillCatalog === "object" && !Array.isArray(skillCatalog)) {
    const sources = (skillCatalog as { sources?: unknown }).sources;
    if (Array.isArray(sources)) {
      for (const source of sources) {
        if (!source || typeof source !== "object") continue;
        const src = source as Record<string, unknown>;
        const moduleCount = Number(src.module_count ?? 0);
        if (Number.isSafeInteger(moduleCount) && moduleCount > 0) {
          externalSourceCount += 1;
          externalModuleCount += moduleCount;
        }
        if (typeof src.source_synced_at === "string" && src.source_synced_at) {
          if (!latestSyncedAt || src.source_synced_at > latestSyncedAt) {
            latestSyncedAt = src.source_synced_at;
          }
        }
      }
    }
  }
  return {
    project_skill_count: projectSkillCount,
    project_memory_count: projectMemoryCount,
    external_source_count: externalSourceCount,
    external_module_count: externalModuleCount,
    snapshot_at: latestSyncedAt,
  };
}

export interface ObservabilityJobInput {
  id: string;
  type: string;
  transcript_uri: string | null;
  agent_snapshot_json: unknown;
}

export interface ObservabilityUsageInput {
  job_id: string;
  attempt_id: string;
  selector: string;
  content_sha256: string;
  feedback_json: Record<string, unknown> | null;
  created_at?: string | Date | null;
}

export interface ObservabilityAuditInput {
  job_id: string | null;
  action: string;
  request_count?: number | null;
  after_json?: unknown;
  result?: string | null;
  error_code?: string | null;
  at?: string | Date | null;
}

export interface ProjectSkillObservabilityComputeInput {
  projectId: string;
  samplingSnapshotAt: string;
  filters: SkillObservabilityFilters;
  projectSkillCount: number;
  projectMemoryCount: number;
  externalSourceCount: number;
  externalModuleCount: number;
  liveReadable: SkillObservabilityReadability;
  jobs: readonly ObservabilityJobInput[];
  usages: readonly ObservabilityUsageInput[];
  auditEvidence?: readonly ObservabilityAuditInput[];
  catalogEntries?: readonly ObservabilityCatalogEntry[];
}

function ratioOrNull(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return numerator / denominator;
}

function countOrUnknown(hasEvidence: boolean, count: number): SkillObservabilityCountOrUnknown {
  return hasEvidence ? count : "unknown";
}

/**
 * 纯函数聚合项目级 Skill 观测统计（便于对账与 6 大验收场景单元测试）。
 */
export function computeProjectSkillObservability(
  input: ProjectSkillObservabilityComputeInput,
): SkillObservabilitySummary {
  const jobIds = new Set(input.jobs.map((job) => job.id));
  const authorizedJobIds = new Set<string>();
  const observedGroupJobIds = new Set<string>();
  const archiveCoveredJobIds = new Set<string>();

  for (const job of input.jobs) {
    if (job.transcript_uri && job.transcript_uri.trim().length > 0) {
      archiveCoveredJobIds.add(job.id);
    }
    const authorized = isSkillCatalogAuthorized(job.agent_snapshot_json);
    if (!authorized) continue;
    authorizedJobIds.add(job.id);
    const scope = countSnapshotCatalogScope(job.agent_snapshot_json);
    if (scope.external_module_count > 0 || scope.project_skill_count > 0) {
      observedGroupJobIds.add(job.id);
    }
  }

  // 去重键严格对齐 project_knowledge_usages 唯一索引 (job_id, attempt_id, selector, content_sha256)
  const seenBusinessUsage = new Set<string>();
  const seenMemoryUsage = new Set<string>();
  const businessPulledJobIds = new Set<string>();
  const observedGroupPulledJobIds = new Set<string>();
  const feedbackJobIds = new Set<string>();
  const adoptedJobIds = new Set<string>();
  const unhelpfulJobIds = new Set<string>();
  let businessFeedbackRecorded = 0;
  let businessFeedbackUnknown = 0;
  let businessAdoptedConfirmed = 0;

  for (const usage of input.usages) {
    if (!jobIds.has(usage.job_id)) continue;
    const dedupKey = `${usage.job_id}\0${usage.attempt_id}\0${usage.selector}\0${usage.content_sha256}`;
    if (!isBusinessSkillSelector(usage.selector)) {
      seenMemoryUsage.add(dedupKey);
      continue;
    }
    if (seenBusinessUsage.has(dedupKey)) continue;
    seenBusinessUsage.add(dedupKey);
    businessPulledJobIds.add(usage.job_id);
    if (observedGroupJobIds.has(usage.job_id)) {
      observedGroupPulledJobIds.add(usage.job_id);
    }
    if (usage.feedback_json && typeof usage.feedback_json === "object") {
      businessFeedbackRecorded += 1;
      feedbackJobIds.add(usage.job_id);
      if (usage.feedback_json.adopted === true) {
        businessAdoptedConfirmed += 1;
        adoptedJobIds.add(usage.job_id);
      }
      if (isUnhelpfulFeedback(usage.feedback_json)) {
        unhelpfulJobIds.add(usage.job_id);
      }
    } else {
      businessFeedbackUnknown += 1;
    }
  }

  // 仅基于显式请求级审计证据累计请求次数与环节状态；缺失时严格保持 null / "unknown"。
  const auditRows = (input.auditEvidence ?? []).filter(
    (row) => !row.job_id || jobIds.has(row.job_id),
  );
  let hasPullRequestEvidence = false;
  let pullRequestCount = 0;
  let hasBuiltinEvidence = false;
  let builtinReadCount = 0;
  let hasQueryNoMatchEvidence = false;
  const queryNoMatchJobs = new Set<string>();
  let hasPullDeniedEvidence = false;
  const pullDeniedJobs = new Set<string>();
  let hasPullFailedEvidence = false;
  const pullFailedJobs = new Set<string>();
  let hasClientReadEvidence = false;
  const clientReadConfirmedJobs = new Set<string>();
  const jobsWithAnyFailureOrNoMatch = new Set<string>();

  for (const row of auditRows) {
    const n = typeof row.request_count === "number" && Number.isSafeInteger(row.request_count) && row.request_count > 0
      ? row.request_count
      : 1;
    switch (row.action) {
      case SKILL_AUDIT_ACTIONS.pullRequested:
        hasPullRequestEvidence = true;
        pullRequestCount += n;
        break;
      case SKILL_AUDIT_ACTIONS.builtinRead:
        hasBuiltinEvidence = true;
        builtinReadCount += n;
        break;
      case SKILL_AUDIT_ACTIONS.queryNoMatch:
        hasQueryNoMatchEvidence = true;
        if (row.job_id) {
          queryNoMatchJobs.add(row.job_id);
          jobsWithAnyFailureOrNoMatch.add(row.job_id);
        }
        break;
      case SKILL_AUDIT_ACTIONS.pullDenied:
        hasPullDeniedEvidence = true;
        if (row.job_id) {
          pullDeniedJobs.add(row.job_id);
          jobsWithAnyFailureOrNoMatch.add(row.job_id);
        }
        break;
      case SKILL_AUDIT_ACTIONS.pullFailed:
        hasPullFailedEvidence = true;
        if (row.job_id) {
          pullFailedJobs.add(row.job_id);
          jobsWithAnyFailureOrNoMatch.add(row.job_id);
        }
        break;
      case SKILL_AUDIT_ACTIONS.clientReadConfirmed:
        hasClientReadEvidence = true;
        if (row.job_id) {
          clientReadConfirmedJobs.add(row.job_id);
        }
        break;
      default:
        break;
    }
  }

  let authorizedWithoutUsage = 0;
  let evidenceInsufficient = 0;
  for (const jobId of authorizedJobIds) {
    if (businessPulledJobIds.has(jobId)) continue;
    authorizedWithoutUsage += 1;
    if (!jobsWithAnyFailureOrNoMatch.has(jobId)) {
      evidenceInsufficient += 1;
    }
  }

  // 逐 Skill 聚合：使用/关键词搜索命中/目录浏览命中/搜中未用/反馈/拉取异常与确定性优化信号。
  interface SkillBucket {
    selector: string;
    searchHits: number;
    browseHits: number;
    hasSearchEvidence: boolean;
    searchedJobs: Set<string>;
    browsedJobs: Set<string>;
    pulledJobs: Set<string>;
    pullRequestJobs: Set<string>;
    pullRequests: number;
    dedupUsages: number;
    pullDenied: number;
    pullFailed: number;
    adoptedCount: number;
    feedbackRecorded: number;
    feedbackUnhelpful: number;
    lastUsedAt: string | null;
  }
  const skillBuckets = new Map<string, SkillBucket>();
  const ensureSkill = (selector: string): SkillBucket => {
    let bucket = skillBuckets.get(selector);
    if (!bucket) {
      bucket = {
        selector,
        searchHits: 0,
        browseHits: 0,
        hasSearchEvidence: false,
        searchedJobs: new Set(),
        browsedJobs: new Set(),
        pulledJobs: new Set(),
        pullRequestJobs: new Set(),
        pullRequests: 0,
        dedupUsages: 0,
        pullDenied: 0,
        pullFailed: 0,
        adoptedCount: 0,
        feedbackRecorded: 0,
        feedbackUnhelpful: 0,
        lastUsedAt: null,
      };
      skillBuckets.set(selector, bucket);
    }
    return bucket;
  };
  const catalogMap = new Map<string, ObservabilityCatalogEntry>();
  for (const entry of input.catalogEntries ?? []) {
    if (!isBusinessSkillSelector(entry.selector)) continue;
    catalogMap.set(entry.selector, entry);
    ensureSkill(entry.selector);
  }
  let anySearchSelectorEvidence = false;
  let anyBrowseSelectorEvidence = false;
  const searchedJobIds = new Set<string>();
  const browsedJobIds = new Set<string>();
  const discoveredJobIds = new Set<string>();
  const knownAuthorizedSelectors = new Set<string>();
  const seenSkillUsageKeys = new Set<string>();
  for (const usage of input.usages) {
    if (!jobIds.has(usage.job_id) || !isBusinessSkillSelector(usage.selector)) continue;
    const dedupKey = `${usage.job_id}\0${usage.attempt_id}\0${usage.selector}\0${usage.content_sha256}`;
    if (seenSkillUsageKeys.has(dedupKey)) continue;
    seenSkillUsageKeys.add(dedupKey);
    knownAuthorizedSelectors.add(usage.selector);
    const bucket = ensureSkill(usage.selector);
    bucket.dedupUsages += 1;
    bucket.pulledJobs.add(usage.job_id);
    if (usage.feedback_json && typeof usage.feedback_json === "object") {
      bucket.feedbackRecorded += 1;
      if (usage.feedback_json.adopted === true) bucket.adoptedCount += 1;
      if (isUnhelpfulFeedback(usage.feedback_json)) bucket.feedbackUnhelpful += 1;
    }
    bucket.lastUsedAt = maxIso(bucket.lastUsedAt, toIsoStringOrNull(usage.created_at));
  }
  // 先收集 queryMatched 返回的已授权目录标识；严格区分关键词搜索与目录浏览。
  for (const row of auditRows) {
    if (row.action !== SKILL_AUDIT_ACTIONS.queryMatched) continue;
    const returned = readReturnedSelectors(row.after_json);
    if (returned === null) continue;
    const isBrowse = isBrowseQueryAudit(isPlainAuditObject(row.after_json) ? row.after_json : null);
    if (isBrowse) {
      anyBrowseSelectorEvidence = true;
      if (row.job_id) {
        browsedJobIds.add(row.job_id);
        discoveredJobIds.add(row.job_id);
      }
    } else {
      anySearchSelectorEvidence = true;
      if (row.job_id) {
        searchedJobIds.add(row.job_id);
        discoveredJobIds.add(row.job_id);
      }
    }
    for (const selector of new Set(returned)) {
      knownAuthorizedSelectors.add(selector);
      const bucket = ensureSkill(selector);
      if (isBrowse) {
        bucket.browseHits += 1;
        if (row.job_id) bucket.browsedJobs.add(row.job_id);
      } else {
        bucket.hasSearchEvidence = true;
        bucket.searchHits += 1;
        if (row.job_id) bucket.searchedJobs.add(row.job_id);
      }
    }
  }
  for (const row of auditRows) {
    if (row.action === SKILL_AUDIT_ACTIONS.queryMatched) continue;
    if (row.action === SKILL_AUDIT_ACTIONS.pullDenied) continue;
    const n = typeof row.request_count === "number" && Number.isSafeInteger(row.request_count) && row.request_count > 0
      ? row.request_count
      : 1;
    const rowAt = toIsoStringOrNull(row.at);
    const selector = readAuthorizedAuditSelector(row.after_json, knownAuthorizedSelectors);
    if (!selector) continue;
    const bucket = ensureSkill(selector);
    if (row.action === SKILL_AUDIT_ACTIONS.pullRequested) {
      bucket.pullRequests += n;
      if (row.job_id) bucket.pullRequestJobs.add(row.job_id);
      bucket.lastUsedAt = maxIso(bucket.lastUsedAt, rowAt);
    } else if (row.action === SKILL_AUDIT_ACTIONS.pullFailed) {
      bucket.pullFailed += n;
    }
  }
  const skillItems: SkillObservabilitySkillItem[] = [...skillBuckets.values()]
    .map((b) => {
      const meta = resolveSkillDisplayMeta(b.selector, catalogMap);
      const pullCount = b.pullRequests > 0 ? b.pullRequests : b.dedupUsages;
      const pullCountSource: "exact" | "dedup" = b.pullRequests > 0 ? "exact" : "dedup";
      const allPulledJobs = new Set([...b.pulledJobs, ...b.pullRequestJobs]);
      const searchHitCount = anySearchSelectorEvidence ? b.searchHits : null;
      const browseHitCount = anyBrowseSelectorEvidence ? b.browseHits : null;
      let searchedNotPulledCount: number | null = null;
      if (anySearchSelectorEvidence) {
        if (b.searchedJobs.size > 0) {
          let miss = 0;
          for (const jid of b.searchedJobs) {
            if (!allPulledJobs.has(jid)) miss += 1;
          }
          searchedNotPulledCount = miss;
        } else {
          searchedNotPulledCount = 0;
        }
      }
      let signal: SkillOptimizationSignal = "healthy";
      if (b.pullDenied + b.pullFailed > 0) signal = "pull_errors";
      else if (b.feedbackUnhelpful > 0) signal = "unhelpful_feedback";
      else if (
        searchHitCount !== null &&
        searchHitCount >= 2 &&
        (pullCount === 0 || (searchedNotPulledCount ?? 0) / Math.max(1, b.searchedJobs.size || searchHitCount) >= 0.7)
      ) {
        signal = "high_drop_off";
      } else if (pullCount === 0) {
        signal = "unused_in_catalog";
      } else if (
        b.feedbackRecorded === 0 &&
        !(searchHitCount !== null && searchHitCount > 0 && pullCount > 0)
      ) {
        signal = "evidence_insufficient";
      }
      return {
        selector: b.selector,
        display_name: meta.displayName,
        source_name: meta.sourceName,
        source_kind: meta.sourceKind,
        search_hit_count: searchHitCount,
        browse_hit_count: browseHitCount,
        pull_count: pullCount,
        dedup_pull_count: b.dedupUsages,
        pull_count_source: pullCountSource,
        pulled_jobs: allPulledJobs.size,
        searched_not_pulled_count: searchedNotPulledCount,
        pull_denied_count: b.pullDenied,
        pull_failed_count: b.pullFailed,
        adopted_count: b.adoptedCount,
        feedback_recorded_count: b.feedbackRecorded,
        feedback_unhelpful_count: b.feedbackUnhelpful,
        feedback_unrated_count: Math.max(0, b.dedupUsages - b.feedbackRecorded),
        last_used_at: b.lastUsedAt,
        optimization_signal: signal,
      };
    })
    .sort((a, b) => {
      const pDiff = SIGNAL_PRIORITY[a.optimization_signal] - SIGNAL_PRIORITY[b.optimization_signal];
      if (pDiff !== 0) return pDiff;
      const aVol = (a.search_hit_count ?? 0) + a.pull_count;
      const bVol = (b.search_hit_count ?? 0) + b.pull_count;
      return bVol - aVol || a.display_name.localeCompare(b.display_name);
    });

  const { summary: platformApiSummary } = aggregatePlatformApiCalls(auditRows);

  const totalJobs = input.jobs.length;
  const archiveCovered = archiveCoveredJobIds.size;
  const archiveMissing = Math.max(0, totalJobs - archiveCovered);
  const globalEmpty: SkillObservabilityReadability =
    input.projectSkillCount > 0 || input.externalModuleCount > 0
      ? false
      : input.liveReadable === "unknown"
        ? "unknown"
        : true;
  const clientReadUnknownJobs = Math.max(0, businessPulledJobIds.size - clientReadConfirmedJobs.size);

  return {
    project_id: input.projectId,
    sampling_snapshot_at: input.samplingSnapshotAt,
    filters: {
      since: input.filters.since ?? null,
      until: input.filters.until ?? null,
      version: input.filters.version ?? null,
      job_type: input.filters.job_type ?? null,
    },
    catalog_scope: {
      project_skill_count: input.projectSkillCount,
      project_memory_count: input.projectMemoryCount,
      external_source_count: input.externalSourceCount,
      external_module_count: input.externalModuleCount,
      snapshot_at: input.samplingSnapshotAt,
      live_readable: input.liveReadable,
      global_catalog_empty: globalEmpty,
    },
    job_counts: {
      total_jobs: totalJobs,
      authorized_jobs: authorizedJobIds.size,
      observed_group_jobs: observedGroupJobIds.size,
      observed_group_pulled_jobs: observedGroupPulledJobIds.size,
      business_skill_pulled_jobs: businessPulledJobIds.size,
      // 观察组占比严格取「有记录任务 ∩ 观察组」作分子，绝不混入组外记录（#1850 / PR #1869 评审修复）。
      observed_group_pull_rate: ratioOrNull(observedGroupPulledJobIds.size, observedGroupJobIds.size),
      archive_covered_jobs: archiveCovered,
      archive_missing_jobs: archiveMissing,
      archive_coverage_rate: ratioOrNull(archiveCovered, totalJobs),
    },
    usage_counts: {
      business_skill_dedup_records: seenBusinessUsage.size,
      business_skill_request_count: hasPullRequestEvidence ? pullRequestCount : null,
      business_skill_request_count_status: hasPullRequestEvidence ? "exact" : "unknown",
      project_memory_records: seenMemoryUsage.size,
      builtin_instruction_reads: countOrUnknown(hasBuiltinEvidence, builtinReadCount),
      business_skill_feedback_recorded: businessFeedbackRecorded,
      business_skill_feedback_unknown: businessFeedbackUnknown,
      business_skill_adopted_confirmed: businessAdoptedConfirmed,
    },
    stage_breakdown: {
      server_recorded_jobs: businessPulledJobIds.size,
      authorized_without_usage_jobs: authorizedWithoutUsage,
      evidence_insufficient_jobs: evidenceInsufficient,
      query_no_match_jobs: countOrUnknown(hasQueryNoMatchEvidence, queryNoMatchJobs.size),
      pull_denied_jobs: countOrUnknown(hasPullDeniedEvidence, pullDeniedJobs.size),
      pull_failed_jobs: countOrUnknown(hasPullFailedEvidence, pullFailedJobs.size),
      client_read_confirmed_jobs: countOrUnknown(hasClientReadEvidence, clientReadConfirmedJobs.size),
      client_read_unknown_jobs: clientReadUnknownJobs,
    },
    funnel: {
      authorized_jobs: authorizedJobIds.size,
      discovered_jobs: anySearchSelectorEvidence || anyBrowseSelectorEvidence ? discoveredJobIds.size : null,
      searched_jobs: anySearchSelectorEvidence ? searchedJobIds.size : null,
      browsed_jobs: anyBrowseSelectorEvidence ? browsedJobIds.size : null,
      pulled_jobs: businessPulledJobIds.size,
      feedback_jobs: feedbackJobIds.size,
      adopted_jobs: adoptedJobIds.size,
      unhelpful_jobs: unhelpfulJobIds.size,
    },
    skill_counts: computeSkillItemCounts(skillItems),
    loaded_sections: loadedSectionsFor("full"),
    skill_items: skillItems,
    platform_api_summary: platformApiSummary,
    data_notes: (() => {
      const malformedNote = formatMalformedAuditDataNote(
        summarizeMalformedAuditRows(auditRows, PLATFORM_API_CALLED_ACTION, SKILL_AUDIT_ACTION_SET),
      );
      return malformedNote
        ? [...SKILL_OBSERVABILITY_DATA_NOTES, malformedNote]
        : [...SKILL_OBSERVABILITY_DATA_NOTES];
    })(),
  };
}

/**
 * 纯函数构建单 Job 只读 Skill 观测摘要。
 */
export function computeJobSkillObservability(input: {
  job: ObservabilityJobInput;
  liveReadable: SkillObservabilityReadability;
  usages: readonly ObservabilityUsageInput[];
  auditEvidence?: readonly ObservabilityAuditInput[];
  catalogEntries?: readonly ObservabilityCatalogEntry[];
}): JobSkillObservabilitySummary {
  const authorized = isSkillCatalogAuthorized(input.job.agent_snapshot_json);
  const catalogScope = countSnapshotCatalogScope(input.job.agent_snapshot_json);
  const archivePresent = Boolean(input.job.transcript_uri && input.job.transcript_uri.trim().length > 0);

  const seenBusiness = new Set<string>();
  const seenMemory = new Set<string>();
  let hasFeedback = false;
  let adoptedConfirmed = false;

  for (const usage of input.usages) {
    if (usage.job_id !== input.job.id) continue;
    const key = `${usage.job_id}\0${usage.attempt_id}\0${usage.selector}\0${usage.content_sha256}`;
    if (!isBusinessSkillSelector(usage.selector)) {
      seenMemory.add(key);
      continue;
    }
    if (seenBusiness.has(key)) continue;
    seenBusiness.add(key);
    if (usage.feedback_json && typeof usage.feedback_json === "object") {
      hasFeedback = true;
      if (usage.feedback_json.adopted === true) adoptedConfirmed = true;
    }
  }

  const jobAuditRows = (input.auditEvidence ?? []).filter((row) => row.job_id === input.job.id);
  const actions = new Set<string>();
  let hasRequestCount = false;
  let requestCount = 0;
  let hasBuiltinRead = false;
  let builtinReadCount = 0;
  for (const row of jobAuditRows) {
    actions.add(row.action);
    const n = typeof row.request_count === "number" && Number.isSafeInteger(row.request_count) && row.request_count > 0
      ? row.request_count
      : 1;
    if (row.action === SKILL_AUDIT_ACTIONS.pullRequested) {
      hasRequestCount = true;
      requestCount += n;
    } else if (row.action === SKILL_AUDIT_ACTIONS.builtinRead) {
      hasBuiltinRead = true;
      builtinReadCount += n;
    }
  }

  // 构建单 Job 逐 Skill 明细与平台 API 调用时间线。
  const jobSkillMap = new Map<string, {
    selector: string;
    searchHits: number;
    pulled: boolean;
    pullRequests: number;
    pullDenied: number;
    pullFailed: number;
    adopted: boolean | null;
    feedbackOutcome: string | null;
    lastAt: string | null;
  }>();
  const ensureJobSkill = (selector: string) => {
    let rec = jobSkillMap.get(selector);
    if (!rec) {
      rec = {
        selector,
        searchHits: 0,
        pulled: false,
        pullRequests: 0,
        pullDenied: 0,
        pullFailed: 0,
        adopted: null,
        feedbackOutcome: null,
        lastAt: null,
      };
      jobSkillMap.set(selector, rec);
    }
    return rec;
  };
  const knownJobAuthorizedSelectors = new Set<string>();
  const seenJobUsage = new Set<string>();
  for (const usage of input.usages) {
    if (usage.job_id !== input.job.id || !isBusinessSkillSelector(usage.selector)) continue;
    const key = `${usage.job_id}\0${usage.attempt_id}\0${usage.selector}\0${usage.content_sha256}`;
    if (seenJobUsage.has(key)) continue;
    seenJobUsage.add(key);
    knownJobAuthorizedSelectors.add(usage.selector);
    const rec = ensureJobSkill(usage.selector);
    rec.pulled = true;
    if (usage.feedback_json && typeof usage.feedback_json === "object") {
      if (usage.feedback_json.adopted === true) rec.adopted = true;
      else if (usage.feedback_json.adopted === false && rec.adopted !== true) rec.adopted = false;
      const outcome = readFeedbackOutcome(usage.feedback_json);
      if (outcome) rec.feedbackOutcome = outcome;
    }
    rec.lastAt = maxIso(rec.lastAt, toIsoStringOrNull(usage.created_at));
  }
  for (const row of jobAuditRows) {
    if (row.action !== SKILL_AUDIT_ACTIONS.queryMatched) continue;
    const returned = readReturnedSelectors(row.after_json);
    if (!returned) continue;
    const rowAt = toIsoStringOrNull(row.at);
    for (const selector of new Set(returned)) {
      knownJobAuthorizedSelectors.add(selector);
      const rec = ensureJobSkill(selector);
      rec.searchHits += 1;
      rec.lastAt = maxIso(rec.lastAt, rowAt);
    }
  }
  for (const row of jobAuditRows) {
    if (row.action === SKILL_AUDIT_ACTIONS.queryMatched) continue;
    if (row.action === SKILL_AUDIT_ACTIONS.pullDenied) continue;
    const n = typeof row.request_count === "number" && Number.isSafeInteger(row.request_count) && row.request_count > 0
      ? row.request_count
      : 1;
    const rowAt = toIsoStringOrNull(row.at);
    const selector = readAuthorizedAuditSelector(row.after_json, knownJobAuthorizedSelectors);
    if (!selector) continue;
    const rec = ensureJobSkill(selector);
    if (row.action === SKILL_AUDIT_ACTIONS.pullRequested) {
      rec.pullRequests += n;
      rec.lastAt = maxIso(rec.lastAt, rowAt);
    } else if (row.action === SKILL_AUDIT_ACTIONS.pullFailed) {
      rec.pullFailed += n;
      rec.lastAt = maxIso(rec.lastAt, rowAt);
    }
  }
  const jobCatalogMap = new Map<string, ObservabilityCatalogEntry>();
  for (const entry of input.catalogEntries ?? []) {
    jobCatalogMap.set(entry.selector, entry);
  }
  const jobStatusOrder: Record<JobSkillRecord["status"], number> = {
    adopted: 0,
    pulled: 1,
    failed: 2,
    denied: 3,
    searched_only: 4,
  };
  const skillRecords: JobSkillRecord[] = [...jobSkillMap.values()]
    .map((r) => {
      let status: JobSkillRecord["status"] = "searched_only";
      if (r.adopted === true) status = "adopted";
      else if (r.pulled || r.pullRequests > 0) status = "pulled";
      else if (r.pullFailed > 0) status = "failed";
      else if (r.pullDenied > 0) status = "denied";
      return {
        selector: r.selector,
        source_kind: resolveSkillDisplayMeta(r.selector, jobCatalogMap).sourceKind,
        search_hits: r.searchHits,
        pulled: r.pulled || r.pullRequests > 0,
        pull_requests: r.pullRequests,
        pull_denied: r.pullDenied,
        pull_failed: r.pullFailed,
        adopted: r.adopted,
        feedback_outcome: r.feedbackOutcome,
        status,
        last_at: r.lastAt,
      };
    })
    .sort((a, b) => jobStatusOrder[a.status] - jobStatusOrder[b.status] || a.selector.localeCompare(b.selector));

  const { calls: platformApiCalls, summary: platformApiSummary } = aggregatePlatformApiCalls(jobAuditRows);
  const malformedSummary = summarizeMalformedAuditRows(
    jobAuditRows,
    PLATFORM_API_CALLED_ACTION,
    SKILL_AUDIT_ACTION_SET,
  );
  const malformedNote = formatMalformedAuditDataNote(malformedSummary);

  const queryStatus: SkillObservabilityQueryStatus =
    seenBusiness.size > 0 || actions.has(SKILL_AUDIT_ACTIONS.queryMatched)
      ? "matched"
      : actions.has(SKILL_AUDIT_ACTIONS.queryNoMatch)
        ? "no_match"
        : "unknown";

  const pullStatus: SkillObservabilityPullStatus =
    seenBusiness.size > 0
      ? "server_returned"
      : actions.has(SKILL_AUDIT_ACTIONS.pullDenied)
        ? "denied"
        : actions.has(SKILL_AUDIT_ACTIONS.pullFailed)
          ? "failed"
          : "unknown";

  const clientReadEvidence: SkillObservabilityClientReadEvidence =
    archivePresent && actions.has(SKILL_AUDIT_ACTIONS.clientReadConfirmed) ? "confirmed" : "unknown";

  const feedbackStatus: SkillObservabilityFeedbackStatus = hasFeedback ? "recorded" : "unknown";

  let evidenceLabel = malformedSummary.total_malformed_rows > 0 ? "证据不完整" : "证据不足";
  if (!authorized) evidenceLabel = "未获授权";
  else if (pullStatus === "server_returned") evidenceLabel = "服务端有记录";
  else if (pullStatus === "denied") evidenceLabel = "请求被拒";
  else if (pullStatus === "failed") evidenceLabel = "传输失败";
  else if (queryStatus === "no_match") evidenceLabel = "查询无匹配";

  return {
    authorized,
    catalog_scope: {
      ...catalogScope,
      live_readable: input.liveReadable,
    },
    query_status: queryStatus,
    pull_status: pullStatus,
    client_read_evidence: clientReadEvidence,
    feedback_status: feedbackStatus,
    archive_present: archivePresent,
    business_skill_dedup_records: seenBusiness.size,
    business_skill_request_count: hasRequestCount ? requestCount : null,
    business_skill_request_count_status: hasRequestCount ? "exact" : "unknown",
    project_memory_records: seenMemory.size,
    builtin_instruction_reads: countOrUnknown(hasBuiltinRead, builtinReadCount),
    evidence_label: evidenceLabel,
    adoption_label: adoptedConfirmed ? "已确认采用" : "未知",
    skill_records: skillRecords,
    platform_api_calls: platformApiCalls,
    platform_api_summary: platformApiSummary,
    ...(malformedNote ? { data_notes: [malformedNote] } : {}),
  };
}

/** 只读加载项目级 Skill 观测统计（严格按 project_id、筛选条件与 section 分节加载）。 */
export async function readProjectSkillObservability(
  db: KnowledgeDb,
  projectId: string,
  filters: SkillObservabilityFilters = {},
): Promise<SkillObservabilitySummary> {
  const samplingSnapshotAt = new Date().toISOString();
  const section: SkillObservabilitySection = filters.section === "summary" || filters.section === "core"
    ? filters.section
    : "full";
  const since = filters.since ?? null;
  const until = filters.until ?? null;
  const jobType = filters.job_type ?? null;
  const version = filters.version ?? null;

  const [knowledgeCountsRows, externalCatalog, jobs] = await Promise.all([
    db<Array<{ kind: string; count: number | string }>>`
      SELECT i.kind, COUNT(*)::int AS count
      FROM project_knowledge_items i
      JOIN project_knowledge_versions v
        ON v.project_id = i.project_id AND v.item_id = i.id AND v.id = i.active_version_id
      WHERE i.project_id = ${projectId}
        AND i.status = 'active'
        AND v.revoked_at IS NULL
      GROUP BY i.kind`,
    readLiveCatalogEntries(db, projectId),
    db<Array<ObservabilityJobInput>>`
      SELECT
        id,
        type,
        transcript_uri,
        jsonb_strip_nulls(jsonb_build_object(
          'platform_tools', agent_snapshot_json->'platform_tools',
          'project_knowledge_catalog', CASE
            WHEN jsonb_typeof(agent_snapshot_json->'project_knowledge_catalog'->'entries') = 'array'
            THEN jsonb_build_object(
              'entries', COALESCE((
                SELECT jsonb_agg(jsonb_build_object('kind', entry->'kind'))
                FROM jsonb_array_elements(agent_snapshot_json->'project_knowledge_catalog'->'entries') AS entry
                WHERE jsonb_typeof(entry) = 'object'
              ), '[]'::jsonb)
            )
            ELSE NULL
          END,
          'job_skill_catalog', CASE
            WHEN jsonb_typeof(agent_snapshot_json->'job_skill_catalog'->'sources') = 'array'
            THEN jsonb_build_object(
              'sources', COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                  'module_count', src->'module_count',
                  'source_synced_at', src->'source_synced_at'
                ))
                FROM jsonb_array_elements(agent_snapshot_json->'job_skill_catalog'->'sources') AS src
                WHERE jsonb_typeof(src) = 'object'
              ), '[]'::jsonb)
            )
            ELSE NULL
          END
        )) AS agent_snapshot_json
      FROM jobs
      WHERE project_id = ${projectId}
        AND (${since}::timestamptz IS NULL OR created_at >= ${since}::timestamptz)
        AND (${until}::timestamptz IS NULL OR created_at <= ${until}::timestamptz)
        AND (${jobType}::text IS NULL OR type = ${jobType})
        AND (
          ${version}::text IS NULL
          OR agent_snapshot_json->'job_skill_catalog'->>'catalog_hash' = ${version}
          OR agent_snapshot_json->>'platform_version' = ${version}
          OR agent_snapshot_json->>'scheduler_version' = ${version}
        )`,
  ]);

  let projectSkillCount = 0;
  let projectMemoryCount = 0;
  for (const row of knowledgeCountsRows) {
    if (row.kind === "skill") projectSkillCount = Number(row.count ?? 0);
    else if (row.kind === "memory") projectMemoryCount = Number(row.count ?? 0);
  }

  const jobIds = jobs.map((job) => job.id);
  const includePlatformApi = section === "full";
  const auditActions = includePlatformApi
    ? [...Object.values(SKILL_AUDIT_ACTIONS), PLATFORM_API_CALLED_ACTION]
    : [...Object.values(SKILL_AUDIT_ACTIONS)];
  const [usages, auditRows] = jobIds.length > 0
    ? await Promise.all([
      db<Array<ObservabilityUsageInput>>`
        SELECT job_id, attempt_id, selector, content_sha256, feedback_json, created_at
        FROM project_knowledge_usages
        WHERE project_id = ${projectId}
          AND job_id = ANY(${jobIds}::uuid[])`,
      db<Array<{
        resource_id: string | null;
        action: string;
        after_json: Record<string, unknown> | null;
        result: string | null;
        error_code: string | null;
        at: string | Date | null;
      }>>`
        SELECT resource_id, action, after_json, result, error_code, at
        FROM audit_logs
        WHERE project_id = ${projectId}
          AND resource_type = 'job'
          AND resource_id = ANY(${jobIds}::text[])
          AND action = ANY(${auditActions}::text[])
        ORDER BY at DESC
        LIMIT 5000`,
    ])
    : [[], []];

  const auditEvidence: ObservabilityAuditInput[] = auditRows.map((row) => ({
    job_id: row.resource_id,
    action: row.action,
    request_count: readAuditRequestCount(row.after_json),
    after_json: row.after_json,
    result: row.result,
    error_code: row.error_code,
    at: row.at,
  }));

  const result = computeProjectSkillObservability({
    projectId,
    samplingSnapshotAt,
    filters,
    projectSkillCount,
    projectMemoryCount,
    externalSourceCount: externalCatalog.sourceCount,
    externalModuleCount: externalCatalog.moduleCount,
    liveReadable: externalCatalog.liveReadable,
    jobs,
    usages,
    auditEvidence,
    catalogEntries: externalCatalog.entries,
  });

  if (section === "full") return result;
  return {
    ...result,
    loaded_sections: loadedSectionsFor(section),
    skill_items: section === "summary" ? [] : result.skill_items,
    platform_api_summary: [],
  };
}

/** 只读按需加载单个项目的平台接口调用明细（section=details）。 */
export async function readProjectSkillObservabilityDetails(
  db: KnowledgeDb,
  projectId: string,
  filters: SkillObservabilityFilters = {},
): Promise<SkillObservabilityDetailsSummary> {
  const samplingSnapshotAt = new Date().toISOString();
  const since = filters.since ?? null;
  const until = filters.until ?? null;
  const jobType = filters.job_type ?? null;
  const version = filters.version ?? null;

  const jobs = await db<Array<{ id: string }>>`
    SELECT id
    FROM jobs
    WHERE project_id = ${projectId}
      AND (${since}::timestamptz IS NULL OR created_at >= ${since}::timestamptz)
      AND (${until}::timestamptz IS NULL OR created_at <= ${until}::timestamptz)
      AND (${jobType}::text IS NULL OR type = ${jobType})
      AND (
        ${version}::text IS NULL
        OR agent_snapshot_json->'job_skill_catalog'->>'catalog_hash' = ${version}
        OR agent_snapshot_json->>'platform_version' = ${version}
        OR agent_snapshot_json->>'scheduler_version' = ${version}
      )`;

  const jobIds = jobs.map((job) => job.id);
  const auditRows = jobIds.length > 0
    ? await db<Array<{
      resource_id: string | null;
      action: string;
      after_json: Record<string, unknown> | null;
      result: string | null;
      error_code: string | null;
      at: string | Date | null;
    }>>`
      SELECT resource_id, action, after_json, result, error_code, at
      FROM audit_logs
      WHERE project_id = ${projectId}
        AND resource_type = 'job'
        AND resource_id = ANY(${jobIds}::text[])
        AND action = ${PLATFORM_API_CALLED_ACTION}
      ORDER BY at DESC
      LIMIT 5000`
    : [];

  const auditEvidence: ObservabilityAuditInput[] = auditRows.map((row) => ({
    job_id: row.resource_id,
    action: row.action,
    request_count: readAuditRequestCount(row.after_json),
    after_json: row.after_json,
    result: row.result,
    error_code: row.error_code,
    at: row.at,
  }));
  const { summary: platformApiSummary } = aggregatePlatformApiCalls(auditEvidence);
  const malformedNote = formatMalformedAuditDataNote(
    summarizeMalformedAuditRows(auditEvidence, PLATFORM_API_CALLED_ACTION, SKILL_AUDIT_ACTION_SET),
  );

  return {
    scope: "project",
    project_id: projectId,
    sampling_snapshot_at: samplingSnapshotAt,
    filters: {
      since,
      until,
      version,
      job_type: jobType,
    },
    loaded_sections: loadedSectionsFor("details"),
    platform_api_summary: platformApiSummary,
    data_notes: malformedNote ? [malformedNote] : [],
  };
}

/** 只读加载单个 Job 的 Skill 观测摘要。 */
export async function readJobSkillObservability(
  db: KnowledgeDb,
  job: {
    id: string;
    type: string;
    transcript_uri?: string | null;
    agent_snapshot_json: unknown;
  },
  projectId: string,
): Promise<JobSkillObservabilitySummary> {
  const auditActions = [...Object.values(SKILL_AUDIT_ACTIONS), PLATFORM_API_CALLED_ACTION];
  const [externalCatalog, usages, auditRows] = await Promise.all([
    readLiveCatalogEntries(db, projectId),
    db<Array<ObservabilityUsageInput>>`
      SELECT job_id, attempt_id, selector, content_sha256, feedback_json, created_at
      FROM project_knowledge_usages
      WHERE project_id = ${projectId} AND job_id = ${job.id}`,
    db<Array<{
      resource_id: string | null;
      action: string;
      after_json: Record<string, unknown> | null;
      result: string | null;
      error_code: string | null;
      at: string | Date | null;
    }>>`
      SELECT resource_id, action, after_json, result, error_code, at
      FROM audit_logs
      WHERE project_id = ${projectId}
        AND resource_type = 'job'
        AND resource_id = ${job.id}
        AND action = ANY(${auditActions}::text[])
      ORDER BY at DESC
      LIMIT 400`,
  ]);

  return computeJobSkillObservability({
    job: {
      id: String(job.id),
      type: String(job.type),
      transcript_uri: typeof job.transcript_uri === "string" ? job.transcript_uri : null,
      agent_snapshot_json: job.agent_snapshot_json,
    },
    liveReadable: externalCatalog.liveReadable,
    usages,
    auditEvidence: auditRows.map((row) => ({
      job_id: row.resource_id,
      action: row.action,
      request_count: readAuditRequestCount(row.after_json),
      after_json: row.after_json,
      result: row.result,
      error_code: row.error_code,
      at: row.at,
    })),
    catalogEntries: externalCatalog.entries,
  });
}

/** 统一项目级与任务详情两个入口的 Skill 观测权限判断（严格要求 projects:read 与项目范围一致）。 */
export function canReadProjectSkillObservability(
  actor: Actor | undefined,
  projectId: string,
): boolean {
  return Boolean(
    actor &&
    projectScopeAllows(actor.projectId, projectId) &&
    actorHasScope(actor, "projects:read"),
  );
}

/**
 * 仅在当前请求者具备项目只读权限时加载单 Job 观测摘要：
 * - 无权限/跨项目/已撤权时返回 undefined 且不触发任何数据库查询（避免泄露项目目录存在性或状态）；
 * - 有权限但查询失败时返回 null（调用方明确展示未知，绝不回填 0）。
 */
export async function readAuthorizedJobSkillObservability(
  db: KnowledgeDb,
  actor: Actor | undefined,
  job: {
    id: string;
    type: string;
    transcript_uri?: string | null;
    agent_snapshot_json: unknown;
  },
  projectId: string,
): Promise<JobSkillObservabilitySummary | null | undefined> {
  if (!canReadProjectSkillObservability(actor, projectId)) {
    return undefined;
  }
  return readJobSkillObservability(db, job, projectId).catch(() => null);
}

/** 注册项目级与全局只读 Skill 观测统计路由（封装级限流、严守权限隔离与不可用返 503）。 */
export function registerSkillObservabilityRoutes(
  app: FastifyInstance,
  deps: { db?: KnowledgeDb } = {},
): void {
  const db = deps.db ?? sql;
  void app.register(async (rateLimited) => {
    await rateLimited.register(rateLimit, { global: false });
    const obsRateLimit = { config: { rateLimit: { max: 300, timeWindow: "1 minute" } } };

    rateLimited.get("/skill-observability", obsRateLimit, async (req, reply) => {
      try {
        if (!canReadGlobalSkillObservability(req.actor)) {
          return reply.code(403).send({
            error_code: "SKILL_OBSERVABILITY_SCOPE_DENIED",
            error: "无权查看全局技能观测统计",
          });
        }
        const filters = SkillObservabilityFiltersSchema.parse(req.query ?? {});
        if (filters.section === "details") {
          return await readGlobalSkillObservabilityDetails(db, req.actor?.projectId ?? null, filters);
        }
        return await readGlobalSkillObservability(db, req.actor?.projectId ?? null, filters);
      } catch (error) {
        const validation = validationHttpError(error);
        if (validation) return reply.code(validation.statusCode).send(validation.body);
        return reply.code(503).send({
          error_code: "SKILL_OBSERVABILITY_UNAVAILABLE",
          error: "技能观测统计暂时不可用（未知）",
        });
      }
    });

    rateLimited.get("/projects/:id/skill-observability", obsRateLimit, async (req, reply) => {
      try {
        const projectId = ProjectIdSchema.parse((req.params as { id: string }).id);
        if (!canReadProjectSkillObservability(req.actor, projectId)) {
          return reply.code(403).send({
            error_code: "SKILL_OBSERVABILITY_SCOPE_DENIED",
            error: "无权查看项目技能观测统计",
          });
        }
        const filters = SkillObservabilityFiltersSchema.parse(req.query ?? {});
        const [project] = await db`SELECT id FROM projects WHERE id = ${projectId}`;
        if (!project) {
          return reply.code(404).send({
            error_code: "SKILL_OBSERVABILITY_PROJECT_NOT_FOUND",
            error: "项目不存在",
          });
        }
        if (filters.section === "details") {
          return await readProjectSkillObservabilityDetails(db, projectId, filters);
        }
        return await readProjectSkillObservability(db, projectId, filters);
      } catch (error) {
        const validation = validationHttpError(error);
        if (validation) return reply.code(validation.statusCode).send(validation.body);
        return reply.code(503).send({
          error_code: "SKILL_OBSERVABILITY_UNAVAILABLE",
          error: "技能观测统计暂时不可用（未知）",
        });
      }
    });
  });
}
