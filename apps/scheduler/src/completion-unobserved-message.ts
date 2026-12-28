/**
 * #1457 / #1498 / #1749 / #1751：完成失败与平台阻塞诊断的用户可见措辞必须严格复用已核验的完成诊断状态，
 * 明确区分「平台未决效果阻塞（受治理恢复）」「未观察到持久回执」「业务/完成门提交已被拒绝」
 * 「已接受但未结算（done 未落地）」与「状态不可核验（unknown）」。
 * 完成回执主因、独立历史分析收口门阻塞与最近一次核心工具 handler 拒绝严格分列；
 * 可选收尾工具（如知识建议）拒绝不混入完成失败诊断文案。纯函数、无依赖，便于本地单测。
 */
export type CompletionDiagnosticState =
  | "no_durable_receipt_observed"
  | "rejected"
  | "accepted_awaiting_settlement"
  | "done_event_persisted"
  | "unknown";

export type CompletionRecoveryDiagnosticStatus =
  | "needed"
  | "awaiting_completion"
  | "completion_accepted"
  | "stop_requested"
  | "closed";

/** 与完成门无因果关系的可选辅助/收尾控制操作：仅保存于独立辅助诊断项，不进入完成主因。 */
export const OPTIONAL_AUXILIARY_CONTROL_OPERATIONS: ReadonlySet<string> = new Set([
  "submit_task_knowledge_suggestion",
  "record_knowledge_feedback",
  "suggest_project_skills",
  "record_skill_choice",
  "request_project_knowledge",
  "submit_runtime_tool_request",
]);

/** 属于平台未决外部效果或平台修正账本阻塞的完成拒绝码。 */
export const PLATFORM_COMPLETION_BLOCKER_CODES: ReadonlySet<string> = new Set([
  "COMPLETION_EFFECT_UNKNOWN",
  "REPAIR_USAGE_UNKNOWN",
  "REPAIR_USAGE_PENDING",
]);

/** 与任务完成/收敛直接相关的关键控制操作；其平台 500 故障优先作为诊断主因，不被后续辅助失败覆盖（#1938）。 */
export const COMPLETION_CRITICAL_CONTROL_OPERATIONS: ReadonlySet<string> = new Set([
  "submit_hub_decision",
  "mark_job_done",
  "request_human",
]);

export function isOptionalAuxiliaryControlOperation(operation: string | null | undefined): boolean {
  return typeof operation === "string" && OPTIONAL_AUXILIARY_CONTROL_OPERATIONS.has(operation);
}

export function isPlatformCompletionBlockerCode(code: string | null | undefined): boolean {
  return typeof code === "string" && PLATFORM_COMPLETION_BLOCKER_CODES.has(code);
}

export interface CompletionHostRejectionSummary {
  operation: string | null;
  code: string | null;
  gateBlockers?: readonly string[];
  sequence?: number;
  observedAt?: string;
}

export interface CompletionRecoveryDiagnosticEffect {
  effectKind: string;
  status: "unknown" | "effect_pending";
}

export interface CompletionRecoveryDiagnosticSummary {
  recoveryRef: string;
  status: CompletionRecoveryDiagnosticStatus;
  code: string;
  blocking: { unknown: number; pending: number };
  effects: readonly CompletionRecoveryDiagnosticEffect[];
  truncated?: boolean;
  remaining?: number;
}

export interface PlatformHandlerFailureSummary {
  operation: string;
  code: "HANDLER_FAILED";
  repairCategory: "unknown_external_effect";
  count: number;
  errorName?: string | null;
  /** 标记关键控制操作 HANDLER_FAILED 发生在先前的 mark_job_done 拒绝回执之后（#1946）。 */
  occurredAfterCompletionRejection?: boolean;
}

export interface CompletionUnobservedInput {
  jobId: string;
  attemptId: string;
  diagnostic: string;
  /** 来自 readCompletionFailureDiagnostic 的已核验状态；缺省时按传入的已核验回执推断。 */
  completionState?: CompletionDiagnosticState;
  /** 已核验的接受回执（persisted_deferred）；无已核验接受回执时为 null。 */
  acceptedReceiptEventId: string | null;
  /** 已核验的拒绝回执（rejected）；无已核验拒绝回执时为 null。 */
  rejectedReceiptEventId?: string | null;
  /** 已核验拒绝回执中的受控错误码（已脱敏）。 */
  rejectionCode?: string | null;
  /** 最近一次核心工具 handler 拒绝摘要（按真实次序记录，已脱敏，不含可选辅助工具与业务自由文本）。 */
  lastHostRejection?: CompletionHostRejectionSummary | null;
  /** 会话中独立保留的最近一次 analysis_complete_gate 收口门拒绝摘要（#1624 / #1751）。 */
  analysisGateRejection?: CompletionHostRejectionSummary | null;
  /** 已核验的平台受治理完成恢复脱敏投影（#1749）。 */
  completionRecovery?: CompletionRecoveryDiagnosticSummary | null;
  /** 主因平台 HANDLER_FAILED 摘要（#1938，优先锁定完成关键控制操作，不被后续非关键失败覆盖）。 */
  platformHandlerFailure?: PlatformHandlerFailureSummary | null;
  /** 会话内各操作累计的平台 HANDLER_FAILED 脱敏摘要（#1938）。 */
  platformHandlerFailures?: readonly PlatformHandlerFailureSummary[];
}

const SAFE_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_GATE_BLOCKER_RE = /^[a-z0-9_]{1,48}$/;
const SAFE_EFFECT_KIND_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const SAFE_REF_RE = /^[A-Za-z0-9-]{8,64}$/;

function safeToken(value: string | null | undefined): string | null {
  return typeof value === "string" && SAFE_TOKEN_RE.test(value) ? value : null;
}

function safeRef(value: string | null | undefined): string | null {
  return typeof value === "string" && SAFE_REF_RE.test(value) ? value : null;
}

function safeGateBlockers(blockers: readonly string[] | undefined): string[] {
  return (blockers ?? []).filter((item) => SAFE_GATE_BLOCKER_RE.test(item));
}

function sanitizeCoreRejection(
  rejection: CompletionHostRejectionSummary | null | undefined,
): { operation: string; code: string; gateBlockers: string[]; sequence?: number } | null {
  if (!rejection) return null;
  const operation = safeToken(rejection.operation);
  const code = safeToken(rejection.code);
  if (!operation || !code || isOptionalAuxiliaryControlOperation(operation)) return null;
  return {
    operation,
    code,
    gateBlockers: safeGateBlockers(rejection.gateBlockers),
    ...(typeof rejection.sequence === "number" && Number.isSafeInteger(rejection.sequence) && rejection.sequence > 0
      ? { sequence: rejection.sequence }
      : {}),
  };
}

function isSameRejection(
  left: { operation: string; code: string; gateBlockers: string[]; sequence?: number },
  right: { operation: string; code: string; gateBlockers: string[]; sequence?: number },
): boolean {
  if (left.sequence !== undefined && right.sequence !== undefined) return left.sequence === right.sequence;
  return left.operation === right.operation
    && left.code === right.code
    && left.gateBlockers.join(",") === right.gateBlockers.join(",");
}

function sanitizeHandlerFailure(
  failure: PlatformHandlerFailureSummary | null | undefined,
): PlatformHandlerFailureSummary | null {
  if (!failure) return null;
  const operation = safeToken(failure.operation);
  if (!operation || isOptionalAuxiliaryControlOperation(operation)) return null;
  const count = Number.isSafeInteger(failure.count) && failure.count > 0 ? failure.count : 1;
  const errorName = safeToken(failure.errorName ?? null);
  return {
    operation,
    code: "HANDLER_FAILED",
    repairCategory: "unknown_external_effect",
    count,
    ...(errorName ? { errorName } : {}),
    ...(failure.occurredAfterCompletionRejection === true ? { occurredAfterCompletionRejection: true } : {}),
  };
}

export function isPlatformCompletionBlocked(input: CompletionUnobservedInput): boolean {
  const rejected = input.completionState === "rejected"
    || (!input.completionState && Boolean(input.rejectedReceiptEventId));
  if (!rejected) return false;
  return isPlatformCompletionBlockerCode(input.rejectionCode) || Boolean(input.completionRecovery);
}

/** #1938 / #1946：存在平台 HANDLER_FAILED 时优先归类为平台故障；若已有完成拒绝回执，仅当关键操作 HANDLER_FAILED 发生在拒绝之后才归类为平台故障。 */
export function isPlatformHandlerBlocked(input: CompletionUnobservedInput): boolean {
  if (isPlatformCompletionBlocked(input)) return false;
  if (
    input.completionState === "accepted_awaiting_settlement"
    || input.completionState === "done_event_persisted"
    || Boolean(input.acceptedReceiptEventId)
  ) {
    return false;
  }
  const primary = sanitizeHandlerFailure(input.platformHandlerFailure);
  if (!primary) return false;
  if (input.completionState === "rejected" || Boolean(input.rejectedReceiptEventId)) {
    return COMPLETION_CRITICAL_CONTROL_OPERATIONS.has(primary.operation)
      && primary.occurredAfterCompletionRejection === true;
  }
  return true;
}

/** #1938 / #1946：Control API handler 未分类 500 故障阻塞完成时的脱敏诊断文案（非 Agent 完成缺失）。 */
export function platformHandlerBlockedMessage(input: CompletionUnobservedInput): string {
  const primary = sanitizeHandlerFailure(input.platformHandlerFailure)!;
  const head = `job=${input.jobId} attempt=${input.attemptId} diagnostic=${input.diagnostic}`;
  const stateSuffix = input.completionState ? ` completion_state=${input.completionState}` : "";
  const errorNameSuffix = primary.errorName ? ` error_name=${primary.errorName}` : "";
  const primarySuffix = ` platform_handler_failure=${primary.operation}:HANDLER_FAILED category=unknown_external_effect count=${primary.count}${errorNameSuffix}`;
  const related = (input.platformHandlerFailures ?? [])
    .map((item) => sanitizeHandlerFailure(item))
    .filter((item): item is PlatformHandlerFailureSummary => item !== null && item.operation !== primary.operation)
    .map((item) => `${item.operation}:HANDLER_FAILED(${item.count})`);
  const relatedSuffix = related.length > 0 ? ` related_handler_failures=${related.join(",")}` : "";
  const priorReceiptSuffix = input.rejectedReceiptEventId ? ` prior_completion_receipt=${input.rejectedReceiptEventId}` : "";
  const priorRejectionCode = safeToken(input.rejectionCode);
  const priorRejectionSuffix = priorRejectionCode ? ` prior_completion_rejection=${priorRejectionCode}` : "";
  return `PLATFORM_HANDLER_FAILED: 平台 Control API handler 发生未分类故障（非 Agent 完成缺失），Agent 已按 unknown_external_effect 契约停止重试。 ${head}${stateSuffix}${primarySuffix}${relatedSuffix}${priorReceiptSuffix}${priorRejectionSuffix}。`
    + "平台已保留 Agent 只读分析结果与证据；请先排查服务端 [platform-api] HANDLER_FAILED 结构化日志与原回执对账，严禁自动更换 Idempotency-Key 重放未知效果。";
}

/** #1749：平台账本/未决外部效果阻塞完成时的脱敏诊断表述（非 Agent 完成缺失）。 */
export function platformCompletionBlockedMessage(input: CompletionUnobservedInput): string {
  const head = `job=${input.jobId} attempt=${input.attemptId} diagnostic=${input.diagnostic}`;
  const receiptSuffix = input.rejectedReceiptEventId ? ` receipt_event=${input.rejectedReceiptEventId}` : "";
  const rejectionCode = safeToken(input.rejectionCode);
  const rejectionSuffix = rejectionCode ? ` rejection_code=${rejectionCode}` : "";
  const recovery = input.completionRecovery;
  const recoveryRef = safeRef(recovery?.recoveryRef);
  const recoveryRefSuffix = recoveryRef ? ` recovery_ref=${recoveryRef}` : "";
  const recoveryStatusSuffix = recovery ? ` recovery_status=${recovery.status}` : "";
  const blockingSuffix = recovery
    ? ` blocking=unknown:${Math.max(0, Math.trunc(recovery.blocking.unknown))},pending:${Math.max(0, Math.trunc(recovery.blocking.pending))}`
    : "";
  const effectsList = (recovery?.effects ?? [])
    .slice(0, 8)
    .filter((item) => SAFE_EFFECT_KIND_RE.test(item.effectKind) && (item.status === "unknown" || item.status === "effect_pending"))
    .map((item) => `${item.effectKind}:${item.status}`);
  const effectsSuffix = effectsList.length > 0
    ? ` effects=${effectsList.join(",")}${recovery?.truncated && (recovery.remaining ?? 0) > 0 ? `(+${recovery.remaining})` : ""}`
    : "";
  return `PLATFORM_COMPLETION_BLOCKED: Scheduler 因平台未决外部效果拒绝完成提交，已交由平台受治理恢复链路处理（非 Agent 完成缺失）。 ${head}`
    + ` completion_state=rejected${receiptSuffix}${rejectionSuffix}${recoveryRefSuffix}${recoveryStatusSuffix}${blockingSuffix}${effectsSuffix}。`
    + "平台已保留原拒绝回执与 Agent 有效业务结果；等待受治理恢复 Hub 按既有权限、租约与预算完成对账或有界停止。"
    + "若原活跃会话已退出，对账完成后须经既有显式恢复准入（新执行代际）重新过完成门；"
    + "不得更换 key 重放未知效果、不自动转为 succeeded，也不得要求 Agent 通过重复提交或修改业务提案修复平台状态。";
}

export function completionUnobservedMessage(input: CompletionUnobservedInput): string {
  if (isPlatformCompletionBlocked(input)) {
    return platformCompletionBlockedMessage(input);
  }
  if (isPlatformHandlerBlocked(input)) {
    return platformHandlerBlockedMessage(input);
  }
  const head = `job=${input.jobId} attempt=${input.attemptId} diagnostic=${input.diagnostic}`;
  const state = input.completionState;
  if (state === "done_event_persisted" && input.acceptedReceiptEventId) {
    return `AGENT_COMPLETION_UNOBSERVED: Scheduler 已接受完成回执并记录 done 事件，但执行器未观察到完成信号。 ${head}`
      + ` completion_state=done_event_persisted receipt_event=${input.acceptedReceiptEventId}。`
      + "读取该回执并核对 Job 持久终态；不得更换 key 重放或重置额度。";
  }
  if (state === "accepted_awaiting_settlement" || (!state && input.acceptedReceiptEventId)) {
    const receiptSuffix = input.acceptedReceiptEventId ? ` receipt_event=${input.acceptedReceiptEventId}` : "";
    return `AGENT_COMPLETION_UNOBSERVED: Scheduler 已接受完成回执，但未观察到 done 事件落地。 ${head}`
      + ` completion_state=accepted_awaiting_settlement${receiptSuffix}。`
      + "读取该回执，核对 commit 阶段是否被调用、done 事件是否写入以及 Job 持久终态；不得更换 key 重放或重置额度。";
  }

  const coreLastRejection = sanitizeCoreRejection(input.lastHostRejection);
  const explicitGate = sanitizeCoreRejection(input.analysisGateRejection);
  const analysisGate = explicitGate && explicitGate.gateBlockers.length > 0
    ? explicitGate
    : coreLastRejection && coreLastRejection.gateBlockers.length > 0
      ? coreLastRejection
      : null;
  const distinctLastToolRejection = coreLastRejection && (!analysisGate || !isSameRejection(coreLastRejection, analysisGate))
    ? coreLastRejection
    : null;

  const analysisGateSuffix = analysisGate
    ? ` analysis_gate_rejection=${analysisGate.operation}:${analysisGate.code} gate_blockers=${analysisGate.gateBlockers.join(",")}`
    : "";
  const lastToolSuffix = distinctLastToolRejection
    ? ` last_tool_handler_rejection=${distinctLastToolRejection.operation}:${distinctLastToolRejection.code}`
    : "";
  const analysisGateHint = analysisGate
    ? `会话曾触发分析收口门阻塞（${analysisGate.operation}:${analysisGate.code}，收口门阻塞：${analysisGate.gateBlockers.join(", ")}）。`
    : "";
  const lastToolHint = distinctLastToolRejection
    ? `最近一次工具 handler 拒绝（非完成回执主因）来自 ${distinctLastToolRejection.operation}（${distinctLastToolRejection.code}）。`
    : "";

  if (state === "rejected" || (!state && input.rejectedReceiptEventId)) {
    const receiptSuffix = input.rejectedReceiptEventId ? ` receipt_event=${input.rejectedReceiptEventId}` : "";
    const rejectionCode = safeToken(input.rejectionCode);
    const rejectionSuffix = rejectionCode ? ` rejection_code=${rejectionCode}` : "";
    return `AGENT_COMPLETION_UNOBSERVED: Scheduler 已收到完成提交但已拒绝。 ${head}`
      + ` completion_state=rejected${receiptSuffix}${rejectionSuffix}${analysisGateSuffix}${lastToolSuffix}。`
      + `${analysisGateHint}${lastToolHint}检查原完成回执中的拒绝原因和 Job 证据，确认是否满足完成门条件；不得更换 key 重放或重置额度。`;
  }
  if (state === "unknown") {
    return `AGENT_COMPLETION_UNOBSERVED: Scheduler 未能核验完成回执状态（无法证明未提交，也不能推定已接受或成功）。 ${head}`
      + " completion_state=unknown。"
      + "检查原完成回执和 Job 证据，先核实持久化状态；不得更换 key 重放或重置额度。";
  }
  const stateSuffix = state === "no_durable_receipt_observed"
    ? " completion_state=no_durable_receipt_observed（仅表示未观察到持久完成回执，不等于证明从未尝试提交）"
    : "";
  return `AGENT_COMPLETION_UNOBSERVED: Scheduler 未观察到已接受的完成提交。 ${head}${stateSuffix}${analysisGateSuffix}${lastToolSuffix}。`
    + `${analysisGateHint}${lastToolHint}检查原完成回执和 Job 证据，确认完成请求是否提交及拒绝原因。不得更换 key 重放或重置额度。`;
}
