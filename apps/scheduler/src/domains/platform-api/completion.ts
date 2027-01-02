import type { CapabilityPrincipal } from "./tokens.js";
import { sql } from "../../db.js";
import { findDatabaseConflictExhaustedError } from "../../db-conflict-retry.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { inc } from "../../metrics.js";
import { EventRateLimitError } from "../event-ingestion/rate-limit.js";
import { activeInflightPendingEffectForJoinedAttemptSql } from "../job-attempt/active-inflight-effect.js";
import { gatewayUsageAwaitingVerification } from "../job-attempt/gateway-usage-evidence.js";
import { PlatformRuntimeHandlerError, invokeRuntimeHandler } from "./registry.js";
import { controlDatabaseConflict, controlPlatformFailure, controlRuntimeRejection } from "./repair.js";
import {
  recordCompletionProposal,
  readCompletionReceipt,
  completionInputDigest,
  completionDoneEventId,
  completionReceiptId,
  type CompletionResult,
} from "../event-ingestion/completion-receipt.js";

export interface CompletionCommitGateRow {
  id: unknown;
  attempt_active: unknown;
  job_running: unknown;
  leased: unknown;
  within_time: unknown;
  has_blocking_effect: unknown;
}

export type CompletionCommitDeferReason =
  | "attempt_not_found"
  | "attempt_inactive"
  | "job_not_running"
  | "lease_expired"
  | "deadline_expired"
  | "blocking_effect"
  | "handler_delivery_failed";

export type CompletionCommitGateDecision =
  | { allowed: true; attemptId: string }
  | { allowed: false; reason: Exclude<CompletionCommitDeferReason, "handler_delivery_failed"> };

/**
 * 判定已持久接受（`persisted_deferred`）的完成回执是否满足推进运行时 `commit` 阶段的准入门（#1753）。
 * 任何缺失/非布尔字段均 fail closed，并输出低基数诊断原因供可观察日志与计数使用。
 */
export function evaluateCompletionCommitGate(
  row: CompletionCommitGateRow | undefined | null,
): CompletionCommitGateDecision {
  const attemptId = typeof row?.id === "string" && row.id.length > 0 ? row.id : "";
  if (!row || !attemptId) return { allowed: false, reason: "attempt_not_found" };
  if (row.attempt_active !== true) return { allowed: false, reason: "attempt_inactive" };
  if (row.job_running !== true) return { allowed: false, reason: "job_not_running" };
  if (row.leased !== true) return { allowed: false, reason: "lease_expired" };
  if (row.within_time !== true) return { allowed: false, reason: "deadline_expired" };
  if (row.has_blocking_effect !== false) return { allowed: false, reason: "blocking_effect" };
  return { allowed: true, attemptId };
}

export async function invokeDurableCompletion(input: {
  principal: CapabilityPrincipal; key: string; revision: number; payload: unknown;
  schemaFailure?: CompletionResult;
}, database: typeof sql = sql): Promise<CompletionResult> {
  const { principal, key, revision, payload } = input;
  const context = { jobId: principal.jobId, projectId: principal.projectId, canvasId: principal.canvasId,
    operationId: "mark_job_done", input: payload, eventId: completionDoneEventId(principal.jobId, key), tokenId: principal.tokenId, idempotencyKey: key };
  let preparedAttempt: string | undefined;
  const result = await recordCompletionProposal({ db: database, jobId: principal.jobId, projectId: principal.projectId,
    snapshotDigest: principal.snapshotSha256, key, revision, rawInput: payload,
    schemaFailure: input.schemaFailure, allowedOperations: principal.operationIds,
    prepare: async completionAttemptId => {
      try {
        preparedAttempt = completionAttemptId;
        const body = await invokeRuntimeHandler({ ...context, completionPhase: "prepare", completionAttemptId });
        return { statusCode: 200, body: body as Record<string, unknown> };
      } catch (error) {
        const conflict = findDatabaseConflictExhaustedError(error);
        if (conflict) return controlDatabaseConflict(conflict, context);
        if (error instanceof PlatformRuntimeHandlerError && error.rejection) {
          return { statusCode: error.rejection.statusCode, body: { ...controlRuntimeRejection({
            operation: "mark_job_done", code: error.rejection.errorCode, message: error.message,
            retryable: error.rejection.retryable, category: error.rejection.category, next_action: error.rejection.next_action, path: error.rejection.path, details: error.rejection.details,
            rawInput: payload, idempotencyKey: key,
          }) } };
        }
        return { statusCode: 503, body: { ...controlPlatformFailure({ operation: "mark_job_done",
          code: "HANDLER_UNAVAILABLE", message: "Completion preparation unavailable; no completion accepted", idempotencyKey: key }) } };
      }
    },
  }).catch(async error => {
    let confirmedMissing = false;
    // Reacquiring the Job lock waits for the original transaction to finish.
    // If reconciliation itself fails, preserve the live reservation: its outcome is unknown.
    try {
      const receipt = await database.begin(async tx => {
        await tx`SELECT id FROM jobs WHERE id=${principal.jobId} FOR UPDATE`;
        const stored = await readCompletionReceipt(tx as unknown as typeof sql, principal.jobId, key);
        // Keep absence check and abort under one Job lock. Releasing it first
        // lets a same-key retry prepare a new reservation that this old abort
        // would incorrectly clear. Abort is a pure local registry operation.
        if (!stored && preparedAttempt) {
          await invokeRuntimeHandler({ ...context, completionPhase: "abort", completionAttemptId: preparedAttempt }).catch((err) => warnSwallowedError("platform-api-completion", "abort_runtime_handler", err, { jobId: principal.jobId }));
        }
        return stored;
      });
      if (receipt) {
        if (receipt.input_digest !== completionInputDigest(payload) || receipt.proposal_revision !== revision
          || receipt.snapshot_digest !== principal.snapshotSha256) {
          return { statusCode: 409, body: { accepted: false, error_code: "IDEMPOTENCY_KEY_CONFLICT",
            error: "Persisted receipt does not match this input, revision or snapshot", retryable: false }, receipt: undefined };
        }
        return { ...receipt.result, receipt };
      }
      confirmedMissing = true;
    } catch { /* Fail closed; a missing response is not proof of a missing receipt. */ }
    if (confirmedMissing && error instanceof EventRateLimitError) {
      return { statusCode: 429, body: { ...controlRuntimeRejection({ operation: "mark_job_done",
        code: error.code, message: error.message, retryable: true, statusCode: 429,
        details: { ...error.metadata }, idempotencyKey: key,
      }) }, receipt: undefined };
    }
    warnSwallowedError("platform-api-completion", "completion_receipt_uncertain", error, {
      jobId: principal.jobId,
      projectId: principal.projectId,
      confirmedMissing,
    });
    // Commit acknowledgement can be lost: never claim no effect or recommend a new key.
    return { statusCode: 503, body: { accepted: false, error_code: "COMPLETION_RECEIPT_UNCERTAIN",
      error: "Receipt persistence outcome is unknown; query receipt_key before retrying the unchanged key/revision/payload",
      retryable: false }, receipt: undefined };
  });
  if (result.receipt?.invalidated_hub_event_id) {
    await invokeRuntimeHandler({ ...context, completionPhase: "abort", completionAttemptId: result.receipt.attempt_id,
      invalidatedHubEventId: result.receipt.invalidated_hub_event_id,
    }).catch(err => warnSwallowedError("platform-api-completion", "invalidate_hub_decision", err, { jobId: principal.jobId }));
  }
  if (result.receipt?.status === "persisted_deferred") {
    // No process is launched here. An original live registration may restore its
    // immutable deferred state. Missing registration leaves the receipt queryable.
    const [gateRow] = await database<CompletionCommitGateRow[]>`SELECT
      a.id::text AS id,
      (a.status='active' AND NOT a.cancel_requested) AS attempt_active,
      (j.status='running') AS job_running,
      (j.lease_expires_at>clock_timestamp()) AS leased,
      (COALESCE(j.execution_deadline_at,j.started_at+j.timeout_sec*interval '1 second')>clock_timestamp()) AS within_time,
      -- #1457 / #1753：commit 门槛与接受判定及执行状态投影同源；
      -- 用量待核实的 gateway 请求与当前活动未取消 Attempt 在途的 agent_run/agent_resume/gateway_model_request 不阻塞 commit。
      EXISTS (SELECT 1 FROM job_attempt_effects e
        LEFT JOIN job_usage_ledger l ON l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
          AND l.job_id=e.job_id AND l.project_id=j.project_id
        WHERE e.job_id=j.id AND ((e.status='unknown' AND NOT ${gatewayUsageAwaitingVerification(database)})
          OR (e.status='effect_pending' AND NOT ${activeInflightPendingEffectForJoinedAttemptSql(database)}))) AS has_blocking_effect
      FROM job_attempts a JOIN jobs j ON j.id=a.job_id
      WHERE a.id=${result.receipt.attempt_id} AND a.job_id=${principal.jobId}`;
    const gate = evaluateCompletionCommitGate(gateRow);
    const receiptRef = completionReceiptId(principal.jobId, key);
    if (gate.allowed) {
      await invokeRuntimeHandler({ ...context, completionPhase: "commit", completionAttemptId: gate.attemptId }).catch(error => {
        // Durable acceptance is not settlement or proof that the original model processed it.
        inc("deepsonar_completion_commit_deferred_total", { reason: "handler_delivery_failed" });
        const code = error instanceof PlatformRuntimeHandlerError ? error.code : "HANDLER_ERROR";
        console.warn("[platform-api] completion commit delivery deferred", {
          job_id: principal.jobId,
          attempt_id: gate.attemptId,
          receipt_ref: receiptRef,
          reason: "handler_delivery_failed",
          code,
        });
      });
    } else {
      inc("deepsonar_completion_commit_deferred_total", { reason: gate.reason });
      console.warn("[platform-api] completion commit gate deferred", {
        job_id: principal.jobId,
        attempt_id: result.receipt.attempt_id,
        receipt_ref: receiptRef,
        reason: gate.reason,
      });
    }
  }
  if (!result.receipt && result.statusCode >= 400 && !("repair" in result.body && result.body.repair)) {
    const code = String(result.body.error_code ?? "COMPLETION_REJECTED");
    const uncertain = code === "COMPLETION_RECEIPT_UNCERTAIN";
    const correctable = code === "COMPLETION_REVISION_CONFLICT";
    const body = controlRuntimeRejection({ operation: "mark_job_done", code,
      message: String(result.body.error ?? "Completion rejected"), statusCode: result.statusCode,
      retryable: correctable, category: uncertain ? "unknown_external_effect" : correctable ? "model_correctable" : "permanent_failure",
      idempotencyKey: key, next_action: uncertain
        ? "先查询原 key 回执并对账；结果未知时不得换 key/revision 重放。"
        : correctable ? "读取当前状态的 next_proposal_revision；仅在允许 correct_proposal 时修正 revision 后提交。"
          : "读取原 key 回执及宿主当前状态；停止自动换 key 重试，按宿主允许动作处理。",
    });
    body.repair.current_state_ref = `/control/v1/jobs/${principal.jobId}/operations/mark_job_done`;
    body.repair.remaining_budget = {};
    return { statusCode: result.statusCode, body: { ...result.body, ...body } };
  }
  return { statusCode: result.statusCode, body: result.body };
}
