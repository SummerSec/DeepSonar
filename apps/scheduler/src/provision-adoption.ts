/**
 * #1309：创建响应丢失后，按创建标记去原宿主反查沙箱。
 *
 * 只做三件事：找到唯一且归属正确的沙箱就把它的 ID 记回原 Attempt（采纳）、
 * 查到多个只上报重复、查不到保持未知。不重试创建、不销毁任何沙箱、不恢复任务执行，
 * 也不改变 provision 效果的 unknown 结算。
 */
import type { RuntimeResource, SandboxRunner } from "@deepsonar/runtime-sandbox";
import { recordDurableSystemAudit } from "./audit.js";
import { sql } from "./db.js";
import { TERMINAL_ATTEMPT_STATUSES } from "./domains/job-attempt/reconcile-effects.js";
import { inc } from "./metrics.js";

export const PROVISION_ADOPTION_SCHEMA = "deepsonar.provision-adoption/v1";

export type ProvisionAdoptionOutcome = "adopted" | "duplicate" | "absent" | "not_recorded" | "unconfirmed";
export type LateOrphanAdoptionOutcome = "adopted_late_orphan" | "duplicate" | "absent" | "not_recorded" | "unconfirmed";

const TERMINAL_ATTEMPT_STATUS_SET: ReadonlySet<string> = new Set(TERMINAL_ATTEMPT_STATUSES);

export function canAdoptLateOrphanEffect(effect: {
  status: string;
  settlement_json: unknown;
} | null | undefined): boolean {
  if (!effect) return false;
  if (String(effect.status) === "planned") return false;
  const settlement = effect.settlement_json && typeof effect.settlement_json === "object"
    ? effect.settlement_json as Record<string, unknown>
    : null;
  if (settlement?.result === "never_started") return false;
  if (settlement?.external_effect === false) return false;
  return true;
}

export type ProvisionAdoptionVerdict =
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
  if (matched.length > 1) return { outcome: "duplicate", resourceId: null, matched: matched.length };
  return { outcome: "adopted", resourceId: matched[0]!.resourceId, matched: 1 };
}

export async function adoptUnknownProvisionSandbox(input: {
  /** #1309：必须能只查本次 create 命中的宿主；缺这项能力时不得采纳。 */
  runner: Pick<SandboxRunner, "listOnCreateHost">;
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
  if (verdict.outcome === "absent") return "absent";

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
 * #1838：create 超时后服务端晚到启动的孤儿沙箱安全收养（仅用于受管清理）。
 *
 * 严格门禁：
 * 1. 只查原创建宿主（listOnCreateHost，仅覆盖进程未重启且未 LRU 淘汰的窗口）；
 *    宿主未知、返回 null/undefined 或出现重复/不一致匹配时立即 fail-closed。
 * 2. 按 jobs -> job_attempts -> job_attempt_effects 锁序核实 Attempt 为严格终态、
 *    sandbox_id IS NULL，且存在该 Attempt 的 provision 效果（排除 planned /
 *    never_started / external_effect=false；允许 unknown / effect_pending / 已结算的 not_applied）。
 * 3. 先调用 recordAdoptedLease 确认原创建宿主租约已落库（返回 true），再在加锁复核事务内
 *    仅更新 job_attempts.sandbox_id 并写入 durable 审计 outcome="adopted_late_orphan"。
 *    绝不修改终态 status、jobs.sandbox_id 或冻结快照。
 */
export async function adoptLateOrphanProvisionSandbox(input: {
  runner: Pick<SandboxRunner, "listOnCreateHost" | "recordAdoptedLease">;
  jobId: string;
  attemptId: string;
  resourceId: string;
  db?: typeof sql;
}): Promise<LateOrphanAdoptionOutcome> {
  const resourceId = input.resourceId.trim();
  if (!resourceId || resourceId.length > 255) return "not_recorded";
  const db = input.db ?? sql;
  const scoped = await input.runner.listOnCreateHost?.({ jobId: input.jobId, attemptId: input.attemptId });
  if (scoped === null || scoped === undefined) return "unconfirmed";
  const verdict = classifyProvisionAdoption(scoped, input.jobId, input.attemptId);
  if (verdict.outcome === "absent") return "absent";
  if (verdict.outcome === "duplicate") {
    inc("deepsonar_provision_duplicate_sandboxes_total");
    console.warn(`[provision-adoption] late orphan duplicate job=${input.jobId} attempt=${input.attemptId} count=${verdict.matched}`);
    return "duplicate";
  }
  if (verdict.resourceId !== resourceId) return "not_recorded";
  if (typeof input.runner.recordAdoptedLease !== "function") return "unconfirmed";

  const inspectEligible = async (tx: typeof sql) => {
    const [job] = await tx<{ id: string; project_id: string; status: string }[]>`
      SELECT id, project_id, status FROM jobs WHERE id = ${input.jobId} FOR UPDATE`;
    if (!job) return { eligible: false as const, reason: "job_missing" };
    const [attempt] = await tx<{ id: string; status: string; sandbox_id: string | null }[]>`
      SELECT id, status, sandbox_id FROM job_attempts
       WHERE id = ${input.attemptId} AND job_id = ${input.jobId} FOR UPDATE`;
    if (!attempt) return { eligible: false as const, reason: "attempt_missing" };
    if (!TERMINAL_ATTEMPT_STATUS_SET.has(String(attempt.status))) {
      return { eligible: false as const, reason: "attempt_not_terminal" };
    }
    if (attempt.sandbox_id !== null) {
      return { eligible: false as const, reason: "attempt_already_bound" };
    }
    const [effect] = await tx<{ effect_id: string; status: string; settlement_json: unknown }[]>`
      SELECT effect_id, status, settlement_json
        FROM job_attempt_effects
       WHERE job_id = ${input.jobId}
         AND attempt_id = ${input.attemptId}
         AND effect_kind = 'provision'
       ORDER BY step DESC, created_at DESC
       LIMIT 1
       FOR UPDATE`;
    if (!canAdoptLateOrphanEffect(effect)) {
      return {
        eligible: false as const,
        reason: effect ? "provision_not_eligible" : "provision_effect_missing",
      };
    }
    return {
      eligible: true as const,
      projectId: String(job.project_id),
      effectId: String(effect!.effect_id),
      effectStatus: String(effect!.status),
    };
  };

  // Phase 1：在事务外不写库先核实 DB 条件，避免把外部 lease 写入嵌套进事务锁。
  const precheck = await db.begin(async (txRaw) => inspectEligible(txRaw as unknown as typeof sql));
  if (!precheck.eligible) return "not_recorded";

  // Phase 2：确认原创建宿主租约已成功记录，否则拒绝收养并保持清理 fail-closed。
  const leaseRecorded = await input.runner.recordAdoptedLease({
    sandboxId: verdict.resourceId,
    jobId: input.jobId,
    attemptId: input.attemptId,
  });
  if (leaseRecorded !== true) return "unconfirmed";

  // Phase 3：重新按 jobs -> job_attempts -> job_attempt_effects 加锁复核并原子绑定 + 审计。
  const outcome = await db.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    const current = await inspectEligible(tx);
    if (!current.eligible) return "not_recorded" as const;
    const [boundAttempt] = await tx`
      UPDATE job_attempts
         SET sandbox_id = ${verdict.resourceId},
             updated_at = clock_timestamp()
       WHERE id = ${input.attemptId}
         AND job_id = ${input.jobId}
         AND sandbox_id IS NULL
       RETURNING id`;
    if (!boundAttempt) return "not_recorded" as const;
    await recordDurableSystemAudit({
      action: "job.provision_adopted",
      projectId: current.projectId,
      resourceType: "job",
      resourceId: input.jobId,
      after: {
        schema: PROVISION_ADOPTION_SCHEMA,
        job_id: input.jobId,
        attempt_id: input.attemptId,
        sandbox_id: verdict.resourceId,
        outcome: "adopted_late_orphan",
        reason: "late_orphan_on_create_host",
        effect_id: current.effectId,
        effect_status: current.effectStatus,
        create_host_scope: "in_memory_only",
      },
    }, tx);
    return "adopted_late_orphan" as const;
  });
  return outcome;
}
