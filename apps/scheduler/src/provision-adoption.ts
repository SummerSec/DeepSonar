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
import { inc } from "./metrics.js";

export const PROVISION_ADOPTION_SCHEMA = "deepsonar.provision-adoption/v1";

export type ProvisionAdoptionOutcome = "adopted" | "duplicate" | "absent" | "not_recorded";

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
  runner: Pick<SandboxRunner, "listResources">;
  jobId: string;
  attemptId: string;
  projectId: string;
  db?: typeof sql;
}): Promise<ProvisionAdoptionOutcome> {
  const db = input.db ?? sql;
  const resources = await input.runner.listResources({ jobId: input.jobId, attemptId: input.attemptId });
  const verdict = classifyProvisionAdoption(resources, input.jobId, input.attemptId);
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

  // 只把 ID 记回这次 Attempt。phase 与任何效果结算都不动，所以不会因此恢复执行。
  const recorded = await db.begin(async (txRaw) => {
    // SAFETY: the transaction handle exposes the same tagged-template interface as sql.
    const tx = txRaw as unknown as typeof sql;
    const [attempt] = await tx<{ id: string; status: string; sandbox_id: string | null }[]>`
      SELECT id, status, sandbox_id FROM job_attempts WHERE id = ${input.attemptId} AND job_id = ${input.jobId} FOR UPDATE`;
    if (!attempt) return { recorded: false as const, reason: "attempt_missing" };
    if (String(attempt.status) !== "active") return { recorded: false as const, reason: "attempt_not_active" };
    if (attempt.sandbox_id) return { recorded: false as const, reason: "attempt_already_bound" };
    await tx`UPDATE job_attempts SET sandbox_id = ${verdict.resourceId}, updated_at = clock_timestamp()
      WHERE id = ${input.attemptId} AND sandbox_id IS NULL`;
    const [job] = await tx`UPDATE jobs SET sandbox_id = ${verdict.resourceId}
      WHERE id = ${input.jobId} AND status = 'provisioning' AND sandbox_id IS NULL RETURNING id`;
    return job ? { recorded: true as const, reason: "recorded" } : { recorded: false as const, reason: "job_not_provisioning" };
  });
  await recordDurableSystemAudit({
    action: "job.provision_adopted",
    projectId: input.projectId,
    resourceType: "job",
    resourceId: input.jobId,
    after: {
      schema: PROVISION_ADOPTION_SCHEMA, job_id: input.jobId, attempt_id: input.attemptId,
      sandbox_id: recorded.recorded ? verdict.resourceId : null,
      outcome: recorded.recorded ? "adopted" : "not_recorded", reason: recorded.reason,
    },
  }, db).catch((error) => console.error(`[provision-adoption] audit failed ${input.jobId}:`, error));
  return recorded.recorded ? "adopted" : "not_recorded";
}
