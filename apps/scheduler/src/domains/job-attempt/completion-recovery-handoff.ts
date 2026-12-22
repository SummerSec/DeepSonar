import { sql } from "../../db.js";
import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import { createSqlJobLifecycleApplication } from "../job-lifecycle/index.js";
import {
  completionRecoveryIdentity,
  projectCompletionRecoveryToCanvas,
  readCompletionRecovery,
  readCompletionRecoveryEvidence,
  type CompletionRecoveryState,
} from "./recovery.js";

export type CompletionRecoveryHandoffResult =
  | { handedOff: true; state: CompletionRecoveryState }
  | { handedOff: false };

/**
 * #1749：当业务会话收到平台未决效果完成拒绝（COMPLETION_EFFECT_UNKNOWN / REPAIR_USAGE_UNKNOWN /
 * REPAIR_USAGE_PENDING）并结束会话时，以 Canvas -> Job -> Attempt 锁序将 Job 原子移交至受治理
 * 平台完成恢复等待态（复用 waiting_human，不新增人工请求或人工待办，保持原 Attempt 为 active 且
 * 冻结原 execution_deadline），防止执行器以 AGENT_COMPLETION_UNOBSERVED 关闭 Attempt 并掐断恢复泵。
 */
export async function handoffJobToCompletionRecoveryWait(
  db: typeof sql,
  input: { jobId: string; attemptId: string; errorMessage: string },
): Promise<CompletionRecoveryHandoffResult> {
  const persistedError = input.errorMessage.trim().slice(0, 4000) || "PLATFORM_COMPLETION_BLOCKED";
  return db.begin(async (raw): Promise<CompletionRecoveryHandoffResult> => {
    const tx = raw as unknown as typeof sql;
    const [locator] = await tx`SELECT canvas_id, project_id FROM jobs WHERE id = ${input.jobId}`;
    const canvasId = typeof locator?.canvas_id === "string" && locator.canvas_id ? locator.canvas_id : null;
    if (!canvasId) return { handedOff: false };
    const [canvas] = await tx`SELECT id FROM canvases WHERE id = ${canvasId} AND project_id = ${String(locator.project_id)} FOR UPDATE`;
    if (!canvas) return { handedOff: false };

    const [job] = await tx`SELECT * FROM jobs WHERE id = ${input.jobId} FOR UPDATE`;
    if (!job || job.status !== "running" || job.canvas_id !== canvasId || job.project_id !== locator.project_id) {
      return { handedOff: false };
    }
    const [withinDeadline] = await tx`SELECT id FROM jobs WHERE id = ${input.jobId}
      AND COALESCE(execution_deadline_at, started_at + timeout_sec * interval '1 second') > clock_timestamp()`;
    if (!withinDeadline) return { handedOff: false };

    const [attempt] = await tx`SELECT id, status, cancel_requested FROM job_attempts
      WHERE job_id = ${input.jobId} ORDER BY attempt_no DESC LIMIT 1 FOR UPDATE`;
    if (!attempt || String(attempt.id) !== input.attemptId || attempt.status !== "active" || attempt.cancel_requested) {
      return { handedOff: false };
    }

    const [acceptedOrHuman] = await tx`SELECT 1 FROM events WHERE job_id = ${input.jobId} AND (
      (type = 'done' AND attempt_id = ${input.attemptId})
      OR (type = 'human' AND attempt_id = ${input.attemptId})
      OR (type = 'control_receipt' AND attempt_id = ${input.attemptId}
        AND payload_json->>'operation' = 'mark_job_done'
        AND payload_json->>'status' = 'persisted_deferred')
    ) LIMIT 1`;
    if (acceptedOrHuman) return { handedOff: false };

    const state = await readCompletionRecovery(tx, input.jobId, input.attemptId);
    if (!state || state.status !== "needed"
      || state.project_id !== String(job.project_id)
      || state.canvas_id !== canvasId
      || state.snapshot_sha256 !== controlInputDigest(job.agent_snapshot_json)
      || Date.parse(state.deadline) <= Date.now()) {
      return { handedOff: false };
    }

    const evidence = await readCompletionRecoveryEvidence(tx, job, input.attemptId);
    if (evidence.completionBlockingUnknown + evidence.blocking.pending <= 0 && evidence.repairUsageStatus !== "unknown") {
      return { handedOff: false };
    }

    const handoffEventId = completionRecoveryIdentity(input.jobId, input.attemptId, "handoff");
    const [existingHandoff] = await tx`SELECT event_id FROM events WHERE job_id = ${input.jobId} AND event_id = ${handoffEventId}`;
    if (!existingHandoff) {
      const [{ next }] = await tx`SELECT COALESCE(MAX(job_seq), 0) + 1 AS next FROM events WHERE job_id = ${input.jobId}`;
      await tx`INSERT INTO event_dedup(event_id, job_id) VALUES(${handoffEventId}, ${input.jobId})`;
      await tx`INSERT INTO events(job_id, event_id, job_seq, attempt_id, type, payload_json)
        VALUES(${input.jobId}, ${handoffEventId}, ${next}, ${input.attemptId}, 'control_receipt', ${tx.json({
          v: 1,
          authority: "scheduler",
          subtype: "completion_recovery",
          kind: "handoff",
          recovery_ref: state.recovery_ref,
          target_job_id: state.target_job_id,
          target_attempt_id: state.target_attempt_id,
          project_id: state.project_id,
          canvas_id: state.canvas_id,
          snapshot_sha256: state.snapshot_sha256,
          reason: "platform_completion_blocker",
        } as never)})`;
    }

    const transitioned = await createSqlJobLifecycleApplication(tx).transitionJob(input.jobId, "waiting_human", {
      error: persistedError,
    });
    if (!transitioned) return { handedOff: false };

    await tx`UPDATE canvas_nodes SET status = 'waiting_human', updated_at = now()
      WHERE job_id = ${input.jobId} AND node_type IN ('job', 'intent', 'report')`;
    await projectCompletionRecoveryToCanvas(tx, state);
    return { handedOff: true, state };
  });
}
