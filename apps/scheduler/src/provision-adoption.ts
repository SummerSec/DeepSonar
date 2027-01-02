/**
 * #1309：创建响应丢失后，按创建标记去原宿主反查沙箱。
 *
 * 只做三件事：找到唯一且归属正确的沙箱就把它的 ID 记回原 Attempt（采纳）、
 * 查到多个只上报重复、查不到保持未知。不重试创建、不销毁任何沙箱、不恢复任务执行，
 * 也不改变 provision 效果的 unknown 结算。
 */
import { validSandboxId, type RuntimeResource, type SandboxRunner } from "@deepsonar/runtime-sandbox";
import { recordDurableSystemAudit } from "./audit.js";
import { sql } from "./db.js";
import { inc } from "./metrics.js";
import { isCanonicalSharedAssetId } from "./shared-asset-lifecycle.js";

export const PROVISION_ADOPTION_SCHEMA = "deepsonar.provision-adoption/v1";

export type ProvisionAdoptionOutcome = "adopted" | "duplicate" | "absent" | "not_recorded" | "unconfirmed";

export type LateOrphanAdoptionOutcome =
  | "adopted"
  | "already_bound"
  | "not_applicable"
  | "absent"
  | "duplicate"
  | "unconfirmed"
  | "not_recorded";

const TERMINAL_ADOPTION_ATTEMPT_STATUSES = ["failed", "timeout", "orphan", "cancelled"] as const;

export type ProvisionAdoptionVerdict =
  | { outcome: "unconfirmed"; resourceId: null; matched: number }
  | { outcome: "absent"; resourceId: null; matched: 0 }
  | { outcome: "duplicate"; resourceId: null; matched: number }
  | { outcome: "adopted"; resourceId: string; matched: 1 };

/** 只认归属完全匹配本次 Job/Attempt 的资源；过滤条件不可单独当作归属证明。 */
export function classifyProvisionAdoption(
  resources: readonly RuntimeResource[],
  jobId: string,
  attemptId: string,
): ProvisionAdoptionVerdict {
  const matched = resources.filter((resource) => resource.jobId === jobId && resource.attemptId === attemptId);
  if (matched.length === 0) return { outcome: "absent", resourceId: null, matched: 0 };
  if (matched.some(resource => !validSandboxId(resource.resourceId))) return { outcome: "unconfirmed", resourceId: null, matched: matched.length };
  if (matched.length > 1) return { outcome: "duplicate", resourceId: null, matched: matched.length };
  return { outcome: "adopted", resourceId: matched[0]!.resourceId, matched: 1 };
}

export async function adoptUnknownProvisionSandbox(input: {
  /** #1309：必须能只查本次 create 命中的宿主；缺这项能力时不得采纳。 */
  runner: Pick<SandboxRunner, "listOnCreateHost" | "recordAdoptedLease">;
  jobId: string;
  attemptId: string;
  projectId: string;
  db?: typeof sql;
}): Promise<ProvisionAdoptionOutcome> {
  const db = input.db ?? sql;
  // 只在原创建宿主上查。宿主未知、节点已下线或缺凭据时返回 null：此时不采纳，
  // 即使别处恰好只看到一个匹配也不算确认。
  const scoped = await input.runner.listOnCreateHost?.({ jobId: input.jobId, attemptId: input.attemptId });
  if (scoped === null || scoped === undefined) {
    await recordDurableSystemAudit({
      action: "job.provision_adopted",
      projectId: input.projectId,
      resourceType: "job",
      resourceId: input.jobId,
      after: {
        schema: PROVISION_ADOPTION_SCHEMA, job_id: input.jobId, attempt_id: input.attemptId,
        outcome: "unconfirmed", reason: "create_host_unknown",
      },
    }, db).catch((error) => console.error(`[provision-adoption] unconfirmed audit failed ${input.jobId}:`, error));
    return "unconfirmed";
  }
  const verdict = classifyProvisionAdoption(scoped, input.jobId, input.attemptId);
  if (verdict.outcome === "duplicate") {
    inc("deepsonar_provision_duplicate_sandboxes_total");
    console.warn(`[provision-adoption] duplicate job=${input.jobId} attempt=${input.attemptId} count=${verdict.matched}`);
    await recordDurableSystemAudit({
      action: "job.provision_adopted",
      projectId: input.projectId,
      resourceType: "job",
      resourceId: input.jobId,
      after: {
        schema: PROVISION_ADOPTION_SCHEMA, job_id: input.jobId, attempt_id: input.attemptId,
        outcome: "duplicate", matched: verdict.matched,
      },
    }, db).catch((error) => console.error(`[provision-adoption] duplicate audit failed ${input.jobId}:`, error));
    return "duplicate";
  }
  if (verdict.outcome === "absent" || verdict.outcome === "unconfirmed") return verdict.outcome;

  // 先在原宿主复核租约，不能持有 Job/Attempt 锁等待外部查询。
  if (input.runner.recordAdoptedLease && !await input.runner.recordAdoptedLease({
    sandboxId: verdict.resourceId, jobId: input.jobId, attemptId: input.attemptId,
  }).catch(() => false)) return "unconfirmed";

  // 只把 ID 记回这次 Attempt。锁序与生命周期一致（先 Job 再 Attempt），并且先核对
  // 「仍是同一活动轮次、未取消、两边都还没有沙箱」；任何一项不成立就两边都不动，
  // 不让采纳只写进去一半。phase 与效果结算一律不改，所以不会因此恢复执行。
  const auditDecision = (connection: typeof sql, outcome: "adopted" | "not_recorded", reason: string) =>
    recordDurableSystemAudit({
      action: "job.provision_adopted", projectId: input.projectId, resourceType: "job", resourceId: input.jobId,
      after: {
        schema: PROVISION_ADOPTION_SCHEMA, job_id: input.jobId, attempt_id: input.attemptId,
        sandbox_id: outcome === "adopted" ? verdict.resourceId : null, outcome, reason,
      },
    }, connection);
  const recorded = await db.begin(async (txRaw) => {
    // SAFETY: the transaction handle exposes the same tagged-template interface as sql.
    const tx = txRaw as unknown as typeof sql;
    const [job] = await tx<{ id: string; project_id: string; status: string; sandbox_id: string | null }[]>`
      SELECT id, project_id, status, sandbox_id FROM jobs WHERE id = ${input.jobId} FOR UPDATE`;
    if (!job) return { recorded: false as const, reason: "job_missing" };
    if (String(job.project_id) !== input.projectId) throw new Error("PROVISION_ADOPTION_PROJECT_MISMATCH");
    if (String(job.status) !== "provisioning") return { recorded: false as const, reason: "job_not_provisioning" };
    if (job.sandbox_id) return { recorded: false as const, reason: "job_already_bound" };
    const [attempt] = await tx<{ id: string; status: string; sandbox_id: string | null; cancel_requested: boolean | null }[]>`
      SELECT id, status, sandbox_id, cancel_requested FROM job_attempts
       WHERE id = ${input.attemptId} AND job_id = ${input.jobId} FOR UPDATE`;
    if (!attempt) return { recorded: false as const, reason: "attempt_missing" };
    if (String(attempt.status) !== "active") return { recorded: false as const, reason: "attempt_not_active" };
    if (attempt.cancel_requested === true) return { recorded: false as const, reason: "attempt_cancelled" };
    if (attempt.sandbox_id) return { recorded: false as const, reason: "attempt_already_bound" };
    const [bound] = await tx`UPDATE jobs SET sandbox_id = ${verdict.resourceId}
      WHERE id = ${input.jobId} AND status = 'provisioning' AND sandbox_id IS NULL RETURNING id`;
    if (!bound) return { recorded: false as const, reason: "job_not_provisioning" };
    const [boundAttempt] = await tx`UPDATE job_attempts SET sandbox_id = ${verdict.resourceId}, updated_at = clock_timestamp()
      WHERE id = ${input.attemptId} AND job_id = ${input.jobId} AND status = 'active'
        AND cancel_requested = false AND sandbox_id IS NULL RETURNING id`;
    if (!boundAttempt) throw new Error("PROVISION_ADOPTION_ATTEMPT_CHANGED");
    await auditDecision(tx, "adopted", "recorded");
    return { recorded: true as const, reason: "recorded" };
  });
  if (recorded.recorded) return "adopted";
  await auditDecision(db, "not_recorded", recorded.reason)
    .catch((error) => console.error(`[provision-adoption] audit failed ${input.jobId}:`, error));
  return "not_recorded";
}

/**
 * #1838：create 超时后，OpenSandbox 服务端可能仍在后台完成镜像拉取并晚到启动沙箱。
 *
 * 仅在同时满足以下全部证据条件时才将晚到孤儿沙箱 ID 绑定回原终态 Attempt 并补齐租约，
 * 随后仍交由既有 `cleanupSandboxResourceForJob` 校验归属并销毁（绝不凭标签盲删，不弱化 #1309 单宿主证明）：
 * 1. Attempt 处于终态（failed / timeout / orphan / cancelled）且 `sandbox_id IS NULL`；
 * 2. 该 Attempt 存在真实出站 `provision` 效果记录（`unknown` / `effect_pending` / 已由对账结算但
 *    `settlement_json->>'result' = 'unknown_effect'`，且非 `never_started`、非 `external_effect=false`、无已记录 `sandbox_id`）；
 * 3. 原创建宿主 `runner.listOnCreateHost` 返回唯一匹配且 `resourceId === input.resourceId`。
 */
export async function adoptLateOrphanProvisionSandbox(input: {
  runner: Pick<SandboxRunner, "listOnCreateHost" | "recordAdoptedLease">;
  resourceId: string;
  jobId: string;
  attemptId: string;
  db?: typeof sql;
}): Promise<LateOrphanAdoptionOutcome> {
  const resourceId = input.resourceId;
  if (!validSandboxId(resourceId)) return "unconfirmed";
  if (!isCanonicalSharedAssetId(input.jobId) || !isCanonicalSharedAssetId(input.attemptId)) {
    return "not_applicable";
  }
  const jobId = input.jobId.toLowerCase();
  const attemptId = input.attemptId.toLowerCase();
  const db = input.db ?? sql;

  const [candidate] = await db<Array<{
    project_id: string;
    job_sandbox_id: string | null;
    attempt_status: string;
    attempt_sandbox_id: string | null;
    has_unknown_provision: boolean;
  }>>`
    SELECT j.project_id,
           j.sandbox_id AS job_sandbox_id,
           a.status AS attempt_status,
           a.sandbox_id AS attempt_sandbox_id,
           EXISTS (
             SELECT 1
               FROM job_attempt_effects e
              WHERE e.job_id = j.id
                AND e.attempt_id = a.id
                AND e.effect_kind = 'provision'
                AND e.settlement_json->>'sandbox_id' IS NULL
                AND e.settlement_json->>'result' IS DISTINCT FROM 'never_started'
                AND e.settlement_json->'external_effect' IS DISTINCT FROM 'false'::jsonb
                AND (
                  e.status IN ('unknown', 'effect_pending')
                  OR (e.status = 'settled' AND e.settlement_json->>'result' = 'unknown_effect')
                )
           ) AS has_unknown_provision
      FROM jobs j
      JOIN job_attempts a ON a.job_id = j.id
     WHERE j.id = ${jobId}
       AND a.id = ${attemptId}`;

  if (!candidate) return "not_applicable";
  if (!TERMINAL_ADOPTION_ATTEMPT_STATUSES.includes(candidate.attempt_status as typeof TERMINAL_ADOPTION_ATTEMPT_STATUSES[number])) {
    return "not_applicable";
  }
  if (!candidate.has_unknown_provision) return "not_applicable";
  if (candidate.attempt_sandbox_id === resourceId) {
    if (input.runner.recordAdoptedLease && !await input.runner.recordAdoptedLease({
      sandboxId: resourceId, jobId, attemptId,
    }).catch(() => false)) return "unconfirmed";
    return "already_bound";
  }
  if (candidate.attempt_sandbox_id !== null) return "not_applicable";
  if (candidate.job_sandbox_id === resourceId) return "not_applicable";

  const scoped = await input.runner.listOnCreateHost?.({ jobId, attemptId });
  if (scoped === null || scoped === undefined) return "unconfirmed";

  const verdict = classifyProvisionAdoption(scoped, jobId, attemptId);
  if (verdict.outcome === "duplicate") {
    inc("deepsonar_provision_duplicate_sandboxes_total");
    console.warn(`[provision-adoption] late duplicate job=${jobId} attempt=${attemptId} count=${verdict.matched}`);
    await recordDurableSystemAudit({
      action: "job.provision_adopted",
      projectId: String(candidate.project_id),
      resourceType: "job",
      resourceId: jobId,
      after: {
        schema: PROVISION_ADOPTION_SCHEMA,
        job_id: jobId,
        attempt_id: attemptId,
        outcome: "duplicate",
        matched: verdict.matched,
        reason: "late_orphan_cleanup",
      },
    }, db).catch((error) => console.error(`[provision-adoption] late duplicate audit failed ${jobId}:`, error));
    return "duplicate";
  }
  if (verdict.outcome === "unconfirmed") return "unconfirmed";
  if (verdict.outcome === "absent" || verdict.resourceId !== resourceId) return "absent";

  // 先在原创建宿主补齐 worker 平面租约；租约失败或原创建宿主未知时 fail closed，绝不先写库再悬空。
  if (input.runner.recordAdoptedLease) {
    let leased = false;
    try {
      leased = await input.runner.recordAdoptedLease({
        sandboxId: resourceId,
        jobId,
        attemptId,
      });
    } catch (error) {
      console.error(`[provision-adoption] late lease record failed ${jobId}:`, error);
      return "unconfirmed";
    }
    if (!leased) {
      console.warn(`[provision-adoption] late lease refused job=${jobId} attempt=${attemptId} sandbox=${resourceId}`);
      return "unconfirmed";
    }
  }

  const recorded = await db.begin(async (txRaw) => {
    // SAFETY: the transaction handle exposes the same tagged-template interface as sql.
    const tx = txRaw as unknown as typeof sql;
    const [job] = await tx<Array<{ id: string; project_id: string; sandbox_id: string | null }>>`
      SELECT id, project_id, sandbox_id FROM jobs WHERE id = ${jobId} FOR UPDATE`;
    if (!job) return { recorded: false as const, reason: "job_missing" };
    if (job.sandbox_id === resourceId) return { recorded: false as const, reason: "job_already_bound" };
    const [attempt] = await tx<Array<{ id: string; status: string; sandbox_id: string | null }>>`
      SELECT id, status, sandbox_id FROM job_attempts
       WHERE id = ${attemptId} AND job_id = ${jobId} FOR UPDATE`;
    if (!attempt) return { recorded: false as const, reason: "attempt_missing" };
    if (!TERMINAL_ADOPTION_ATTEMPT_STATUSES.includes(attempt.status as typeof TERMINAL_ADOPTION_ATTEMPT_STATUSES[number])) {
      return { recorded: false as const, reason: "attempt_not_terminal" };
    }
    if (attempt.sandbox_id !== null) return { recorded: false as const, reason: "attempt_already_bound" };
    const [effectCheck] = await tx<Array<{ qualified: boolean; resource_taken: boolean }>>`
      SELECT EXISTS (
               SELECT 1
                 FROM job_attempt_effects e
                WHERE e.job_id = ${jobId}
                  AND e.attempt_id = ${attemptId}
                  AND e.effect_kind = 'provision'
                  AND e.settlement_json->>'sandbox_id' IS NULL
                  AND e.settlement_json->>'result' IS DISTINCT FROM 'never_started'
                  AND e.settlement_json->'external_effect' IS DISTINCT FROM 'false'::jsonb
                  AND (
                    e.status IN ('unknown', 'effect_pending')
                    OR (e.status = 'settled' AND e.settlement_json->>'result' = 'unknown_effect')
                  )
             ) AS qualified,
             (
               EXISTS (SELECT 1 FROM job_attempts WHERE sandbox_id = ${resourceId})
               OR EXISTS (SELECT 1 FROM jobs WHERE sandbox_id = ${resourceId})
             ) AS resource_taken`;
    if (!effectCheck?.qualified) return { recorded: false as const, reason: "provision_effect_unqualified" };
    if (effectCheck.resource_taken) return { recorded: false as const, reason: "sandbox_already_owned" };

    const [boundAttempt] = await tx`
      UPDATE job_attempts
         SET sandbox_id = ${resourceId}, updated_at = clock_timestamp()
       WHERE id = ${attemptId}
         AND job_id = ${jobId}
         AND status = ANY(${[...TERMINAL_ADOPTION_ATTEMPT_STATUSES]})
         AND sandbox_id IS NULL
       RETURNING id`;
    if (!boundAttempt) return { recorded: false as const, reason: "attempt_changed" };

    await recordDurableSystemAudit({
      action: "job.provision_adopted",
      projectId: String(job.project_id),
      resourceType: "job",
      resourceId: jobId,
      after: {
        schema: PROVISION_ADOPTION_SCHEMA,
        job_id: jobId,
        attempt_id: attemptId,
        sandbox_id: resourceId,
        outcome: "adopted_late_orphan",
        reason: "late_orphan_cleanup",
      },
    }, tx);
    return { recorded: true as const, reason: "late_orphan_cleanup" };
  });

  if (!recorded.recorded) return "not_recorded";

  console.warn(`[provision-adoption] adopted_late_orphan job=${jobId} attempt=${attemptId} sandbox=${resourceId}`);
  return "adopted";
}
