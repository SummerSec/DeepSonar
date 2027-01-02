import { randomUUID } from "node:crypto";
import { registerHistoricalContinuationRoutes } from "./historical-continuation-routes.js";
import { describeAttemptRecovery } from "../../provision-retry-budget.js";

import { observe } from "../../metrics.js";
import { readCompletionExecutionState } from "../platform-api/completion-state.js";
import { withWaitingExecutionStates } from "./list-execution-state.js";
import { readHumanContinuation } from "./human-continuation-store.js";
import { readJobHumanRequest, redactJobHumanRequestText } from "./job-human-request.js";
import { SharedAssetInputsList, TaskGoalReviewRequest, normalizeTaskContract } from "@deepsonar/shared-types";
import { SharedAssetInputValidationError } from "../shared-assets/index.js";
import { ControlInputError } from "../../control-input.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { registerRuntimeEvidenceRoutes } from "./runtime-evidence-routes.js";
import { registerEffectSettlementRoutes } from "./effect-settlement-routes.js";
import { registerRecoveryDiagnosticsRoutes } from "./recovery-diagnostics-routes.js";
import { z } from "zod";
import { projectPlanGaps } from "../plan-protocol/gap-projection.js";
import { audit } from "../../audit.js";
import { applyHumanDisposition } from "./human-disposition.js";
import { projectCredentialProviderError, projectJobEventPayload, projectJobPayload } from "../../credentials.js";
import { extractDispatchPrompt, parseJsonRecord } from "../../job-dispatch-prompt.js";
import {
  createJob,
  advancePlanTaskAfterTerminalJob,
  fixedPriorityForJob,
  lockCanvasForConvergence,
  priorityMatchesJob,
  rulesForProject,
  rolesForProject,
  triggerHubFromHumanComment,
} from "../../core.js";
import { sql } from "../../db.js";
import { asSqlExecutor } from "../../db-types.js";
import { FINDING_DISPOSITIONS } from "../../finding-disposition.js";
import { jobProvenance } from "../../import-provenance.js";
import { readEvidenceManifestOrInflight, readNormalizedStreamPage, readSessionArtifact, SESSION_VIEW_MAX_BYTES } from "../../evidence.js";
import { releaseDeviceLeasesForJobQuietly } from "../device/index.js";
import { readDeviceBindingDiagnostics } from "../device/binding-diagnostics.js";
import { readAuthorizedJobSkillObservability } from "../project-knowledge/skill-observability.js";
import { readGatewayUpstreamErrors } from "../../gateway-upstream-job-errors.js";
import { readGatewayStreamFailureDiagnostic } from "../../gateway-stream-job-diagnostics.js";
import { CursorError, cursorErrorHttpStatus, decodeCursor, encodeCursor, page, pageLimit } from "../../pagination.js";
import { runner } from "../../runtime.js";
import { PROJECT_MISMATCH, resolveActorProjectId } from "../../project-scope.js";
import { TaskSeedInputError } from "../../task-compose.js";
import { createSqlJobLifecycleApplication } from "../job-lifecycle/index.js";
import { recoverCancelledDerivedJob } from "./recovery.js";
import { projectJobProviderFields, projectJobSnapshot } from "../credential/projection.js";
import { projectContextDiagnostics } from "../context/index.js";
import { readProvisionFailureEvidence } from "../../provision-failure-evidence.js";
import { describeMissingEffectEvidence, gatewayUsageAwaitingVerification } from "../job-attempt/gateway-usage-evidence.js";
import { projectionVisibleUnsettledEffectConditionSql } from "../job-attempt/effect-status-predicates.js";
import { readLiveProvisioningAttemptId } from "./provisioning-projection.js";
import { readRuntimeProcessEvidence } from "../../runtime-process-evidence.js";
import {
  JOB_NOT_CANCELLABLE,
  JOB_NOT_RESUMABLE,
  SNAPSHOT_STALE,
  currentSnapshotUnresolvableBody,
  requeueJob,
  type RequeueJobResult,
} from "./rerun.js";
import { taskContractPreflight } from "../../task-contract-preflight.js";
import { PTY_CONSENT_MODE, ptyConsentActorId, ptyConsentScopeEligible, PtyContinuationConsentError } from "../job-lifecycle/pty-continuation-consent.js";
import { NATIVE_PLATFORM_STATUS_SUMMARY } from "../job-lifecycle/replay-licence.js";
import { createNativeStatusSummary } from "./create-native-status-summary.js";
import type { TargetAuthorizationSnapshot } from "../target-authorization/contract.js";

const CreateJobBody = z.object({
  project_id: z.string().uuid(),
  title: z.string().optional(),
  type: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).default({}),
  priority: z.number().int().optional(),
  timeout_sec: z.number().int().positive().optional(),
  stall_sec: z.number().int().min(0).max(172_800).optional(),
  shell_command_timeout_sec: z.number().int().min(10).max(10_800).optional(),
  max_requests: z.number().int().min(0).max(1_000_000).optional(),
  pty_continuation: z.literal(PTY_CONSENT_MODE).optional(),
  shared_asset_inputs: SharedAssetInputsList.optional(),
});
const PriorityBody = z.object({ priority: z.number().int() });
const STREAMABLE_JOB_STATUSES = new Set(["running", "waiting_human"]);

function sendRequeueError(
  reply: FastifyReply,
  result: Exclude<RequeueJobResult, { kind: "ok" }>,
  mode: "resume-frozen" | "rerun-current",
) {
  if (result.kind === "not_found") {
    return reply.code(404).send({ error: "job not found", error_code: "JOB_NOT_FOUND" });
  }
  if (result.kind === "not_resumable") {
    return reply.code(409).send({
      error: result.reason
        ?? `Job 状态 ${result.status} 不允许重新入队；仅 failed/timeout/orphan/waiting_human 可操作`,
      error_code: result.error_code ?? JOB_NOT_RESUMABLE,
      status: result.status,
      ...(result.missing_fields ? { missing_fields: result.missing_fields } : {}),
      ...(result.next_action ? { next_action: result.next_action } : {}),
      ...(result.provenance ? { provenance: result.provenance } : {}),
    });
  }
  if (result.kind === "target_authorization_blocked") {
    return reply.code(409).send({
      error: "目标授权 authority 未确认当前任务条件；未重新入队",
      error_code: "TARGET_AUTHORIZATION_BLOCKED",
      job_ids: [result.detail.job_id],
      stale_fields: result.detail.stale_fields,
      task_contract_blockers: result.blockers,
      ...(result.provenance ? { provenance: result.provenance } : {}),
    });
  }
  const currentUnresolvable = Boolean(result.detail.resolution_error)
    || result.detail.stale_fields.includes("current_snapshot_unresolvable");
  if (currentUnresolvable) {
    return reply.code(409).send({
      ...currentSnapshotUnresolvableBody(
        result.detail.resolution_error ?? "current snapshot resolution failed",
        { repair: result.detail.repair },
      ),
      job_ids: [result.detail.job_id],
      stale_fields: result.detail.stale_fields,
      ...(result.provenance ? { provenance: result.provenance } : {}),
    });
  }
  return reply.code(409).send({
    error: "冻结快照已不是当前受治理运行身份；请调用 POST /jobs/:id/rerun-current 按当前配置重新执行",
    error_code: SNAPSHOT_STALE,
    job_ids: [result.detail.job_id],
    stale_fields: result.detail.stale_fields,
    next_action: mode === "rerun-current" ? "fix-current-configuration" : "rerun-current",
    ...(result.provenance ? { provenance: result.provenance } : {}),
  });
}

/** Public ordinary Job creation is constrained by the project's role catalog. */
export function isPublicJobTypeAllowed(
  jobType: string,
  enabledRoles: readonly { name: string }[],
): boolean {
  const type = jobType.trim().toLowerCase();
  if (type === "verify") return true;
  return enabledRoles.some((role) => role.name === type);
}

export function registerJobControlRoutes(app: FastifyInstance): void {
  registerHistoricalContinuationRoutes(app);
  registerRuntimeEvidenceRoutes(app);
  registerEffectSettlementRoutes(app);
  registerRecoveryDiagnosticsRoutes(app);
  // ---------- Jobs ----------
  app.post("/jobs", async (req, reply) => {
    const body = CreateJobBody.parse(req.body);
    const scoped = resolveActorProjectId(req.actor?.projectId, body.project_id);
    if (!scoped.ok) {
      return reply.code(403).send({
        error: `token 仅限项目 ${req.actor?.projectId}`,
        error_code: PROJECT_MISMATCH,
      });
    }
    const projectId = scoped.projectId ?? body.project_id;
    if (body.type === NATIVE_PLATFORM_STATUS_SUMMARY) return createNativeStatusSummary(req, reply, projectId);
    const consentActorId = body.pty_continuation ? ptyConsentActorId(req.actor, projectId) : null;
    if (body.pty_continuation && !consentActorId) return reply.code(403).send({ error: "PTY 续做许可需要已认证管理员用户", error_code: "PTY_CONTINUATION_CONSENT_DENIED" });
    if (body.pty_continuation && !ptyConsentScopeEligible(body.type, body.payload)) return reply.code(409).send({ error: "当前任务不属于显式离线续做候选", error_code: "PTY_CONTINUATION_CONSENT_DENIED" });
    const reviewRequest = body.payload.goal_review === undefined ? undefined : TaskGoalReviewRequest.safeParse(body.payload.goal_review);
    if (reviewRequest && !reviewRequest.success) return reply.code(400).send({
      error: "目标评审请求结构无效。", error_code: "GOAL_REVIEW_REQUEST_INVALID", field: "payload.goal_review",
    });
    if (reviewRequest) {
      const [project] = await sql`SELECT status FROM projects WHERE id=${projectId}`;
      if (!project || project.status !== "active") return reply.code(409).send({
        error: "目标评审项目不可用。", error_code: "GOAL_REVIEW_PROJECT_UNAVAILABLE", field: "project_id",
      });
    }
    // `verify` remains a compatibility alias used by the runtime-image smoke
    // to inspect the governed Verify snapshot. It is still scheduler-owned
    // for priority/purpose, but unlike `verify_finding` it has no Finding
    // lifecycle and cannot confirm anything on its own.
    const systemJobTypes = new Set(["hub_reason", "verify_finding", "report", "goal_dispatcher", NATIVE_PLATFORM_STATUS_SUMMARY]);
    if (systemJobTypes.has(body.type.trim().toLowerCase()) || (reviewRequest && body.type.trim().toLowerCase() === "verify")) {
      return reply.code(409).send({ error: "scheduler-owned system Job types cannot be created through the public endpoint" });
    }
    if (!isPublicJobTypeAllowed(body.type, await rolesForProject(sql, projectId))) {
      return reply.code(409).send({ error: "role is not enabled for project" });
    }
    // Scheduling lanes are scheduler-owned.  A public caller may include
    // arbitrary payload metadata, but cannot smuggle convergence_evidence (or
    // another system lane) into a custom role's fixed priority class.
    const payload = { ...body.payload };
    delete payload.scheduling_purpose;
    delete payload.scheduler_owned;
    if (payload.verification_followup && typeof payload.verification_followup === "object" && !Array.isArray(payload.verification_followup)) {
      const followup = { ...(payload.verification_followup as Record<string, unknown>) };
      delete followup.scheduler_owned;
      payload.verification_followup = followup;
    }
    const expectedPriority = fixedPriorityForJob({
      type: body.type,
      payload,
      severity:
        payload.severity ?? (payload.finding as Record<string, unknown> | undefined)?.severity,
    });
    if (body.priority !== undefined && body.priority !== expectedPriority) {
      return reply.code(409).send({
        error: "priority is fixed by scheduling class",
        error_code: "PRIORITY_FIXED",
        expected_priority: expectedPriority,
      });
    }
    let taskContract;
    let targetAuthorization: TargetAuthorizationSnapshot | undefined;
    if (payload.task_contract !== undefined) {
      try {
        taskContract = normalizeTaskContract(payload.task_contract);
      } catch {
        return reply.code(400).send({
          error: "payload.task_contract 结构无效",
          error_code: "invalid_payload",
          field: "payload.task_contract",
        });
      }
      payload.task_contract = taskContract;
      const networkPolicy = payload.network_policy && typeof payload.network_policy === "object"
        && !Array.isArray(payload.network_policy)
        ? payload.network_policy as Record<string, unknown>
        : {};
      const currentRules = await rulesForProject(sql, projectId);
      const taskAllowEgress = currentRules.allowEgress && networkPolicy.allow_egress === true;
      const preflight = await taskContractPreflight(sql, projectId, taskContract, taskAllowEgress, {
        detailed: true,
        principalId: req.actor?.id ?? req.actor?.name ?? null,
        content: typeof payload.content === "string" ? payload.content : undefined,
      });
      targetAuthorization = preflight.targetAuthorization;
      if (preflight.blockers.length > 0) return reply.code(409).send({
        error: "任务所需前置条件尚未满足",
        error_code: "task_contract_blocked",
        task_contract_blockers: preflight.blockers,
      });
    }
    let canvasId: string | undefined;
    try {
      if (reviewRequest?.success) {
        const [source] = reviewRequest.data.finding_id ? await sql`SELECT c.id FROM findings f JOIN jobs j ON j.id=f.job_id
          JOIN canvases c ON c.id=j.canvas_id JOIN artifacts a ON a.id=f.artifact_id
          WHERE f.id=${reviewRequest.data.finding_id} AND a.id=${reviewRequest.data.candidate_artifact_id}
            AND f.project_id=${projectId} AND j.project_id=${projectId} AND c.project_id=${projectId}
            AND a.project_id=${projectId} AND a.canvas_id=c.id AND a.job_id=j.id` : await sql`
          SELECT c.id FROM canvas_nodes n JOIN jobs j ON j.id=n.job_id
          JOIN canvases c ON c.id=n.canvas_id JOIN artifacts a ON a.node_id=n.id AND a.id::text=n.body_json->>'artifact_id'
          WHERE n.id=${reviewRequest.data.fact_id!} AND n.node_type='fact' AND a.id=${reviewRequest.data.candidate_artifact_id}
            AND j.project_id=${projectId} AND c.project_id=${projectId} AND j.canvas_id=c.id
            AND a.project_id=${projectId} AND a.canvas_id=c.id AND a.job_id=j.id AND a.source_operation='emit_fact'`;
        if (!source) return reply.code(404).send({
          error: "目标评审候选在当前项目不可用。", error_code: "GOAL_REVIEW_SOURCE_NOT_FOUND", field: "payload.goal_review",
        });
        canvasId = String(source.id);
        payload.goal_review = reviewRequest.data;
      }
      const { job, duplicated } = await createJob({
        projectId,
        canvasId,
        type: body.type,
        payload,
        priority: body.priority,
        timeoutSec: body.timeout_sec,
        stallSec: body.stall_sec,
        shellCommandTimeoutSec: body.shell_command_timeout_sec,
        maxRequests: body.max_requests,
        targetAuthorization,
        ...(body.shared_asset_inputs?.length
          ? {
              sharedAssetInputs: body.shared_asset_inputs.map((item) => ({
                version_id: item.version_id,
                content_sha256: item.content_sha256.toLowerCase(),
                source: "explicit_user_input" as const,
              })),
            }
          : {}),
        ...(consentActorId ? { ptyContinuationConsentActorId: consentActorId } : {}),
      }, canvasId ? undefined : { projectId, title: body.title ?? `${body.type} 任务`, target: { type: body.type, ...payload } });
      if (duplicated) return reply.code(409).send({ error: "冲突的活动 Job 已存在" });
      return reply.code(201).send(job);
    } catch (error) {
      if (error instanceof SharedAssetInputValidationError) {
        return reply.code(error.httpStatus).send(error.toResponseBody());
      }
      if (error instanceof PtyContinuationConsentError) return reply.code(409).send({ error: "创建期续做许可无法确认；任务未创建", error_code: error.message });
      if (error instanceof TaskSeedInputError) return reply.code(400).send({ error: error.message, error_code: "TASK_SEEDS_NOT_ALLOWED" });
      if (reviewRequest && error instanceof ControlInputError) return reply.code(409).send({
        error: error.message, error_code: error.code, field: error.path ?? "payload.goal_review", details: error.details,
      });
      throw error;
    }
  });

  app.get("/jobs", async (req, reply) => {
    const multi = z.string().max(4000).refine(raw => {
      const items = raw.split(",");
      return items.length <= 100 && items.every(item => item.trim().length > 0);
    }).optional();
    const filters = z.object({
      project_id: z.string().uuid().optional(), project_ids: multi,
      canvas_id: z.string().uuid().optional(), canvas_ids: multi,
      type: multi, status: multi, agent_cli: multi, model: multi,
      cursor: z.string().optional(), after: z.string().optional(), limit: z.string().optional(),
    }).safeParse(req.query);
    if (!filters.success) return reply.code(400).send({ error: "invalid jobs filters", error_code: "INVALID_FILTER" });
    const q = filters.data;
    const split = (raw?: string) => raw?.split(",").map(value => value.trim()).filter(Boolean) ?? [];
    const projectIds = split(q.project_ids);
    const canvases = split(q.canvas_ids), statuses = split(q.status), types = split(q.type);
    if ([...projectIds, ...canvases].some(id => !z.string().uuid().safeParse(id).success)) {
      return reply.code(400).send({ error: "invalid filter id", error_code: "INVALID_ID" });
    }
    if (projectIds.some(id => !resolveActorProjectId(req.actor?.projectId, id).ok)) {
      return reply.code(403).send({ error: "project scope denied", error_code: "PROJECT_MISMATCH" });
    }
    const clis = split(q.agent_cli), models = split(q.model);
    // 联表项目名 / 画布标题；从冻结快照抽出 CLI / 模型 / 角色，列表实时展示
    // agent_snapshot_json 在 createJob 时冻结，列表侧不二次解析 RoleConfig
    const scope = resolveActorProjectId(req.actor?.projectId, q.project_id);
    if (!scope.ok) return reply.code(403).send({ error: "project scope denied" });
    const projectId = scope.projectId ?? null;
    const canvasId = q.canvas_id?.trim() || null;
    const after = q.cursor ?? q.after ?? null;
    const paginated = Boolean(canvasId || canvases.length || after || q.limit || q.cursor);
    const cursor = after ? decodeCursor(after, "jobs") : null;
    if (after && (!cursor?.created_at || !cursor.id)) {
      return reply.code(400).send({ error: "invalid jobs cursor", error_code: "INVALID_CURSOR" });
    }
    const limit = paginated ? pageLimit(q.limit) : 200;
    const queryStartedAt = performance.now();
    let queryResult: "success" | "error" = "success";
    const rows = await (async () => sql<Array<Record<string, unknown> & { id: string; status: string; cursor_created_at: string }>>`
      WITH page_jobs AS MATERIALIZED (
        SELECT j.id, j.project_id, j.canvas_id, j.parent_job_id, j.type, j.status, j.priority, j.error,
               j.started_at, j.finished_at, j.created_at, j.agent_snapshot_json
        FROM jobs j
        WHERE (${projectId}::uuid IS NULL OR j.project_id = ${projectId}::uuid)
          AND (${!projectIds.length} OR j.project_id = ANY(${projectIds}::uuid[]))
          AND (${!canvases.length} OR j.canvas_id = ANY(${canvases}::text[]))
          AND (${!statuses.length} OR j.status = ANY(${statuses}::text[]))
          AND (${!types.length} OR j.type = ANY(${types}::text[]))
          AND (${!clis.length} OR j.agent_snapshot_json->>'agent_cli' = ANY(${clis}::text[]))
          AND (${!models.length} OR j.agent_snapshot_json->>'model' = ANY(${models}::text[]))
          AND (${canvasId}::text IS NULL OR j.canvas_id = ${canvasId})
          AND (${cursor?.created_at ?? null}::text::timestamptz IS NULL
            OR j.created_at < ${cursor?.created_at ?? null}::text::timestamptz
            OR (j.created_at = ${cursor?.created_at ?? null}::text::timestamptz AND j.id < ${cursor?.id ?? null}::uuid))
        ORDER BY j.created_at DESC, j.id DESC
        LIMIT ${paginated ? limit + 1 : limit}
      )
      SELECT j.id, j.project_id, j.canvas_id, j.parent_job_id, j.type, j.status, j.priority, j.error,
             j.started_at, j.finished_at, j.created_at,
             to_char(j.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
             p.name AS project_name, c.title AS canvas_title,
             snap.agent_cli,
             snap.model,
             snap.upstream_model,
             snap.name AS role_name,
             snap.credential_provider,
             NULLIF(snap.role_config_version, '')::int AS role_config_version,
             COALESCE(
               NULLIF(snap.runtime_image->>'image_key', ''),
               NULLIF(snap.runtime_image_key, '')
             ) AS runtime_image_key
      FROM page_jobs j
      JOIN projects p ON p.id = j.project_id
      LEFT JOIN canvases c ON c.id = j.canvas_id
      LEFT JOIN LATERAL jsonb_to_record(
        CASE WHEN jsonb_typeof(j.agent_snapshot_json) = 'object' THEN j.agent_snapshot_json ELSE '{}'::jsonb END
      ) AS snap(
        agent_cli text,
        model text,
        upstream_model text,
        name text,
        credential_provider text,
        role_config_version text,
        runtime_image jsonb,
        runtime_image_key text
      ) ON true
      ORDER BY j.created_at DESC, j.id DESC`)()
      .catch((error: unknown) => {
        queryResult = "error";
        throw error;
      })
      .finally(() => {
        // #1136：只记 SQL 段；失败也记（否则最慢的失败样本会从分位数里消失），异常照常透传
        observe("deepsonar_api_list_query_seconds", (performance.now() - queryStartedAt) / 1000, {
          endpoint: "jobs",
          paginated: paginated ? "yes" : "no",
          result: queryResult,
        });
      });
    const pageRows = rows.slice(0, limit);
    const items = await withWaitingExecutionStates(pageRows, id => readCompletionExecutionState(sql, id))
      .then(items => items.map(({ cursor_created_at: _cursorCreatedAt, ...row }) => projectJobProviderFields(row as Record<string, unknown>)));
    if (!paginated) return items;
    const last = pageRows.at(-1);
    const hasMore = rows.length > limit;
    const result = page(items, {
      after,
      nextCursor: hasMore && last
        ? encodeCursor({ kind: "jobs", id: String(last.id), created_at: String(last.cursor_created_at) })
        : null,
      hasMore,
      live: false,
      query_plane: "current",
    });
    return { ...result, actor_project_id: req.actor?.projectId ?? null };
  });

  const DISPOSITIONS = FINDING_DISPOSITIONS;

  app.patch("/findings/:id/disposition", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        disposition: z.enum(DISPOSITIONS),
        note: z.string().max(2000).optional(),
        duplicate_of: z.string().uuid().optional(),
        // #1264: 人工确认可以引用本项目已有的证据（PoC/日志/附件），不新建上传通道。
        evidence_refs: z.array(z.string().uuid()).max(10).optional(),
      })
      .parse(req.body);
    const [cur] = await sql`SELECT id, disposition, verify_status, project_id FROM findings WHERE id = ${id}`;
    if (!cur) return reply.code(404).send({ error: "finding not found" });
    // 重复处置必须绑定同 project 的具体记录（#1206 R4），非 duplicate 不接受目标。
    let duplicateTarget: string | null = null;
    if (body.disposition === "duplicate") {
      if (!body.duplicate_of) {
        return reply.code(400).send({
          error_code: "DUPLICATE_TARGET_REQUIRED",
          error: "disposition=duplicate 必须提供 duplicate_of",
        });
      }
      if (body.duplicate_of === id) {
        return reply.code(400).send({ error_code: "DUPLICATE_TARGET_SELF", error: "duplicate_of 不能指向自身" });
      }
      const [target] = await sql`
        SELECT id FROM findings WHERE id = ${body.duplicate_of} AND project_id = ${cur.project_id}`;
      if (!target) {
        return reply.code(400).send({ error_code: "DUPLICATE_TARGET_NOT_FOUND", error: "当前项目中没有该 duplicate_of 目标" });
      }
      duplicateTarget = body.duplicate_of;
    } else if (body.duplicate_of) {
      return reply.code(400).send({
        error_code: "DUPLICATE_TARGET_NOT_ALLOWED",
        error: "仅 disposition=duplicate 允许 duplicate_of",
      });
    }
    // #1264：人工确认与系统技术验证是两个独立事实。这里只写 disposition，
    // 绝不改写 verify_status；Verify 的结论仍由 Scheduler 自己记录。
    const evidenceRefs = body.evidence_refs ?? [];
    if (evidenceRefs.length > 0) {
      const unique = [...new Set(evidenceRefs)];
      const owned = await sql`
        SELECT e.id FROM artifact_evidence e
        JOIN artifacts a ON a.id = e.artifact_id
        JOIN jobs j ON j.id = a.job_id
        WHERE e.id = ANY(${unique}::uuid[]) AND j.project_id = ${cur.project_id}`;
      const ownedIds = new Set(owned.map((row) => String(row.id)));
      const missing = unique.filter((ref) => !ownedIds.has(ref));
      if (missing.length > 0) {
        return reply.code(400).send({
          error_code: "EVIDENCE_REF_NOT_FOUND",
          error: "evidence_refs 必须指向当前项目中已存在的证据",
          missing,
        });
      }
    }
    const actorName = req.actor?.name ?? "unknown";
    const row = await applyHumanDisposition(req, sql, {
      findingId: id,
      disposition: body.disposition,
      note: body.note ?? null,
      duplicateOf: duplicateTarget,
      actorName,
      evidenceRefs,
    });
    if (!row) return reply.code(404).send({ error: "finding not found" });
    return row;
  });

  app.post("/findings/:id/comments", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        body: z.string().trim().min(1).max(8000),
        /** 默认 true：对 confirmed Finding 评论后唤醒 Hub 再决策 */
        request_hub: z.boolean().optional().default(true),
      })
      .parse(req.body);
    const [f] = await sql`
      SELECT id, project_id, verify_status, disposition FROM findings WHERE id = ${id}`;
    if (!f) return reply.code(404).send({ error: "finding not found" });
    const authorName = req.actor?.name ?? "unknown";
    const isConfirmed = f.verify_status === "confirmed" || f.disposition === "confirmed_vuln";
    const { row, hub } = await sql.begin(async (tx) => {
      // 先锁画布，再由评论外键锁定 Finding，与任务清理保持相同锁序。
      const commentId = randomUUID();
      const hub = body.request_hub && isConfirmed ? await triggerHubFromHumanComment(asSqlExecutor(tx), {
        findingId: id,
        commentId,
        commentBody: body.body,
        authorName,
      }) : null;
      const [row] = await tx`
        INSERT INTO finding_comments ${tx({
          id: commentId,
          finding_id: id,
          body: body.body,
          author_type: req.actor?.type ?? "user",
          author_id: req.actor?.id ?? null,
          author_name: authorName,
        })}
        RETURNING *`;
      await tx`UPDATE findings SET updated_at = now() WHERE id = ${id}`;
      return { row, hub };
    });

    await audit(req, {
      action: "finding.comment",
      resourceType: "finding",
      resourceId: id,
      projectId: f.project_id as string,
      after: {
        comment_id: row.id,
        verified: f.verify_status,
        hub_queued: hub?.hub_queued ?? false,
        hub_reason: hub?.reason ?? null,
        hub_job_id: hub?.hub_job_id ?? null,
      },
    });
    return reply.code(201).send({
      ...row,
      hub: hub ?? {
        hub_queued: false,
        reason: isConfirmed ? "request_hub_false" : "not_confirmed",
      },
    });
  });

  app.delete("/findings/:id/comments/:commentId", async (req, reply) => {
    const { id, commentId } = req.params as { id: string; commentId: string };
    const [row] = await sql`
      DELETE FROM finding_comments
      WHERE id = ${commentId} AND finding_id = ${id}
      RETURNING id, finding_id`;
    if (!row) return reply.code(404).send({ error: "comment not found" });
    await audit(req, {
      action: "finding.comment_delete",
      resourceType: "finding_comment",
      resourceId: commentId,
    });
    return { ok: true };
  });

  app.post("/findings/:id/links", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        url: z.string().trim().url().max(2000),
        title: z.string().trim().max(200).optional(),
        link_type: z.enum(["related", "ticket", "pr", "doc", "evidence"]).default("related"),
      })
      .parse(req.body);
    const [f] = await sql`SELECT id, project_id FROM findings WHERE id = ${id}`;
    if (!f) return reply.code(404).send({ error: "finding not found" });
    const [row] = await sql`
      INSERT INTO finding_links ${sql({
        finding_id: id,
        url: body.url,
        title: body.title ?? "",
        link_type: body.link_type,
        created_by: req.actor?.name ?? null,
      })}
      RETURNING *`;
    await sql`UPDATE findings SET updated_at = now() WHERE id = ${id}`;
    await audit(req, {
      action: "finding.link",
      resourceType: "finding",
      resourceId: id,
      projectId: f.project_id as string,
      after: { link_id: row.id, url: body.url },
    });
    return reply.code(201).send(row);
  });

  app.delete("/findings/:id/links/:linkId", async (req, reply) => {
    const { id, linkId } = req.params as { id: string; linkId: string };
    const [row] = await sql`
      DELETE FROM finding_links WHERE id = ${linkId} AND finding_id = ${id} RETURNING id`;
    if (!row) return reply.code(404).send({ error: "link not found" });
    await audit(req, {
      action: "finding.link_delete",
      resourceType: "finding_link",
      resourceId: linkId,
    });
    return { ok: true };
  });

  // 上游失败的平台稳定码：显式只读拉取，不挂在 4 秒轮询的详情响应上（#1346 r3）。
  app.get("/jobs/:id/gateway-upstream-errors", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [job] = await sql`SELECT id, project_id, created_at FROM jobs WHERE id = ${id}`;
    if (!job) return reply.code(404).send({ error: "not found" });
    const actorProject = req.actor?.projectId ?? null;
    // 项目边界：拿到别人项目的 Job id 也不暴露其存在。
    if (actorProject !== null && actorProject !== String(job.project_id)) {
      return reply.code(404).send({ error: "not found" });
    }
    return {
      items: await readGatewayUpstreamErrors(sql, id, String(job.project_id), job.created_at as Date | string),
    };
  });

  void app.register(async (rateLimited) => {
    await rateLimited.register(rateLimit, { global: false });
    rateLimited.get("/jobs/:id", { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const [job] = await sql`SELECT j.*,
      CASE WHEN j.status IN ('pending','claimed','provisioning','running') AND j.type <> 'hub_reason' THEN (
        SELECT n.id FROM canvas_nodes n WHERE n.canvas_id=j.canvas_id AND n.job_id=j.id
          AND n.node_type IN ('job','intent','report') ORDER BY n.created_at DESC, n.id DESC LIMIT 1
      ) END AS target_node_id
      FROM jobs j WHERE j.id = ${id}`;
    if (!job) return reply.code(404).send({ error: "not found" });
    const provisioningAttemptId = await readLiveProvisioningAttemptId(sql, id, String(job.status));
    const [events, findings, attempts, effectRows, broadcasts, usage, canvases] = await Promise.all([
      sql`SELECT id, job_seq, attempt_id, type, payload_json, created_at FROM events WHERE job_id = ${id} ORDER BY id LIMIT 50`,
      sql`SELECT id, fingerprint, title, severity, location, verify_status FROM findings WHERE job_id = ${id}`,
      sql`SELECT id, attempt_no, status, phase, replay_policy, cancel_requested, cancel_requested_at,
                 snapshot_identity_json, state_json, sandbox_id, session_id, outcome_json, error,
                 started_at, finished_at, created_at, updated_at
            FROM job_attempts WHERE job_id = ${id} ORDER BY attempt_no DESC`,
      sql`SELECT e.id, e.attempt_id, e.effect_id, e.effect_kind, e.step, e.replay_policy, e.status,
                 e.resource_identity_json, e.intent_json, e.settlement_json, e.evidence_ref, e.error,
                 e.created_at, e.effect_started_at, e.settled_at, e.updated_at,
                 l.settlement_status AS ledger_settlement_status,
                 ${gatewayUsageAwaitingVerification(sql)} AS usage_awaiting_verification,
                 ${projectionVisibleUnsettledEffectConditionSql(sql, provisioningAttemptId)} AS visible_unsettled
            FROM job_attempt_effects e
            JOIN jobs j ON j.id = e.job_id
            LEFT JOIN job_attempts a ON a.id = e.attempt_id AND a.job_id = e.job_id
            LEFT JOIN job_usage_ledger l
              ON l.attempt_id = e.attempt_id
             AND l.effect_id = e.effect_id
             AND l.job_id = e.job_id
             AND l.project_id = ${String(job.project_id)}
           WHERE e.job_id = ${id}
           ORDER BY e.step, e.created_at`,
      sql`SELECT id, source_job_id, source_node_id, target_job_id, attempt_id, effect_id,
                 source_node_type, target_role, target_role_kind, attempt, delivery_status,
                 title, preview, payload_sha256, payload_chars, error, planned_at, delivered_at,
                 deadline_at, created_at, updated_at
            FROM canvas_broadcasts
           WHERE source_job_id = ${id} OR target_job_id = ${id}
           ORDER BY created_at DESC LIMIT 100`,
      sql`SELECT id, attempt_id, effect_id, request_no, provider, model,
                 model_catalog_match, upstream_reporting_model, input_tokens,
                 output_tokens, total_tokens, cache_read_input_tokens, cache_creation_input_tokens,
                 adjustment_tokens, settlement_status, source, workload, job_token_id,
                 observed_at, created_at
            FROM job_usage_ledger WHERE job_id = ${id} ORDER BY observed_at DESC, id DESC LIMIT 100`,
      job.canvas_id
        ? sql`SELECT title, target_json FROM canvases WHERE id = ${job.canvas_id as string}`
        : Promise.resolve([] as Array<{ title?: unknown; target_json?: unknown }>),
    ]);
    const snapshot = job.agent_snapshot_json;
    const missingModules =
      snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) && Array.isArray((snapshot as Record<string, unknown>).missing_modules)
        ? (snapshot as Record<string, unknown>).missing_modules
        : [];
    const payloadRecord = job.payload_json && typeof job.payload_json === "object" && !Array.isArray(job.payload_json)
      ? job.payload_json as Record<string, unknown>
      : {};
    const runtimeEvidence = payloadRecord.runtime_evidence && typeof payloadRecord.runtime_evidence === "object" && !Array.isArray(payloadRecord.runtime_evidence)
      ? payloadRecord.runtime_evidence as Record<string, unknown>
      : {};
    const attemptContext = attempts
      .map((attempt) => {
        const state = attempt.state_json && typeof attempt.state_json === "object" && !Array.isArray(attempt.state_json)
          ? attempt.state_json as Record<string, unknown>
          : null;
        return state?.runtime_context;
      })
      .find((value) => value !== undefined);
    const contextDiagnostics = projectContextDiagnostics(runtimeEvidence.context ?? attemptContext ?? null);
    const canvas = canvases[0];
    const dispatchedPrompt = extractDispatchPrompt(
      String(job.type ?? ""),
      payloadRecord,
      canvas
        ? { title: canvas.title, ...parseJsonRecord(canvas.target_json) }
        : undefined,
    );
    const latestAttemptNo = attempts.reduce((max, attempt) => Math.max(max, Number(attempt.attempt_no ?? 0)), 0);
    // 只有失败终态的 Attempt 才谈「后来怎么恢复的」；成功/在跑的不得被标成失败后恢复。
    // 没有任何按次证据能把 rerun 审计绑到某一次失败（audit 只记 Job 级状态），
    // 所以不做时间窗猜测：之后还有 Attempt 但无按次证据时如实留 unknown。
    const failedAttemptStatuses = new Set(["failed", "timeout", "cancelled", "orphan", "interrupted", "unknown"]);
    const attemptById = new Map(attempts.map((attempt) => [String(attempt.id), attempt]));
    const blockingEffects: Array<Record<string, unknown>> = [];
    const usageAwaitingVerification: Array<Record<string, unknown>> = [];
    const effects = effectRows.map(({ visible_unsettled, ...effect }) => effect);
    for (const effect of effectRows) {
      if (!effect.visible_unsettled) continue;
      const effectStatus = String(effect.status);
      const attempt = attemptById.get(String(effect.attempt_id));
      const awaitingUsage = effect.usage_awaiting_verification === true;
      const effectRowId = String(effect.id);
      const item = {
        effect_row_id: effectRowId,
        effect_id: String(effect.effect_id),
        job_id: String(job.id),
        job_type: String(job.type),
        job_status: String(job.status),
        attempt_id: String(effect.attempt_id),
        effect_kind: String(effect.effect_kind),
        status: effectStatus,
        replay_policy: String(effect.replay_policy),
        ledger_settlement_status: effect.ledger_settlement_status === null || effect.ledger_settlement_status === undefined
          ? null
          : String(effect.ledger_settlement_status),
        missing_evidence: describeMissingEffectEvidence(String(effect.effect_kind), effectStatus, awaitingUsage, job.sandbox_id ?? attempt?.sandbox_id),
        owner_role: awaitingUsage ? "platform_administrator" : "admin",
        diagnostics_path: `/jobs/${String(job.id)}/recovery-diagnostics`,
        settlement_path: awaitingUsage ? null : `/jobs/${String(job.id)}/effects/${effectRowId}/settlement`,
      };
      if (awaitingUsage) usageAwaitingVerification.push(item);
      else blockingEffects.push(item);
    }
    const [
      provisionDiagnostics,
      executionState,
      skillObservability,
      humanRequest,
      humanContinuation,
      processDiagnostics,
      gatewayStreamDiagnostic,
      deviceBinding,
    ] = await Promise.all([
      readProvisionFailureEvidence(sql, String(job.id), String(job.project_id), attempts),
      readCompletionExecutionState(sql, String(job.id)),
      // #1850：与 GET /projects/:id/skill-observability 权限保持一致；无 projects:read 时省略字段且不查询项目目录。
      readAuthorizedJobSkillObservability(
        sql,
        req.actor,
        {
          id: String(job.id),
          type: String(job.type ?? ""),
          transcript_uri: typeof job.transcript_uri === "string" ? job.transcript_uri : null,
          agent_snapshot_json: snapshot,
        },
        String(job.project_id),
      ),
      readJobHumanRequest(sql, String(job.id)),
      readHumanContinuation(sql, String(job.id)),
      readRuntimeProcessEvidence(sql, String(job.id), String(job.project_id)),
      readGatewayStreamFailureDiagnostic(sql, {
        jobId: String(job.id),
        projectId: String(job.project_id),
        since: job.created_at as Date | string,
        jobError: typeof job.error === "string" ? job.error : null,
        attempts,
        effects,
      }),
      // #1211：设备绑定诊断。
      readDeviceBindingDiagnostics(sql, {
        jobId: String(job.id),
        snapshot,
        canvasTarget: canvas?.target_json,
        roleName: String(snapshot && typeof snapshot === "object" ? (snapshot as Record<string, unknown>).name ?? job.type ?? "" : job.type ?? ""),
        attempts: attempts.map((attempt) => ({
          id: String(attempt.id),
          attempt_no: attempt.attempt_no ?? null,
          status: String(attempt.status),
          error: (attempt.error as string | null) ?? null,
          failure_reason: readAttemptFailureReason(attempt.outcome_json),
          // #1473：这次失败后来是自动重试、人工 rerun 还是没人接手；非失败 Attempt 不判定。
          recovery: failedAttemptStatuses.has(String(attempt.status))
            ? describeAttemptRecovery(attempt, latestAttemptNo)
            : null,
        })),
      }),
    ]);
    const safeJob = {
      ...job,
      execution_state: executionState,
      error: projectCredentialProviderError(job.error),
      payload_json: projectJobPayload(job.payload_json),
      plan_gaps: projectPlanGaps(String(job.id), job.payload_json),
      agent_snapshot_json: projectJobSnapshot(snapshot),
    };
    return {
      query_plane: "current",
      provenance: jobProvenance(String(job.status), job.payload_json),
      job: safeJob,
      human_request: humanRequest,
      human_continuation: humanContinuation,
      dispatched_prompt: dispatchedPrompt || null,
      events: events.map((event) => ({
        ...event,
        payload_json: event.type === "human" ? redactJobHumanRequestText(projectJobEventPayload(event.payload_json))
          : projectJobEventPayload(event.payload_json),
      })),
      findings,
      attempts,
      provision_diagnostics: provisionDiagnostics,
      process_diagnostics: processDiagnostics,
      gateway_stream_diagnostic: gatewayStreamDiagnostic,
      effects,
      effect_reconciliation: {
        blocking_effects: blockingEffects,
        usage_awaiting_verification: usageAwaitingVerification,
      },
      broadcasts,
      usage,
      missing_modules: missingModules,
      context_diagnostics: contextDiagnostics,
      device_binding: deviceBinding,
      ...(skillObservability !== undefined ? { skill_observability: skillObservability } : {}),
    };
    });
  });

  /** job_attempts.outcome_json.reason 是调度器分类后的终态原因；只取字符串，不猜其它形状。 */
  function readAttemptFailureReason(outcome: unknown): string | null {
    if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) return null;
    const reason = (outcome as Record<string, unknown>).reason;
    return typeof reason === "string" && reason ? reason : null;
  }

  /** Keyset event pages keep the heavy timeline out of the Job detail request. */
  app.get("/jobs/:id/events", async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { cursor?: string; after?: string; limit?: string };
    const [job] = await sql`SELECT id FROM jobs WHERE id = ${id}`;
    if (!job) return reply.code(404).send({ error: "job not found", error_code: "JOB_NOT_FOUND" });
    const after = q.cursor ?? q.after ?? null;
    const cursor = after ? decodeCursor(after, "events") : null;
    if (after && (!cursor?.created_at || !cursor.id)) {
      return reply.code(400).send({ error: "invalid events cursor", error_code: "INVALID_CURSOR" });
    }
    const limit = pageLimit(q.limit);
    const rows = await sql`
      SELECT id, job_seq, attempt_id, type, payload_json, created_at,
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
      FROM events WHERE job_id = ${id}
        AND (${cursor?.created_at ?? null}::text::timestamptz IS NULL
          OR created_at > ${cursor?.created_at ?? null}::text::timestamptz
          OR (created_at = ${cursor?.created_at ?? null}::text::timestamptz AND id > ${cursor?.id ?? null}::bigint))
      ORDER BY created_at ASC, id ASC
      LIMIT ${limit + 1}`;
    const pageRows = rows.slice(0, limit);
    const items = pageRows.map(({ cursor_created_at: _cursorCreatedAt, ...event }) => ({
      ...event,
      payload_json: event.type === "human" ? redactJobHumanRequestText(projectJobEventPayload(event.payload_json))
        : projectJobEventPayload(event.payload_json),
    }));
    const last = pageRows.at(-1);
    return page(items, {
      after,
      nextCursor: rows.length > limit && last
        ? encodeCursor({ kind: "events", id: String(last.id), created_at: String(last.cursor_created_at) })
        : null,
      hasMore: rows.length > limit,
      live: false,
      query_plane: "history",
    });
  });

  app.get("/jobs/:id/evidence", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [job] = await sql`
      SELECT id, status, transcript_uri, agent_snapshot_json
      FROM jobs WHERE id = ${id}`;
    if (!job) return reply.code(404).send({ error: "job not found" });
    const snapshot = (job.agent_snapshot_json ?? {}) as Record<string, unknown>;
    const manifest = await readEvidenceManifestOrInflight(id, {
      cli: typeof snapshot.agent_cli === "string" ? snapshot.agent_cli : null,
      ...(job.status === "orphan"
        ? {
            captureError:
              "Scheduler 重启后原沙箱已销毁，CLI Session 无法跨容器恢复；未伪造 Session 归档。",
          }
        : {}),
    });
    if (!manifest) return reply.code(404).send({ error: "该 Job 没有持久化运行证据" });
    return { transcript_uri: job.transcript_uri, manifest };
  });

  app.get("/jobs/:id/evidence/session", async (req, reply) => {
    const { id } = req.params as { id: string };
    const path = typeof (req.query as { path?: unknown }).path === "string"
      ? (req.query as { path: string }).path.trim()
      : "";
    const session = await readSessionArtifact(id, path || null);
    if (!session) {
      return reply.code(404).send({
        error: path ? "该 Job 没有这份 Session 归档" : "该 Job 没有原始 Session",
        error_code: path ? "SESSION_ARTIFACT_NOT_FOUND" : "SESSION_MISSING",
      });
    }
    return {
      meta: session.meta,
      artifacts: session.artifacts,
      ...(session.projection ? { projection: session.projection } : {}),
      text: session.content.subarray(0, SESSION_VIEW_MAX_BYTES).toString("utf8"),
      truncated: session.content.byteLength > SESSION_VIEW_MAX_BYTES,
    };
  });

  app.get("/jobs/:id/evidence/session/download", async (req, reply) => {
    const { id } = req.params as { id: string };
    const path = typeof (req.query as { path?: unknown }).path === "string"
      ? (req.query as { path: string }).path.trim()
      : "";
    const session = await readSessionArtifact(id, path || null);
    if (!session) {
      return reply.code(404).send({
        error: path ? "该 Job 没有这份 Session 归档" : "该 Job 没有原始 Session",
        error_code: path ? "SESSION_ARTIFACT_NOT_FOUND" : "SESSION_MISSING",
      });
    }
    const safeName = session.meta.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (session.projection) {
      reply.header("x-deepsonar-session-projection", session.projection.kind);
      reply.header("content-digest", `sha-256=:${Buffer.from(session.projection.sha256, "hex").toString("base64")}:`);
    }
    return reply
      .header("content-type", "application/x-ndjson; charset=utf-8")
      .header("content-disposition", `attachment; filename="${safeName}"`)
      .send(session.content);
  });

  app.get("/jobs/:id/evidence/stream", async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { cursor?: string; after?: string; limit?: string; tail?: string };
    const [job] = await sql`SELECT id, status, transcript_uri FROM jobs WHERE id = ${id}`;
    if (!job) return reply.code(404).send({ error: "job not found" });
    const after = q.cursor ?? q.after ?? null;
    const streamable = STREAMABLE_JOB_STATUSES.has(String(job.status));
    let result;
    try {
      result = await readNormalizedStreamPage(id, {
        after,
        limit: pageLimit(q.limit),
        tail: q.tail === "1" || q.tail === "true",
        live: streamable,
        expectLocal: streamable || Boolean(job.transcript_uri),
      });
    } catch (error) {
      if (error instanceof CursorError) {
        return reply.code(cursorErrorHttpStatus(error.code)).send({
          error: error.code,
          error_code: error.code,
          gap: error.code === "CURSOR_GAP",
        });
      }
      throw error;
    }
    return result;
  });

  // 只有 pending 可调整优先级（运行中/终态改优先级无意义）
  app.patch("/jobs/:id/priority", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = PriorityBody.parse(req.body);
    const [current] = await sql`
      SELECT id, type, status, priority, finding_id, payload_json
      FROM jobs WHERE id = ${id}`;
    if (!current) return reply.code(404).send({ error: "job not found" });
    let severity: string | undefined;
    if (current.finding_id) {
      const [finding] = await sql`SELECT severity FROM findings WHERE id = ${current.finding_id as string}`;
      severity = finding?.severity as string | undefined;
    }
    const expected = fixedPriorityForJob({
      type: current.type as string,
      severity,
      payload: (current.payload_json ?? {}) as Record<string, unknown>,
    });
    if (!priorityMatchesJob({
      type: current.type as string,
      severity,
      payload: (current.payload_json ?? {}) as Record<string, unknown>,
    }, body.priority)) {
      return reply.code(409).send({
        error: "priority is fixed by scheduling class; use an in-class value",
        error_code: "PRIORITY_FIXED",
        expected_priority: expected,
      });
    }
    const [job] = await sql`
      UPDATE jobs SET priority = ${body.priority}
      WHERE id = ${id} AND status = 'pending'
      RETURNING id, status, priority`;
    if (!job) return reply.code(409).send({ error: "只有 pending 状态的 job 可调整优先级" });
    await audit(req, { action: "job.priority", resourceType: "job", resourceId: id, after: { priority: body.priority } });
    return job;
  });

  // 取消 / 强制退出（§8.3）：置 cancel 终态 + 立即停容器 + 画布节点同步；后续语义事件在摄入门禁以 job_not_running 拒绝
  app.post("/jobs/:id/cancel", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        /** 强制退出时写入 error 字段，便于 UI/审计区分 */
        force: z.boolean().optional(),
        reason: z.string().max(500).optional(),
      })
      .parse(req.body ?? {});
    const reason =
      body.reason?.trim() ||
      (body.force ? "强制退出" : "cancelled");
    const job = await createSqlJobLifecycleApplication().cancelJob(id, reason);
    if (!job) return reply.code(409).send({ error: "job 不在可取消状态", error_code: JOB_NOT_CANCELLABLE });
    if (job.sandbox_id) {
      await runner.destroy({ sandboxId: job.sandbox_id as string }).catch((e) => {
        console.error(`[cancel] 沙箱回收失败 ${job.sandbox_id}:`, e);
      });
    }
    // 设备租约（#495）：取消即释放，不让设备被终态 Job 占着。
    await releaseDeviceLeasesForJobQuietly(id, "cancelled");
    await sql.begin(async (txRaw) => {
      // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as the target.
      const tx = txRaw as unknown as typeof sql;
      await lockCanvasForConvergence(tx, (job.canvas_id as string | null) ?? null);
      await tx`
        UPDATE canvas_nodes SET status = 'cancelled', updated_at = now()
        WHERE job_id = ${id} AND node_type = ANY(${["job", "intent", "report"]})`;
      await advancePlanTaskAfterTerminalJob(tx, id);
    });
    await recoverCancelledDerivedJob(job, reason).catch((e) =>
      console.error(`[cancel] derived job recovery failed:`, e),
    );
    await audit(req, {
      action: body.force ? "job.force_cancel" : "job.cancel",
      resourceType: "job",
      resourceId: id,
      projectId: (job.project_id as string) ?? null,
      after: { status: "cancelled", force: body.force ?? false, reason },
    });
    await sql`SELECT pg_notify('deepsonar_jobs', 'job_cancelled')`;
    return { id: job.id, status: job.status, force: body.force ?? false, reason };
  });

  /** 强制退出画布上全部活动 Job（pending/claimed/provisioning/running/waiting_human） */
  app.post("/canvases/:id/jobs/cancel-active", async (req, reply) => {
    const { id: canvasId } = req.params as { id: string };
    const body = z
      .object({ reason: z.string().max(500).optional() })
      .parse(req.body ?? {});
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${canvasId}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    const reason = body.reason?.trim() || "强制退出全部活动 Job";
    const active = await createSqlJobLifecycleApplication().cancelJobsOnCanvas(canvasId, reason);
    if (active.length > 0) {
      await sql.begin(async (txRaw) => {
        // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as the target.
        const tx = txRaw as unknown as typeof sql;
        await lockCanvasForConvergence(tx, canvasId);
        for (const cancelledJob of active) {
          await tx`
            UPDATE canvas_nodes SET status = 'cancelled', updated_at = now()
            WHERE job_id = ${cancelledJob.id as string} AND node_type = ANY(${["job", "intent", "report"]})`;
          await advancePlanTaskAfterTerminalJob(tx, String(cancelledJob.id));
        }
      });
    }
    let cancelled = 0;
    for (const job of active) {
      const jobId = job.id as string;
      cancelled += 1;
      if (job.sandbox_id) {
        await runner.destroy({ sandboxId: job.sandbox_id as string }).catch((err) => warnSwallowedError("job-control", "force_cancel_destroy_sandbox", err, { jobId }));
      }
      await releaseDeviceLeasesForJobQuietly(jobId, "cancelled");
      await recoverCancelledDerivedJob(job, reason).catch((err) => warnSwallowedError("job-control", "force_cancel_recover_derived_job", err, { jobId }));
    }
    await audit(req, {
      action: "canvas.force_cancel_active",
      resourceType: "canvas",
      resourceId: canvasId,
      projectId: canvas.project_id as string,
      after: { cancelled, reason },
    });
    await sql`SELECT pg_notify('deepsonar_jobs', 'canvas_force_cancel')`;
    return { canvas_id: canvasId, cancelled, reason };
  });

  // 使用创建期冻结快照重新执行：同 Job、新 Attempt。当前受治理身份已经
  // 漂移时必须 fail closed，禁止静默继续使用旧 CLI/model/credential/runtime。
  app.post("/jobs/:id/resume", async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await requeueJob(id, "resume-frozen");
    if (result.kind !== "ok") return sendRequeueError(reply, result, "resume-frozen");
    await audit(req, {
      action: "job.resume",
      resourceType: "job",
      resourceId: id,
      projectId: (result.job.project_id as string) ?? null,
      before: { status: result.from_status },
      after: {
        status: "pending",
        execution: "frozen_snapshot",
        snapshot_refreshed: false,
      },
    });
    return {
      ...result.job,
      execution: "frozen_snapshot",
      snapshot_refreshed: false,
      provenance: result.provenance,
      message: "已使用旧冻结快照重新入队；Dispatcher 将为同一 Job 创建新 Attempt",
    };
  });

  // 按当前 RoleConfig/Credential/项目策略完整重冻，再以同 Job、新 Attempt 执行。
  app.post("/jobs/:id/rerun-current", async (req, reply) => {
    const { id } = req.params as { id: string };
    // #1223：断点不可用时允许显式放弃现场（沿用既有重跑审计与准入，不新增路由）。
    const abandonCheckpoint = (req.body as { abandon_checkpoint?: unknown } | null)?.abandon_checkpoint === true;
    const result = await requeueJob(id, "rerun-current", undefined, { abandonCheckpoint });
    if (result.kind !== "ok") return sendRequeueError(reply, result, "rerun-current");
    await audit(req, {
      action: "job.rerun_current",
      resourceType: "job",
      resourceId: id,
      projectId: (result.job.project_id as string) ?? null,
      before: { status: result.from_status },
      after: {
        status: "pending",
        execution: "current_snapshot",
        snapshot_refreshed: true,
        ...(result.abandoned_checkpoint ? { abandoned_checkpoint: true } : {}),
      },
    });
    return {
      ...result.job,
      execution: "current_snapshot",
      snapshot_refreshed: true,
      abandoned_checkpoint: result.abandoned_checkpoint,
      provenance: result.provenance,
      message: "已按当前配置重冻快照并重新入队；画布与历史 Attempt/effect 保持不变",
    };
  });
}
