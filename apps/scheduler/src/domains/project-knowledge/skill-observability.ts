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
import {
  SkillObservabilityFiltersSchema,
  type JobSkillObservabilitySummary,
  type SkillObservabilityClientReadEvidence,
  type SkillObservabilityCountOrUnknown,
  type SkillObservabilityFeedbackStatus,
  type SkillObservabilityFilters,
  type SkillObservabilityPullStatus,
  type SkillObservabilityQueryStatus,
  type SkillObservabilityReadability,
  type SkillObservabilitySummary,
} from "@deepsonar/shared-types";
import { actorHasScope, type Actor } from "../../auth.js";
import { sql } from "../../db.js";
import { validationHttpError } from "../../http-validation-error.js";
import { projectScopeAllows } from "../../project-scope.js";
import type { KnowledgeDb } from "./types.js";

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

export const SKILL_OBSERVABILITY_DATA_NOTES: readonly string[] = Object.freeze([
  "观察组占比（业务 Skill 有拉取记录 Job 数 / 获授权且冻结目录非空 Job 数）不代表请求失败率或实际采用率。",
  "去重使用记录按 (job_id, attempt_id, selector, content_sha256) 去重；缺少请求级审计证据时，请求次数保持未知。",
  "project-memory:* 与内置控制说明单独分列，不计入业务 Skill 拉取记录。",
  "缺失会话归档不代表未读，缺失采用反馈不代表未采用；历史授权不证明当时具备实时读取条件。",
]);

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
}

export interface ObservabilityAuditInput {
  job_id: string | null;
  action: string;
  request_count?: number | null;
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
      if (usage.feedback_json.adopted === true) {
        businessAdoptedConfirmed += 1;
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
    data_notes: [...SKILL_OBSERVABILITY_DATA_NOTES],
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

  const actions = new Set<string>();
  let hasRequestCount = false;
  let requestCount = 0;
  let hasBuiltinRead = false;
  let builtinReadCount = 0;
  for (const row of input.auditEvidence ?? []) {
    if (row.job_id !== input.job.id) continue;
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

  let evidenceLabel = "证据不足";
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
  };
}

async function readLiveExternalCatalog(
  db: KnowledgeDb,
  projectId: string,
): Promise<{ sourceCount: number; moduleCount: number; liveReadable: SkillObservabilityReadability }> {
  try {
    const rows = await db<Array<{ module_count: number | string }>>`
      SELECT COALESCE(jsonb_array_length(ss.catalog_json), 0)::int AS module_count
      FROM skill_sources ss
      LEFT JOIN project_skill_sources ps
        ON ps.skill_source_id = ss.id AND ps.project_id = ${projectId}
      WHERE ss.enabled = true
        AND ss.trust_status = 'trusted'
        AND COALESCE(ps.enabled, true) = true`;
    let sourceCount = 0;
    let moduleCount = 0;
    for (const row of rows) {
      const count = Number(row.module_count ?? 0);
      if (Number.isSafeInteger(count) && count > 0) {
        sourceCount += 1;
        moduleCount += count;
      }
    }
    return { sourceCount, moduleCount, liveReadable: true };
  } catch {
    return { sourceCount: 0, moduleCount: 0, liveReadable: "unknown" };
  }
}

/** 只读加载项目级 Skill 观测统计（严格按 project_id 与筛选条件隔离）。 */
export async function readProjectSkillObservability(
  db: KnowledgeDb,
  projectId: string,
  filters: SkillObservabilityFilters = {},
): Promise<SkillObservabilitySummary> {
  const samplingSnapshotAt = new Date().toISOString();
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
    readLiveExternalCatalog(db, projectId),
    db<Array<ObservabilityJobInput>>`
      SELECT id, type, transcript_uri, agent_snapshot_json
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
  const [usages, auditRows] = jobIds.length > 0
    ? await Promise.all([
      db<Array<ObservabilityUsageInput>>`
        SELECT job_id, attempt_id, selector, content_sha256, feedback_json
        FROM project_knowledge_usages
        WHERE project_id = ${projectId}
          AND job_id = ANY(${jobIds}::uuid[])`,
      db<Array<{ resource_id: string | null; action: string; after_json: Record<string, unknown> | null }>>`
        SELECT resource_id, action, after_json
        FROM audit_logs
        WHERE project_id = ${projectId}
          AND resource_type = 'job'
          AND resource_id = ANY(${jobIds}::text[])
          AND action = ANY(${Object.values(SKILL_AUDIT_ACTIONS)}::text[])`,
    ])
    : [[], []];

  const auditEvidence: ObservabilityAuditInput[] = auditRows.map((row) => ({
    job_id: row.resource_id,
    action: row.action,
    request_count:
      row.after_json && typeof row.after_json.request_count === "number"
        ? row.after_json.request_count
        : undefined,
  }));

  return computeProjectSkillObservability({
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
  });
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
  const [externalCatalog, usages, auditRows] = await Promise.all([
    readLiveExternalCatalog(db, projectId),
    db<Array<ObservabilityUsageInput>>`
      SELECT job_id, attempt_id, selector, content_sha256, feedback_json
      FROM project_knowledge_usages
      WHERE project_id = ${projectId} AND job_id = ${job.id}`,
    db<Array<{ resource_id: string | null; action: string; after_json: Record<string, unknown> | null }>>`
      SELECT resource_id, action, after_json
      FROM audit_logs
      WHERE project_id = ${projectId}
        AND resource_type = 'job'
        AND resource_id = ${job.id}
        AND action = ANY(${Object.values(SKILL_AUDIT_ACTIONS)}::text[])`,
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
      request_count:
        row.after_json && typeof row.after_json.request_count === "number"
          ? row.after_json.request_count
          : undefined,
    })),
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

/** 注册项目级只读 Skill 观测统计路由（严守权限隔离与不可用返 503）。 */
export function registerSkillObservabilityRoutes(
  app: FastifyInstance,
  deps: { db?: KnowledgeDb } = {},
): void {
  const db = deps.db ?? sql;
  app.get("/projects/:id/skill-observability", async (req, reply) => {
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
}
