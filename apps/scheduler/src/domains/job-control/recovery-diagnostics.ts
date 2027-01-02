/**
 * Operator 友好的只读诊断面（#1036 A item1 / D item3，#1752 拒绝归因修复）。
 *
 * — `readWaitingClassification`：跨 Job 历史等待分类盘点（未知效果 / 已确认平台死路 /
 *   模型修正耗尽 / 原因未确认的修正耗尽 / 授权等待 / 业务决定 / 无信号）。
 * — `readRecoveryDiagnostics`：单 Job 的未结清效果 + 修正预算 + 既有平台动作引用。
 *
 * 两条都是纯 SELECT 投影：不改状态机、不登记 receipt、不扩大动作。分类只使用
 * 内核事实（jobs/events/job_attempt_effects/canvases 的持久字段），不读取
 * runtime 进程内存 registry（batch 面在无 host 注册处仍可运行）。所有业务文本
 * （summary/message/effect error 原文）不出现在响应里：本文件是诊断面，不是
 * 证据检索面，人工看原文走 `/jobs/:id/evidence*`。
 */
import { sql } from "../../db.js";
import { COMPLETION_REPAIR_LIMIT, completionReceiptId } from "../event-ingestion/completion-receipt.js";
import { readRepairTokenBudget, readRepairTokenBudgets, type RepairTokenBudget } from "../event-ingestion/repair-token-budget.js";
import { gatewayUsageAwaitingVerification } from "../job-attempt/gateway-usage-evidence.js";
import { readLiveProvisioningAttemptId } from "./provisioning-projection.js";
import {
  projectionBlockingEffectConditionSql,
  projectionVisibleUnsettledEffectConditionSql,
} from "../job-attempt/effect-status-predicates.js";
import { completionRecoveryIdentity } from "../job-attempt/recovery.js";
import { asSqlExecutor } from "../../db-types.js";
import { createSqlJobLifecycleApplication } from "../job-lifecycle/application.js";

type Database = typeof sql;

export const WAITING_CLASSIFICATION_STATUSES = ["waiting_human", "failed", "timeout", "orphan"] as const;
export const WAITING_CLASSIFICATION_MAX_LIMIT = 100;

/**
 * 跨 Job 等待分类枚举：
 * - `unknown_effects`：存在阻塞收口的未决/未知外部效果（最高优先级，不改变）
 * - `confirmed_platform_dead_end`：已确认的平台死路（objective 停止、平台恢复失败停止，
 *   或 8 次核验通过且全部为平台账本/生命周期阻塞码的完成拒绝）
 * - `model_repair_exhausted`：8 次核验通过且全部为模型可修正拒绝码导致的修正耗尽
 * - `unconfirmed_repair_exhausted`：8 次核验通过，但历史回执缺错误码、含未识别码或
 *   平台/模型原因混合（次数已耗尽、归因未确认）
 * - `authorized_operator` / `human_decision`：人工授权或业务决定等待
 * - `no_signal`：无内核信号，不臆测
 */
export const WAITING_CATEGORIES = [
  "unknown_effects",
  "confirmed_platform_dead_end",
  "model_repair_exhausted",
  "unconfirmed_repair_exhausted",
  "human_decision",
  "authorized_operator",
  "no_signal",
] as const;
export type WaitingCategory = (typeof WAITING_CATEGORIES)[number];

export const REJECTED_COMPLETION_CAUSES = [
  "platform_blocker",
  "model_correctable",
  "mixed",
  "unconfirmed",
] as const;
export type RejectedCompletionCause = (typeof REJECTED_COMPLETION_CAUSES)[number];

/** 受控白名单：平台账本、恢复或生命周期导致的完成拒绝码（仅此类可归入平台死路）。 */
export const PLATFORM_BLOCKER_COMPLETION_ERROR_CODES: ReadonlySet<string> = new Set([
  "COMPLETION_EFFECT_UNKNOWN",
  "REPAIR_USAGE_UNKNOWN",
  "REPAIR_USAGE_PENDING",
  "COMPLETION_ATTEMPT_CHANGED",
  "COMPLETION_RECOVERY_STOPPED",
  "COMPLETION_SNAPSHOT_CHANGED",
  "COMPLETION_SCOPE_INVALID",
  "COMPLETION_PREPARE_UNSUPPORTED",
  "COMPLETION_ATTEMPT_INACTIVE",
  "REPAIR_DEADLINE_EXHAUSTED",
  "REPAIR_TOKEN_LIMIT_UNCONFIGURED",
  "tool_not_allowed",
  "job_not_running",
  "platform_recovery_stop",
  "platform_recovery_deadline",
  "platform_recovery_exhausted",
]);

/** 受控白名单：模型可修正的完成提案拒绝码（耗尽时归 model_repair_exhausted，不得标平台死路）。 */
export const MODEL_CORRECTABLE_COMPLETION_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_done",
  "INVALID_REPORT_CITATIONS",
  "HUMAN_REPLY_ACK_REQUIRED",
  "COMPLETION_REVISION_CONFLICT",
  "invalid_payload",
  "unknown_field",
  "duplicate_tool_call",
]);

/** 内核 `completion_recovery` 持久停止/失败受控码（区别于正常关闭 `RECOVERY_ORIGINAL_EXECUTION_CLOSED`）。 */
export const PLATFORM_RECOVERY_FAILURE_CODES: ReadonlySet<string> = new Set([
  "platform_recovery_stop",
  "platform_recovery_deadline",
  "platform_recovery_exhausted",
]);

export interface RejectedCompletionVerification {
  /** 回执身份核对结论（事件 ID 派生、event_dedup/Attempt 归属、4xx/5xx accepted:false）；不等于归因已确认。 */
  verified: boolean;
  /** 仅在 verified === true 时给出的受控归因；verified === false 时恒为 null。 */
  cause: RejectedCompletionCause | null;
  /** 仅含白名单内的受控错误码（去重排序），绝不回显未受控字符串或业务文本。 */
  error_codes: string[];
}

export interface WaitingRowVerification {
  rejectedCompletion?: RejectedCompletionVerification | null;
  platformRecoveryFailed?: boolean;
}

export interface WaitingRow {
  id: string;
  project_id: string;
  canvas_id: string | null;
  type: string;
  status: string;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  human_subject_kind: string | null;
  /** `human` 事件 subject 的 `type`（`finding` / `platform_blocker` 等），与 kind 分列投影。 */
  human_subject_type: string | null;
  rejected_completions: number;
  last_completion_receipt: string | null;
  unresolved_effects: number;
  unresolved_effect_kinds: string[] | null;
  /** 规范化后的布尔（未传前 raw 列名 objective_status）。 */
  objective_stopped: boolean;
  objective_raw_status: string | null;
  /** SQL 候选标记：最新 Attempt 是否存在 completion_recovery state 事件，仅用于按需触发内核身份核验。 */
  has_platform_recovery_state?: boolean;
}

export interface WaitingClassificationEntry {
  job_id: string;
  project_id: string;
  canvas_id: string | null;
  type: string;
  status: "waiting_human" | "failed" | "timeout" | "orphan";
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  category: WaitingCategory;
  /** 细分信号；只含枚举/受控错误码/计数，不含业务文本（脱敏边界）。 */
  signals: {
    unresolved_effect_count: number;
    unresolved_effect_kinds: string[];
    human_subject_kind: string | null;
    rejected_completion_count: number;
    /**
     * 回执身份核对结论（不等于归因已确认）：`true` 表示已按内核回执身份
     * （event_dedup/Attempt 归属 + 事件 ID 派生 + 4xx/5xx accepted:false）逐条核对通过，
     * `false` 表示形状像回执但不满足内核身份、`null` 表示未到阈值或未核对。
     */
    rejected_completion_verified: boolean | null;
    /** 仅当达到阈值且回执身份核对通过时给出的受控归因；否则为 null。 */
    rejected_completion_cause: RejectedCompletionCause | null;
    /** 仅当达到阈值且回执身份核对通过时收集的白名单受控错误码（去重排序）。 */
    rejected_completion_error_codes: string[];
    /** 最新 Attempt 是否存在经内核身份核验的 completion_recovery 平台停止/失败事实。 */
    platform_recovery_failed: boolean;
    completion_accepted: boolean;
    plan_objective_stopped: boolean;
  };
  budget: {
    usage_status: "known" | "pending" | "unknown" | null;
    remaining_tokens: number | null;
    deadline_exhausted: boolean;
  } | null;
}

const HUMAN_DECISION_KINDS = new Set(["business_decision", "high_risk_action", "finding"]);
const HUMAN_AUTHORIZED_KINDS = new Set(["authorization", "credential"]);
const HUMAN_TOPIC_KIND_RE = /^[a-z0-9_]{1,48}$/;

/**
 * 与 `readCompletionExecutionState` 同一投影：Finding subject 的真实契约是
 * `{type:"finding", finding_id, subject_revision}`（没有 kind），所以先看 type 再看
 * 平台阻塞的合法 kind；只有 kind 的历史行仍按 kind 归类，其它一律不猜（null）。
 */
function normalizeWaitingHumanSubject(type: string | null, kind: string | null): string | null {
  if (type === "finding") return "finding";
  if ((type === null || type === "platform_blocker") && kind !== null && HUMAN_TOPIC_KIND_RE.test(kind)) return kind;
  return null;
}

/** 仅按受控白名单对已核验回执的 `result.body.error_code` 做归因；缺码或未知码一律 fail-closed 为 unconfirmed。 */
export function classifyRejectedCompletionErrorCodes(
  rawCodes: readonly unknown[],
): Pick<RejectedCompletionVerification, "cause" | "error_codes"> {
  let hasPlatform = false;
  let hasModel = false;
  let hasUnconfirmed = false;
  const recognized = new Set<string>();
  for (const raw of rawCodes) {
    if (typeof raw === "string" && PLATFORM_BLOCKER_COMPLETION_ERROR_CODES.has(raw)) {
      hasPlatform = true;
      recognized.add(raw);
    } else if (typeof raw === "string" && MODEL_CORRECTABLE_COMPLETION_ERROR_CODES.has(raw)) {
      hasModel = true;
      recognized.add(raw);
    } else {
      hasUnconfirmed = true;
    }
  }
  let cause: RejectedCompletionCause;
  if (hasPlatform && !hasModel && !hasUnconfirmed) cause = "platform_blocker";
  else if (hasModel && !hasPlatform && !hasUnconfirmed) cause = "model_correctable";
  else if (hasPlatform && hasModel) cause = "mixed";
  else cause = "unconfirmed";
  return { cause, error_codes: [...recognized].sort() };
}

export function waitingRowToEntry(
  row: WaitingRow,
  budget: RepairTokenBudget | null,
  /** 只在计数达到阈值或存在恢复状态候选时由调用方传入内核核验结果。 */
  verification: WaitingRowVerification = {},
): WaitingClassificationEntry {
  // array_agg(DISTINCT ...) has no stable order; sort so the projection is deterministic.
  const unresolvedKinds = Array.isArray(row.unresolved_effect_kinds)
    ? [...new Set(row.unresolved_effect_kinds)].sort()
    : [];
  const completed = row.last_completion_receipt === "persisted_deferred";
  const subject = normalizeWaitingHumanSubject(row.human_subject_type, row.human_subject_kind);
  const deadlineElapsed = Boolean(budget?.deadline && Date.parse(budget.deadline) <= Date.now());
  const rejectedVerification = verification.rejectedCompletion ?? null;
  const rejectedCompletionVerified = rejectedVerification ? rejectedVerification.verified : null;
  // 只有计数达上限且回执身份核对明确为 true 时才视作有效耗尽；未核对(null)或核对失败(false)均不构成耗尽。
  const rejectedExhausted = row.rejected_completions >= COMPLETION_REPAIR_LIMIT && rejectedCompletionVerified === true;
  const rejectedCause: RejectedCompletionCause | null = rejectedExhausted ? (rejectedVerification?.cause ?? "unconfirmed") : null;
  const rejectedErrorCodes = rejectedExhausted
    ? [...new Set((rejectedVerification?.error_codes ?? []).filter((code) =>
      PLATFORM_BLOCKER_COMPLETION_ERROR_CODES.has(code) || MODEL_CORRECTABLE_COMPLETION_ERROR_CODES.has(code)))].sort()
    : [];
  const platformRecoveryFailed = verification.platformRecoveryFailed === true;
  // 分类优先级：未知效果最高且不变；平台死路仅认 objective 停止、已核验平台恢复失败、
  // 或全部回执确认为平台阻塞码的耗尽；纯模型可修正耗尽单独归类；缺码/混合保留未确认耗尽；
  // 再按人工等待主题，最后 no_signal。
  let category: WaitingCategory;
  if (row.unresolved_effects > 0) {
    category = "unknown_effects";
  } else if (
    row.objective_stopped
    || platformRecoveryFailed
    || (rejectedExhausted && rejectedCause === "platform_blocker")
  ) {
    category = "confirmed_platform_dead_end";
  } else if (rejectedExhausted && rejectedCause === "model_correctable") {
    category = "model_repair_exhausted";
  } else if (rejectedExhausted) {
    category = "unconfirmed_repair_exhausted";
  } else if (HUMAN_AUTHORIZED_KINDS.has(subject ?? "")) {
    category = "authorized_operator";
  } else if (HUMAN_DECISION_KINDS.has(subject ?? "")) {
    category = "human_decision";
  } else {
    category = "no_signal";
  }
  return {
    job_id: row.id,
    project_id: row.project_id,
    canvas_id: row.canvas_id,
    type: row.type,
    status: row.status as WaitingClassificationEntry["status"],
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
    category,
    signals: {
      unresolved_effect_count: row.unresolved_effects,
      unresolved_effect_kinds: unresolvedKinds,
      human_subject_kind: subject,
      rejected_completion_count: row.rejected_completions,
      rejected_completion_verified: rejectedCompletionVerified,
      rejected_completion_cause: rejectedCause,
      rejected_completion_error_codes: rejectedErrorCodes,
      platform_recovery_failed: platformRecoveryFailed,
      completion_accepted: completed,
      plan_objective_stopped: row.objective_stopped,
    },
    budget: budget ? {
      usage_status: budget.usage_status,
      remaining_tokens: budget.remaining_tokens,
      deadline_exhausted: budget.usage_status === "known" && deadlineElapsed,
    } : null,
  };
}

/** 只读跨 Job 盘点。行内不携带 summary/message/effect error 文本（脱敏边界见文件头）。 */
export async function readWaitingClassification(input: {
  db?: Database;
  projectIds?: readonly string[];
  statuses?: readonly (typeof WAITING_CLASSIFICATION_STATUSES)[number][];
  limit?: number;
}): Promise<WaitingClassificationEntry[]> {
  const db = input.db ?? sql;
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > WAITING_CLASSIFICATION_MAX_LIMIT) {
    throw new Error(`invalid waiting classification limit; expected 1..${WAITING_CLASSIFICATION_MAX_LIMIT}`);
  }
  const statuses = (input.statuses ?? [...WAITING_CLASSIFICATION_STATUSES]).filter(value =>
    (WAITING_CLASSIFICATION_STATUSES as readonly string[]).includes(value));
  if (!statuses.length) return [];
  const projectIds = (input.projectIds ?? []).map((value) => value.toLowerCase());
  const rows = await db<WaitingRow[]>`
    SELECT j.id, j.project_id::text AS project_id, j.canvas_id, j.type, j.status,
      j.created_at, j.started_at, j.finished_at,
      (SELECT e.payload_json->'subject'->>'kind' FROM events e
        WHERE e.job_id = j.id AND e.type='human' ORDER BY e.job_seq DESC LIMIT 1) AS human_subject_kind,
      (SELECT e.payload_json->'subject'->>'type' FROM events e
        WHERE e.job_id = j.id AND e.type='human' ORDER BY e.job_seq DESC LIMIT 1) AS human_subject_type,
      (SELECT count(*)::int FROM events e WHERE e.job_id = j.id AND e.type='control_receipt'
        AND e.payload_json->>'operation'='mark_job_done' AND e.payload_json->>'status'='rejected') AS rejected_completions,
      (SELECT e.payload_json->>'status' FROM events e
        WHERE e.job_id = j.id AND e.type='control_receipt' AND e.payload_json->>'operation'='mark_job_done'
        ORDER BY e.job_seq DESC LIMIT 1) AS last_completion_receipt,
      (SELECT count(*)::int FROM job_attempt_effects e
        LEFT JOIN job_attempts a ON a.id = e.attempt_id AND a.job_id = e.job_id
        LEFT JOIN job_usage_ledger l
          ON l.attempt_id = e.attempt_id AND l.effect_id = e.effect_id AND l.job_id = e.job_id AND l.project_id = j.project_id
        WHERE e.job_id = j.id
          AND ${projectionBlockingEffectConditionSql(db)}) AS unresolved_effects,
      (SELECT array_agg(DISTINCT e.effect_kind) FROM job_attempt_effects e
        LEFT JOIN job_attempts a ON a.id = e.attempt_id AND a.job_id = e.job_id
        LEFT JOIN job_usage_ledger l
          ON l.attempt_id = e.attempt_id AND l.effect_id = e.effect_id AND l.job_id = e.job_id AND l.project_id = j.project_id
        WHERE e.job_id = j.id
          AND ${projectionBlockingEffectConditionSql(db)}) AS unresolved_effect_kinds,
      (c.target_json->'plan_objective'->>'status') AS objective_raw_status,
      EXISTS (
        SELECT 1 FROM events e
        WHERE e.job_id = j.id
          AND e.attempt_id = (SELECT a.id FROM job_attempts a WHERE a.job_id = j.id ORDER BY a.attempt_no DESC LIMIT 1)
          AND e.type = 'control_receipt'
          AND e.payload_json->>'authority' = 'scheduler'
          AND e.payload_json->>'subtype' = 'completion_recovery'
          AND e.payload_json->>'kind' = 'state'
      ) AS has_platform_recovery_state
    FROM jobs j
    LEFT JOIN canvases c ON c.id = j.canvas_id
    WHERE j.status = ANY(${statuses}::text[])
      AND (${projectIds.length === 0} OR j.project_id::text = ANY(${projectIds}::text[]))
    ORDER BY j.created_at DESC, j.id DESC
    LIMIT ${limit}`;
  const budgets = await readRepairTokenBudgets(db, rows.map((row: WaitingRow) => String(row.id)));
  const entries: WaitingClassificationEntry[] = [];
  for (const row of rows) {
    const budget = budgets.get(String(row.id)) ?? null;
    const normalized: WaitingRow = { ...row, objective_stopped: row.objective_raw_status === "stopped" };
    const rejectedCompletion = normalized.rejected_completions < COMPLETION_REPAIR_LIMIT
      ? null : await verifyCompletionRepairExhausted(db, String(row.id));
    const platformRecoveryFailed = row.has_platform_recovery_state === true
      ? await verifyPlatformRecoveryFailed(db, String(row.id)) : false;
    entries.push(waitingRowToEntry(normalized, budget, { rejectedCompletion, platformRecoveryFailed }));
  }
  return entries;
}

export interface UnresolvedEffectDiagnosticRow {
  effect_id: string;
  effect_kind: string;
  status: "unknown" | "effect_pending";
  step: number;
  created_at: Date;
  updated_at: Date;
  ledger_settlement_status: string | null;
  ledger_usage_tokens: number | null;
  operator_settled: boolean;
  replay_policy: string;
  attempt_id: string;
}

export interface RecoveryDiagnostics {
  job_id: string;
  status: string;
  project_id: string;
  classification: {
    category: WaitingCategory;
    signals: WaitingClassificationEntry["signals"];
  };
  unresolved_effects: UnresolvedEffectDiagnosticRow[];
  /** #1624 / NFR-REL-009：仅用量待核实的网关请求（不阻塞业务收口，不推荐管理员强行结清）。 */
  usage_awaiting_verification: UnresolvedEffectDiagnosticRow[];
  /** 已由人工结清、但用量账本仍缺失/未知的效果（#1036 D3 的剩余诊断信号）。 */
  settled_usage_unknown: SettledUsageUnknownDiagnosticRow[];
  repair_budget: {
    receipt_ref: string;
    attempt_id: string;
    usage_status: "known" | "pending" | "unknown";
    known_tokens: number;
    remaining_tokens: number | null;
    deadline: string | null;
  } | null;
  /** 只引用既有平台入口，不发明新动作；执行前仍按各自现有语命校验。 */
  next_actions: Array<{ action: string; method?: "POST"; path: string; note: string }>;
}

const OPERATOR_NOTE_SETTLE =
  "同 Job 活动或排队执行仍在时拒绝结清；完成后按现有 governance 以单条 evidence 结清该 effect（不回放、不改用量）";
const OPERATOR_NOTE_SETTLED_USAGE_UNKNOWN =
  "该效果已由人工结清，但用量账本仍缺失或未知：以 Job 详情/用量账本与 evidence 记录为准，不要重复结清同一效果、不补零也不放宽原预算";
const OPERATOR_NOTE_AWAITING_USAGE =
  "该网关模型请求仅用量待核实（不阻塞业务收口），原效果与用量账本保持 unknown 且不得重放；请平台管理员核对上游账单/网关账本，无需对此条执行人工结清";
const OPERATOR_NOTE_JOB = "Job 行包含 attempt/session/用量与错误摘要；原文/会话走 evidence 端点，不在本诊断复述";
const OPERATOR_NOTE_CANCEL_DEAD_END =
  "已确认的平台死路且无未决外部效果：可通过受治理取消接口进行非成功收口（写入审计，不改写未知效果边界）";

/** 单 Job 诊断（#1036 D item3）：人工结清后 usage 仍未知等场景的可查询下一步。 */
export async function readRecoveryDiagnostics(db0: Database, jobId: string): Promise<RecoveryDiagnostics | null> {
  const db = db0;
  const [job] = await db`SELECT id::text AS id, project_id::text AS project_id, status FROM jobs WHERE id=${jobId}`;
  if (!job) return null;
  const provisioningAttemptId = await readLiveProvisioningAttemptId(db, jobId, String(job.status));
  const [waitingRows] = await readWaitingClassificationRowsForJob(db, jobId, provisioningAttemptId);
  const budget = await readRepairTokenBudget(db, String(job.id));
  const effects = await db<UnresolvedEffectDiagnosticRaw[]>`
    SELECT e.id::text AS effect_ref, e.effect_kind, e.status, e.step, e.created_at, e.updated_at,
      e.replay_policy, e.attempt_id::text AS attempt_id, e.settlement_json->>'reconciled_by' AS reconciled_by,
      l.settlement_status AS ledger_settlement_status, l.total_tokens AS ledger_usage_tokens,
      ${gatewayUsageAwaitingVerification(db)} AS usage_awaiting_verification
    FROM job_attempt_effects e
    JOIN jobs j ON j.id = e.job_id
    LEFT JOIN job_attempts a ON a.id = e.attempt_id AND a.job_id = e.job_id
    LEFT JOIN job_usage_ledger l
      ON l.attempt_id = e.attempt_id AND l.effect_id = e.effect_id AND l.job_id = e.job_id AND l.project_id = ${String(job.project_id)}
    WHERE e.job_id = ${jobId} AND ${projectionVisibleUnsettledEffectConditionSql(db, provisioningAttemptId)}
    ORDER BY e.created_at ASC LIMIT ${UNRESOLVED_EFFECT_DIAGNOSTICS_MAX}`;
  const toRow = (row: UnresolvedEffectDiagnosticRaw): UnresolvedEffectDiagnosticRow => ({
    effect_id: row.effect_ref,
    effect_kind: row.effect_kind,
    status: row.status as "unknown" | "effect_pending",
    step: row.step,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ledger_settlement_status: row.ledger_settlement_status,
    ledger_usage_tokens: row.ledger_usage_tokens === null ? null : Number(row.ledger_usage_tokens),
    operator_settled: row.reconciled_by === "operator-settlement",
    replay_policy: row.replay_policy,
    attempt_id: row.attempt_id,
  });
  const unresolved: UnresolvedEffectDiagnosticRow[] = [];
  const usageAwaiting: UnresolvedEffectDiagnosticRow[] = [];
  for (const row of effects) {
    if (row.usage_awaiting_verification === true) usageAwaiting.push(toRow(row));
    else unresolved.push(toRow(row));
  }
  const classificationRow: WaitingRow | undefined = waitingRows;
  const entry = classificationRow
    ? waitingRowToEntry(classificationRow, budget, {
      rejectedCompletion: classificationRow.rejected_completions < COMPLETION_REPAIR_LIMIT
        ? null : await verifyCompletionRepairExhausted(db, jobId),
      platformRecoveryFailed: classificationRow.has_platform_recovery_state === true
        ? await verifyPlatformRecoveryFailed(db, jobId) : false,
    })
    : null;
  const next_actions: RecoveryDiagnostics["next_actions"] = [];
  const settledUsageUnknown = await db<SettledUsageUnknownRaw[]>`
    SELECT e.id::text AS effect_ref, e.effect_kind, e.attempt_id::text AS attempt_id,
      e.settlement_json->>'reconciled_by' AS reconciled_by,
      l.settlement_status AS ledger_settlement_status
    FROM job_attempt_effects e
    LEFT JOIN job_usage_ledger l ON l.attempt_id = e.attempt_id AND l.effect_id = e.effect_id
    WHERE e.job_id = ${jobId} AND e.status = 'settled'
      AND e.settlement_json->>'reconciled_by' = 'operator-settlement'
      AND (l.settlement_status IS NULL OR l.settlement_status <> 'settled' OR l.total_tokens IS NULL)
    ORDER BY e.settled_at ASC NULLS LAST, e.id
    LIMIT ${UNRESOLVED_EFFECT_DIAGNOSTICS_MAX}`;
  const settledUsage = settledUsageUnknown.map((row: SettledUsageUnknownRaw): SettledUsageUnknownDiagnosticRow => ({
    effect_id: row.effect_ref,
    effect_kind: row.effect_kind,
    attempt_id: row.attempt_id,
    settled_via: "operator-settlement",
    ledger_settlement_status: row.ledger_settlement_status,
  }));
  for (const row of unresolved) {
    next_actions.push({
      action: "settle_effect",
      method: "POST",
      path: `/jobs/${jobId}/effects/${row.effect_id}/settlement`,
      note: OPERATOR_NOTE_SETTLE,
    });
  }
  if (
    String(job.status) === "waiting_human"
    && entry?.category === "confirmed_platform_dead_end"
    && unresolved.length === 0
    && !entry.signals.completion_accepted
  ) {
    next_actions.push({
      action: "close_dead_end_job",
      method: "POST",
      path: `/jobs/${jobId}/dead-end-closeout`,
      note: OPERATOR_NOTE_CANCEL_DEAD_END,
    });
  }
  if (usageAwaiting.length > 0) {
    next_actions.push({ action: "inspect_usage", path: `/jobs/${jobId}`, note: OPERATOR_NOTE_AWAITING_USAGE });
  }
  if (settledUsage.length > 0) {
    // 已结清的效果不能再建议结清一次：这里只给出“用 missing/unknown”的读取入口。
    next_actions.push({ action: "inspect_usage", path: `/jobs/${jobId}`, note: OPERATOR_NOTE_SETTLED_USAGE_UNKNOWN });
  }
  next_actions.push({ action: "inspect_job", path: `/jobs/${jobId}`, note: OPERATOR_NOTE_JOB });
  if (unresolved.length === 0 && budget === null) {
    next_actions.push({ action: "read_completion_receipt", path: `/control/v1/jobs/${jobId}/operations/mark_job_done`, note: "无未知效果且无修正预算回执时以原完成回执为准" });
  }
  return {
    job_id: String(job.id),
    status: String(job.status),
    project_id: String(job.project_id),
    classification: entry ? { category: entry.category, signals: entry.signals } : {
      category: "no_signal" as WaitingCategory,
      signals: { unresolved_effect_count: unresolved.length, unresolved_effect_kinds: unresolved.map((r: UnresolvedEffectDiagnosticRow) => r.effect_kind),
        human_subject_kind: null, rejected_completion_count: 0, rejected_completion_verified: null,
        rejected_completion_cause: null, rejected_completion_error_codes: [], platform_recovery_failed: false,
        completion_accepted: false, plan_objective_stopped: false },
    },
    unresolved_effects: unresolved,
    usage_awaiting_verification: usageAwaiting,
    settled_usage_unknown: settledUsage,
    repair_budget: budget ? {
      receipt_ref: budget.receipt_ref,
      attempt_id: budget.attempt_id,
      usage_status: budget.usage_status,
      known_tokens: budget.known_tokens,
      remaining_tokens: budget.remaining_tokens,
      deadline: budget.deadline ?? null,
    } : null,
    next_actions,
  };
}

export const UNRESOLVED_EFFECT_DIAGNOSTICS_MAX = 50;

export interface SettledUsageUnknownDiagnosticRow {
  effect_id: string;
  effect_kind: string;
  attempt_id: string;
  settled_via: "operator-settlement";
  ledger_settlement_status: string | null;
}

type SettledUsageUnknownRaw = {
  effect_ref: string; effect_kind: string; attempt_id: string;
  reconciled_by: string | null; ledger_settlement_status: string | null;
};

type UnresolvedEffectDiagnosticRaw = {
  effect_ref: string; effect_kind: string; status: string; step: number;
  created_at: Date; updated_at: Date; reconciled_by: string | null;
  ledger_settlement_status: string | null; ledger_usage_tokens: number | string | null;
  replay_policy: string; attempt_id: string; usage_awaiting_verification?: boolean;
};

/**
 * 与 `hub-platform-stop.ts#readStopCode` 相同的回执身份核对，并进一步读取受控
 * `result.body.error_code` 做归因分类：
 * - 先逐条核对版本、status=rejected、operation=mark_job_done、key/revision/digest、
 *   event_dedup/Attempt 归属、事件 ID 派生、4xx/5xx 与 accepted:false；任一条不满足即 verified=false。
 * - 身份核对通过不等于归因已确认：仅白名单内的受控错误码参与归因，缺码/未识别码保持 unconfirmed。
 */
export type ControlReceiptHistoryRow = {
  event_id: string;
  attempt_id: string | null;
  attempt_job_id: string | null;
  dedup_job_id: string | null;
  payload_json: ControlReceiptHistoryPayload;
};

/** 只读回执身份核对与受控归因需要的字段；其余 payload 不是本投影的契约。 */
export type ControlReceiptHistoryPayload = {
  v?: number; status?: string; operation?: string; idempotency_key?: string; proposal_revision?: number;
  input_digest?: string; snapshot_digest?: string; attempt_id?: string | null;
  result?: { statusCode?: number; body?: { accepted?: boolean; error_code?: unknown } };
};

export function verifyCompletionRepairReceipts(
  jobId: string,
  history: readonly ControlReceiptHistoryRow[],
): RejectedCompletionVerification {
  if (history.length < COMPLETION_REPAIR_LIMIT) {
    return { verified: false, cause: null, error_codes: [] };
  }
  const rawCodes: unknown[] = [];
  for (const event of history) {
    const receipt = event.payload_json;
    const key = receipt?.idempotency_key;
    const revision = receipt?.proposal_revision;
    const statusCode = receipt?.result?.statusCode;
    if (receipt?.v !== 1 || receipt.status !== "rejected" || receipt.operation !== "mark_job_done"
      || typeof key !== "string" || !key
      || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0
      || !/^[a-f0-9]{64}$/u.test(receipt.input_digest ?? "") || !/^[a-f0-9]{64}$/u.test(receipt.snapshot_digest ?? "")
      || receipt.attempt_id !== event.attempt_id || event.attempt_job_id !== jobId || event.dedup_job_id !== jobId
      || event.event_id !== completionReceiptId(jobId, key)
      || typeof statusCode !== "number" || !Number.isInteger(statusCode) || statusCode < 400 || statusCode > 599
      || receipt.result?.body?.accepted !== false) {
      return { verified: false, cause: null, error_codes: [] };
    }
    rawCodes.push(receipt.result?.body?.error_code);
  }
  return { verified: true, ...classifyRejectedCompletionErrorCodes(rawCodes) };
}

export async function verifyCompletionRepairExhausted(
  db: Database,
  jobId: string,
): Promise<RejectedCompletionVerification> {
  const history = await db<ControlReceiptHistoryRow[]>`
    SELECT e.event_id,e.attempt_id::text AS attempt_id,e.payload_json,
      a.job_id::text AS attempt_job_id,d.job_id::text AS dedup_job_id
    FROM events e LEFT JOIN job_attempts a ON a.id=e.attempt_id LEFT JOIN event_dedup d ON d.job_id=e.job_id AND d.event_id=e.event_id
    WHERE e.job_id=${jobId} AND e.type='control_receipt' AND e.payload_json->>'operation'='mark_job_done'
    ORDER BY e.job_seq LIMIT ${COMPLETION_REPAIR_LIMIT + 1}`;
  return verifyCompletionRepairReceipts(jobId, history);
}

export type PlatformRecoveryStateRow = {
  event_id: string;
  attempt_id: string | null;
  job_seq: number | string;
  attempt_job_id: string | null;
  dedup_job_id: string | null;
  root_verified: boolean;
  payload_json: {
    v?: number;
    authority?: string;
    subtype?: string;
    kind?: string;
    recovery_ref?: string;
    target_job_id?: string;
    target_attempt_id?: string;
    recovery_revision?: number;
    status?: string;
    code?: unknown;
    stop_reason?: unknown;
  };
};

/** 核对最新 Attempt 的 completion_recovery 状态是否具备内核身份且已进入平台恢复失败/停止。 */
export function isVerifiedPlatformRecoveryFailure(
  jobId: string,
  latestAttemptId: string,
  row: PlatformRecoveryStateRow | undefined,
): boolean {
  if (!row) return false;
  const payload = row.payload_json;
  const seq = Number(row.job_seq);
  if (row.attempt_id !== latestAttemptId || row.attempt_job_id !== jobId || row.dedup_job_id !== jobId
    || row.root_verified !== true || !Number.isSafeInteger(seq) || seq < 1) {
    return false;
  }
  if (payload?.v !== 1 || payload.authority !== "scheduler"
    || payload.subtype !== "completion_recovery" || payload.kind !== "state"
    || payload.target_job_id !== jobId || payload.target_attempt_id !== latestAttemptId
    || payload.recovery_ref !== completionRecoveryIdentity(jobId, latestAttemptId)
    || typeof payload.recovery_revision !== "number" || payload.recovery_revision !== seq) {
    return false;
  }
  if (payload.status !== "stop_requested" && payload.status !== "closed") return false;
  const code = typeof payload.code === "string" ? payload.code : null;
  const stopReason = typeof payload.stop_reason === "string" ? payload.stop_reason : null;
  return (code !== null && PLATFORM_RECOVERY_FAILURE_CODES.has(code))
    || (stopReason !== null && PLATFORM_RECOVERY_FAILURE_CODES.has(stopReason));
}

async function verifyPlatformRecoveryFailed(db: Database, jobId: string): Promise<boolean> {
  const [latestAttempt] = await db<Array<{ id: string }>>`
    SELECT id::text AS id FROM job_attempts WHERE job_id=${jobId} ORDER BY attempt_no DESC LIMIT 1`;
  if (!latestAttempt?.id) return false;
  const latestAttemptId = String(latestAttempt.id);
  const expectedRecoveryRef = completionRecoveryIdentity(jobId, latestAttemptId);
  const [row] = await db<PlatformRecoveryStateRow[]>`
    SELECT e.event_id, e.attempt_id::text AS attempt_id, e.job_seq, e.payload_json,
      a.job_id::text AS attempt_job_id, d.job_id::text AS dedup_job_id,
      EXISTS (
        SELECT 1 FROM events r
        JOIN event_dedup rd ON rd.event_id = r.event_id AND rd.job_id = r.job_id
        WHERE r.job_id = ${jobId}
          AND r.attempt_id = ${latestAttemptId}
          AND r.event_id = ${expectedRecoveryRef}
          AND r.type = 'control_receipt'
          AND r.payload_json->>'authority' = 'scheduler'
          AND r.payload_json->>'subtype' = 'completion_recovery'
          AND r.payload_json->>'kind' = 'state'
      ) AS root_verified
    FROM events e
    LEFT JOIN job_attempts a ON a.id = e.attempt_id
    LEFT JOIN event_dedup d ON d.job_id = e.job_id AND d.event_id = e.event_id
    WHERE e.job_id = ${jobId}
      AND e.attempt_id = ${latestAttemptId}
      AND e.type = 'control_receipt'
      AND e.payload_json->>'authority' = 'scheduler'
      AND e.payload_json->>'subtype' = 'completion_recovery'
      AND e.payload_json->>'kind' = 'state'
    ORDER BY e.job_seq DESC
    LIMIT 1`;
  return isVerifiedPlatformRecoveryFailure(jobId, latestAttemptId, row);
}

/** 内部共用：单 Job 的 waiting 行 select（与批量查询同一字段面）。 */
async function readWaitingClassificationRowsForJob(db: Database, jobId: string, provisioningAttemptId: string | null): Promise<[WaitingRow] | []> {
  const blocking = db`${projectionVisibleUnsettledEffectConditionSql(db, provisioningAttemptId)} AND NOT ${gatewayUsageAwaitingVerification(db)}`;
  const rows = await db<WaitingRow[]>`
    SELECT j.id::text AS id, j.project_id::text AS project_id, j.canvas_id, j.type, j.status,
      j.created_at, j.started_at, j.finished_at,
      (SELECT e.payload_json->'subject'->>'kind' FROM events e
        WHERE e.job_id = ${jobId} AND e.type='human' ORDER BY e.job_seq DESC LIMIT 1) AS human_subject_kind,
      (SELECT e.payload_json->'subject'->>'type' FROM events e
        WHERE e.job_id = ${jobId} AND e.type='human' ORDER BY e.job_seq DESC LIMIT 1) AS human_subject_type,
      (SELECT count(*)::int FROM events e WHERE e.job_id=${jobId} AND e.type='control_receipt'
        AND e.payload_json->>'operation'='mark_job_done' AND e.payload_json->>'status'='rejected') AS rejected_completions,
      (SELECT e.payload_json->>'status' FROM events e
        WHERE e.job_id=${jobId} AND e.type='control_receipt' AND e.payload_json->>'operation'='mark_job_done'
        ORDER BY e.job_seq DESC LIMIT 1) AS last_completion_receipt,
      (SELECT count(*)::int FROM job_attempt_effects e
        LEFT JOIN job_attempts a ON a.id = e.attempt_id AND a.job_id = e.job_id
        LEFT JOIN job_usage_ledger l
          ON l.attempt_id = e.attempt_id AND l.effect_id = e.effect_id AND l.job_id = e.job_id AND l.project_id = j.project_id
        WHERE e.job_id=${jobId} AND ${blocking}) AS unresolved_effects,
      (SELECT array_agg(DISTINCT e.effect_kind) FROM job_attempt_effects e
        LEFT JOIN job_attempts a ON a.id = e.attempt_id AND a.job_id = e.job_id
        LEFT JOIN job_usage_ledger l
          ON l.attempt_id = e.attempt_id AND l.effect_id = e.effect_id AND l.job_id = e.job_id AND l.project_id = j.project_id
        WHERE e.job_id=${jobId} AND ${blocking}) AS unresolved_effect_kinds,
      (c.target_json->'plan_objective'->>'status') AS objective_raw_status,
      EXISTS (
        SELECT 1 FROM events e
        WHERE e.job_id = ${jobId}
          AND e.attempt_id = (SELECT a.id FROM job_attempts a WHERE a.job_id = ${jobId} ORDER BY a.attempt_no DESC LIMIT 1)
          AND e.type = 'control_receipt'
          AND e.payload_json->>'authority' = 'scheduler'
          AND e.payload_json->>'subtype' = 'completion_recovery'
          AND e.payload_json->>'kind' = 'state'
      ) AS has_platform_recovery_state
    FROM jobs j LEFT JOIN canvases c ON c.id = j.canvas_id WHERE j.id=${jobId}`;
  const first = rows[0];
  if (!first) return [];
  return [{ ...first, objective_stopped: first.objective_raw_status === "stopped" }];
}

export type CloseDeadEndWaitingResult =
  | { closed: true; job: Record<string, unknown> }
  | {
    closed: false;
    reason:
      | "job_not_found"
      | "canvas_changed"
      | "not_waiting_human"
      | "accepted_completion_present"
      | "unresolved_effects_present"
      | "not_platform_dead_end"
      | "cancel_rejected";
    category?: string;
  };

/**
 * #2105 A2: Governed non-success closeout for historical `waiting_human` Jobs
 * classified by kernel facts as `confirmed_platform_dead_end`.
 *
 * Lives inside `job-control` (allowed dependency direction: `job-control -> job-lifecycle`).
 * Enforces `canvases -> jobs` lock order with post-lock `canvas_id` verification,
 * verifies kernel identity on the latest `mark_job_done` receipt, and updates
 * `canvas_nodes` inside the same transaction.
 */
export async function closeConfirmedPlatformDeadEndWaitingJob(input: {
  db?: Database;
  jobId: string;
  reason?: string;
}): Promise<CloseDeadEndWaitingResult> {
  const db = input.db ?? sql;
  const closeReason = input.reason?.trim() || "confirmed_platform_dead_end_closed";
  return await db.begin(async (raw) => {
    const tx = asSqlExecutor(raw);
    const [ref] = await tx`SELECT canvas_id FROM jobs WHERE id=${input.jobId}`;
    if (!ref) return { closed: false, reason: "job_not_found" } as const;
    if (ref.canvas_id) {
      await tx`SELECT id FROM canvases WHERE id=${ref.canvas_id} FOR UPDATE`;
    }
    const [job] = await tx`SELECT id, canvas_id, project_id, status FROM jobs WHERE id=${input.jobId} FOR UPDATE`;
    if (!job) return { closed: false, reason: "job_not_found" } as const;
    if ((job.canvas_id ?? null) !== (ref.canvas_id ?? null)) {
      return { closed: false, reason: "canvas_changed" } as const;
    }
    if (String(job.status) !== "waiting_human") return { closed: false, reason: "not_waiting_human" } as const;
    const [latestReceipt] = await tx`
      SELECT e.event_id, e.attempt_id, e.payload_json, a.job_id AS attempt_job_id, d.job_id AS dedup_job_id
      FROM events e
      LEFT JOIN job_attempts a ON a.id = e.attempt_id
      LEFT JOIN event_dedup d ON d.job_id = e.job_id AND d.event_id = e.event_id
      WHERE e.job_id = ${input.jobId} AND e.type = 'control_receipt'
        AND e.payload_json->>'operation' = 'mark_job_done'
      ORDER BY e.job_seq DESC LIMIT 1`;
    if (latestReceipt?.payload_json?.status === "persisted_deferred") {
      const payload = latestReceipt.payload_json;
      const validIdentity = typeof payload.idempotency_key === "string"
        && payload.idempotency_key.length > 0
        && latestReceipt.event_id === completionReceiptId(input.jobId, payload.idempotency_key)
        && latestReceipt.attempt_job_id === input.jobId
        && latestReceipt.dedup_job_id === input.jobId;
      if (validIdentity) {
        return { closed: false, reason: "accepted_completion_present" } as const;
      }
    }
    const diag = await readRecoveryDiagnostics(tx, input.jobId);
    if (!diag) return { closed: false, reason: "job_not_found" } as const;
    if (diag.unresolved_effects.length > 0) {
      return { closed: false, reason: "unresolved_effects_present", category: diag.classification.category } as const;
    }
    if (diag.classification.signals.completion_accepted) {
      return { closed: false, reason: "accepted_completion_present", category: diag.classification.category } as const;
    }
    if (diag.classification.category !== "confirmed_platform_dead_end") {
      return { closed: false, reason: "not_platform_dead_end", category: diag.classification.category } as const;
    }
    const cancelled = await createSqlJobLifecycleApplication(tx).cancelJob(input.jobId, closeReason);
    if (!cancelled) return { closed: false, reason: "cancel_rejected", category: diag.classification.category } as const;
    if (job.canvas_id) {
      await tx`
        UPDATE canvas_nodes SET status = 'cancelled', updated_at = now()
        WHERE canvas_id = ${job.canvas_id} AND job_id = ${input.jobId}
          AND node_type = ANY(${["job", "intent", "report"]})`;
    }
    return { closed: true, job: cancelled } as const;
  });
}
