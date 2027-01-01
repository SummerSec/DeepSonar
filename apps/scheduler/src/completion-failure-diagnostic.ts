import { z } from "zod";
import { projectCompletionRecovery } from "@deepsonar/shared-types";
import type { RealAgentResult } from "@deepsonar/runtime-sandbox";
import { sql } from "./db.js";
import { findDatabaseConflictExhaustedError } from "./db-conflict-retry.js";
import type { JobEvidenceWriter } from "./evidence.js";
import { PlatformRuntimeHandlerError, type PlatformRuntimeHandlerContext } from "./domains/platform-api/registry.js";
import { completionDoneEventId, completionInputDigest, completionReceiptId } from "./domains/event-ingestion/completion-receipt.js";
import { completionRecoveryIdentity } from "./domains/job-attempt/recovery.js";
import { handoffJobToCompletionRecoveryWait } from "./domains/job-attempt/completion-recovery-handoff.js";
import { summarizeErrorForLog } from "./safe-error-log.js";
import {
  COMPLETION_CRITICAL_CONTROL_OPERATIONS,
  completionUnobservedMessage,
  isOptionalAuxiliaryControlOperation,
  isPlatformCompletionBlocked,
  isPlatformCompletionBlockerCode,
  isPlatformHandlerBlocked,
  platformCompletionBlockedMessage,
  platformHandlerBlockedMessage,
  type CompletionDiagnosticState,
  type CompletionHostRejectionSummary,
  type CompletionRecoveryDiagnosticSummary,
  type CompletionUnobservedInput,
  type PlatformHandlerFailureSummary,
} from "./completion-unobserved-message.js";

const ANALYSIS_GATE_BLOCKER_KEYS = [
  "active_work",
  "active_attempt",
  "unsettled_effect",
  "plan_unknown_effect",
  "no_role_work",
  "coverage_frontier_incomplete",
  "finding_not_converged",
  "missing_verification_round",
  "missing_human_blocker",
  "open_round",
  "other",
] as const;

function extractAnalysisGateBlockers(details: Record<string, unknown> | undefined): string[] {
  const expected = details?.expected;
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) return [];
  const rec = expected as Record<string, unknown>;
  if (rec.kind !== "analysis_complete_gate") return [];
  const counts = rec.observed_counts;
  if (!counts || typeof counts !== "object" || Array.isArray(counts)) return [];
  const out: string[] = [];
  for (const key of ANALYSIS_GATE_BLOCKER_KEYS) {
    const val = (counts as Record<string, unknown>)[key];
    if (typeof val === "number" && Number.isSafeInteger(val) && val > 0) out.push(key);
  }
  return out;
}

const COMPLETION_STATES = new Set<CompletionDiagnosticState>([
  "no_durable_receipt_observed",
  "rejected",
  "accepted_awaiting_settlement",
  "done_event_persisted",
  "unknown",
]);
const isCompletionDiagnosticState = (value: unknown): value is CompletionDiagnosticState =>
  typeof value === "string" && COMPLETION_STATES.has(value as CompletionDiagnosticState);

const receiptShape = z.object({
  v: z.literal(1), operation: z.literal("mark_job_done"), idempotency_key: z.string().uuid(),
  proposal_revision: z.number().int().nonnegative(), attempt_id: z.string().uuid(), snapshot_digest: z.string(),
  status: z.enum(["rejected", "persisted_deferred"]),
  recovery_ref: z.string().uuid().optional(),
  result: z.object({ statusCode: z.number().int(), body: z.object({ accepted: z.boolean().optional(), error_code: z.string().optional() }) }),
});
const code = (value: unknown): string | null => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) ? value : null;
const count = (value: unknown): number | null => {
  let n = NaN;
  if (typeof value === "number") n = value;
  else if (typeof value === "string" && /^\d+$/.test(value)) n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

type RecordedHostRejection = CompletionHostRejectionSummary & {
  sequence: number;
  observed_at: string;
};

type RecordedPlatformHandlerFailure = {
  operation: string;
  code: "HANDLER_FAILED";
  repair_category: "unknown_external_effect";
  count: number;
  first_sequence: number;
  last_sequence: number;
  first_observed_at: string;
  last_observed_at: string;
  error_name: string | null;
};

const MAX_UNWRAP_DEPTH = 8;

function unwrapRootHandlerError(error: unknown): unknown {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth += 1) {
    if (!current || typeof current !== "object" || seen.has(current)) break;
    seen.add(current);
    const rec = current as { name?: unknown; code?: unknown; cause?: unknown };
    const isHandlerFailed = (current instanceof PlatformRuntimeHandlerError || rec.name === "PlatformRuntimeHandlerError")
      && rec.code === "HANDLER_FAILED";
    const isSnapshotEnvelope = rec.name === "SnapshotUnresolvableError";
    if ((isHandlerFailed || isSnapshotEnvelope) && "cause" in rec && rec.cause !== undefined) {
      current = rec.cause;
      continue;
    }
    break;
  }
  return current;
}

function selectPrimaryPlatformHandlerFailure(
  failures: ReadonlyMap<string, RecordedPlatformHandlerFailure>,
): RecordedPlatformHandlerFailure | null {
  const candidates = [...failures.values()].filter((item) => !isOptionalAuxiliaryControlOperation(item.operation));
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => {
    const leftCritical = COMPLETION_CRITICAL_CONTROL_OPERATIONS.has(left.operation) ? 1 : 0;
    const rightCritical = COMPLETION_CRITICAL_CONTROL_OPERATIONS.has(right.operation) ? 1 : 0;
    if (leftCritical !== rightCritical) return rightCritical - leftCritical;
    if (left.count !== right.count) return right.count - left.count;
    return left.first_sequence - right.first_sequence;
  });
  return candidates[0] ?? null;
}

function toHandlerFailureSummary(
  recorded: RecordedPlatformHandlerFailure | null,
  options?: { lastCompletionRejectionSequence: number | null; rejectedReceiptObservedAtMs: number | null },
): PlatformHandlerFailureSummary | null {
  if (!recorded) return null;
  let occurredAfterCompletionRejection = false;
  if (options && COMPLETION_CRITICAL_CONTROL_OPERATIONS.has(recorded.operation)) {
    if (options.lastCompletionRejectionSequence !== null) {
      occurredAfterCompletionRejection = recorded.last_sequence > options.lastCompletionRejectionSequence;
    } else if (options.rejectedReceiptObservedAtMs !== null) {
      const lastObservedMs = Date.parse(recorded.last_observed_at);
      occurredAfterCompletionRejection = Number.isFinite(lastObservedMs) && lastObservedMs > options.rejectedReceiptObservedAtMs;
    }
  }
  return {
    operation: recorded.operation,
    code: "HANDLER_FAILED",
    repairCategory: "unknown_external_effect",
    count: recorded.count,
    ...(recorded.error_name ? { errorName: recorded.error_name } : {}),
    ...(occurredAfterCompletionRejection ? { occurredAfterCompletionRejection: true } : {}),
  };
}

type SanitizedRecoveryDiagnostic = {
  recovery_ref: string;
  recovery_revision: number;
  status: CompletionRecoveryDiagnosticSummary["status"];
  code: string;
  deadline: string;
  wake_limit: number;
  wakes_used: number;
  blocking: { unknown: number; pending: number };
  effects: Array<{ effect_kind: string; status: "unknown" | "effect_pending" }>;
  truncated: boolean;
  remaining: number;
};

function toRecoverySummary(value: unknown): CompletionRecoveryDiagnosticSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Partial<SanitizedRecoveryDiagnostic>;
  if (typeof raw.recovery_ref !== "string" || typeof raw.status !== "string" || typeof raw.code !== "string") return null;
  if (!raw.blocking || typeof raw.blocking.unknown !== "number" || typeof raw.blocking.pending !== "number") return null;
  const effects = Array.isArray(raw.effects)
    ? raw.effects
      .filter((item): item is { effect_kind: string; status: "unknown" | "effect_pending" } =>
        Boolean(item) && typeof item.effect_kind === "string"
        && (item.status === "unknown" || item.status === "effect_pending"))
      .map((item) => ({ effectKind: item.effect_kind, status: item.status }))
    : [];
  return {
    recoveryRef: raw.recovery_ref,
    status: raw.status,
    code: raw.code,
    blocking: { unknown: raw.blocking.unknown, pending: raw.blocking.pending },
    effects,
    ...(typeof raw.truncated === "boolean" ? { truncated: raw.truncated } : {}),
    ...(typeof raw.remaining === "number" ? { remaining: raw.remaining } : {}),
  };
}

function toHostRejectionSummary(recorded: RecordedHostRejection | null): CompletionHostRejectionSummary | null {
  if (!recorded) return null;
  return {
    operation: recorded.operation,
    code: recorded.code,
    ...(recorded.gateBlockers?.length ? { gateBlockers: recorded.gateBlockers } : {}),
    sequence: recorded.sequence,
    observedAt: recorded.observed_at,
  };
}

/** 只读核验当前 Job/Attempt 的受治理完成恢复投影（脱敏，绝不修改状态）。 */
async function readVerifiedCompletionRecoveryDiagnostic(
  database: typeof sql,
  input: { jobId: string; attemptId: string; snapshotDigest: string; expectedRecoveryRef?: string },
): Promise<SanitizedRecoveryDiagnostic | null> {
  try {
    const [row] = await database`SELECT payload_json,job_seq FROM events WHERE job_id=${input.jobId}
      AND attempt_id=${input.attemptId} AND type='control_receipt'
      AND payload_json->>'authority'='scheduler'
      AND payload_json->>'subtype'='completion_recovery'
      AND payload_json->>'kind'='state'
      ORDER BY job_seq DESC LIMIT 1`;
    if (!row?.payload_json) return null;
    const projection = projectCompletionRecovery(row.payload_json);
    if (!projection) return null;
    const expectedRef = completionRecoveryIdentity(input.jobId, input.attemptId);
    const raw = row.payload_json as Record<string, unknown>;
    if (projection.recovery_ref !== expectedRef
      || projection.target_job_id !== input.jobId
      || projection.target_attempt_id !== input.attemptId
      || (input.expectedRecoveryRef && projection.recovery_ref !== input.expectedRecoveryRef)
      || (row.job_seq !== undefined && row.job_seq !== null && projection.recovery_revision !== Number(row.job_seq))
      || (typeof raw.snapshot_sha256 === "string" && raw.snapshot_sha256 !== input.snapshotDigest)) {
      return null;
    }
    return {
      recovery_ref: projection.recovery_ref,
      recovery_revision: projection.recovery_revision,
      status: projection.status,
      code: projection.code,
      deadline: projection.deadline,
      wake_limit: projection.wake_limit,
      wakes_used: projection.wakes_used,
      blocking: projection.blocking,
      effects: projection.effects.map((effect) => ({ effect_kind: effect.effect_kind, status: effect.status })),
      truncated: projection.truncated,
      remaining: projection.remaining,
    };
  } catch {
    return null;
  }
}

/** Read-only observations, not completion/settlement authority or permission to replay. */
export async function readCompletionFailureDiagnostic(input: {
  jobId: string; attemptId: string; snapshot: unknown;
}, database: typeof sql = sql): Promise<Record<string, unknown>> {
  const references = { job: `/jobs/${input.jobId}`, evidence: `/jobs/${input.jobId}/evidence`,
    completion: `/control/v1/jobs/${input.jobId}/operations/mark_job_done` };
  const base = { job_id: input.jobId, attempt_id: input.attemptId, references,
    observed_at: new Date().toISOString(), next_action: "inspect_original_receipt_and_evidence" };
  try {
    const [owned] = await database`SELECT j.id FROM jobs j JOIN job_attempts a ON a.job_id=j.id
      WHERE j.id=${input.jobId} AND a.id=${input.attemptId}`;
    if (!owned) return { ...base, read_status: "scope_unavailable", completion_state: "unknown" };
    const [outputs] = await database`SELECT
      (SELECT count(*) FROM artifacts a JOIN events e ON e.job_id=a.job_id AND e.event_id=a.source_event_id
        WHERE a.job_id=${input.jobId} AND e.attempt_id=${input.attemptId}) AS artifacts,
      (SELECT count(*) FROM findings f JOIN artifacts a ON a.id=f.artifact_id AND a.project_id=f.project_id
        JOIN events e ON e.job_id=a.job_id AND e.event_id=a.source_event_id
        WHERE a.job_id=${input.jobId} AND e.attempt_id=${input.attemptId}) AS findings,
      (SELECT count(*) FROM events e WHERE e.job_id=${input.jobId} AND e.attempt_id=${input.attemptId} AND e.type='fact') AS facts,
      (SELECT count(*) FROM artifacts a WHERE a.job_id=${input.jobId} AND NOT EXISTS
        (SELECT 1 FROM events e WHERE e.job_id=a.job_id AND e.event_id=a.source_event_id AND e.attempt_id IS NOT NULL)) AS unattributed_job_artifacts`;
    const outputCounts = { scope: "event_attributed_current_attempt", artifacts: count(outputs?.artifacts),
      findings: count(outputs?.findings), facts: count(outputs?.facts), reports: null,
      report_attribution: "report tables have no Attempt identity", unattributed_job_artifacts: count(outputs?.unattributed_job_artifacts) };
    const [row] = await database`SELECT event_id,payload_json,created_at FROM events WHERE job_id=${input.jobId}
      AND attempt_id=${input.attemptId} AND type='control_receipt' AND payload_json->>'operation'='mark_job_done'
      ORDER BY job_seq DESC LIMIT 1`;
    if (!row) return { ...base, read_status: "ok", output_counts: outputCounts, completion_state: "no_durable_receipt_observed" };
    const snapshotDigest = completionInputDigest(input.snapshot);
    const parsed = receiptShape.safeParse(row.payload_json);
    if (!parsed.success || parsed.data.attempt_id !== input.attemptId
      || parsed.data.snapshot_digest !== snapshotDigest
      || row.event_id !== completionReceiptId(input.jobId, parsed.data.idempotency_key)) {
      return { ...base, read_status: "receipt_unverified", output_counts: outputCounts, completion_state: "unknown" };
    }
    const receipt = parsed.data;
    const rejectionCode = code(receipt.result.body.error_code);
    const createdAtRaw = row.created_at;
    const createdAtMs = createdAtRaw instanceof Date
      ? createdAtRaw.getTime()
      : typeof createdAtRaw === "string"
        ? Date.parse(createdAtRaw)
        : NaN;
    const receiptMetadata = { key: receipt.idempotency_key, revision: receipt.proposal_revision,
      status: receipt.status, status_code: receipt.result.statusCode, rejection_code: rejectionCode,
      ...(Number.isFinite(createdAtMs) ? { observed_at: new Date(createdAtMs).toISOString() } : {}) };
    const receiptReference = `${references.completion}?receipt_key=${receipt.idempotency_key}`;
    if (receipt.status === "rejected" && receipt.result.statusCode >= 400 && receipt.result.statusCode < 500
      && receipt.result.body.accepted !== true) {
      const shouldReadRecovery = isPlatformCompletionBlockerCode(rejectionCode) || Boolean(receipt.recovery_ref);
      const completionRecovery = shouldReadRecovery
        ? await readVerifiedCompletionRecoveryDiagnostic(database, {
          jobId: input.jobId, attemptId: input.attemptId, snapshotDigest, expectedRecoveryRef: receipt.recovery_ref,
        })
        : null;
      const platformBlocked = isPlatformCompletionBlockerCode(rejectionCode) || Boolean(completionRecovery);
      return {
        ...base,
        ...(platformBlocked ? { next_action: "wait_for_governed_completion_recovery" } : {}),
        read_status: "ok",
        output_counts: outputCounts,
        completion_state: "rejected",
        receipt: receiptMetadata,
        ...(completionRecovery ? { completion_recovery: completionRecovery } : {}),
        references: { ...references, completion: receiptReference },
      };
    }
    if (receipt.status !== "persisted_deferred" || receipt.result.statusCode !== 200 || receipt.result.body.accepted !== true) {
      return { ...base, read_status: "receipt_unverified", output_counts: outputCounts, completion_state: "unknown" };
    }
    const [done] = await database`SELECT event_id FROM events WHERE job_id=${input.jobId} AND attempt_id=${input.attemptId}
      AND type='done' AND event_id=${completionDoneEventId(input.jobId, receipt.idempotency_key)} LIMIT 1`;
    return { ...base, read_status: "ok", output_counts: outputCounts,
      completion_state: done ? "done_event_persisted" : "accepted_awaiting_settlement", receipt: receiptMetadata,
      references: { ...references, completion: receiptReference } };
  } catch {
    // Missing diagnostic reads do not prove an absent proposal, zero usage or zero output.
    return { ...base, read_status: "unavailable", completion_state: "unknown", output_counts: null };
  }
}

export function createCompletionFailureDiagnostics(input: {
  jobId: string; attemptId: string; snapshot: unknown; writer: Pick<JobEvidenceWriter, "appendNormalized">;
  database?: typeof sql;
}) {
  let lastTool: Record<string, unknown> | null = null;
  let rejectionSequence = 0;
  let lastHostRejection: RecordedHostRejection | null = null;
  let lastAnalysisGateRejection: RecordedHostRejection | null = null;
  let lastOptionalToolRejection: RecordedHostRejection | null = null;
  let lastCompletionRejectionSequence: number | null = null;
  let rejectedReceiptObservedAtMs: number | null = null;
  const platformHandlerFailures = new Map<string, RecordedPlatformHandlerFailure>();
  let completionState: CompletionDiagnosticState | undefined;
  let acceptedReceiptEventId: string | null = null;
  let rejectedReceiptEventId: string | null = null;
  let rejectionCode: string | null = null;
  let completionRecoverySummary: CompletionRecoveryDiagnosticSummary | null = null;
  let captureState: "not_attempted" | "persisted" | "unavailable" = "not_attempted";

  const messageInput = (): CompletionUnobservedInput => {
    const primary = selectPrimaryPlatformHandlerFailure(platformHandlerFailures);
    const sequenceCtx = { lastCompletionRejectionSequence, rejectedReceiptObservedAtMs };
    return {
      jobId: input.jobId,
      attemptId: input.attemptId,
      diagnostic: captureState,
      completionState,
      acceptedReceiptEventId,
      rejectedReceiptEventId,
      rejectionCode,
      lastHostRejection: toHostRejectionSummary(lastHostRejection),
      analysisGateRejection: toHostRejectionSummary(lastAnalysisGateRejection),
      completionRecovery: completionRecoverySummary,
      platformHandlerFailure: toHandlerFailureSummary(primary, sequenceCtx),
      platformHandlerFailures: [...platformHandlerFailures.values()]
        .map((item) => toHandlerFailureSummary(item, sequenceCtx))
        .filter((item): item is PlatformHandlerFailureSummary => item !== null),
    };
  };

  return {
    observePersisted(event: Record<string, unknown>, evidenceSeq: number) {
      if (event.type !== "tool.call.started" && event.type !== "tool.call.completed") return;
      const completed = event.type === "tool.call.completed";
      let resultCategory = "not_observed";
      if (completed) resultCategory = event.isError === true ? "error" : "returned";
      const name = typeof event.toolName === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(event.toolName) ? event.toolName : null;
      lastTool = { name, phase: completed ? "completed" : "started", result_category: resultCategory,
        persisted_observed_at: new Date().toISOString(), evidence_seq: evidenceSeq };
    },
    wrapControlHandler(handler: (context: PlatformRuntimeHandlerContext) => Promise<Record<string, unknown>>) {
      return async (context: PlatformRuntimeHandlerContext) => {
        try { return await handler(context); } catch (error) {
          rejectionSequence += 1;
          const observedAt = new Date().toISOString();
          const operation = code(context.operationId);
          const gateBlockers = error instanceof PlatformRuntimeHandlerError
            ? extractAnalysisGateBlockers(error.rejection?.details)
            : [];
          const isUnavailable = error instanceof PlatformRuntimeHandlerError
            && (error.code === "HANDLER_NOT_REGISTERED" || error.code === "OPERATION_HANDLER_NOT_REGISTERED");
          const isOperationRejected = error instanceof PlatformRuntimeHandlerError
            && error.code === "OPERATION_REJECTED";
          const conflict = findDatabaseConflictExhaustedError(error);
          const isHandlerFailed = !conflict && !isOperationRejected && !isUnavailable;
          const resolvedCode = conflict?.code ?? (isOperationRejected
            ? code(error.rejection?.errorCode ?? error.code)
            : isUnavailable
              ? "HANDLER_UNAVAILABLE"
              : "HANDLER_FAILED");
          const nextRejection: RecordedHostRejection = {
            operation,
            code: resolvedCode,
            ...(gateBlockers.length ? { gateBlockers } : {}),
            sequence: rejectionSequence,
            observed_at: observedAt,
          };
          // #1751 / #1749：可选收尾/辅助工具拒绝独立隔离，不覆盖核心工具拒绝，也不混入完成失败主因。
          // #1938：HANDLER_FAILED（含原生未分类异常）按操作累计，且关键完成操作的平台 500 不得被后续非关键操作覆盖。
          if (isOptionalAuxiliaryControlOperation(operation)) {
            lastOptionalToolRejection = nextRejection;
          } else {
            if (operation === "mark_job_done" && isOperationRejected) {
              lastCompletionRejectionSequence = rejectionSequence;
            }
            if (isHandlerFailed && operation) {
              const errName = code(summarizeErrorForLog(unwrapRootHandlerError(error)).error_name) ?? "Error";
              const prev = platformHandlerFailures.get(operation);
              if (prev) {
                prev.count += 1;
                prev.last_sequence = rejectionSequence;
                prev.last_observed_at = observedAt;
                prev.error_name = errName;
              } else {
                platformHandlerFailures.set(operation, {
                  operation,
                  code: "HANDLER_FAILED",
                  repair_category: "unknown_external_effect",
                  count: 1,
                  first_sequence: rejectionSequence,
                  last_sequence: rejectionSequence,
                  first_observed_at: observedAt,
                  last_observed_at: observedAt,
                  error_name: errName,
                });
              }
            }
            const preserveCriticalHandlerFailure = Boolean(
              lastHostRejection
              && lastHostRejection.code === "HANDLER_FAILED"
              && lastHostRejection.operation
              && COMPLETION_CRITICAL_CONTROL_OPERATIONS.has(lastHostRejection.operation)
              && !(operation && COMPLETION_CRITICAL_CONTROL_OPERATIONS.has(operation)),
            );
            if (!preserveCriticalHandlerFailure) {
              lastHostRejection = nextRejection;
            }
            if (gateBlockers.length > 0) lastAnalysisGateRejection = nextRejection;
          }
          throw error;
        }
      };
    },
    async capture(reason: { phase: "runner_exception" | "runtime_failure" | "completion_missing";
      host_done_observed: boolean; error_kind?: RealAgentResult["errorKind"]; runner_error_source?: RealAgentResult["runnerErrorSource"] }) {
      const diagnostic = await readCompletionFailureDiagnostic(input, input.database);
      // #1457 / #1498 / #1749：只复用已核验诊断事实，不额外查未核验回执；区分平台阻塞、未观察到回执、已拒绝、已接受未结算与未知兜底。
      completionState = isCompletionDiagnosticState(diagnostic.completion_state) ? diagnostic.completion_state : "unknown";
      const receipt = diagnostic.receipt && typeof diagnostic.receipt === "object"
        ? diagnostic.receipt as { key?: unknown; rejection_code?: unknown; observed_at?: unknown }
        : null;
      const verifiedReceiptEventId = typeof receipt?.key === "string"
        ? completionReceiptId(input.jobId, receipt.key)
        : null;
      acceptedReceiptEventId = (completionState === "accepted_awaiting_settlement" || completionState === "done_event_persisted")
        ? verifiedReceiptEventId
        : null;
      rejectedReceiptEventId = completionState === "rejected" ? verifiedReceiptEventId : null;
      rejectionCode = completionState === "rejected" ? code(receipt?.rejection_code) : null;
      const parsedReceiptObservedMs = completionState === "rejected" && typeof receipt?.observed_at === "string"
        ? Date.parse(receipt.observed_at)
        : NaN;
      rejectedReceiptObservedAtMs = Number.isFinite(parsedReceiptObservedMs) ? parsedReceiptObservedMs : null;
      completionRecoverySummary = completionState === "rejected" ? toRecoverySummary(diagnostic.completion_recovery) : null;
      const primaryHandlerFailure = selectPrimaryPlatformHandlerFailure(platformHandlerFailures);
      const allHandlerFailures = [...platformHandlerFailures.values()];
      const handlerBlocked = isPlatformHandlerBlocked(messageInput());
      try {
        await input.writer.appendNormalized({
          type: "run.completion_diagnostic",
          v: 1,
          ...diagnostic,
          ...(handlerBlocked ? {
            failure_classification: "platform_handler_failed",
            next_action: "inspect_platform_handler_failure_and_reconcile",
          } : {}),
          reason,
          last_persisted_tool: lastTool,
          last_host_rejection: lastHostRejection,
          ...(lastAnalysisGateRejection ? { analysis_gate_rejection: lastAnalysisGateRejection } : {}),
          ...(lastOptionalToolRejection ? { optional_tool_rejection: lastOptionalToolRejection } : {}),
          ...(primaryHandlerFailure ? { platform_handler_failure: primaryHandlerFailure } : {}),
          ...(allHandlerFailures.length > 0 ? { platform_handler_failures: allHandlerFailures } : {}),
        });
        captureState = "persisted";
      } catch { captureState = "unavailable"; }
    },
    platformCompletionBlocker() {
      const current = messageInput();
      if (!completionRecoverySummary || !isPlatformCompletionBlocked(current)) return null;
      return {
        recoveryRef: completionRecoverySummary.recoveryRef,
        status: completionRecoverySummary.status,
        code: completionRecoverySummary.code,
        message: platformCompletionBlockedMessage(current),
      };
    },
    async tryHandoffPlatformBlocker(targetAttemptId: string | null | undefined): Promise<boolean> {
      const current = messageInput();
      if (!targetAttemptId || !completionRecoverySummary || completionRecoverySummary.status !== "needed" || !isPlatformCompletionBlocked(current)) {
        return false;
      }
      const handed = await handoffJobToCompletionRecoveryWait(input.database ?? sql, {
        jobId: input.jobId,
        attemptId: targetAttemptId,
        errorMessage: platformCompletionBlockedMessage(current),
      });
      return handed.handedOff;
    },
    missingCompletionError() {
      const current = messageInput();
      if (isPlatformCompletionBlocked(current)) {
        const error = new Error(platformCompletionBlockedMessage(current));
        Object.assign(error, { code: "PLATFORM_COMPLETION_BLOCKED" });
        return error;
      }
      if (isPlatformHandlerBlocked(current)) {
        const error = new Error(platformHandlerBlockedMessage(current));
        Object.assign(error, { code: "PLATFORM_HANDLER_FAILED" });
        return error;
      }
      const error = new Error(completionUnobservedMessage(current));
      Object.assign(error, { code: "AGENT_COMPLETION_UNOBSERVED" });
      return error;
    },
  };
}
