import { insertAuditLog } from "./audit.js";
import type { sql } from "./db.js";
import { insertTerminalAudit } from "./domains/job-lifecycle/transition-audit.js";

/** Revoke under the caller's Job lock, atomically with terminal state. */
export async function revokeJobTokensInTransaction(
  tx: typeof sql,
  jobId: string,
  reason: string,
  tokenId?: string,
): Promise<void> {
  const [job] = await tx<{ status: string }[]>`SELECT id, status FROM jobs WHERE id = ${jobId} FOR UPDATE`;
  const terminal = !tokenId && job && ["succeeded", "failed", "timeout", "orphan"].includes(job.status);
  const revoked = await tx<{ id: string; project_id: string; status: string; revoked_at: Date | null; revoke_reason: string | null }[]>`
    UPDATE job_tokens SET status = 'revoked', revoked_at = now(), revoke_reason = ${reason}
    WHERE job_id = ${jobId} AND status = 'active'
      AND (${tokenId ?? null}::uuid IS NULL OR id=${tokenId ?? null}::uuid)
    RETURNING id, project_id, status, revoked_at, revoke_reason`;
  for (const token of revoked) {
    // 先核实原令牌账本上的撤销证据，缺失时不能用告警代替撤权。
    if (token.status !== "revoked" || !token.revoked_at || token.revoke_reason !== reason) {
      throw new Error("模型授权撤销记录不完整");
    }
    const entry = {
      actorType: "system",
      actorId: "scheduler",
      action: "job_token.revoke",
      projectId: token.project_id,
      resourceType: "job_token",
      resourceId: token.id,
      after: { job_id: jobId, reason },
      result: "ok",
    } as const;
    if (terminal) await insertTerminalAudit(tx, entry, { jobId, trigger: "token_revoke", to: job.status });
    else await insertAuditLog(tx, entry);
  }
}
