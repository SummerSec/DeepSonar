import { insertAuditLog } from "./audit.js";
import { sql } from "./db.js";

/** Revoke under the caller's Job lock, atomically with terminal state. */
export async function revokeJobTokensInTransaction(
  tx: typeof sql,
  jobId: string,
  reason: string,
  tokenId?: string,
): Promise<void> {
  await tx`SELECT id FROM jobs WHERE id = ${jobId} FOR UPDATE`;
  const revoked = await tx`
    UPDATE job_tokens SET status = 'revoked', revoked_at = now(), revoke_reason = ${reason}
    WHERE job_id = ${jobId} AND status = 'active'
      AND (${tokenId ?? null}::uuid IS NULL OR id=${tokenId ?? null}::uuid)
    RETURNING id, project_id`;
  for (const token of revoked) {
    await insertAuditLog(tx, {
      actorType: "system",
      actorId: "scheduler",
      action: "job_token.revoke",
      projectId: token.project_id as string,
      resourceType: "job_token",
      resourceId: token.id as string,
      after: { job_id: jobId, reason },
      result: "ok",
    });
  }
}
