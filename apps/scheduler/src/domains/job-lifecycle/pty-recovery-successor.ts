import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import type { sql } from "../../db.js";

// 与仓库其它域模块一致：事务句柄用 typeof sql 收敛类型，调用方传 tx。
type SuccessorDb = typeof sql;

/**
 * #1181：独立后继恢复授权（successor authorization）。
 *
 * 与「旧封存读取」分开的两件事：
 * - 旧封存凭据（`PTY_CHECKPOINT_ACTION`）证明「那一刻现场被封存且完整」；
 * - 后继授权证明「允许某个**精确**的新 Attempt 消费这份封存」。
 *
 * 二者都必须由宿主（system/scheduler）在旧 owner 的锁事务内写入，且都只认
 * canonical 摘要；任何歧义、缺失、身份不符都 fail closed。
 */

export const PTY_SUCCESSOR_ACTION = "job.pty_recovery_successor";
export const PTY_SUCCESSOR_SCHEMA = "deepsonar.pty-recovery-successor/v1";
export const PTY_CHECKPOINT_ACTION = "job.pty_checkpoint_sealed";

export type PtySuccessorAuthorization = {
  job_id: string;
  project_id: string;
  predecessor_attempt_id: string;
  successor_attempt_no: number;
  checkpoint_id: string;
  checkpoint_sha256: string;
  snapshot_sha256: string;
  payload_sha256: string;
  deadline: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SHA256 = /^[a-f0-9]{64}$/u;

function requiredUuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new Error(`PTY_SUCCESSOR_INVALID:${label}`);
  return value.toLowerCase();
}

function requiredSha(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) throw new Error(`PTY_SUCCESSOR_INVALID:${label}`);
  return value;
}

/** 授权记录的身份摘要：任何字段变化都会改变它，用于不可变绑定。 */
export function ptySuccessorDigest(authorization: PtySuccessorAuthorization): string {
  return controlInputDigest({
    schema: PTY_SUCCESSOR_SCHEMA,
    job_id: authorization.job_id,
    project_id: authorization.project_id,
    predecessor_attempt_id: authorization.predecessor_attempt_id,
    successor_attempt_no: authorization.successor_attempt_no,
    checkpoint_id: authorization.checkpoint_id,
    checkpoint_sha256: authorization.checkpoint_sha256,
    snapshot_sha256: authorization.snapshot_sha256,
    payload_sha256: authorization.payload_sha256,
    deadline: authorization.deadline,
  });
}

/**
 * 写入后继授权（必须在调用方的事务里执行）。
 *
 * 预置条件，任一不满足即抛错（不写半截）：
 * - 前驱 Attempt 属于该 Job，且已终态失败；
 * - 该 Job 恰好一条封存凭据，且其 checkpoint_id / manifest 摘要与入参一致；
 * - 该前驱尚未签发过后继授权（一次性）。
 */
export async function issuePtySuccessorAuthorization(
  tx: SuccessorDb,
  input: PtySuccessorAuthorization,
): Promise<{ authorization: PtySuccessorAuthorization; digest: string }> {
  const jobId = requiredUuid(input.job_id, "job_id");
  const projectId = requiredUuid(input.project_id, "project_id");
  const predecessor = requiredUuid(input.predecessor_attempt_id, "predecessor_attempt_id");
  const checkpointId = requiredUuid(input.checkpoint_id, "checkpoint_id");
  const checkpointSha = requiredSha(input.checkpoint_sha256, "checkpoint_sha256");
  if (!Number.isSafeInteger(input.successor_attempt_no) || input.successor_attempt_no < 2) {
    throw new Error("PTY_SUCCESSOR_INVALID:successor_attempt_no");
  }
  // 入参格式先全部校验完，再做任何读库，避免「先读后拒」把无效请求带进事务。
  const snapshotSha = requiredSha(input.snapshot_sha256, "snapshot_sha256");
  const payloadSha = requiredSha(input.payload_sha256, "payload_sha256");

  // 同一 (job, 前驱) 上的签发必须串行：否则两个并发调用会各自通过「已存在」检查，
  // 写出两条授权（read-then-write 竞态）。用事务级咨询锁，与仓库其它一次性语义一致。
  await tx`SELECT pg_advisory_xact_lock(hashtext(${"pty-successor:" + jobId + ":" + predecessor}))`;

  const predecessorRows = await tx`
    SELECT a.attempt_no, a.status, j.project_id
    FROM job_attempts a JOIN jobs j ON j.id = a.job_id
    WHERE a.id = ${predecessor} AND a.job_id = ${jobId}
  `;
  const predecessorRow = predecessorRows[0];
  if (!predecessorRow) throw new Error("PTY_SUCCESSOR_PREDECESSOR_MISSING");
  if (String(predecessorRow.status) !== "failed") throw new Error("PTY_SUCCESSOR_PREDECESSOR_NOT_TERMINAL");
  if (String(predecessorRow.project_id) !== projectId) throw new Error("PTY_SUCCESSOR_PROJECT_MISMATCH");
  if (Number(predecessorRow.attempt_no) + 1 !== input.successor_attempt_no) {
    throw new Error("PTY_SUCCESSOR_ATTEMPT_JUMP");
  }

  const sealedRows = await tx`
    SELECT after_json FROM audit_logs
    WHERE action = ${PTY_CHECKPOINT_ACTION} AND result = 'ok'
      AND actor_type = 'system' AND actor_id = 'scheduler'
      AND resource_type = 'job' AND resource_id = ${jobId} AND project_id = ${projectId}
    LIMIT 2
  `;
  if (sealedRows.length !== 1) throw new Error("PTY_SUCCESSOR_CHECKPOINT_AMBIGUOUS");
  const sealed = sealedRows[0].after_json as { manifest?: Record<string, unknown>; manifest_sha256?: unknown } | null;
  const manifest = sealed?.manifest ?? null;
  if (!manifest) throw new Error("PTY_SUCCESSOR_CHECKPOINT_MISSING");
  if (String(manifest.checkpoint_id ?? "").toLowerCase() !== checkpointId) {
    throw new Error("PTY_SUCCESSOR_CHECKPOINT_MISMATCH");
  }
  if (sealed?.manifest_sha256 !== controlInputDigest(manifest) || sealed.manifest_sha256 !== checkpointSha) {
    throw new Error("PTY_SUCCESSOR_CHECKPOINT_MISMATCH");
  }

  const existing = await tx`
    SELECT 1 FROM audit_logs
    WHERE action = ${PTY_SUCCESSOR_ACTION} AND result = 'ok'
      AND resource_type = 'job' AND resource_id = ${jobId}
      AND after_json->>'predecessor_attempt_id' = ${predecessor}
    LIMIT 1
  `;
  if (existing.length > 0) throw new Error("PTY_SUCCESSOR_ALREADY_ISSUED");

  const authorization: PtySuccessorAuthorization = {
    job_id: jobId,
    project_id: projectId,
    predecessor_attempt_id: predecessor,
    successor_attempt_no: input.successor_attempt_no,
    checkpoint_id: checkpointId,
    checkpoint_sha256: checkpointSha,
    snapshot_sha256: snapshotSha,
    payload_sha256: payloadSha,
    deadline: input.deadline,
  };
  const digest = ptySuccessorDigest(authorization);
  await tx`
    INSERT INTO audit_logs (actor_type, actor_id, action, project_id, resource_type, resource_id, result, after_json)
    VALUES ('system', 'scheduler', ${PTY_SUCCESSOR_ACTION}, ${projectId}, 'job', ${jobId}, 'ok',
      ${tx.json({ ...authorization, schema: PTY_SUCCESSOR_SCHEMA, digest })})
  `;
  return { authorization, digest };
}

/**
 * 读取某个后续 Attempt 的授权。只认唯一一条；歧义直接抛错，缺失返回 null。
 */
export async function readPtySuccessorAuthorization(
  db: SuccessorDb,
  input: { jobId: string; attemptNo: number },
): Promise<PtySuccessorAuthorization | null> {
  const rows = await db`
    SELECT after_json FROM audit_logs
    WHERE action = ${PTY_SUCCESSOR_ACTION} AND result = 'ok'
      AND actor_type = 'system' AND actor_id = 'scheduler'
      AND resource_type = 'job' AND resource_id = ${input.jobId}
      AND after_json->>'schema' = ${PTY_SUCCESSOR_SCHEMA}
      AND after_json->>'successor_attempt_no' ~ '^[0-9]{1,9}$'
      AND (after_json->>'successor_attempt_no')::int = ${input.attemptNo}
    LIMIT 2
  `;
  if (rows.length > 1) throw new Error("PTY_SUCCESSOR_AMBIGUOUS");
  const row = rows[0];
  if (!row) return null;
  const after = row.after_json as Record<string, unknown> | null;
  if (!after || typeof after.digest !== "string") throw new Error("PTY_SUCCESSOR_INVALID:digest");
  const authorization: PtySuccessorAuthorization = {
    job_id: requiredUuid(after.job_id, "job_id"),
    project_id: requiredUuid(after.project_id, "project_id"),
    predecessor_attempt_id: requiredUuid(after.predecessor_attempt_id, "predecessor_attempt_id"),
    successor_attempt_no: Number(after.successor_attempt_no),
    checkpoint_id: requiredUuid(after.checkpoint_id, "checkpoint_id"),
    checkpoint_sha256: requiredSha(after.checkpoint_sha256, "checkpoint_sha256"),
    snapshot_sha256: requiredSha(after.snapshot_sha256, "snapshot_sha256"),
    payload_sha256: requiredSha(after.payload_sha256, "payload_sha256"),
    deadline: String(after.deadline ?? ""),
  };
  if (ptySuccessorDigest(authorization) !== after.digest) throw new Error("PTY_SUCCESSOR_DIGEST_MISMATCH");
  if (authorization.job_id !== input.jobId.toLowerCase()) throw new Error("PTY_SUCCESSOR_JOB_MISMATCH");
  return authorization;
}