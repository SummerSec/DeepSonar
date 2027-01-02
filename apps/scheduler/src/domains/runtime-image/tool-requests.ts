/**
 * #1957 镜像工具需求提报、自动认同（点赞）与维护者人工审议服务。
 *
 * 硬边界：
 * - 任何反馈数量或审议状态都不会自动安装、删除或修改镜像、授权、角色配置或运行中任务；
 * - Agent 提报非阻塞：可修正参数错误返回 ControlInputError / RepairFeedback，单次失败不中断主任务；
 * - Agent 认同按 `(request_id, job_id)` 去重防刷票；维护者认同时同查父需求和已合并子需求的历史票；
 * - 项目级 token 严禁查看其他项目的私有 `reason`、`job_id` 或 `project_id`。
 */
import type { FastifyRequest } from "fastify";
import type { TransactionSql } from "postgres";
import {
  normalizeRuntimeToolRequestKey,
  SubmitRuntimeToolRequestPayload,
  type CreateHumanToolRequestBody,
  type ReviewToolRequestBody,
  type RuntimeImageToolRequestItem,
  type RuntimeImageToolRequestReasonEntry,
  type RuntimeImageToolRequestsResponse,
  type RuntimeToolKind,
  type RuntimeToolRequestStatus,
  type SupportToolRequestBody,
  type SupportToolRequestResponse,
} from "@deepsonar/shared-types";
import { audit, insertAuditLog } from "../../audit.js";
import { CONTROL_INPUT_ERROR_CODES, ControlInputError } from "../../control-input.js";
import type { sql as DbClient } from "../../db.js";
import { redactErrorMessageForLog, warnSwallowedError } from "../../safe-error-log.js";
import { ToolGovernanceHttpError } from "./tool-observability.js";

const MAX_REASONS_PER_REQUEST = 10;
const MAX_MERGE_HOPS = 5;

export const RUNTIME_IMAGE_TOOL_REQUESTS_DATA_NOTES: readonly string[] = Object.freeze([
  "同镜像同名需求自动归并；Agent 按任务去重，维护者按账号去重。",
  "父需求汇总已合并子需求的认同；筛选已合并时只统计子需求自己的认同。理由按项目权限隔离。",
]);

function toIso(value: string | Date | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" && value.length > 0 ? value : new Date(0).toISOString();
}

function toIsoOrNull(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** 对需求理由与来源建议执行最小脱敏，防止凭据字样落库。 */
export function sanitizeToolRequestText(raw: string | undefined | null, maxChars: number): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const redacted = redactErrorMessageForLog(trimmed).replace(/\s+/g, " ").trim();
  return redacted.length <= maxChars ? redacted : redacted.slice(0, maxChars).trim();
}

export interface ReviewValidationResult {
  nextStatus: RuntimeToolRequestStatus;
  decisionReason: string | null;
  resolvedInVersion: string | null;
  mergedIntoId: string | null;
}

/** 校验人工审议参数与业务约束（纯函数，便于单测）。 */
export function validateReviewDecision(
  requestId: string,
  body: ReviewToolRequestBody,
): ReviewValidationResult {
  const decisionReason = sanitizeToolRequestText(body.decision_reason, 1000);
  const resolvedInVersion = sanitizeToolRequestText(body.resolved_in_version, 100);
  const mergedIntoId = body.merged_into_id ?? null;

  if (body.status === "rejected" && !decisionReason) {
    throw new ToolGovernanceHttpError(400, "DECISION_REASON_REQUIRED", "拒绝工具需求时必须填写 decision_reason。");
  }
  if (body.status === "implemented" && !resolvedInVersion) {
    throw new ToolGovernanceHttpError(400, "RESOLVED_VERSION_REQUIRED", "标记为已纳入版本时必须填写 resolved_in_version。");
  }
  if (body.status === "merged") {
    if (!mergedIntoId) {
      throw new ToolGovernanceHttpError(400, "MERGED_INTO_REQUIRED", "合并需求时必须指定 merged_into_id。");
    }
    if (mergedIntoId === requestId) {
      throw new ToolGovernanceHttpError(400, "MERGE_SELF_FORBIDDEN", "不得将需求合并到自身。");
    }
  } else if (mergedIntoId) {
    throw new ToolGovernanceHttpError(400, "MERGED_INTO_UNEXPECTED", "仅在 status=merged 时允许传入 merged_into_id。");
  }

  return {
    nextStatus: body.status,
    decisionReason,
    resolvedInVersion: body.status === "implemented" ? resolvedInVersion : null,
    mergedIntoId: body.status === "merged" ? mergedIntoId : null,
  };
}

/** 沿着 merged_into_id 查找根规范需求，并检测环路。 */
async function resolveCanonicalRequestId(
  db: TransactionSql,
  startId: string,
  mode: "read" | "lock" = "read",
): Promise<{ id: string; status: RuntimeToolRequestStatus; target_image_key: string; tool_name: string; normalized_tool_key: string; resolved_in_version: string | null; decision_reason: string | null }> {
  let currentId = startId;
  const visited = new Set<string>();
  for (let hop = 0; hop <= MAX_MERGE_HOPS; hop += 1) {
    if (visited.has(currentId)) {
      throw new ToolGovernanceHttpError(409, "MERGE_CYCLE_DETECTED", "工具需求合并链存在环路，无法归并。");
    }
    visited.add(currentId);
    const lookup = db`
      SELECT id, status, target_image_key, tool_name, normalized_tool_key,
             resolved_in_version, decision_reason, merged_into_id
      FROM runtime_image_tool_requests
      WHERE id = ${currentId}
    `;
    let [row] = await db`${lookup}`;
    // 只锁候选父需求。等待期间若它也被合并，按加锁后读到的归属继续查找。
    if (mode === "lock" && row && row.status !== "merged") {
      [row] = await db`${lookup} FOR UPDATE`;
    }
    if (!row) {
      throw new ToolGovernanceHttpError(404, "TOOL_REQUEST_NOT_FOUND", "工具需求不存在。");
    }
    if (row.status === "merged" && row.merged_into_id) {
      currentId = String(row.merged_into_id);
      continue;
    }
    return {
      id: String(row.id),
      status: String(row.status) as RuntimeToolRequestStatus,
      target_image_key: String(row.target_image_key),
      tool_name: String(row.tool_name),
      normalized_tool_key: String(row.normalized_tool_key),
      resolved_in_version: row.resolved_in_version ? String(row.resolved_in_version) : null,
      decision_reason: row.decision_reason ? String(row.decision_reason) : null,
    };
  }
  throw new ToolGovernanceHttpError(409, "MERGE_CHAIN_TOO_DEEP", "工具需求合并层级过深，请维护者先整理合并链。");
}

async function upsertCanonicalRequest(
  tx: TransactionSql,
  input: {
    targetImageKey: string;
    toolName: string;
    normalizedToolKey: string;
    toolKind: RuntimeToolKind;
    suggestedSource: string | null;
    createdByKind: "agent" | "human";
  },
): Promise<{
  canonical: {
    id: string;
    status: RuntimeToolRequestStatus;
    target_image_key: string;
    tool_name: string;
    normalized_tool_key: string;
    resolved_in_version: string | null;
    decision_reason: string | null;
  };
  createdRequest: boolean;
}> {
  const inserted = await tx`
    INSERT INTO runtime_image_tool_requests (
      target_image_key, tool_name, normalized_tool_key, tool_kind,
      suggested_source, status, created_by_kind
    ) VALUES (
      ${input.targetImageKey}, ${input.toolName}, ${input.normalizedToolKey},
      ${input.toolKind}, ${input.suggestedSource}, 'open', ${input.createdByKind}
    )
    ON CONFLICT (target_image_key, normalized_tool_key) WHERE status <> 'merged' DO NOTHING
    RETURNING id, status, target_image_key, tool_name, normalized_tool_key,
              resolved_in_version, decision_reason
  `;
  if (inserted[0]) {
    return {
      createdRequest: true,
      canonical: {
        id: String(inserted[0].id),
        status: String(inserted[0].status) as RuntimeToolRequestStatus,
        target_image_key: String(inserted[0].target_image_key),
        tool_name: String(inserted[0].tool_name),
        normalized_tool_key: String(inserted[0].normalized_tool_key),
        resolved_in_version: inserted[0].resolved_in_version ? String(inserted[0].resolved_in_version) : null,
        decision_reason: inserted[0].decision_reason ? String(inserted[0].decision_reason) : null,
      },
    };
  }

  const existingRows = await tx`
    SELECT id, status, merged_into_id
    FROM runtime_image_tool_requests
    WHERE target_image_key = ${input.targetImageKey}
      AND normalized_tool_key = ${input.normalizedToolKey}
    ORDER BY (status <> 'merged') DESC, updated_at DESC
    LIMIT 1
  `;
  const existing = existingRows[0];
  if (!existing) {
    throw new ToolGovernanceHttpError(409, "TOOL_REQUEST_CONFLICT", "工具需求并发写入冲突，请稍后重试。");
  }
  const canonical = await resolveCanonicalRequestId(tx, String(existing.id));
  await tx`
    UPDATE runtime_image_tool_requests
    SET updated_at = now(),
        suggested_source = COALESCE(suggested_source, ${input.suggestedSource})
    WHERE id = ${canonical.id}
  `;
  return { createdRequest: false, canonical };
}

async function countRequestSupport(
  db: TransactionSql,
  canonicalId: string,
): Promise<{ supportJobCount: number; supportProjectCount: number; humanSupportCount: number }> {
  const rows = await db`
    SELECT
      count(DISTINCT v.job_id) FILTER (WHERE v.voter_kind = 'agent')::int AS support_job_count,
      count(DISTINCT v.project_id) FILTER (WHERE v.voter_kind = 'agent')::int AS support_project_count,
      count(DISTINCT v.actor_id) FILTER (WHERE v.voter_kind = 'human')::int AS human_support_count
    FROM runtime_image_tool_request_votes v
    JOIN runtime_image_tool_requests r ON r.id = v.request_id
    WHERE r.id = ${canonicalId} OR r.merged_into_id = ${canonicalId}
  `;
  return {
    supportJobCount: Number(rows[0]?.support_job_count ?? 0),
    supportProjectCount: Number(rows[0]?.support_project_count ?? 0),
    humanSupportCount: Number(rows[0]?.human_support_count ?? 0),
  };
}

export interface AgentSubmitRuntimeToolRequestContext {
  projectId: string;
  jobId: string;
  attemptId: string | null;
  frozenImageKey: string | null;
  frozenImageVersionId: string | null;
  idempotencyKey: string | null;
  rawInput: unknown;
}

export type AgentSubmitRuntimeToolRequestResult = {
  accepted: true;
  operation: "submit_runtime_tool_request";
  action: "created" | "supported" | "already_supported";
  request_id: string;
  target_image_key: string;
  tool_name: string;
  normalized_tool_key: string;
  request_status: RuntimeToolRequestStatus;
  resolved_in_version: string | null;
  decision_reason: string | null;
  support_job_count: number;
  support_project_count: number;
  non_blocking: true;
};

/**
 * Agent 经 Control API 提交工具需求（非阻塞、幂等去重、自动归并认同）。
 * 参数不合规时抛出 ControlInputError，由 Control API 返回标准 RepairFeedback。
 */
export async function executeAgentSubmitRuntimeToolRequest(
  db: typeof DbClient,
  ctx: AgentSubmitRuntimeToolRequestContext,
): Promise<AgentSubmitRuntimeToolRequestResult> {
  const parsed = SubmitRuntimeToolRequestPayload.safeParse(ctx.rawInput ?? {});
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const path = firstIssue?.path.join(".") || "input";
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidPayload,
      `工具需求参数不合法（${path}）：${firstIssue?.message ?? "请检查字段格式"}。本操作为非阻塞反馈，不会中断主任务。`,
      path,
      undefined,
      {
        repairCategory: "model_correctable",
        nextAction: "填写合法的 tool_name（1..128 字符）、tool_kind（cli/python_package/script/security_tool/other）、reason（4..500 字符），可省略 target_image_key 默认绑定当前镜像后重新提交；也可直接跳过并继续主任务。",
        retryable: true,
      },
    );
  }

  const input = parsed.data;
  const normalizedToolKey = normalizeRuntimeToolRequestKey(input.tool_name);
  if (!normalizedToolKey) {
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidPayload,
      "tool_name 规范化后为空，请填写具体工具名称（例如 jq、python3、ffuf）。",
      "tool_name",
      undefined,
      {
        repairCategory: "model_correctable",
        nextAction: "将 tool_name 改为不含纯符号的具体工具名后重试，或跳过并继续主任务。",
        retryable: true,
      },
    );
  }

  const targetImageKey = input.target_image_key?.trim() || ctx.frozenImageKey?.trim() || "";
  if (!targetImageKey) {
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidRuntimeImage,
      "无法确定目标运行镜像，请显式传入合法的 target_image_key。",
      "target_image_key",
      undefined,
      {
        repairCategory: "model_correctable",
        nextAction: "调用 list_available_runtime_images 获取当前项目可见的 image_key，原样填入 target_image_key 后重新提交。",
        retryable: true,
      },
    );
  }

  const imageRows = await db`
    SELECT image_key, enabled, official, visible_project_ids
    FROM runtime_images
    WHERE image_key = ${targetImageKey}
    LIMIT 1
  `;
  const img = imageRows[0];
  const visible = Boolean(
    img
    && img.enabled === true
    && (img.official === true || (Array.isArray(img.visible_project_ids) && img.visible_project_ids.map(String).includes(ctx.projectId))),
  );
  if (!visible) {
    throw new ControlInputError(
      CONTROL_INPUT_ERROR_CODES.invalidRuntimeImage,
      `目标镜像 ${targetImageKey} 不存在、未启用或对当前项目不可见。`,
      "target_image_key",
      { target_image_key: targetImageKey },
      {
        repairCategory: "model_correctable",
        nextAction: "请省略 target_image_key（默认绑定当前运行镜像），或先调用 list_available_runtime_images 复制可用且对本项目可见的 image_key 后重新提交；单次拒绝不阻塞主任务。",
        retryable: true,
      },
    );
  }

  const safeReason = sanitizeToolRequestText(input.reason, 500) ?? "Agent 提报工具需求";
  const safeSource = sanitizeToolRequestText(input.suggested_source, 256);

  const txResult = await db.begin(async (tx) => {
    const { canonical, createdRequest } = await upsertCanonicalRequest(tx, {
      targetImageKey,
      toolName: input.tool_name.trim(),
      normalizedToolKey,
      toolKind: input.tool_kind,
      suggestedSource: safeSource,
      createdByKind: "agent",
    });

    const voteRows = await tx`
      INSERT INTO runtime_image_tool_request_votes (
        request_id, voter_kind, project_id, job_id, attempt_id,
        runtime_image_version_id, reason, suggested_source, idempotency_key
      ) VALUES (
        ${canonical.id}, 'agent', ${ctx.projectId}, ${ctx.jobId},
        ${ctx.attemptId}, ${ctx.frozenImageVersionId},
        ${safeReason}, ${safeSource}, ${ctx.idempotencyKey}
      )
      ON CONFLICT (request_id, job_id) WHERE voter_kind = 'agent' AND job_id IS NOT NULL DO NOTHING
      RETURNING id
    `;
    const insertedVote = Boolean(voteRows[0]);
    const counts = await countRequestSupport(tx, canonical.id);
    return { canonical, createdRequest, insertedVote, counts };
  });

  const action: "created" | "supported" | "already_supported" = txResult.insertedVote
    ? (txResult.createdRequest ? "created" : "supported")
    : "already_supported";

  // 轻量审计（不含私有 reason 原文与目标内容）
  await insertAuditLog(db, {
    actorType: "agent",
    actorId: ctx.jobId,
    action: "runtime_image.tool_request_submitted",
    projectId: ctx.projectId,
    resourceType: "runtime_image_tool_request",
    resourceId: txResult.canonical.id,
    after: {
      action,
      target_image_key: txResult.canonical.target_image_key,
      normalized_tool_key: txResult.canonical.normalized_tool_key,
      tool_kind: input.tool_kind,
      support_job_count: txResult.counts.supportJobCount,
      support_project_count: txResult.counts.supportProjectCount,
    },
    result: "ok",
    bestEffort: true,
    onError: (err) => {
      warnSwallowedError("runtime-image-tool-requests", "audit_agent_submit", err, {
        jobId: ctx.jobId,
        requestId: txResult.canonical.id,
      });
    },
  });

  return {
    accepted: true,
    operation: "submit_runtime_tool_request",
    action,
    request_id: txResult.canonical.id,
    target_image_key: txResult.canonical.target_image_key,
    tool_name: txResult.canonical.tool_name,
    normalized_tool_key: txResult.canonical.normalized_tool_key,
    request_status: txResult.canonical.status,
    resolved_in_version: txResult.canonical.resolved_in_version,
    decision_reason: txResult.canonical.decision_reason,
    support_job_count: txResult.counts.supportJobCount,
    support_project_count: txResult.counts.supportProjectCount,
    non_blocking: true,
  };
}

export interface ListToolRequestsFilters {
  projectId?: string | null;
  targetImageKey?: string | null;
  status?: RuntimeToolRequestStatus | null;
  toolKind?: RuntimeToolKind | null;
  search?: string | null;
  sort?: "jobs" | "projects" | "newest" | null;
}

export async function listRuntimeImageToolRequests(
  db: typeof DbClient,
  actor: { projectId?: string | null; name?: string | null },
  filters: ListToolRequestsFilters = {},
): Promise<RuntimeImageToolRequestsResponse> {
  const actorProjectId = actor.projectId ?? null;
  const requestedProjectId = filters.projectId ?? null;
  if (actorProjectId && requestedProjectId && requestedProjectId !== actorProjectId) {
    throw new ToolGovernanceHttpError(403, "PROJECT_SCOPE_FORBIDDEN", `token 仅限项目 ${actorProjectId}`);
  }
  const effectiveProjectId = actorProjectId ?? requestedProjectId;
  const actorId = actor.name ?? null;
  const targetImageKey = filters.targetImageKey?.trim() || null;
  const searchLower = filters.search?.trim().toLowerCase() || null;
  const mergedOnly = filters.status === "merged";

  const requestRows = await db`
    SELECT
      r.id,
      r.target_image_key,
      ri.name AS target_image_name,
      ri.official,
      ri.visible_project_ids,
      r.tool_name,
      r.normalized_tool_key,
      r.tool_kind,
      CASE WHEN ${effectiveProjectId}::uuid IS NULL THEN r.suggested_source ELSE (
        SELECT v.suggested_source FROM runtime_image_tool_request_votes v
        JOIN runtime_image_tool_requests vr ON vr.id = v.request_id
        WHERE ${mergedOnly ? db`v.request_id = r.id` : db`(vr.id = r.id OR vr.merged_into_id = r.id)`}
          AND v.project_id = ${effectiveProjectId}::uuid AND v.suggested_source IS NOT NULL
        ORDER BY (vr.id = r.id) DESC, v.created_at, v.id LIMIT 1
      ) END AS suggested_source,
      r.status,
      r.decision_reason,
      r.resolved_in_version,
      r.merged_into_id,
      r.reviewed_by,
      r.reviewed_at,
      r.created_by_kind,
      r.created_at,
      r.updated_at,
      (SELECT count(*)::int FROM runtime_image_tool_requests c
       WHERE c.merged_into_id = r.id AND (${effectiveProjectId}::uuid IS NULL OR EXISTS (
         SELECT 1 FROM runtime_image_tool_request_votes cv
         WHERE cv.request_id = c.id AND cv.project_id = ${effectiveProjectId}::uuid
       ))) AS merged_children_count
    FROM runtime_image_tool_requests r
    JOIN runtime_images ri ON ri.image_key = r.target_image_key
    WHERE (${filters.status ? filters.status : null}::text IS NULL AND r.status <> 'merged' OR r.status = ${filters.status ?? null}::text)
      AND (${targetImageKey}::text IS NULL OR r.target_image_key = ${targetImageKey})
      AND (${filters.toolKind ?? null}::text IS NULL OR r.tool_kind = ${filters.toolKind ?? null}::text)
      AND (
        ${actorProjectId}::uuid IS NULL
        OR ri.official = true
        OR ${actorProjectId}::uuid = ANY(ri.visible_project_ids)
      )
    ORDER BY r.updated_at DESC
  `;

  const requestIds = requestRows.map((r) => String(r.id));
  const voteMap = new Map<string, {
    jobIds: Set<string>;
    projectIds: Set<string>;
    humanActors: Set<string>;
    currentActorSupported: boolean;
    reasons: RuntimeImageToolRequestReasonEntry[];
    reasonsTotal: number;
  }>();

  if (requestIds.length > 0) {
    const voteRows = await db`
      SELECT
        CASE WHEN ${mergedOnly} THEN v.request_id
             ELSE COALESCE(r.merged_into_id, v.request_id) END AS request_id,
        v.voter_kind,
        v.project_id,
        v.job_id,
        v.actor_id,
        v.reason,
        v.suggested_source,
        v.created_at
      FROM runtime_image_tool_request_votes v
      JOIN runtime_image_tool_requests r ON r.id = v.request_id
      WHERE (r.id = ANY(${requestIds}::uuid[])
        ${mergedOnly ? db`` : db`OR r.merged_into_id = ANY(${requestIds}::uuid[])`})
        AND (
          ${effectiveProjectId}::uuid IS NULL
          OR v.project_id = ${effectiveProjectId}::uuid
        )
      ORDER BY v.created_at DESC
    `;
    for (const v of voteRows) {
      const key = String(v.request_id);
      let bucket = voteMap.get(key);
      if (!bucket) {
        bucket = {
          jobIds: new Set(),
          projectIds: new Set(),
          humanActors: new Set(),
          currentActorSupported: false,
          reasons: [],
          reasonsTotal: 0,
        };
        voteMap.set(key, bucket);
      }
      const voterKind = v.voter_kind === "human" ? "human" : "agent";
      if (voterKind === "agent") {
        if (v.job_id) bucket.jobIds.add(String(v.job_id));
        if (v.project_id) bucket.projectIds.add(String(v.project_id));
      } else if (v.actor_id) {
        const vid = String(v.actor_id);
        bucket.humanActors.add(vid);
        if (actorId && vid === actorId) bucket.currentActorSupported = true;
      }
      bucket.reasonsTotal += 1;
      if (bucket.reasons.length < MAX_REASONS_PER_REQUEST) {
        bucket.reasons.push({
          voter_kind: voterKind,
          project_id: v.project_id ? String(v.project_id) : null,
          job_id: v.job_id ? String(v.job_id) : null,
          actor_id: v.actor_id ? String(v.actor_id) : null,
          reason: String(v.reason),
          suggested_source: v.suggested_source ? String(v.suggested_source) : null,
          created_at: toIso(v.created_at as string | Date),
        });
      }
    }
  }

  let openCount = 0;
  let underReviewCount = 0;
  let plannedCount = 0;
  let implementedCount = 0;
  let rejectedCount = 0;
  const items: RuntimeImageToolRequestItem[] = [];

  for (const r of requestRows) {
    const id = String(r.id);
    const status = String(r.status) as RuntimeToolRequestStatus;
    const bucket = voteMap.get(id);
    // 项目限定视图下，不展示与该项目零关联且非自身项目的记录，防止跨项目存在性泄露。
    if (effectiveProjectId && (!bucket || bucket.reasonsTotal === 0)) continue;

    if (searchLower) {
      const hay = `${String(r.tool_name)} ${String(r.normalized_tool_key)} ${String(r.target_image_key)} ${String(r.target_image_name ?? "")} ${String(r.suggested_source ?? "")} ${String(r.decision_reason ?? "")}`.toLowerCase();
      if (!hay.includes(searchLower)) continue;
    }

    if (status === "open") openCount += 1;
    else if (status === "under_review") underReviewCount += 1;
    else if (status === "planned") plannedCount += 1;
    else if (status === "implemented") implementedCount += 1;
    else if (status === "rejected") rejectedCount += 1;

    const supportJobCount = bucket?.jobIds.size ?? 0;
    const supportProjectCount = bucket?.projectIds.size ?? 0;
    const humanSupportCount = bucket?.humanActors.size ?? 0;

    items.push({
      id,
      target_image_key: String(r.target_image_key),
      target_image_name: r.target_image_name ? String(r.target_image_name) : null,
      tool_name: String(r.tool_name),
      normalized_tool_key: String(r.normalized_tool_key),
      tool_kind: String(r.tool_kind) as RuntimeToolKind,
      suggested_source: r.suggested_source ? String(r.suggested_source) : null,
      status,
      decision_reason: r.decision_reason ? String(r.decision_reason) : null,
      resolved_in_version: r.resolved_in_version ? String(r.resolved_in_version) : null,
      merged_into_id: r.merged_into_id ? String(r.merged_into_id) : null,
      merged_children_count: Number(r.merged_children_count ?? 0),
      reviewed_by: r.reviewed_by ? String(r.reviewed_by) : null,
      reviewed_at: toIsoOrNull(r.reviewed_at as string | Date | null),
      created_by_kind: r.created_by_kind === "human" ? "human" : "agent",
      created_at: toIso(r.created_at as string | Date),
      updated_at: toIso(r.updated_at as string | Date),
      support_job_count: supportJobCount,
      support_project_count: supportProjectCount,
      human_support_count: humanSupportCount,
      total_support_count: supportJobCount + humanSupportCount,
      current_actor_supported: bucket?.currentActorSupported ?? false,
      recent_reasons: bucket?.reasons ?? [],
      reasons_truncated: (bucket?.reasonsTotal ?? 0) > MAX_REASONS_PER_REQUEST,
    });
  }

  const sortMode = filters.sort ?? "jobs";
  items.sort((a, b) => {
    if (sortMode === "projects") {
      if (b.support_project_count !== a.support_project_count) return b.support_project_count - a.support_project_count;
      if (b.total_support_count !== a.total_support_count) return b.total_support_count - a.total_support_count;
    } else if (sortMode === "jobs") {
      if (b.support_job_count !== a.support_job_count) return b.support_job_count - a.support_job_count;
      if (b.total_support_count !== a.total_support_count) return b.total_support_count - a.total_support_count;
    }
    return b.updated_at.localeCompare(a.updated_at);
  });

  return {
    scope: effectiveProjectId ? "project" : "global",
    project_id: effectiveProjectId,
    generated_at: new Date().toISOString(),
    summary: {
      total_count: items.length,
      open_count: openCount,
      under_review_count: underReviewCount,
      planned_count: plannedCount,
      implemented_count: implementedCount,
      rejected_count: rejectedCount,
    },
    items,
    data_notes: [...RUNTIME_IMAGE_TOOL_REQUESTS_DATA_NOTES],
  };
}

export async function createHumanRuntimeImageToolRequest(
  db: typeof DbClient,
  req: FastifyRequest,
  body: CreateHumanToolRequestBody,
) {
  const actorId = req.actor?.name || "operator";
  const normalizedToolKey = normalizeRuntimeToolRequestKey(body.tool_name);
  if (!normalizedToolKey) {
    throw new ToolGovernanceHttpError(400, "INVALID_TOOL_NAME", "tool_name 规范化后为空，请填写具体工具名称。");
  }
  const [image] = await db`SELECT image_key FROM runtime_images WHERE image_key = ${body.target_image_key} LIMIT 1`;
  if (!image) {
    throw new ToolGovernanceHttpError(404, "RUNTIME_IMAGE_NOT_FOUND", `目标镜像 ${body.target_image_key} 不存在。`);
  }
  const safeReason = sanitizeToolRequestText(body.reason, 500) ?? "维护者提交工具需求";
  const safeSource = sanitizeToolRequestText(body.suggested_source, 256);

  const result = await db.begin(async (tx) => {
    const { canonical, createdRequest } = await upsertCanonicalRequest(tx, {
      targetImageKey: body.target_image_key,
      toolName: body.tool_name.trim(),
      normalizedToolKey,
      toolKind: body.tool_kind,
      suggestedSource: safeSource,
      createdByKind: "human",
    });
    const voteRows = await tx`
      INSERT INTO runtime_image_tool_request_votes (
        request_id, voter_kind, actor_id, reason, suggested_source
      ) VALUES (
        ${canonical.id}, 'human', ${actorId}, ${safeReason}, ${safeSource}
      )
      ON CONFLICT (request_id, actor_id) WHERE voter_kind = 'human' AND actor_id IS NOT NULL DO NOTHING
      RETURNING id
    `;
    const counts = await countRequestSupport(tx, canonical.id);
    const action: "created" | "supported" | "already_supported" = voteRows[0]
      ? (createdRequest ? "created" : "supported")
      : "already_supported";
    return { canonical, action, counts };
  });

  await audit(req, {
    action: "runtime_image.tool_request_human_submitted",
    resourceType: "runtime_image_tool_request",
    resourceId: result.canonical.id,
    after: {
      action: result.action,
      target_image_key: result.canonical.target_image_key,
      normalized_tool_key: result.canonical.normalized_tool_key,
      tool_kind: body.tool_kind,
    },
  });

  return {
    action: result.action,
    request_id: result.canonical.id,
    target_image_key: result.canonical.target_image_key,
    tool_name: result.canonical.tool_name,
    status: result.canonical.status,
    support_job_count: result.counts.supportJobCount,
    support_project_count: result.counts.supportProjectCount,
    human_support_count: result.counts.humanSupportCount,
  };
}

export async function supportRuntimeImageToolRequest(
  db: typeof DbClient,
  req: FastifyRequest,
  requestId: string,
  body: SupportToolRequestBody,
): Promise<SupportToolRequestResponse> {
  const actorId = req.actor?.name || "operator";
  const safeReason = sanitizeToolRequestText(body.reason, 500) ?? "维护者认同该工具需求";
  const safeSource = sanitizeToolRequestText(body.suggested_source, 256);

  const result = await db.begin(async (tx): Promise<SupportToolRequestResponse> => {
    const canonical = await resolveCanonicalRequestId(tx, requestId, "lock");
    const [vote] = await tx`
      INSERT INTO runtime_image_tool_request_votes (
        request_id, voter_kind, actor_id, reason, suggested_source
      )
      SELECT ${canonical.id}, 'human', ${actorId}, ${safeReason}, ${safeSource}
      WHERE NOT EXISTS (
        SELECT 1 FROM runtime_image_tool_request_votes v
        JOIN runtime_image_tool_requests r ON r.id = v.request_id
        WHERE (r.id = ${canonical.id} OR r.merged_into_id = ${canonical.id})
          AND v.voter_kind = 'human' AND v.actor_id = ${actorId}
      )
      ON CONFLICT (request_id, actor_id) WHERE voter_kind = 'human' AND actor_id IS NOT NULL DO NOTHING
      RETURNING id
    `;
    if (vote) {
      await tx`UPDATE runtime_image_tool_requests SET updated_at = now() WHERE id = ${canonical.id}`;
    }
    const counts = await countRequestSupport(tx, canonical.id);
    return {
      action: vote ? "supported" : "already_supported",
      request_id: canonical.id,
      support_job_count: counts.supportJobCount,
      support_project_count: counts.supportProjectCount,
      human_support_count: counts.humanSupportCount,
    };
  });

  if (result.action === "supported") {
    await audit(req, {
      action: "runtime_image.tool_request_supported",
      resourceType: "runtime_image_tool_request",
      resourceId: result.request_id,
      after: { action: result.action },
    });
  }
  return result;
}

export async function reviewRuntimeImageToolRequest(
  db: typeof DbClient,
  req: FastifyRequest,
  requestId: string,
  body: ReviewToolRequestBody,
) {
  const reviewer = req.actor?.name || "operator";
  const validated = validateReviewDecision(requestId, body);

  const updated = await db.begin(async (tx) => {
    const [before] = await tx`
      SELECT id, status, target_image_key, tool_name, normalized_tool_key,
             decision_reason, resolved_in_version, merged_into_id
      FROM runtime_image_tool_requests
      WHERE id = ${requestId}
      FOR UPDATE
    `;
    if (!before) {
      throw new ToolGovernanceHttpError(404, "TOOL_REQUEST_NOT_FOUND", "工具需求不存在。");
    }

    if (validated.nextStatus === "merged" && validated.mergedIntoId) {
      const targetCanonical = await resolveCanonicalRequestId(tx, validated.mergedIntoId);
      if (targetCanonical.id === requestId) {
        throw new ToolGovernanceHttpError(400, "MERGE_CYCLE_DETECTED", "合并目标会形成环路。");
      }
      // 防止将已有子需求的父节点合并后产生深层链或断链：把其子需求一并重指向规范目标。
      await tx`
        UPDATE runtime_image_tool_requests
        SET merged_into_id = ${targetCanonical.id}, updated_at = now()
        WHERE merged_into_id = ${requestId}
      `;
      const [row] = await tx`
        UPDATE runtime_image_tool_requests
        SET status = 'merged',
            merged_into_id = ${targetCanonical.id},
            decision_reason = ${validated.decisionReason},
            resolved_in_version = NULL,
            reviewed_by = ${reviewer},
            reviewed_at = now(),
            updated_at = now()
        WHERE id = ${requestId}
        RETURNING *
      `;
      return { before, after: row };
    }

    const [row] = await tx`
      UPDATE runtime_image_tool_requests
      SET status = ${validated.nextStatus},
          decision_reason = ${validated.decisionReason},
          resolved_in_version = ${validated.resolvedInVersion},
          merged_into_id = NULL,
          reviewed_by = ${reviewer},
          reviewed_at = now(),
          updated_at = now()
      WHERE id = ${requestId}
      RETURNING *
    `;
    return { before, after: row };
  });

  await audit(req, {
    action: "runtime_image.tool_request_reviewed",
    resourceType: "runtime_image_tool_request",
    resourceId: requestId,
    before: { status: updated.before.status, merged_into_id: updated.before.merged_into_id },
    after: {
      status: updated.after.status,
      decision_reason: updated.after.decision_reason,
      resolved_in_version: updated.after.resolved_in_version,
      merged_into_id: updated.after.merged_into_id,
    },
  });

  return {
    id: String(updated.after.id),
    status: String(updated.after.status) as RuntimeToolRequestStatus,
    decision_reason: updated.after.decision_reason ? String(updated.after.decision_reason) : null,
    resolved_in_version: updated.after.resolved_in_version ? String(updated.after.resolved_in_version) : null,
    merged_into_id: updated.after.merged_into_id ? String(updated.after.merged_into_id) : null,
    reviewed_by: updated.after.reviewed_by ? String(updated.after.reviewed_by) : null,
    reviewed_at: toIsoOrNull(updated.after.reviewed_at as string | Date | null),
  };
}
