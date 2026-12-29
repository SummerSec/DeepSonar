import { z } from "zod";
import {
  VULNOLOGY_SUPPORTED_CWES,
  VULNOLOGY_SUPPORTED_MECHANISM_RULES,
  VULNOLOGY_SUPPORTED_POLICY_RULES,
} from "./vulnology.js";

/** Keep these numeric twins of the control-payload constants to avoid an index cycle. */
const DONE_SUMMARY_MAX_BYTES = 8 * 1024;
const SEMANTIC_EVENT_PAYLOAD_MAX_BYTES = 256 * 1024;

/** Versioned RepairFeedback envelope (#446 Phase 1). */
export const REPAIR_FEEDBACK_SCHEMA_VERSION = 1 as const;

export const REPAIR_FEEDBACK_CATEGORIES = [
  "model_correctable",
  "transient_retryable",
  "unknown_external_effect",
  "permanent_failure",
] as const;
export type RepairFeedbackCategory = (typeof REPAIR_FEEDBACK_CATEGORIES)[number];

/** Advertised same-session correction budget until Phase 2 persists attempt counts. */
export const DEFAULT_MODEL_REPAIR_ATTEMPT_BUDGET = 8;

const PERMANENT_CONTROL_CODES = new Set([
  "tool_not_allowed",
  "job_not_running",
  "forbidden_control_file",
  "pi_om_configuration_invalid",
  "shared_asset_unavailable",
  "shared_asset_request_forbidden",
  "shared_asset_on_demand_unsupported",
  "SHARED_ASSET_UNAVAILABLE",
  "SHARED_ASSET_REQUEST_FORBIDDEN",
  "SHARED_ASSET_ON_DEMAND_UNSUPPORTED",
]);

export const RepairFeedbackRemainingBudget = z
  .object({
    attempts: z.number().int().min(0).optional(),
    tokens: z.number().int().min(0).optional(),
    wall_time_sec: z.number().int().min(0).optional(),
  })
  .strict();
export type RepairFeedbackRemainingBudget = z.infer<typeof RepairFeedbackRemainingBudget>;

export const RepairFeedbackAcceptedEffect = z
  .object({
    effect_id: z.string().min(1).max(120),
    status: z.string().min(1).max(80),
  })
  .strict();
export type RepairFeedbackAcceptedEffect = z.infer<typeof RepairFeedbackAcceptedEffect>;

export const RepairFeedback = z
  .object({
    v: z.literal(REPAIR_FEEDBACK_SCHEMA_VERSION).default(REPAIR_FEEDBACK_SCHEMA_VERSION),
    category: z.enum(REPAIR_FEEDBACK_CATEGORIES),
    code: z.string().min(1).max(120),
    operation: z.string().min(1).max(120),
    path: z.string().min(1).max(240).optional(),
    message: z.string().min(1).max(2000),
    expected: z.unknown().optional(),
    observed_shape: z.unknown().optional(),
    current_state_ref: z.string().min(1).max(240).optional(),
    accepted_effects: z.array(RepairFeedbackAcceptedEffect).max(32).optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
    proposal_revision: z.number().int().min(0).default(0),
    repair_attempt: z.number().int().min(0).default(0),
    remaining_budget: RepairFeedbackRemainingBudget.default({}),
    next_action: z.string().min(1).max(500).optional(),
  })
  .strict();
export type RepairFeedback = z.infer<typeof RepairFeedback>;

export const RepairFeedbackJsonSchema = z.toJSONSchema(RepairFeedback, { target: "draft-7" }) as Record<string, unknown>;

export type RepairFeedbackInput = {
  category: RepairFeedbackCategory;
  code: string;
  operation: string;
  path?: string;
  message: string;
  expected?: unknown;
  observed_shape?: unknown;
  current_state_ref?: string;
  accepted_effects?: RepairFeedbackAcceptedEffect[];
  idempotency_key?: string;
  proposal_revision?: number;
  repair_attempt?: number;
  remaining_budget?: RepairFeedbackRemainingBudget;
  next_action?: string;
};

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;

/** Type / length / count only — never copy untrusted contents. */
export function describeObservedShape(value: unknown): Record<string, unknown> {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return { type: "array", length: value.length };
  switch (typeof value) {
    case "string":
      return { type: "string", length: value.length, utf8_bytes: utf8Bytes(value) };
    case "number":
      return { type: Number.isFinite(value) ? "number" : "number_nonfinite" };
    case "boolean":
    case "undefined":
    case "bigint":
    case "symbol":
    case "function":
      return { type: typeof value };
    default:
      return { type: "object", keys: Object.keys(value as object).length };
  }
}

const TRANSIENT_CONTROL_CODES = new Set([
  "event_rate_limited",
  "HANDLER_UNAVAILABLE",
  "COMPLETION_GATEWAY_REQUEST_INFLIGHT",
  "shared_asset_storage_unavailable",
  "SHARED_ASSET_STORAGE_UNAVAILABLE",
]);

export function repairCategoryForControlFailure(input: {
  code: string;
  retryable?: boolean;
  statusCode?: number;
}): RepairFeedbackCategory {
  if (input.code === "HANDLER_FAILED" || (input.statusCode === 500 || input.statusCode === 503)
    && !TRANSIENT_CONTROL_CODES.has(input.code)) return "unknown_external_effect";
  if (
    input.code === "plan_unknown_effect"
    || input.code === "shared_asset_delivery_unknown"
    || input.code === "SHARED_ASSET_DELIVERY_UNKNOWN"
  ) return "unknown_external_effect";
  if (
    TRANSIENT_CONTROL_CODES.has(input.code)
    || input.statusCode === 429
  ) {
    return "transient_retryable";
  }
  if (PERMANENT_CONTROL_CODES.has(input.code) || input.retryable === false) return "permanent_failure";
  return "model_correctable";
}

export function buildRepairFeedback(input: RepairFeedbackInput): RepairFeedback {
  return RepairFeedback.parse({
    v: REPAIR_FEEDBACK_SCHEMA_VERSION,
    proposal_revision: 0,
    repair_attempt: 0,
    remaining_budget: defaultRemainingBudget(input.category),
    ...input,
  });
}

function defaultRemainingBudget(category: RepairFeedbackCategory): RepairFeedbackRemainingBudget {
  return category === "model_correctable" ? { attempts: DEFAULT_MODEL_REPAIR_ATTEMPT_BUDGET } : {};
}

function joinIssuePath(path: readonly unknown[] | undefined): string | undefined {
  if (!path || path.length === 0) return undefined;
  const parts = path.filter((part): part is string | number => typeof part === "string" || typeof part === "number");
  return parts.length > 0 ? parts.join(".") : undefined;
}

function valueAtPath(input: unknown, path: string | undefined): unknown {
  if (!path) return input;
  let current: unknown = input;
  for (const key of path.split(".")) {
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

type ZodIssueLike = {
  code?: string;
  path?: readonly unknown[];
  message?: string;
  origin?: string;
  maximum?: number | bigint;
  minimum?: number | bigint;
  expected?: unknown;
  values?: readonly unknown[];
  params?: Record<string, unknown>;
};

function isPayloadFileExclusiveIssue(issue: ZodIssueLike): boolean {
  return issue.code === "custom" && issue.params?.kind === "payload_file_exclusive";
}

function isDuplicateDerivedFromIssue(issue: ZodIssueLike): boolean {
  return issue.code === "custom" && issue.params?.kind === "duplicate_derived_from_finding_id";
}

function isVulnologyRuleRequiredIssue(issue: ZodIssueLike): boolean {
  return issue.code === "custom" && issue.params?.kind === "vulnology_rule_required";
}

function isVulnologyEvidenceEmptyIssue(issue: ZodIssueLike): boolean {
  return issue.code === "custom" && issue.params?.kind === "vulnology_evidence_empty";
}

function isVulnologyEnumPath(path: string | undefined): boolean {
  return (
    path === "vulnology.rule"
    || path === "verification.vulnology.rule"
    || path === "vulnology.cwe"
    || path === "verification.vulnology.cwe"
  );
}

const VULNOLOGY_MINIMAL_REQUIRED_FIELDS = [
  "rule 或 cwe（仅限受支持枚举）",
  "evidence（非空已核实前提对象）",
  "sources（可选；附受管 cas_blob URI+sha256 或冻结工作区文件可达成 proved）",
] as const;

function expectedFromZodIssue(issue: ZodIssueLike, operation: string, path: string | undefined): unknown {
  if (isPayloadFileExclusiveIssue(issue)) {
    return {
      kind: "payload_file_exclusive",
      allowed_top_level_fields: ["payload_file"],
      ...(path ? { move_inside_file: path } : {}),
    };
  }
  if (isDuplicateDerivedFromIssue(issue)) {
    return {
      kind: "unique_uuids",
      min: Number(issue.params?.min ?? 1),
      max: Number(issue.params?.max ?? 8),
    };
  }
  if (isVulnologyRuleRequiredIssue(issue)) {
    return {
      kind: "vulnology_rule_required",
      required_one_of: ["rule", "cwe"],
      minimal_required_fields: [...VULNOLOGY_MINIMAL_REQUIRED_FIELDS],
      policy_rules: [...VULNOLOGY_SUPPORTED_POLICY_RULES],
      mechanism_rules: [...VULNOLOGY_SUPPORTED_MECHANISM_RULES],
      supported_cwes: [...VULNOLOGY_SUPPORTED_CWES],
    };
  }
  if (isVulnologyEvidenceEmptyIssue(issue)) {
    return {
      kind: "vulnology_evidence_empty",
      minimal_required_fields: [...VULNOLOGY_MINIMAL_REQUIRED_FIELDS],
    };
  }
  if (issue.code === "invalid_value" && Array.isArray(issue.values)) {
    return {
      kind: "enum",
      values: [...issue.values],
      ...(isVulnologyEnumPath(path) ? { minimal_required_fields: [...VULNOLOGY_MINIMAL_REQUIRED_FIELDS] } : {}),
    };
  }
  if (isUtf8ByteLimitIssue(issue, operation, path)) {
    return {
      kind: "utf8_bytes_max",
      max: path === "summary" ? DONE_SUMMARY_MAX_BYTES : SEMANTIC_EVENT_PAYLOAD_MAX_BYTES,
    };
  }
  if (issue.code === "too_big" && issue.maximum !== undefined) {
    return { kind: issue.origin === "string" ? "max_length" : "max", max: Number(issue.maximum) };
  }
  if (issue.code === "too_small" && issue.minimum !== undefined) {
    return { kind: issue.origin === "string" ? "min_length" : "min", min: Number(issue.minimum) };
  }
  if (issue.code === "unrecognized_keys") return { kind: "unknown_field" };
  if (typeof issue.expected === "string") return { kind: "type", type: issue.expected };
  return { kind: "strict_contract" };
}

function isUtf8ByteLimitIssue(issue: ZodIssueLike, operation: string, path: string | undefined): boolean {
  const message = issue.message ?? "";
  return /UTF-8 bytes/i.test(message) || (operation === "mark_job_done" && path === "summary" && /exceed/i.test(message));
}

function sanitizedZodMessage(issue: ZodIssueLike, operation: string, path: string | undefined, expected: unknown): string {
  if (isPayloadFileExclusiveIssue(issue)) {
    return `payload_file 必须是唯一顶层字段。请将 ${path ?? "其他字段"} 放进 JSON 文件内部。本次拒绝只说明本次输入未执行。`;
  }
  if (isDuplicateDerivedFromIssue(issue)) {
    return `derived_from_finding_ids 存在重复 UUID（${path ?? "derived_from_finding_ids"}）；请去重后仅提交 1-8 条有效来源 Finding UUID 并重试。`;
  }
  if (isVulnologyRuleRequiredIssue(issue)) {
    return "vulnology 至少须提供 rule 或 cwe 之一（仅限 expected 列出的受支持枚举），并附非空 evidence 对象。本次拒绝不终止当前 Job。";
  }
  if (isVulnologyEvidenceEmptyIssue(issue)) {
    return "vulnology.evidence 不能为空对象；请按规则填写已核实的证据前提（可选附受管 cas_blob 或冻结源码 SHA-256 的 sources）。本次拒绝不终止当前 Job。";
  }
  if (issue.code === "invalid_value" && Array.isArray(issue.values)) {
    if (isVulnologyEnumPath(path)) {
      return `字段 ${path} 不在受支持的 Lean 4 枚举范围内（严禁自造规则名或不支持的 CWE）。请仅从 expected.values 选择受支持值，并保留非空 evidence 后重试；本次拒绝不终止当前 Job。`;
    }
    return `${INVALID_CONTROL_CONTRACT} 字段 ${path ?? "input"} 取值不在允许枚举范围内。`;
  }
  if (isUtf8ByteLimitIssue(issue, operation, path)) {
    const max = expected && typeof expected === "object" && "max" in expected
      ? Number((expected as { max: number }).max)
      : DONE_SUMMARY_MAX_BYTES;
    return `${operation}${path ? `.${path}` : ""} 超过 ${max} UTF-8 字节上限；请缩短后使用新的 Idempotency-Key 重试。`;
  }
  if (issue.code === "unrecognized_keys") {
    return `${INVALID_CONTROL_CONTRACT} 不允许未知字段。`;
  }
  if (issue.code === "too_small") {
    return `${INVALID_CONTROL_CONTRACT} 字段 ${path ?? "input"} 过短或为空。`;
  }
  if (issue.code === "invalid_type") {
    return `${INVALID_CONTROL_CONTRACT} 字段 ${path ?? "input"} 类型不匹配。`;
  }
  return `${INVALID_CONTROL_CONTRACT} 请按 expected 修正 ${path ?? "输入"} 后重试。`;
}

const INVALID_CONTROL_CONTRACT = "控制工具参数不符合严格契约；";

function nextActionFor(input: {
  category: RepairFeedbackCategory;
  code?: string;
  path?: string;
  expected?: unknown;
}): string {
  if (input.code === "pi_om_configuration_invalid") {
    return "停止此提案并交平台管理员修复 OM 配额配置；Agent 不得自行扩额或换 key 自动重试。配置修复后由宿主重新准入。";
  }
  if (input.code === "recovery_stale") {
    return "当前恢复 grant 已过时；用本 Hub 原冻结 grant 的引用/revision/evidence 提交 release_stale 并正常退出。不得用新投影扩大 grant；后续授权由 Scheduler 决定。";
  }
  if (input.code === "task_result_contract_missing") {
    return "停止提交 artifact.task_result：该前置条件由任务创建方在创建期冻结，Agent 改 payload 或换 Idempotency-Key 都不会成功。改用普通 Fact 记录本次有界结果（证据引用 + 限制），并按完成协议收口。";
  }
  if (input.code === "task_result_contract_invalid") {
    return "停止提交 artifact.task_result；已冻结契约无法由当前 Agent 修正。由任务创建方核对当前 TaskContract 并创建有效的新任务，保留本次事实与历史记录。";
  }
  if (input.code === "HANDLER_UNAVAILABLE") {
    return "平台运行时 handler 暂时不可用；使用同一 Idempotency-Key 重试，不要改写 payload。";
  }
  if (input.code === "HANDLER_FAILED") {
    return "平台执行失败且效果未知；先查询原回执和当前状态并对账，不得自动重试或换 key 重放。";
  }
  if (input.category === "transient_retryable") {
    return "等待 advertised retry_after_sec 后，使用同一 Idempotency-Key 重试。";
  }
  if (input.category === "unknown_external_effect") {
    return "停止自动重放；保留 effect id，交对账或人工处理。";
  }
  if (input.category === "permanent_failure") {
    return "不要重试此提案；先修复 Job 权限、状态或平台配置。";
  }
  if (input.code === "invalid_shared_asset_ref" || input.code === "shared_asset_sha256_mismatch") {
    return "请重新调用 list_shared_assets 查看本次冻结清单，成对复制同一条记录中的 version_id 和 content_sha256，修正后使用新的 Idempotency-Key 重新提交。";
  }
  if (input.code === "shared_asset_delivery_quota_exceeded") {
    return "本 Attempt 共享资产按需交付额度不足；只补取确需且在剩余额度内的候选文件，或利用已交付文件继续执行，本次拒绝不终止 Job。";
  }
  if (input.code === "shared_asset_storage_unavailable" || input.code === "SHARED_ASSET_STORAGE_UNAVAILABLE") {
    return "共享资产存储暂不可用且本次未产生外部交付；可稍后使用同一或新的 Idempotency-Key 重试，可选文件不可用时不阻塞其余工作。";
  }
  if (input.code === "shared_asset_delivery_unknown" || input.code === "SHARED_ASSET_DELIVERY_UNKNOWN") {
    return "该共享资产版本的交付结果尚未确认，严禁换新 Idempotency-Key 自动重放；请用原 receipt_key 查询只读对账结果或等待宿主对账。";
  }
  if (input.code === "graph_query_budget_exceeded") {
    return "收窄查询或改用 overview；不要试图一次拉全图。预算耗尽后停止 graph_query。";
  }
  if (input.code === "finding_evidence_insufficient" || input.code === "finding_impact_ungrounded") {
    return "按 expected 补齐可定位的实证证据引用（evidence_refs / artifact 句柄）或实证 observed_impact，勿将潜在假设冒充已发生结果；本次拒绝不终止当前 Job，修正后使用新的 Idempotency-Key 重新调用 emit_finding。";
  }
  if (input.expected && typeof input.expected === "object" && input.expected !== null && "kind" in input.expected) {
    const kind = (input.expected as { kind?: string }).kind;
    if (kind === "vulnology_rule_required") {
      return "从 expected.policy_rules、expected.mechanism_rules 或 expected.supported_cwes 选择受支持 rule/cwe，并保留非空 evidence 对象（正式证成另需受管 cas_blob 或冻结源码 SHA-256 的 sources），再用新的 Idempotency-Key 重新提交。本次拒绝不终止 Job。";
    }
    if (kind === "vulnology_evidence_empty") {
      return "补齐 vulnology.evidence 中已核实的结构化前提（不可为空对象或伪造布尔值），再用新的 Idempotency-Key 重新提交。本次拒绝不终止 Job。";
    }
    if (kind === "enum") {
      if (isVulnologyEnumPath(input.path)) {
        return `从 expected.values 选择受支持的 rule/cwe（若无对应机理规则可改用 finding.gate），确认 evidence 非空后用新的 Idempotency-Key 重新提交；本次拒绝不终止 Job。`;
      }
      return `将 ${input.path ?? "字段"} 改为 expected.values 中的允许值后，使用新的 Idempotency-Key 重新提交。`;
    }
  }
  if (input.expected && typeof input.expected === "object" && input.expected !== null && "kind" in input.expected
    && (input.expected as { kind?: string }).kind === "payload_file_exclusive") {
    return `外层仅保留 {"payload_file":"<relative-path>"}，将 ${input.path ?? "其他字段"} 写入该 JSON 文件顶层。若先前提交的结果仍未知，停止并对账，不得自动重试或换 key 重放。`;
  }
  if (input.expected && typeof input.expected === "object" && input.expected !== null && "kind" in input.expected
    && (input.expected as { kind?: string }).kind === "utf8_bytes_max") {
    const max = Number((input.expected as { max?: number }).max);
    return `将 ${input.path ?? "payload"} 缩短到最多 ${max} UTF-8 字节（或改走 payload_file / 拆分事件），然后使用新的 Idempotency-Key 重新提交。`;
  }
  return `按 expected 修正 ${input.path ?? "输入"} 后，使用新的 Idempotency-Key 重新提交。`;
}

export function repairFeedbackFromZodIssues(input: {
  operation: string;
  code: string;
  issues: readonly ZodIssueLike[];
  rawInput?: unknown;
  idempotency_key?: string;
}): RepairFeedback {
  const issue = input.issues[0] ?? {};
  const path = joinIssuePath(issue.path);
  const expected = expectedFromZodIssue(issue, input.operation, path);
  return buildRepairFeedback({
    category: "model_correctable",
    code: input.code,
    operation: input.operation,
    path,
    message: sanitizedZodMessage(issue, input.operation, path, expected),
    expected,
    observed_shape: describeObservedShape(valueAtPath(input.rawInput, path)),
    idempotency_key: input.idempotency_key,
    next_action: nextActionFor({ category: "model_correctable", code: input.code, path, expected }),
  });
}

export function repairFeedbackFromControlRejection(input: {
  operation: string;
  code: string;
  message: string;
  retryable?: boolean;
  /** Host/domain-owned classification, never copied from untrusted details. */
  category?: RepairFeedbackCategory;
  next_action?: string;
  statusCode?: number;
  path?: string;
  details?: Record<string, unknown>;
  rawInput?: unknown;
  idempotency_key?: string;
}): RepairFeedback {
  const category = input.category ?? repairCategoryForControlFailure(input);
  const expected = input.details && "expected" in input.details
    ? input.details.expected
    : category === "transient_retryable" && input.details
      ? { kind: "rate_limit", ...pickRateLimitShape(input.details) }
      : undefined;
  const observed = input.details && "observed_shape" in input.details
    ? input.details.observed_shape
    : input.rawInput !== undefined
      ? describeObservedShape(valueAtPath(input.rawInput, input.path))
      : undefined;
  return buildRepairFeedback({
    category,
    code: input.code,
    operation: input.operation,
    path: input.path,
    message: truncateMessage(input.message),
    expected,
    observed_shape: observed,
    idempotency_key: input.idempotency_key,
    next_action: input.next_action ?? nextActionFor({ category, code: input.code, path: input.path, expected }),
  });
}

function pickRateLimitShape(details: Record<string, unknown>): Record<string, unknown> {
  const shape: Record<string, unknown> = {};
  for (const key of ["retry_after_sec", "bucket", "limit", "window_seconds"] as const) {
    if (details[key] !== undefined) shape[key] = details[key];
  }
  return shape;
}

function truncateMessage(message: string): string {
  const stripped = message.replace(/^\[[a-z0-9_]+\]\s*/i, "").trim();
  return stripped.length <= 2000 ? stripped : `${stripped.slice(0, 1999)}…`;
}
