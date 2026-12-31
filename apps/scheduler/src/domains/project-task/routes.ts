import { lockPurgeableCanvasArtifacts } from "../shared-assets/usage-retention.js";
import { lockCanvasContinuationBudgets } from "../job-control/continuation-budget.js";
import { inspectGatewayRequestBudget, ensureGatewayRequestBudget, GatewayRequestBudgetError } from "../../gateway-request-policy.js";
import { readRepairRequeueAdmission } from "../job-control/repair-admission.js";
import { admitRepairGeneration } from "../job-attempt/repair-generation.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DeviceRequirement, FindingProtocolConfig, RuntimeProfileOverridePayload, SharedAssetInputsList, TaskContract, normalizeTaskContract, taskContractWarnings } from "@deepsonar/shared-types";
import { z } from "zod";
import { audit, recordDurableAudit } from "../../audit.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { freezeJobRuntimeConfiguration } from "../../job-runtime-freeze.js";
import {
  DISPATCH_CLAIM_ADVISORY_KEY,
  advancePlanTaskAfterTerminalJob,
  createJob,
  ensureCanvasForTask,
  fixedPriorityForJob,
  globalRules,
  rulesForProject,
  maybeTriggerHub,
  normalizePendingJobPriority,
  patchCanvasConvergence,
  projectJobQuotaFromConfig,
  resolveAgentSnapshotForJob,
} from "../../core.js";
import { sql } from "../../db.js";
import { asSqlExecutor, type SqlExecutor } from "../../db-types.js";
import { ControlInputError } from "../../control-input.js";
import { runner, workspaceSnapshotVolumeManager } from "../../runtime.js";
import { reapOrphanWorkspaceSnapshotVolumes, type WorkspaceSnapshotCleanupTarget } from "../workspace-snapshots/index.js";
import { recoverCancelledDerivedJob } from "../job-control/recovery.js";
import {
  SNAPSHOT_STALE,
  currentSnapshotUnresolvableBody,
  frozenSnapshotStaleDetail,
  isSnapshotUnresolvableError,
  requeueJob,
  RecoveryTransitionError,
  JOB_NOT_RESUMABLE,
  requeueTargetAuthorizationBlockers,
  revokeOldRuntimeGrants,
  type SnapshotStaleDetail,
} from "../job-control/rerun.js";
import { markAttemptInterrupted } from "../job-attempt/index.js";
import { createSqlJobLifecycleApplication } from "../job-lifecycle/index.js";
import type { JobLifecycleRow } from "../job-lifecycle/index.js";
import { interruptProvision } from "../job-attempt/provision-cancellation.js";
import {
  DeviceNotAuthorizedError,
  freezeSnapshotDeviceRequirement,
  releaseDeviceLeasesForJobQuietly,
} from "../device/index.js";
import { freezeSnapshotEnvironment } from "../../snapshot-environment.js";
import { recordSnapshotSharedAssets, SharedAssetInputValidationError } from "../shared-assets/index.js";
import { runtimeImageHttpError } from "../../runtime-images.js";
import { projectJobProviderFields, projectJobSnapshot } from "../credential/projection.js";
import {
  freezeAgentSnapshotNetworkPolicy,
} from "../role-runtime-snapshot/index.js";
import { noteScheduleWakeAt } from "../../schedule-wake.js";
import { clearTaskSchedule, resolveCreateTaskSchedule } from "../../task-schedule.js";
import {
  TASK_EXECUTION_ACTIVE_STATUSES,
  readTaskExecutionControl,
  setTaskExecutionControl,
  taskExecutionProjection,
} from "../../task-execution-control.js";
import {
  PatchTaskIntentBody,
  applyRootBodyIntent,
  applyTaskIntentPatch,
  taskIntentSavedMessage,
} from "../../task-intent.js";
import {
  MAX_TASK_SEED_FINDINGS,
  TASK_KINDS,
  TaskSeedInputError,
  frozenTaskSeeds,
  insertTaskSeedProjections,
  validateFrozenTaskSeedsForRetry,
} from "../../task-compose.js";

import { taskContractPreflight, taskContractRuntimeBlockers } from "../../task-contract-preflight.js";
import type { TargetAuthorizationSnapshot } from "../target-authorization/contract.js";
import { recordTargetAuthorizationGrant, targetAuthorizationRequired } from "../target-authorization/index.js";
import { applyPlanObjectivePatch, PlanObjectivePatch, readPersistedPlanObjective } from "../plan-protocol/objective.js";
import { classifyRetryRetention, retryRetentionGuidance } from "./retry-retention.js";
import { SharedAssetScopeError } from "../shared-assets/application.js";
import { normalizeEnvironment, type MergedEnvironment } from "../../target-environment-merge.js";
import { ProjectEnvironmentBody } from "../../settings-validation.js";
import { readProjectEnvironment } from "./project-environment.js";
import { CreateProjectTrafficAuditSchema, upsertProjectTrafficAuditPolicyInTx } from "../traffic-audit/index.js";

const CreateProjectBody = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  traffic_audit: CreateProjectTrafficAuditSchema.optional(),
});
const PatchProjectBody = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  status: z.enum(["active", "archived"]).optional(),
  // #1320：项目默认目标环境；显式 null 表示清除，回到"未声明"。
  target_environment: ProjectEnvironmentBody.nullable().optional(),
});
const CreateTaskBody = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(20_000),
  allow_egress: z.boolean().optional(),
  task_contract: TaskContract.optional(),
  finding_protocol: FindingProtocolConfig.optional(),
  kind: z.enum(TASK_KINDS).default("standard"),
  /** 真实设备接入（#495）：声明设备需求，冻结进 Job 快照；需项目先 opt-in。 */
  device: DeviceRequirement.optional(),
  seed_finding_ids: z.array(z.string().uuid()).max(MAX_TASK_SEED_FINDINGS).optional(),
  /** #1219：目标环境（software/version）。创建期写入 Canvas target 并冻结进 Job 快照。 */
  environment: z.object({
    software: z.string().trim().min(1).max(80).optional(),
    version: z.string().trim().min(1).max(80).optional(),
  }).strict().optional(),
  /** ISO-8601 timestamptz; omit for immediate start. Wins over schedule_beijing_8am. */
  scheduled_start_at: z.string().datetime().optional(),
  /** When true (and scheduled_start_at omitted), start at next 08:00 Asia/Shanghai. */
  schedule_beijing_8am: z.boolean().optional(),
  /** Optional task-level Runtime Profile overlay frozen with the first Job. */
  runtime_profile: RuntimeProfileOverridePayload.optional(),
  /**
   * Optional user-owned Plan v2 objective. The objective belongs to the authenticated
   * user, so it can only be set through a user entry point (this request or the PATCH
   * endpoint); without it a Plan v2 task needs an extra PATCH before it can submit
   * (#887).
   */
  plan_objective: PlanObjectivePatch.optional(),
  /** 可选精确共享资产版本引用（用户从项目数据页或表单显式指定，不增加必填步骤）。 */
  shared_asset_inputs: SharedAssetInputsList.optional(),
}).strict();
const TriggerTaskBody = z.object({
  event_id: z.string().trim().min(1).max(200),
  source: z.string().trim().min(1).max(100),
  event_type: z.string().trim().min(1).max(100),
  title: z.string().trim().min(1).max(200).optional(),
  content: z.string().trim().min(1).max(20_000).optional(),
  data: z.record(z.string(), z.unknown()).default({}),
});

/** 只读预检不加锁。两条写路径均已依次锁住调度与画布。 */
async function canvasKnowledgeRetention(tx: SqlExecutor, canvasId: string, action: "availability" | "retry" | "delete") {
  if (action !== "availability") {
    await lockCanvasContinuationBudgets(asSqlExecutor(tx), canvasId);
    // 预算根先于成员。升级行锁，等已持有外键 KEY SHARE 的写入提交，再用下一条语句的新快照计数。
    await tx`SELECT id FROM jobs WHERE canvas_id = ${canvasId} ORDER BY id FOR UPDATE`;
    await tx`SELECT f.id FROM findings f JOIN jobs j ON j.id = f.job_id
      WHERE j.canvas_id = ${canvasId} ORDER BY f.id FOR UPDATE OF f`;
  }
  const [row] = await tx<Record<string, number>[]>`
    WITH canvas_jobs AS (SELECT id FROM jobs WHERE canvas_id = ${canvasId}),
         canvas_findings AS (SELECT id FROM findings WHERE job_id IN (SELECT id FROM canvas_jobs))
    SELECT
      (SELECT count(*)::int FROM project_finding_quality_observations
        WHERE subject_finding_id IN (SELECT id FROM canvas_findings)) AS quality_observations,
      (SELECT count(*)::int FROM findings
        WHERE duplicate_of IN (SELECT id FROM canvas_findings)
          AND job_id NOT IN (SELECT id FROM canvas_jobs)) AS external_duplicates,
      (SELECT count(*)::int FROM jobs
        WHERE canvas_id IS DISTINCT FROM ${canvasId}
          AND (parent_job_id IN (SELECT id FROM canvas_jobs) OR budget_owner_job_id IN (SELECT id FROM canvas_jobs)
            OR budget_execution_job_id IN (SELECT id FROM canvas_jobs))) AS external_jobs,
      (SELECT count(*)::int FROM task_reports WHERE canvas_id <> ${canvasId}
        AND report_job_id IN (SELECT id FROM canvas_jobs)) AS external_reports,
      (SELECT count(*)::int FROM job_continuations WHERE source_job_id IN (SELECT id FROM canvas_jobs)
        OR target_job_id IN (SELECT id FROM canvas_jobs)
        OR budget_owner_job_id IN (SELECT id FROM canvas_jobs)) AS continuation_budget_chain,
      (SELECT count(*)::int FROM project_knowledge_work w
        WHERE w.canvas_id = ${canvasId}
           OR w.origin_job_id IN (SELECT id FROM canvas_jobs)
           OR w.active_job_id IN (SELECT id FROM canvas_jobs)) AS work,
      (SELECT count(*)::int FROM project_knowledge_versions v
        WHERE v.creator_job_id IN (SELECT id FROM canvas_jobs)) AS versions,
      (SELECT count(*)::int FROM project_knowledge_proposals p
        WHERE p.maker_job_id IN (SELECT id FROM canvas_jobs)) AS proposals,
      (SELECT count(*)::int FROM project_knowledge_job_assignments a
        WHERE a.job_id IN (SELECT id FROM canvas_jobs)) AS assignments,
      (SELECT count(*)::int FROM project_knowledge_evaluations e
        WHERE e.actor_job_id IN (SELECT id FROM canvas_jobs)
           OR e.actor_attempt_id IN (
             SELECT id FROM job_attempts WHERE job_id IN (SELECT id FROM canvas_jobs)
           )) AS evaluations,
      (SELECT count(*)::int FROM project_knowledge_receipts r
        WHERE r.job_id IN (SELECT id FROM canvas_jobs)
           OR r.attempt_id IN (
             SELECT id FROM job_attempts WHERE job_id IN (SELECT id FROM canvas_jobs)
           )) AS receipts,
      (SELECT count(*)::int FROM device_leases l
        WHERE l.job_id IN (SELECT id FROM canvas_jobs)) AS device_leases`;
  const retained = Object.fromEntries(Object.entries(row).filter(([, count]) => count > 0));
  const verdict = classifyRetryRetention(retained);
  if (!verdict.blocked) return null;
  return {
    error_code: verdict.code, retained, retained_kinds: verdict.kinds, retained_reason: verdict.reason,
    ...retryRetentionGuidance(verdict, action === "delete" ? "delete" : "retry"),
  };
}

/** 清空运行数据，保留画布和仍受工作区生命周期管理的快照。 */
async function wipeCanvasRuntimeData(tx: SqlExecutor, canvasId: string): Promise<void> {
  // #1579: 覆盖前沿属于当前画布运行态视图；在清除节点与 Job 前同事务清空，避免旧状态失去引用后残留在重跑视图中。
  await tx`DELETE FROM canvas_coverage_items WHERE canvas_id = ${canvasId}`;
  await tx`UPDATE canvas_nodes SET job_id = NULL WHERE canvas_id = ${canvasId}`;
  await tx`DELETE FROM canvas_edges WHERE canvas_id = ${canvasId}`;
  await tx`DELETE FROM canvas_nodes WHERE canvas_id = ${canvasId}`;
  await tx`
    DELETE FROM finding_verification_rounds
    WHERE finding_id IN (
      SELECT f.id FROM findings f
      JOIN jobs j ON j.id = f.job_id
      WHERE j.canvas_id = ${canvasId}
    )
    OR verify_job_id IN (SELECT id FROM jobs WHERE canvas_id = ${canvasId})`;
  await tx`DELETE FROM finding_research WHERE canvas_id = ${canvasId}`;
  await tx`DELETE FROM finding_dedupe_clusters WHERE canvas_id = ${canvasId}`;
  await tx`DELETE FROM finding_research_runs WHERE canvas_id = ${canvasId}`;
  await tx`DELETE FROM task_reports WHERE canvas_id = ${canvasId}`;
  // 同项目的其他画布也能引用这些 Finding，只解除指向待删记录的引用。
  await tx`
    UPDATE jobs SET finding_id = NULL
    FROM findings f JOIN jobs origin ON origin.id = f.job_id
    WHERE jobs.finding_id = f.id AND origin.canvas_id = ${canvasId}`;
  await tx`
    DELETE FROM findings WHERE job_id IN (
      SELECT id FROM jobs WHERE canvas_id = ${canvasId}
    )`;
  await tx`
    DELETE FROM artifacts WHERE job_id IN (
      SELECT id FROM jobs WHERE canvas_id = ${canvasId}
    ) OR canvas_id = ${canvasId}`;
  await tx`
    DELETE FROM events WHERE job_id IN (
      SELECT id FROM jobs WHERE canvas_id = ${canvasId}
    )`;
  await tx`
    DELETE FROM event_dedup WHERE job_id IN (
      SELECT id FROM jobs WHERE canvas_id = ${canvasId}
    )`;
  // #904: the only per-job record that legitimately disappears with a task is its
  // knowledge *usage* (which knowledge a run pulled). Knowledge/governance rows and
  // device lease history are refused up front by canvasKnowledgeRetention instead —
  // deleting leases would erase append-only audit that DEVICE_HAS_LEASE_HISTORY relies on.
  await tx`
    DELETE FROM project_knowledge_usages
    WHERE job_id IN (SELECT id FROM jobs WHERE canvas_id = ${canvasId})`;
  await tx`UPDATE jobs SET parent_job_id = NULL WHERE canvas_id = ${canvasId}`;
  await tx`DELETE FROM jobs WHERE canvas_id = ${canvasId}`;
}

/**
 * #904 review: the database half of a canvas cancel, executed inside the caller's
 * transaction. The caller may already hold the canvas `FOR UPDATE` lock, so this must
 * never open a second connection for the same canvas — the inner connection would wait
 * on the outer lock that can only be released after this returns.
 */
async function cancelCanvasJobsInTransaction(tx: any, canvasId: string): Promise<JobLifecycleRow[]> {
  // Also used by archive: acquire Canvas before lifecycle's Job/Attempt writes.
  await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
  await tx`SELECT id FROM canvases WHERE id = ${canvasId} FOR UPDATE`;
  // Serialize FK-backed knowledge writes before checking retention at DELETE.
  await lockCanvasContinuationBudgets(tx, canvasId);
  const active = await createSqlJobLifecycleApplication(tx, { deferProvisionInterruption: true }).cancelJobsOnCanvas(
    canvasId,
    "task archived/deleted",
    true,
    false,
  );
  for (const job of active) {
    const id = String(job.id);
    await tx`
      UPDATE canvas_nodes SET status = 'cancelled', updated_at = now()
      WHERE job_id = ${id} AND node_type = ANY(${["job", "intent", "report"]})`;
    await advancePlanTaskAfterTerminalJob(tx, id);
  }
  return active;
}

/**
 * Sandbox destroy, device lease release and derived-job recovery are
 * external effects, not rows: a rollback cannot undo them. They run only after the
 * caller's transaction committed, so a refused delete never tears down a runner first.
 */
async function settleCancelledCanvasJobs(cancelled: JobLifecycleRow[]): Promise<void> {
  for (const job of cancelled) {
    const id = String(job.id);
    await interruptProvision(id);
    if (job.sandbox_id) {
      await runner.destroy({ sandboxId: job.sandbox_id as string }).catch((err) => warnSwallowedError("project-task", "cancel_destroy_sandbox", err, { jobId: id }));
    }
    await releaseDeviceLeasesForJobQuietly(id, "cancelled");
    await recoverCancelledDerivedJob(job, "task archived/deleted").catch((err) => warnSwallowedError("project-task", "cancel_recover_derived_job", err, { jobId: id }));
  }
}

/** 仅在事务提交和执行器释放后清理本次涉及的卷和内容，失败由定期清扫重试。 */
async function settleWorkspaceSnapshots(canvasId: string, snapshots: WorkspaceSnapshotCleanupTarget[]): Promise<void> {
  if (!snapshots.length) return;
  await reapOrphanWorkspaceSnapshotVolumes(workspaceSnapshotVolumeManager, snapshots)
    .catch(err => warnSwallowedError("project-task", "cleanup_workspace_snapshots", err, { canvasId }));
}

async function withProjectJobQuota<T extends Record<string, unknown>>(
  rows: T[],
): Promise<Array<T & {
  active_jobs: number;
  max_concurrent_jobs: number | null;
  max_concurrent_jobs_source: "project" | "global";
}>> {
  if (rows.length === 0) return [];
  const global = await globalRules(sql);
  const ids = rows.map((row) => String(row.id));
  const activeRows = await sql`
    SELECT project_id, COUNT(*)::int AS count
    FROM jobs
    WHERE project_id = ANY(${ids}::uuid[]) AND status IN ('claimed','provisioning','running')
    GROUP BY project_id`;
  const activeByProject = new Map(activeRows.map((row) => [String(row.project_id), Number(row.count)]));
  return rows.map((row) => {
    const quota = projectJobQuotaFromConfig(row.config_json, global.maxJobsPerProject);
    return {
      ...row,
      active_jobs: activeByProject.get(String(row.id)) ?? 0,
      max_concurrent_jobs: quota.limit,
      max_concurrent_jobs_source: quota.source,
    };
  });
}


export function registerProjectTaskRoutes(app: FastifyInstance): void {
  app.get("/projects", async (req) => {
    const actorProjectId = req.actor?.projectId ?? null;
    const rows = await sql`
      SELECT * FROM projects
      WHERE (${actorProjectId}::uuid IS NULL OR id = ${actorProjectId})
      ORDER BY created_at DESC`;
    return withProjectJobQuota(rows as Record<string, unknown>[]);
  });

  app.post("/projects", async (req, reply) => {
    const body = CreateProjectBody.parse(req.body);
    if (body.traffic_audit) {
      const enabled = body.traffic_audit.enabled;
      const allowTlsDecryption = enabled ? (body.traffic_audit.allow_tls_decryption ?? true) : false;
      const project = await sql.begin(async (txRaw) => {
        const tx = asSqlExecutor(txRaw);
        const [created] = await tx`
          INSERT INTO projects ${tx({
            name: body.name,
            description: body.description,
            config_json: {} as never,
          })}
          RETURNING *`;
        const projectId = String(created.id);
        await recordDurableAudit(req, {
          action: "project.create",
          resourceType: "project",
          resourceId: projectId,
          projectId,
          after: {
            name: created.name,
            traffic_audit_policy_provided: true,
            traffic_audit_basis: "caller_supplied_on_project_create",
            traffic_audit: { enabled, allow_tls_decryption: allowTlsDecryption },
          },
        }, tx);
        await upsertProjectTrafficAuditPolicyInTx(
          tx,
          projectId,
          { enabled, allow_tls_decryption: allowTlsDecryption },
          req.actor?.name ?? "anonymous",
          req,
          { policyBasis: "caller_supplied_on_project_create" },
        );
        return created;
      });
      return reply.code(201).send(project);
    }
    const [project] = await sql`
      INSERT INTO projects ${sql({
        name: body.name,
        description: body.description,
        config_json: {} as never,      })}
      RETURNING *`;
    await audit(req, {
      action: "project.create",
      resourceType: "project",
      resourceId: project.id as string,
      projectId: project.id as string,
      after: {
        name: project.name,
        traffic_audit_policy_provided: false,
        traffic_audit_basis: "omitted_default_enabled",
        traffic_audit: { enabled: true, allow_tls_decryption: true },
      },
    });
    return reply.code(201).send(project);
  });

  app.get("/projects/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [project] = await sql`SELECT * FROM projects WHERE id = ${id}`;
    if (!project) return reply.code(404).send({ error: "project not found" });
    const [decorated] = await withProjectJobQuota([project as Record<string, unknown>]);
    // #1320：只读投影项目默认目标环境，供创建页显示"沿用"；未配置/非法为 null。
    const config = (decorated as Record<string, unknown>).config_json;
    const raw = config && typeof config === "object" && !Array.isArray(config)
      ? (config as Record<string, unknown>).target_environment
      : undefined;
    return { ...decorated, target_environment: normalizeEnvironment(raw) };
  });

  app.patch("/projects/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = PatchProjectBody.parse(req.body);
    const sets: Record<string, unknown> = { updated_at: sql`now()` };
    if (body.name !== undefined) sets.name = body.name;
    if (body.description !== undefined) sets.description = body.description;
    if (body.status !== undefined) {
      sets.status = body.status;
      sets.archived_at = body.status === "archived" ? sql`now()` : null;
    }
    if (body.target_environment !== undefined) {
      // 只动这一个键，其它项目配置保持原样；null 清除而不是写 null 值。
      sets.config_json = body.target_environment === null
        ? sql`COALESCE(config_json, '{}'::jsonb) - 'target_environment'`
        : sql`COALESCE(config_json, '{}'::jsonb) || ${sql.json({ target_environment: body.target_environment })}`;
    }
    const [project] = await sql`
      UPDATE projects SET ${sql(sets as never)} WHERE id = ${id} RETURNING *`;
    if (!project) return reply.code(404).send({ error: "project not found" });
    await audit(req, {
      action: "project.update",
      resourceType: "project",
      resourceId: id,
      projectId: id,
      after: body,
    });
    return project;
  });

  // 归档 = 软删除：历史任务/事件/Finding 全保留，仅不再允许新建任务
  app.post("/projects/:id/archive", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [project] = await sql`
      UPDATE projects SET status = 'archived', archived_at = now(), updated_at = now()
      WHERE id = ${id} RETURNING id, status`;
    if (!project) return reply.code(404).send({ error: "project not found" });
    await audit(req, { action: "project.archive", resourceType: "project", resourceId: id, projectId: id });
    return project;
  });

  // ---------- 语义化任务 API（一任务一画布：同事务建画布 + root + pending job） ----------
  app.post("/projects/:id/tasks", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = CreateTaskBody.parse(req.body);
    const [project] = await sql`SELECT id, status FROM projects WHERE id = ${id}`;
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (project.status !== "active") return reply.code(409).send({ error: "项目已归档，不能新建任务" });

    const taskContract = body.task_contract ? normalizeTaskContract(body.task_contract) : undefined;
    const warnings = taskContractWarnings(taskContract);
    let taskAllowEgress = false;
    let targetAuthorization: TargetAuthorizationSnapshot | undefined;
    if (taskContract) {
      const currentRules = await rulesForProject(sql, id);
      taskAllowEgress = currentRules.allowEgress && body.allow_egress !== false;
      const preflight = await taskContractPreflight(sql, id, taskContract, taskAllowEgress, {
        detailed: true,
        principalId: req.actor?.id ?? req.actor?.name ?? null,
        content: body.content,
      });
      targetAuthorization = preflight.targetAuthorization;
      if (preflight.blockers.length) return reply.code(409).send({
        error: "任务所需前置条件尚未满足", error_code: "task_contract_blocked",
        task_contract_warnings: warnings, task_contract_blockers: preflight.blockers,
      });
    }

    let schedule;
    try {
      schedule = resolveCreateTaskSchedule({
        scheduled_start_at: body.scheduled_start_at,
        schedule_beijing_8am: body.schedule_beijing_8am,
      });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }

    const explicitAssetInputs = body.shared_asset_inputs?.length
      ? body.shared_asset_inputs.map((item) => ({
          version_id: item.version_id,
          content_sha256: item.content_sha256.toLowerCase(),
          source: "explicit_user_input" as const,
        }))
      : undefined;

    try {
      const initialSnapshot = await resolveAgentSnapshotForJob(
        sql,
        id,
        "hub_reason",
        body.kind === "compose" ? body.seed_finding_ids ?? [] : [],
        { runtimeProfile: body.runtime_profile ?? null, sharedAssetInputs: explicitAssetInputs, persistFrozenCatalog: false },
      );
      const blockers = taskContract ? taskContractRuntimeBlockers(taskContract, initialSnapshot, taskAllowEgress) : [];
      if (blockers.length) return reply.code(409).send({
        error: "任务运行镜像与网络限制不匹配", error_code: "task_contract_blocked",
        task_contract_warnings: warnings, task_contract_blockers: blockers,
      });
    } catch (error) {
      if (error instanceof SharedAssetInputValidationError) {
        return reply.code(error.httpStatus).send(error.toResponseBody());
      }
      if (isSnapshotUnresolvableError(error)) {
        return reply.code(409).send(currentSnapshotUnresolvableBody(error));
      }
      const mapped = runtimeImageHttpError(error);
      if (mapped) return reply.code(mapped.statusCode).send(mapped.body);
      if (error instanceof SharedAssetScopeError) {
        // #1362：归属错误是调用方问题，返回稳定错误码而不是 500。
        return reply.code(409).send({ error: "seed findings must belong to this project", error_code: error.code });
      }
      throw error;
    }

    let createdJob: Awaited<ReturnType<typeof createJob>>;
    try {
      // #1320：调用方未声明目标环境时，沿用项目默认环境；未配置才按未声明处理。
      // 读取失败必须 fail closed——否则用户已配置默认值时会被悄悄创建成未声明任务。
      let inheritedEnvironment: MergedEnvironment | null = null;
      if (body.environment === undefined) {
        const lookup = await readProjectEnvironment(sql, id);
        if (lookup.state === "unavailable") {
          return reply.code(503).send({
            error: "项目默认目标环境读取失败，请稍后重试；不会按未声明创建任务",
            error_code: "project_environment_unavailable",
          });
        }
        if (lookup.state === "configured") inheritedEnvironment = lookup.value;
      }
      const creationTarget = {
        title: body.title,
        content: body.content,
        goal: body.content,
        kind: body.kind,
        ...(taskContract ? { task_contract: taskContract } : {}),
        ...(body.seed_finding_ids !== undefined ? { seed_finding_ids: body.seed_finding_ids } : {}),
        ...(body.finding_protocol ? { finding_protocol: body.finding_protocol } : {}),
        ...(body.allow_egress !== undefined ? { network_policy: { allow_egress: body.allow_egress } } : {}),
        ...(body.device !== undefined ? { device_requirement: body.device } : {}),
        ...(body.environment !== undefined
          ? { target_environment: body.environment }
          : inheritedEnvironment
            ? { target_environment: inheritedEnvironment }
            : {}),
        ...(body.runtime_profile !== undefined ? { runtime_profile: body.runtime_profile } : {}),
        ...(explicitAssetInputs ? { shared_asset_inputs: explicitAssetInputs.map(({ version_id, content_sha256 }) => ({ version_id, content_sha256 })) } : {}),
        ...(schedule ? { schedule } : {}),
      } satisfies Record<string, unknown>;
      // Canvas, root, frozen inputs and initial Job commit together. Admission failures roll everything back.
      createdJob = await createJob({
        projectId: id,
        type: "hub_reason",
        runtimeProfile: body.runtime_profile ?? null,
        sharedAssetInputs: explicitAssetInputs,
        payload: {
          title: body.title,
          content: body.content,
          goal: body.content,
          trigger: { kind: "user_task" },
          ...(schedule ? { schedule } : {}),
        },
        targetAuthorization,
      }, {
        projectId: id,
        title: body.title,
        allowComposeSeeds: true,
        target: creationTarget,
        initialPlanObjective: body.plan_objective,
      });
    } catch (error) {
      if (error instanceof SharedAssetInputValidationError) {
        return reply.code(error.httpStatus).send(error.toResponseBody());
      }
      if (error instanceof DeviceNotAuthorizedError) {
        return reply.code(409).send({ error: error.message, error_code: "device_not_authorized" });
      }
      if (error instanceof ControlInputError) {
        return reply.code(error.code === "plan_stale_revision" ? 409 : error.retryable ? 422 : 409).send({
          error: error.message,
          error_code: error.code,
          ...(error.path ? { path: error.path } : {}),
        });
      }
      if (error instanceof SharedAssetScopeError) {
        // #1362：创建事务里同样可能抛归属错误，必须用同一稳定响应，不能回落到通用 500。
        return reply.code(409).send({ error: "seed findings must belong to this project", error_code: error.code });
      }
      if (error instanceof TaskSeedInputError || (error instanceof Error && error.message.includes("finding protocol"))) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
    const { job, duplicated } = createdJob;
    if (duplicated || !job) return reply.code(409).send({ error: "任务创建冲突" });
    const canvasId = String(job.canvas_id);
    const frozenSeedIds = body.kind === "compose"
      ? frozenTaskSeeds(((await sql`SELECT target_json FROM canvases WHERE id=${canvasId}`)[0]?.target_json ?? {}) as Record<string, unknown>).map(seed => seed.id)
      : [];
    if (schedule) noteScheduleWakeAt(schedule.start_at);
    await audit(req, {
      action: "task.create",
      resourceType: "job",
      resourceId: job.id as string,
      projectId: id,
      after: {
        title: body.title,
        canvas_id: canvasId,
        allow_egress: body.allow_egress ?? "project_default",
        scheduled_start_at: schedule?.start_at ?? null,
        kind: body.kind,
        seed_finding_ids: frozenSeedIds,
        shared_asset_input_count: explicitAssetInputs?.length ?? 0,
      },
    });
    return reply.code(201).send({
      canvas_id: canvasId,
      job,
      task_contract_warnings: warnings,
      task_contract_blockers: [],
      scheduled_start_at: schedule?.start_at ?? null,
    });
  });

  // 事件入口：监控、Webhook、CI 等机器事件与人工任务共用 Hub 决策链路。
  app.post("/projects/:id/events", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = TriggerTaskBody.parse(req.body);
    const [project] = await sql`SELECT id, status FROM projects WHERE id = ${id}`;
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (project.status !== "active") return reply.code(409).send({ error: "项目已归档，不能接收事件" });

    const serialized = JSON.stringify(body.data);
    const content = body.content ?? `收到 ${body.source} 的 ${body.event_type} 事件：\n${serialized}`;
    if (Buffer.byteLength(content, "utf8") > 20_000) {
      return reply.code(413).send({ error: "事件内容超过 20000 字节，请只发送决策所需信息" });
    }
    const title = body.title ?? `[${body.source}] ${body.event_type}`;
    const trigger = {
      kind: "external_event",
      source: body.source,
      event_type: body.event_type,
      event_id: body.event_id,
      data: body.data,
    };
    const ingressKey = `event:${body.source}:${body.event_id}`;
    const canvasId = await ensureCanvasForTask({
      projectId: id,
      title,
      target: { title, content, goal: content, trigger },
      triggerSource: body.source,
      triggerEventId: body.event_id,
      triggerPayload: body.data,
    });
    const { job, duplicated } = await createJob({
      projectId: id,
      canvasId,
      type: "hub_reason",
      ingressKey,
      payload: { title, content, goal: content, trigger },
    });
    if (duplicated || !job) {
      const [existing] = await sql`
        SELECT * FROM jobs WHERE project_id = ${id} AND ingress_key = ${ingressKey} LIMIT 1`;
      return reply.code(200).send({ canvas_id: canvasId, job: existing ?? null, duplicated: true });
    }
    return reply.code(201).send({ canvas_id: canvasId, job, duplicated: false });
  });

  const setExecutionPaused = async (
    req: FastifyRequest,
    reply: FastifyReply,
    paused: boolean,
  ) => {
    const { canvasId } = req.params as { canvasId: string };
    const actorId = req.actor?.id ?? req.actor?.name ?? null;
    const result = await sql.begin(async (tx) => {
      const [canvas] = await tx`
        SELECT id, project_id, status, target_json
        FROM canvases WHERE id = ${canvasId}
        FOR UPDATE`;
      if (!canvas) return { reason: "not_found" as const };
      if (!paused && canvas.status === "archived") {
        return { reason: "archived" as const };
      }

      const before = readTaskExecutionControl(canvas.target_json);
      const changed = before.paused !== paused;
      let target = (canvas.target_json ?? {}) as Record<string, unknown>;
      if (changed) {
        target = setTaskExecutionControl(target, paused, actorId);
        await tx`
          UPDATE canvases SET target_json = ${tx.json(target as never)}
          WHERE id = ${canvasId}`;
      }

      if (!paused && changed) {
        const [work] = await tx`
          SELECT
            COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
            COUNT(*) FILTER (
              WHERE status = ANY(${[...TASK_EXECUTION_ACTIVE_STATUSES]})
            )::int AS active_count
          FROM jobs WHERE canvas_id = ${canvasId}`;
        if (Number(work?.pending_count ?? 0) === 0 && Number(work?.active_count ?? 0) === 0) {
          const [interruptedWorker] = await tx`
            SELECT 1
            FROM jobs j
            LEFT JOIN agent_roles r ON r.name = j.type
            LEFT JOIN LATERAL (
              SELECT outcome_json
              FROM job_attempts
              WHERE job_id = j.id
              ORDER BY attempt_no DESC
              LIMIT 1
            ) attempt ON true
            WHERE j.canvas_id = ${canvasId}
              AND j.status = 'orphan'
              AND (
                r.kind = 'role'
                OR (
                  (j.agent_snapshot_json->>'role_kind') = 'role'
                  AND j.type NOT IN ('hub_reason', 'verify_finding', 'report')
                )
              )
              AND (
                attempt.outcome_json->>'reason' IN ('scheduler_restart', 'provision_effect_unknown')
                OR j.error LIKE '%调度器重启（执行中断）%'
                OR j.error LIKE '%调度器重启（provision 外部效果状态未知）%'
              )
            LIMIT 1`;
          if (!interruptedWorker) {
            await maybeTriggerHub(
              // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
              asSqlExecutor(tx),
              {
                id: null,
                project_id: canvas.project_id as string,
                canvas_id: canvasId,
                type: "task_start",
                priority: fixedPriorityForJob({ type: "hub_reason", purpose: "hub" }),
              },
              {
                idleWake: true,
                trigger: { kind: "task_start" },
              },
            );
          }
        }
      }

      const [counts] = await tx`
        SELECT
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
          COUNT(*) FILTER (
            WHERE status = ANY(${[...TASK_EXECUTION_ACTIVE_STATUSES]})
          )::int AS active_count
        FROM jobs WHERE canvas_id = ${canvasId}`;
      return {
        reason: null,
        projectId: canvas.project_id as string,
        before,
        result: taskExecutionProjection(
          canvasId,
          target,
          Number(counts?.active_count ?? 0),
          Number(counts?.pending_count ?? 0),
          changed,
        ),
      };
    });

    if (result.reason === "not_found") {
      return reply.code(404).send({ error: "canvas not found", error_code: "CANVAS_NOT_FOUND" });
    }
    if (result.reason === "archived") {
      return reply.code(409).send({
        error: "任务已归档，请先取消归档再开始",
        error_code: "TASK_ARCHIVED",
      });
    }

    await audit(req, {
      action: paused ? "task.execution_pause" : "task.execution_start",
      resourceType: "canvas",
      resourceId: canvasId,
      projectId: result.projectId,
      before: result.before,
      after: {
        execution_state: result.result.execution_state,
        active_count: result.result.active_count,
        pending_count: result.result.pending_count,
        changed: result.result.changed,
      },
    });
    if (!paused) {
      await sql`SELECT pg_notify('deepsonar_jobs', 'task_start')`;
    }
    return reply.code(200).send(result.result);
  };

  app.post("/tasks/:canvasId/pause", async (req, reply) =>
    setExecutionPaused(req, reply, true));

  app.post("/tasks/:canvasId/start", async (req, reply) =>
    setExecutionPaused(req, reply, false));

  /**
   * 就地改任务标题与内容（#251）。
   * 只写 canvases.title / target_json 与 root 节点展示；不改写已冻结 Job 快照。
   */
  app.patch("/tasks/:canvasId", async (req, reply) => {
    const { canvasId } = req.params as { canvasId: string };
    let body;
    try {
      body = PatchTaskIntentBody.parse(req.body);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({
          error: error.issues[0]?.message ?? "invalid body",
          error_code: "INVALID_TASK_INTENT",
        });
      }
      throw error;
    }
    let result;
    try {
      result = await sql.begin(async (tx) => {
      const [canvas] = await tx`
        SELECT id, project_id, title, status, archived_at, target_json
        FROM canvases WHERE id = ${canvasId} FOR UPDATE`;
      if (!canvas) return { reason: "not_found" as const };
      if ((canvas.status as string) === "archived") return { reason: "archived" as const };

      const nextTitle = body.title ?? (canvas.title as string);
      const nextTarget = applyTaskIntentPatch(
        (canvas.target_json ?? {}) as Record<string, unknown>,
        body,
      );
      const objectivePatch = body.plan_objective
        ? applyPlanObjectivePatch({
            title: nextTitle,
            target: nextTarget,
            patch: body.plan_objective,
          })
        : null;
      const objectiveTarget = objectivePatch?.target ?? nextTarget;
      const objective = objectivePatch?.objective ?? readPersistedPlanObjective(objectiveTarget);
      let targetAuthorization: TargetAuthorizationSnapshot | undefined;
      if (objectiveTarget.task_contract !== undefined) {
        const taskContract = normalizeTaskContract(objectiveTarget.task_contract);
        const rules = await rulesForProject(asSqlExecutor(tx), String(canvas.project_id));
        const networkPolicy = objectiveTarget.network_policy && typeof objectiveTarget.network_policy === "object"
          && !Array.isArray(objectiveTarget.network_policy)
          ? objectiveTarget.network_policy as Record<string, unknown>
          : {};
        const preflight = await taskContractPreflight(
          asSqlExecutor(tx),
          String(canvas.project_id),
          taskContract,
          rules.allowEgress && networkPolicy.allow_egress === true,
          {
            detailed: true,
            principalId: req.actor?.id ?? req.actor?.name ?? null,
            content: typeof objectiveTarget.content === "string" ? objectiveTarget.content : undefined,
          },
        );
        if (preflight.blockers.length > 0) {
          return {
            reason: "target_authorization_blocked" as const,
            projectId: String(canvas.project_id),
            blockers: preflight.blockers,
          };
        }
        targetAuthorization = preflight.targetAuthorization;
        if (targetAuthorizationRequired(taskContract) && !targetAuthorization) {
          throw new Error("target authorization preflight returned no host grant");
        }
      }
      const [updated] = await tx`
        UPDATE canvases
        SET title = ${nextTitle}, target_json = ${tx.json(objectiveTarget as never)}
        WHERE id = ${canvasId}
        RETURNING id, project_id, title, status, archived_at, target_json`;
      if (targetAuthorization) {
        await recordTargetAuthorizationGrant(
          asSqlExecutor(tx),
          String(canvas.project_id),
          canvasId,
          targetAuthorization,
        );
      }

      const [root] = await tx`
        SELECT id, body_json FROM canvas_nodes
        WHERE canvas_id = ${canvasId} AND node_type = 'root'
        LIMIT 1
        FOR UPDATE`;
      if (root) {
        const nextBody = applyRootBodyIntent(
          (root.body_json ?? {}) as Record<string, unknown>,
          objectiveTarget,
        );
        await tx`
          UPDATE canvas_nodes
          SET title = ${nextTitle}, body_json = ${tx.json(nextBody as never)}, updated_at = now()
          WHERE id = ${root.id}`;
      }

      const active = await tx`
        SELECT 1 FROM jobs
        WHERE canvas_id = ${canvasId}
          AND status IN ('pending','claimed','provisioning','running','waiting_human')
        LIMIT 1`;
      return {
        reason: undefined,
        canvas: updated,
        objective,
        hasActiveJobs: active.length > 0,
      };
      });
    } catch (error) {
      if (error instanceof ControlInputError) {
        return reply.code(error.code === "plan_stale_revision" ? 409 : error.retryable ? 422 : 409).send({
          error: error.message,
          error_code: error.code,
          ...(error.path ? { path: error.path } : {}),
        });
      }
      throw error;
    }

    if (result.reason === "not_found") {
      return reply.code(404).send({ error: "canvas not found", error_code: "CANVAS_NOT_FOUND" });
    }
    if (result.reason === "archived") {
      return reply.code(409).send({
        error: "任务已归档，不能修改标题或内容",
        error_code: "TASK_ARCHIVED",
      });
    }
    if (result.reason === "target_authorization_blocked") {
      return reply.code(409).send({
        error: "目标授权 authority 未确认当前任务条件；Canvas 未更新",
        error_code: "task_contract_blocked",
        task_contract_blockers: result.blockers,
      });
    }

    const hasActiveJobs = result.hasActiveJobs === true;
    await audit(req, {
      action: "task.update_intent",
      resourceType: "canvas",
      resourceId: canvasId,
      projectId: result.canvas.project_id as string,
      after: {
        title: body.title,
        content: body.content,
        objective_revision: result.objective?.revision ?? null,
        snapshot_rewritten: false,
        has_active_jobs: hasActiveJobs,
      },
    });
    return reply.code(200).send({
      id: result.canvas.id,
      project_id: result.canvas.project_id,
      title: result.canvas.title,
      status: result.canvas.status,
      archived_at: result.canvas.archived_at,
      target_json: result.canvas.target_json,
      plan_objective: result.objective ?? null,
      has_active_jobs: hasActiveJobs,
      snapshot_rewritten: false,
      message: taskIntentSavedMessage(hasActiveJobs),
    });
  });

  /**
   * 继续执行任务（不删历史）。
   * 优先级：批量重跑启动中断的角色 Worker → 恢复最近可恢复 Job →
   * 空闲时强制唤醒 Hub。旧 Attempt/effect 账本只读保留。
   */
  app.post("/tasks/:canvasId/resume-session", async (req, reply) => {
    const { canvasId } = req.params as { canvasId: string };
    const [canvas] = await sql`SELECT * FROM canvases WHERE id = ${canvasId}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    if ((canvas.status as string) === "archived") {
      return reply.code(409).send({ error: "任务已归档，请先取消归档再继续执行", error_code: "TASK_ARCHIVED" });
    }
    const projectId = canvas.project_id as string;

    const active = await sql`
      SELECT id, type, status FROM jobs WHERE canvas_id = ${canvasId}
        AND status IN ('pending','claimed','provisioning','running')
      ORDER BY created_at DESC LIMIT 5`;
    if (active.length > 0) {
      // Only-pending + future schedule: "resume" means start now (clear gate).
      const onlyPending = active.every((row) => String(row.status) === "pending");
      const target = (canvas.target_json ?? {}) as Record<string, unknown>;
      const hasSchedule = Boolean(
        target.schedule && typeof target.schedule === "object" && !Array.isArray(target.schedule),
      );
      if (onlyPending && hasSchedule) {
        const cleared = clearTaskSchedule({ ...target });
        await sql`
          UPDATE canvases SET target_json = ${sql.json(cleared as never)}
          WHERE id = ${canvasId}`;
        await audit(req, {
          action: "task.resume_session",
          resourceType: "canvas",
          resourceId: canvasId,
          projectId,
          after: { canvas_id: canvasId, mode: "start_now", cleared_schedule: true },
        });
        await sql`SELECT pg_notify('deepsonar_jobs', 'resume_session')`;
        return reply.code(200).send({
          canvas_id: canvasId,
          action: "start_now" as const,
          jobs: active,
          message: "已清除定时门禁，任务立即进入调度",
        });
      }
      return {
        canvas_id: canvasId,
        action: "already_running" as const,
        jobs: active,
        message: "任务已有活动 Job，无需恢复",
      };
    }

    // 启动中断的 sibling role Workers 是一个恢复批次。它们必须先于更新的
    // hub_reason 原地回到 pending；Dispatcher 仍按同一 Job ID 创建新 Attempt。
    // 每个 Job 默认使用旧冻结快照；任一快照相对当前受治理身份 stale 时，
    // 整批 fail closed，禁止部分入队后静默使用旧模型。
    const interruptedBatch = await sql.begin(async (rawTx) => {
      // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
      const tx = asSqlExecutor(rawTx);
      await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
      await tx`SELECT id FROM canvases WHERE id = ${canvasId} FOR UPDATE`;
      const concurrentActive = await tx`
        SELECT id, type, status FROM jobs WHERE canvas_id = ${canvasId}
          AND status IN ('pending','claimed','provisioning','running')
        ORDER BY created_at DESC LIMIT 5`;
      if (concurrentActive.length > 0) {
        return {
          jobs: [] as Array<Record<string, unknown>>,
          active: concurrentActive,
          stale: [] as SnapshotStaleDetail[],
          convergence: null,
        };
      }
      const interruptedWorkers = await tx`
        SELECT j.id, j.project_id, j.canvas_id, j.finding_id, j.type, j.status,
               j.payload_json, j.agent_snapshot_json, j.sandbox_id, j.created_at, j.timeout_sec
        FROM jobs j
        LEFT JOIN agent_roles r ON r.name = j.type
        LEFT JOIN LATERAL (
          SELECT status, outcome_json
          FROM job_attempts
          WHERE job_id = j.id
          ORDER BY attempt_no DESC
          LIMIT 1
        ) attempt ON true
        WHERE j.canvas_id = ${canvasId}
          AND j.status = 'orphan'
          AND (
            r.kind = 'role'
            OR (
              j.agent_snapshot_json->>'role_kind' = 'role'
              AND j.type NOT IN ('hub_reason', 'verify_finding', 'report')
            )
          )
          AND (
            attempt.outcome_json->>'reason' IN ('scheduler_restart', 'provision_effect_unknown')
            OR j.error LIKE '%调度器重启（执行中断）%'
            OR j.error LIKE '%调度器重启（provision 外部效果状态未知）%'
          )
        ORDER BY j.created_at ASC, j.id ASC
        FOR UPDATE OF j`;
      const repairAdmissions = new Map<string, Awaited<ReturnType<typeof readRepairRequeueAdmission>>>();
      for (const worker of interruptedWorkers) {
        await tx`SELECT id FROM job_attempts WHERE job_id=${String(worker.id)} ORDER BY attempt_no FOR UPDATE`;
        const [continuation]=await tx`SELECT id FROM human_requests WHERE job_id=${String(worker.id)} AND resumed_at IS NOT NULL LIMIT 1`;
        if(continuation) return {jobs:[],active:[],stale:[],convergence:null,repairBlocked:{job_id:String(worker.id),
          code:'HUMAN_CONTINUATION_REQUIRES_JOB_RESUME',reason:'人工断点后继须通过该 Job 的 resume 核验断点与唯一执行归属，不能整批空白重排。'}};
        try { await inspectGatewayRequestBudget(tx, String(worker.id), worker.agent_snapshot_json); }
        catch (error) {
          if (!(error instanceof GatewayRequestBudgetError)) throw error;
          return { jobs: [], active: [], stale: [], convergence: null,
            repairBlocked: { job_id: String(worker.id), code: error.code, reason: error.message,
              missing_fields: error.missing_fields } };
        }
        const admission = await readRepairRequeueAdmission(tx, String(worker.id));
        if (admission.blocker) return { jobs: [], active: [], stale: [], convergence: null,
          repairBlocked: { job_id: String(worker.id), ...admission.blocker } };
        repairAdmissions.set(String(worker.id), admission);
      }
      const stale: SnapshotStaleDetail[] = [];
      for (const worker of interruptedWorkers) {
        const detail = await frozenSnapshotStaleDetail(tx, worker as Record<string, unknown>);
        if (detail) {
          stale.push(detail);
        }
      }
      if (stale.length > 0) {
        return {
          jobs: [] as Array<Record<string, unknown>>,
          active: [] as Array<Record<string, unknown>>,
          stale,
          convergence: null,
        };
      }
      for (const worker of interruptedWorkers) {
        const blockers = await requeueTargetAuthorizationBlockers(tx, worker, worker.agent_snapshot_json, "resume-frozen");
        if (blockers.length) return { jobs: [], active: [], stale: [], convergence: null,
          authorizationBlocked: { job_id: String(worker.id), blockers } };
      }
      for (const worker of interruptedWorkers) {
        await ensureGatewayRequestBudget(tx, String(worker.id), worker.agent_snapshot_json);
      }
      const convergence = interruptedWorkers.length > 0
        ? await patchCanvasConvergence(tx, canvasId, {
            hub_paused: false,
            auto_stopped: false,
            paused_reason: undefined,
            paused_at: undefined,
          })
        : null;
      const rerunJobs: Array<Record<string, unknown>> = [];
      const lifecycle = createSqlJobLifecycleApplication(tx);
      for (const worker of interruptedWorkers) {
        const repair = repairAdmissions.get(String(worker.id));
        if (repair?.budget && repair.deadline) await admitRepairGeneration(tx, String(worker.id),
          repair.budget.receipt_ref, repair.deadline, "resume-frozen");
        await markAttemptInterrupted(tx, worker.id as string, "任务使用旧冻结快照重新执行启动中断 Job");
        await revokeOldRuntimeGrants(tx, worker.id as string, "task_resume_frozen");
        const row = await lifecycle.transitionJob(worker.id as string, "pending", {
          error: null,
          lease_expires_at: null,
          claimed_at: null,
          started_at: null,
          finished_at: null,
          heartbeat_at: null,
          sandbox_id: null,
        });
        if (!row) throw new RecoveryTransitionError(String(worker.id), String(worker.status));
        await normalizePendingJobPriority(worker.id as string, tx);
        rerunJobs.push({ ...worker, status: row.status });
      }
      if (rerunJobs.length > 0) {
        const ids = rerunJobs.map((job) => String(job.id));
        await tx`
          UPDATE canvas_nodes SET status = 'pending', updated_at = now()
          WHERE job_id = ANY(${ids}) AND node_type = ANY(${["job", "intent"]})`;
        await tx`SELECT pg_notify('deepsonar_jobs', 'resume_interrupted_jobs')`;
      }
      return {
        jobs: rerunJobs,
        active: [] as Array<Record<string, unknown>>,
        stale: [] as SnapshotStaleDetail[],
        convergence,
      };
    }).catch((error: unknown) => {
      if (!(error instanceof RecoveryTransitionError)) throw error;
      return { jobs: [] as Array<Record<string, unknown>>, active: [] as Array<Record<string, unknown>>,
        stale: [] as SnapshotStaleDetail[], convergence: null,
        repairBlocked: { job_id: error.jobId, code: JOB_NOT_RESUMABLE, reason: error.message } };
    });
    if ("authorizationBlocked" in interruptedBatch && interruptedBatch.authorizationBlocked) {
      return reply.code(409).send({ error: "目标授权已失效；先修复授权", error_code: "TARGET_AUTHORIZATION_BLOCKED",
        ...interruptedBatch.authorizationBlocked, next_action: "fix-target-authorization" });
    }
    if ("repairBlocked" in interruptedBatch && interruptedBatch.repairBlocked) {
      return reply.code(409).send({ error: interruptedBatch.repairBlocked.reason,
        error_code: interruptedBatch.repairBlocked.code, job_id: interruptedBatch.repairBlocked.job_id,
        ...("missing_fields" in interruptedBatch.repairBlocked ? { missing_fields: interruptedBatch.repairBlocked.missing_fields } : {}),
        next_action: "inspect-job-recovery" });
    }
    if (interruptedBatch.stale.length > 0) {
      const details = interruptedBatch.stale;
      return reply.code(409).send({
        error: "启动中断批次包含已过期冻结快照；请对列出的 Job 调用 /jobs/:id/rerun-current",
        error_code: SNAPSHOT_STALE,
        job_ids: details.map((detail) => detail.job_id),
        stale_jobs: details,
        next_action: "rerun-current",
      });
    }
    if (interruptedBatch.active.length > 0) {
      return {
        canvas_id: canvasId,
        action: "already_running" as const,
        jobs: interruptedBatch.active,
        message: "中断 Worker 已由另一恢复请求重新入队",
      };
    }
    if (interruptedBatch.jobs.length > 0) {
      for (const job of interruptedBatch.jobs) {
        if (!job.sandbox_id) continue;
        await runner.destroy({ sandboxId: String(job.sandbox_id) }).catch((error) => {
          console.error(`[task-resume] 沙箱回收失败 ${String(job.sandbox_id)}:`, error);
        });
      }
      const ids = interruptedBatch.jobs.map((job) => String(job.id));
      await audit(req, {
        action: "task.resume_session",
        resourceType: "canvas",
        resourceId: canvasId,
        projectId,
        after: {
          canvas_id: canvasId,
          mode: "rerun_interrupted_jobs",
          job_ids: ids,
          effects_replayed: false,
        },
      });
      return reply.code(200).send({
        canvas_id: canvasId,
        action: "rerun_interrupted_jobs" as const,
        jobs: interruptedBatch.jobs,
        convergence: interruptedBatch.convergence,
        effects_replayed: false,
        message: `已使用旧冻结快照重新入队 ${interruptedBatch.jobs.length} 个启动中断的 Worker；保留原 Job，调度时创建新 Attempt`,
      });
    }

    // 无中断 Worker 批次时，保留原有单 Job 恢复语义。
    const [resumable] = await sql`
      SELECT id, type, status FROM jobs
      WHERE canvas_id = ${canvasId}
        AND status IN ('failed','timeout','orphan','waiting_human')
      ORDER BY created_at DESC LIMIT 1`;
    if (resumable) {
      const resumed = await requeueJob(resumable.id as string, "resume-frozen");
      if (resumed.kind === "snapshot_stale") {
        return reply.code(409).send({
          error: "可恢复 Job 的冻结快照已过期；请调用 /jobs/:id/rerun-current",
          error_code: SNAPSHOT_STALE,
          job_ids: [resumed.detail.job_id],
          stale_jobs: [resumed.detail],
          next_action: "rerun-current",
        });
      }
      if (resumed.kind === "not_resumable") return reply.code(409).send({
        error: resumed.reason ?? "Job 当前不允许恢复", error_code: resumed.error_code ?? "JOB_NOT_RESUMABLE",
        job_id: resumable.id, ...(resumed.missing_fields ? { missing_fields: resumed.missing_fields } : {}),
        next_action: "inspect-job-recovery" });
      if (resumed.kind === "target_authorization_blocked") return reply.code(409).send({
        error: "目标授权已失效；先修复授权", error_code: "TARGET_AUTHORIZATION_BLOCKED", blockers: resumed.blockers });
      if (resumed.kind === "ok") {
        const convergence = await patchCanvasConvergence(sql, canvasId, {
          hub_paused: false,
          auto_stopped: false,
          paused_reason: undefined,
          paused_at: undefined,
        });
        await audit(req, {
          action: "task.resume_session",
          resourceType: "job",
          resourceId: resumable.id as string,
          projectId,
          after: { canvas_id: canvasId, mode: "resume_job", from_status: resumable.status },
        });
        return reply.code(200).send({
          canvas_id: canvasId,
          action: "resume_job" as const,
          job: resumed.job,
          convergence,
          message: "已使用旧冻结快照重新入队；同一 Job 将创建新 Attempt",
        });
      }
    }

    // 无可恢复 Job：强制唤醒一轮 Hub 继续决策
    let convergence;
    try {
      convergence = await sql.begin(async (tx) => {
        // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
        const resumedConvergence = await patchCanvasConvergence(asSqlExecutor(tx), canvasId, {
          hub_paused: false,
          auto_stopped: false,
          paused_reason: undefined,
          paused_at: undefined,
        });
        await maybeTriggerHub(
          // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
          asSqlExecutor(tx),
          {
            id: null,
            project_id: projectId,
            canvas_id: canvasId,
            type: "manual",
            priority: fixedPriorityForJob({ type: "hub_reason", purpose: "hub" }),
          },
          { manual: true, force: true, trigger: { kind: "resume_session" } },
        );
        return resumedConvergence;
      });
    } catch (error) {
      if (isSnapshotUnresolvableError(error)) {
        return reply.code(409).send(currentSnapshotUnresolvableBody(error));
      }
      throw error;
    }
    const [hub] = await sql`
      SELECT id, type, status, created_at FROM jobs
      WHERE canvas_id = ${canvasId} AND type = 'hub_reason'
      ORDER BY created_at DESC LIMIT 1`;
    await audit(req, {
      action: "task.resume_session",
      resourceType: "canvas",
      resourceId: canvasId,
      projectId,
      after: { mode: "wake_hub", hub_job_id: hub?.id ?? null },
    });
    await sql`SELECT pg_notify('deepsonar_jobs', 'resume_session')`;
    return reply.code(200).send({
      canvas_id: canvasId,
      action: "wake_hub" as const,
      job: hub ?? null,
      convergence,
    });
  });

  app.get("/tasks/:canvasId/retry-availability", async (req, reply) => {
    const { canvasId } = req.params as { canvasId: string };
    const result = await sql.begin(async (tx) => {
      await tx`SET TRANSACTION READ ONLY`;
      const [canvas] = await tx`SELECT status FROM canvases WHERE id=${canvasId}`;
      if (!canvas) return null;
      if (canvas.status === "archived") return { allowed: false, error_code: "TASK_ARCHIVED", error: "任务已归档，请先取消归档再重试。" };
      const active = await tx`SELECT 1 FROM jobs WHERE canvas_id=${canvasId}
        AND status IN ('pending','claimed','provisioning','running','waiting_human') LIMIT 1`;
      if (active.length) return { allowed: false, error_code: "TASK_HAS_ACTIVE_JOBS", error: "任务仍有活动执行，请先结束活动执行。" };
      const conflict = await canvasKnowledgeRetention(tx, canvasId, "availability");
      return conflict ? { allowed: false, ...conflict } : { allowed: true };
    });
    if (!result) return reply.code(404).send({ error: "canvas not found" });
    return result;
  });

  /**
   * 重试任务 = 清空本画布历史后从意图重新执行。
   * 保留 canvas 行与 target_json（任务意图）；删除 jobs/nodes/edges/findings/events/reports/canvas_coverage_items。
   */
  app.post("/tasks/:canvasId/retry", async (req, reply) => {
    const { canvasId } = req.params as { canvasId: string };
    const [canvas] = await sql`SELECT * FROM canvases WHERE id = ${canvasId}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    if ((canvas.status as string) === "archived") {
      return reply.code(409).send({ error: "任务已归档，请先取消归档再重试", error_code: "TASK_ARCHIVED" });
    }
    const projectId = canvas.project_id as string;

    const active = await sql`
      SELECT 1 FROM jobs WHERE canvas_id = ${canvasId}
        AND status IN ('pending','claimed','provisioning','running','waiting_human') LIMIT 1`;
    if (active.length > 0) return reply.code(409).send({ error: "该任务仍有活动 job，请先取消后再重试" });

    // Retry is an explicit "run again now" — drop any leftover schedule gate.
    const target = clearTaskSchedule({ ...((canvas.target_json ?? {}) as Record<string, unknown>) });
    delete target.convergence;
    const title = (canvas.title as string) || "任务";
    const content =
      (typeof target.content === "string" && target.content.trim()) ||
      (typeof target.goal === "string" && target.goal.trim()) ||
      title;
    const payload: Record<string, unknown> = {
      title,
      content,
      goal: content,
      trigger: { kind: "user_task", restart: true },
    };
    if (target.network_policy && typeof target.network_policy === "object") {
      payload.network_policy = target.network_policy;
    }

    let retryResult;
    try {
      retryResult = await sql.begin(async (tx) => {
      // Retry is a destructive canvas reset. Serialize the whole operation
      // on the same advisory key used by dispatcher claim, then on the canvas
      // row. This prevents a dispatcher from claiming a pending Job after the
      // active check but before wipeCanvasRuntimeData runs. Re-check active
      // work after acquiring both locks; the preflight query is only a fast
      // path.
      await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
      const [lockedCanvas] = await tx`
        SELECT id, status, target_json FROM canvases WHERE id = ${canvasId} FOR UPDATE`;
      if (!lockedCanvas) return { job: null, reason: "canvas_not_found" as const };
      if ((lockedCanvas.status as string) === "archived") {
        return { job: null, reason: "archived" as const };
      }
      const activeInside = await tx`
        SELECT 1 FROM jobs WHERE canvas_id = ${canvasId}
          AND status IN ('pending','claimed','provisioning','running','waiting_human')
        LIMIT 1`;
      if (activeInside.length > 0) return { job: null, reason: "active" as const };

      const conflict = await canvasKnowledgeRetention(tx, canvasId, "retry");
      if (conflict) return { job: null, reason: "retained" as const, conflict };

      // Resolve and validate against the locked canvas target before deleting
      // any retry state or inserting the new Hub Job. A compose retry is a new
      // execution, so disposed or stale seeds fail closed before the wipe.
      const retryTarget = (lockedCanvas.target_json ?? {}) as Record<string, unknown>;
      const seedFindings = await validateFrozenTaskSeedsForRetry(
        // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
        asSqlExecutor(tx),
        projectId,
        retryTarget,
      );
      if (seedFindings.length > 0) {
        payload.related_finding_ids = seedFindings.map((seed) => seed.id);
      }
      const retrySharedAssetInputsParsed = retryTarget.shared_asset_inputs !== undefined
        ? SharedAssetInputsList.safeParse(retryTarget.shared_asset_inputs)
        : null;
      const retrySharedAssetInputs = retrySharedAssetInputsParsed?.success && retrySharedAssetInputsParsed.data.length > 0
        ? retrySharedAssetInputsParsed.data.map((item) => ({ ...item, source: "explicit_user_input" as const }))
        : undefined;
      // 同一事务内先移出旧工件，冻结失败时连同旧画布一起回滚。
      const oldArtifacts = await lockPurgeableCanvasArtifacts(tx, canvasId);
      if (oldArtifacts.length) await tx`DELETE FROM shared_assets WHERE id = ANY(${oldArtifacts}::uuid[])`;
      let snapshot = await freezeSnapshotDeviceRequirement(
        // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
        asSqlExecutor(tx),
        projectId,
        canvasId,
        await freezeAgentSnapshotNetworkPolicy(
          // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
          asSqlExecutor(tx),
          canvasId,
          await resolveAgentSnapshotForJob(
            // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
            asSqlExecutor(tx),
            projectId,
            "hub_reason",
            seedFindings.map((seed) => seed.id),
            {
              runtimeProfile: (retryTarget.runtime_profile ?? null) as RuntimeProfileOverridePayload | null,
              sharedAssetInputs: retrySharedAssetInputs,
              canvasId,
            },
          ),
        ),
      );
  // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
      snapshot = await freezeSnapshotEnvironment(asSqlExecutor(tx), canvasId, snapshot);
      // Freeze before the destructive reset; invalid configuration preserves the old canvas.
      const { snapshotWithKnobs: runtimeSnapshot, knobs } = await freezeJobRuntimeConfiguration(
        // SAFETY: postgres.js transaction handles have the same tagged-template interface.
        asSqlExecutor(tx), { projectId, type: "hub_reason" }, snapshot);
      await wipeCanvasRuntimeData(tx, canvasId);

      // 重置意图上的收敛态与定时门，保留用户任务内容
      await tx`
        UPDATE canvases SET target_json = ${tx.json(retryTarget as never)}
        WHERE id = ${canvasId}`;

      const [rootNode] = await tx`
        INSERT INTO canvas_nodes ${tx({
          canvas_id: canvasId,
          job_id: null,
          node_type: "root",
          title,
          body_json: { target: retryTarget } as never,
          x: 100,
          y: 100,
          status: "active",
        })}
        RETURNING id`;
      await insertTaskSeedProjections(
        // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
        asSqlExecutor(tx),
        canvasId,
        rootNode.id as string,
        retryTarget,
      );

      // 同事务内插入入口 Hub，避免 createJob 另开连接看不到未提交删除
      const [hubJob] = await tx`
        INSERT INTO jobs ${tx({
          project_id: projectId,
          canvas_id: canvasId,
          agent_snapshot_json: runtimeSnapshot as never,
          type: "hub_reason",
          priority: fixedPriorityForJob({ type: "hub_reason", purpose: "hub" }),
          payload_json: {
            ...payload,
            scheduling_purpose: "hub",
            ...(retryTarget.runtime_profile ? { runtime_profile: retryTarget.runtime_profile } : {}),
          } as never,
          timeout_sec: knobs.timeoutSec,
          followup_depth: 0,
        })}
        RETURNING *`;
      // SAFETY: postgres.js transaction handle exposes the same tagged-template interface as sql.
      await recordSnapshotSharedAssets(asSqlExecutor(tx), hubJob.id as string, runtimeSnapshot);

      const [{ next_x }] = await tx<[{ next_x: number }]>`
        SELECT COALESCE(MAX(x + w), 60) + 40 AS next_x FROM canvas_nodes
        WHERE canvas_id = ${canvasId}`;
      const [hubNode] = await tx`
        INSERT INTO canvas_nodes ${tx({
          canvas_id: canvasId,
          job_id: hubJob.id as string,
          node_type: "job",
          title: "Hub 决策",
          body_json: { type: "hub_reason", trigger: payload.trigger } as never,
          x: next_x,
          y: 300,
          status: "pending",
        })}
        RETURNING id`;
      const [root] = await tx`
        SELECT id FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'root' LIMIT 1`;
      if (root) {
        await tx`
          INSERT INTO canvas_edges ${tx({
            canvas_id: canvasId,
            from_node_id: root.id,
            to_node_id: hubNode.id,
            edge_type: "child",
          })}`;
      }
      return { job: hubJob, reason: undefined };
      });
    } catch (error) {
      if (error instanceof SharedAssetInputValidationError) {
        return reply.code(error.httpStatus).send(error.toResponseBody());
      }
      if (error instanceof TaskSeedInputError) {
        return reply.code(409).send({ error: error.message, error_code: "COMPOSE_SEEDS_STALE" });
      }
      if (isSnapshotUnresolvableError(error)) {
        return reply.code(409).send(currentSnapshotUnresolvableBody(error));
      }
      throw error;
    }

    if (!retryResult.job) {
      if (retryResult.reason === "archived") {
        return reply.code(409).send({ error: "任务已归档，请先取消归档再重试", error_code: "TASK_ARCHIVED" });
      }
      if (retryResult.reason === "active") {
        return reply.code(409).send({ error: "该任务仍有活动 Job，请先取消后再重试" });
      }
      if (retryResult.reason === "retained") return reply.code(409).send(retryResult.conflict);
      return reply.code(404).send({ error: "canvas not found" });
    }
    const job = retryResult.job;

    await audit(req, {
      action: "task.retry_hard",
      resourceType: "canvas",
      resourceId: canvasId,
      projectId,
      after: { canvas_id: canvasId, job_id: job.id, mode: "wipe_and_rerun" },
    });
    await sql`SELECT pg_notify('deepsonar_jobs', 'task_retry')`;
    return reply.code(201).send(projectJobProviderFields({
      ...job,
      agent_snapshot_json: projectJobSnapshot(job.agent_snapshot_json),
    }));
  });

  /**
   * 归档任务（软删除）：取消活动 Job、暂停 hub，历史数据保留；默认列表隐藏。
   */
  app.post("/tasks/:canvasId/archive", async (req, reply) => {
    const { canvasId } = req.params as { canvasId: string };
    const result = await sql.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
      const [canvas] = await tx`SELECT id, status, archived_at FROM canvases WHERE id = ${canvasId} FOR UPDATE`;
      if (!canvas) return null;
      if (canvas.status === "archived") return { alreadyArchived: canvas };
      const cancelled = await cancelCanvasJobsInTransaction(tx, canvasId);
      await patchCanvasConvergence(asSqlExecutor(tx), canvasId, { hub_paused: true, paused_reason: "task_archived" });
      const [row] = await tx`
        UPDATE canvases SET status = 'archived', archived_at = now()
        WHERE id = ${canvasId} RETURNING id, status, archived_at, project_id, title`;
      const snapshots = await tx<WorkspaceSnapshotCleanupTarget[]>`
        UPDATE canvas_workspace_snapshots SET status = 'archived', archived_at = now()
        WHERE canvas_id = ${canvasId} AND status = 'active' RETURNING id, content_sha256`;
      return { row, cancelled, snapshots };
    });
    if (!result) return reply.code(404).send({ error: "canvas not found" });
    if (result.alreadyArchived) return { ...result.alreadyArchived, cancelled_jobs: 0 };
    const { row, cancelled, snapshots } = result;
    await settleCancelledCanvasJobs(cancelled);
    await settleWorkspaceSnapshots(canvasId, snapshots);
    await audit(req, {
      action: "task.archive",
      resourceType: "canvas",
      resourceId: canvasId,
      projectId: row.project_id as string,
      after: { status: "archived", cancelled_jobs: cancelled.length },
    });
    return { ...row, cancelled_jobs: cancelled.length };
  });

  /** 取消归档：恢复为 active，不自动唤醒 Hub（需手动继续执行）。 */
  app.post("/tasks/:canvasId/unarchive", async (req, reply) => {
    const { canvasId } = req.params as { canvasId: string };
    const [canvas] = await sql`SELECT * FROM canvases WHERE id = ${canvasId}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    const [project] = await sql`SELECT status FROM projects WHERE id = ${canvas.project_id}`;
    if (project?.status === "archived") {
      return reply.code(409).send({ error: "所属项目已归档，不能恢复任务" });
    }
    const [row] = await sql`
      UPDATE canvases
      SET status = 'active', archived_at = NULL
      WHERE id = ${canvasId}
      RETURNING id, status, archived_at, project_id, title`;
    await audit(req, {
      action: "task.unarchive",
      resourceType: "canvas",
      resourceId: canvasId,
      projectId: row.project_id as string,
      after: { status: "active" },
    });
    return row;
  });

  /**
   * 硬删除任务数据：画布 + jobs/findings/events/报告/图节点一并清除，不可恢复。
   * 有活动 Job 时先取消；删除后画布行不存在。
   */
  app.delete("/tasks/:canvasId", async (req, reply) => {
    const { canvasId } = req.params as { canvasId: string };
    const [canvas] = await sql`SELECT * FROM canvases WHERE id = ${canvasId}`;
    if (!canvas) return reply.code(404).send({ error: "canvas not found" });
    const projectId = canvas.project_id as string;

    // #904 review: one transaction, canvas locked first (canvas → jobs is this repo's
    // order). The retention decision, the cancellations and the wipe share that boundary,
    // so a concurrent knowledge write can neither slip in between the check and the
    // delete, nor be cancelled before the task is known to be deletable.
    const result = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
      const [locked] = await tx`SELECT id FROM canvases WHERE id = ${canvasId} FOR UPDATE`;
      if (!locked) return null;
      const conflict = await canvasKnowledgeRetention(tx, canvasId, "delete");
      if (conflict) return { conflict };
      const cancelled = await cancelCanvasJobsInTransaction(tx, canvasId);
      // 删除画布会清空来源外键，须在清空前按原引用锁定候选。
      const oldArtifacts = await lockPurgeableCanvasArtifacts(tx, canvasId);
      await tx`DELETE FROM job_workspace_snapshots WHERE canvas_id = ${canvasId}`;
      const snapshots = await tx<WorkspaceSnapshotCleanupTarget[]>`
        DELETE FROM canvas_workspace_snapshots WHERE canvas_id = ${canvasId} RETURNING id, content_sha256`;
      await wipeCanvasRuntimeData(tx, canvasId);
      await tx`DELETE FROM canvases WHERE id = ${canvasId}`;
      if (oldArtifacts.length) await tx`DELETE FROM shared_assets WHERE id = ANY(${oldArtifacts}::uuid[])`;
      return { cancelled, snapshots };
    });
    if (!result) return reply.code(404).send({ error: "canvas not found" });
    if (result.conflict) return reply.code(409).send(result.conflict);
    const { cancelled } = result;

    // Committed: the task is gone, so its runners, tokens and leases must go too. Each step
    // is best effort — the rows are already deleted and a teardown failure must not turn a
    // completed delete into an error for the caller.
    await settleCancelledCanvasJobs(cancelled);
    await settleWorkspaceSnapshots(canvasId, result.snapshots);

    await audit(req, {
      action: "task.delete",
      resourceType: "canvas",
      resourceId: canvasId,
      projectId,
      after: {
        deleted: true,
        title: canvas.title,
        cancelled_jobs: cancelled.length,
      },
    });
    return reply.code(200).send({
      ok: true,
      id: canvasId,
      deleted: true,
      cancelled_jobs: cancelled.length,
    });
  });
}
