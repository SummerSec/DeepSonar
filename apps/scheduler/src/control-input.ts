/** Stable business errors for inputs crossing the Agent/Scheduler boundary. */
export const CONTROL_INPUT_ERROR_CODES = {
  invalidPayload: "invalid_payload",
  planStale: "plan_stale_revision",
  hubDecisionRevisionConflict: "hub_decision_revision_conflict",
  graphQueryCursorGap: "graph_query_cursor_gap",
  planContext: "plan_context_required",
  planBudget: "plan_budget_exhausted",
  planUnproven: "plan_completion_unproven",
  planSource: "plan_source_unavailable",
  planUnknownEffect: "plan_unknown_effect",
  recoveryNotAuthorized: "recovery_not_authorized",
  recoveryPaused: "recovery_paused",
  recoveryStale: "recovery_stale",
  recoveryInactive: "recovery_inactive",
  targetAuthorizationGrantInvalid: "target_authorization_grant_invalid",
  unknownField: "unknown_field",
  unknownTool: "unknown_tool",
  toolNotAllowed: "tool_not_allowed",
  duplicateToolCall: "duplicate_tool_call",
  toolLimit: "tool_limit",
  invalidEvent: "invalid_event",
  invalidNodeRef: "invalid_node_ref",
  invalidFindingRef: "invalid_finding_ref",
  invalidRole: "invalid_role",
  invalidRuntimeImage: "invalid_runtime_image",
  invalidAgentCli: "invalid_agent_cli",
  invalidCredential: "invalid_credential",
  invalidModel: "invalid_model",
  runtimeImageNotReady: "runtime_image_not_ready",
  piOmConfigurationInvalid: "pi_om_configuration_invalid",
  invalidVerification: "invalid_verification",
  findingEvidenceInsufficient: "finding_evidence_insufficient",
  findingImpactUngrounded: "finding_impact_ungrounded",
  invalidProgress: "invalid_progress",
  invalidDone: "invalid_done",
  invalidHuman: "invalid_human",
  jobNotRunning: "job_not_running",
  forbiddenControlFile: "forbidden_control_file",
  invalidReferenceBudget: "invalid_reference_budget",
  invalidSharedAssetRef: "invalid_shared_asset_ref",
  sharedAssetSha256Mismatch: "shared_asset_sha256_mismatch",
  sharedAssetDeliveryQuotaExceeded: "shared_asset_delivery_quota_exceeded",
  sharedAssetUnavailable: "shared_asset_unavailable",
  sharedAssetRequestForbidden: "shared_asset_request_forbidden",
  sharedAssetOnDemandUnsupported: "shared_asset_on_demand_unsupported",
  sharedAssetDeliveryUnknown: "shared_asset_delivery_unknown",
  sharedAssetStorageUnavailable: "shared_asset_storage_unavailable",
  // 宿主冻结的前置条件缺失，不是 Agent 能通过改写 payload 补齐的输入错误。
  taskResultContractMissing: "task_result_contract_missing",
  taskResultContractInvalid: "task_result_contract_invalid",
} as const;

export type ControlInputErrorCode = (typeof CONTROL_INPUT_ERROR_CODES)[keyof typeof CONTROL_INPUT_ERROR_CODES];

export function controlInputCodeForOperation(operation: string): ControlInputErrorCode {
  if (operation === "emit_progress") return CONTROL_INPUT_ERROR_CODES.invalidProgress;
  if (operation === "mark_job_done") return CONTROL_INPUT_ERROR_CODES.invalidDone;
  if (operation === "request_human") return CONTROL_INPUT_ERROR_CODES.invalidHuman;
  return CONTROL_INPUT_ERROR_CODES.invalidPayload;
}

export const INVALID_NODE_REF_MESSAGE =
  "Hub 图引用必须使用当前画布 YAML 中 root/fact/finding 节点的 canonical UUID（YAML root_id 的值）；禁止字段名 root_id、别名或占位符。";

export const INVALID_REFERENCE_BUDGET_MESSAGE =
  "Hub 图引用数量超过平台限制；请减少每个 from 列表或整个决策中的唯一引用数量。";

export const INVALID_PAYLOAD_MESSAGE = "控制工具参数不符合严格契约；请修正字段、类型、枚举或长度后重试。";

/** Describe an untrusted value without copying its contents into host errors. */
function inputShape(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `array(length=${value.length})`;
  switch (typeof value) {
    case "string":
      return `string(length=${value.length})`;
    case "number":
    case "boolean":
    case "bigint":
    case "symbol":
    case "function":
    case "undefined":
      return typeof value;
    default:
      return "object";
  }
}

/** Host-side control validation the Worker can usually fix by retrying the tool. */
const AGENT_CORRECTABLE_CONTROL_CODES: ReadonlySet<ControlInputErrorCode> = new Set([
  CONTROL_INPUT_ERROR_CODES.invalidPayload,
  CONTROL_INPUT_ERROR_CODES.planStale,
  CONTROL_INPUT_ERROR_CODES.hubDecisionRevisionConflict,
  CONTROL_INPUT_ERROR_CODES.graphQueryCursorGap,
  CONTROL_INPUT_ERROR_CODES.recoveryStale,
  CONTROL_INPUT_ERROR_CODES.planContext,
  CONTROL_INPUT_ERROR_CODES.planBudget,
  CONTROL_INPUT_ERROR_CODES.planUnproven,
  CONTROL_INPUT_ERROR_CODES.planSource,
  CONTROL_INPUT_ERROR_CODES.unknownField,
  CONTROL_INPUT_ERROR_CODES.duplicateToolCall,
  CONTROL_INPUT_ERROR_CODES.toolLimit,
  CONTROL_INPUT_ERROR_CODES.invalidEvent,
  CONTROL_INPUT_ERROR_CODES.invalidNodeRef,
  CONTROL_INPUT_ERROR_CODES.invalidFindingRef,
  CONTROL_INPUT_ERROR_CODES.invalidRole,
  CONTROL_INPUT_ERROR_CODES.invalidRuntimeImage,
  CONTROL_INPUT_ERROR_CODES.invalidAgentCli,
  CONTROL_INPUT_ERROR_CODES.invalidCredential,
  CONTROL_INPUT_ERROR_CODES.invalidModel,
  CONTROL_INPUT_ERROR_CODES.runtimeImageNotReady,
  CONTROL_INPUT_ERROR_CODES.invalidVerification,
  CONTROL_INPUT_ERROR_CODES.findingEvidenceInsufficient,
  CONTROL_INPUT_ERROR_CODES.findingImpactUngrounded,
  CONTROL_INPUT_ERROR_CODES.invalidProgress,
  CONTROL_INPUT_ERROR_CODES.invalidDone,
  CONTROL_INPUT_ERROR_CODES.invalidHuman,
  CONTROL_INPUT_ERROR_CODES.invalidReferenceBudget,
  CONTROL_INPUT_ERROR_CODES.invalidSharedAssetRef,
  CONTROL_INPUT_ERROR_CODES.sharedAssetSha256Mismatch,
  CONTROL_INPUT_ERROR_CODES.sharedAssetDeliveryQuotaExceeded,
]);

export class ControlInputError extends Error {
  readonly code: ControlInputErrorCode;
  readonly path?: string;
  readonly details?: Record<string, unknown>;
  /**
   * When true, the real-agent driver must surface the message to the Worker and
   * continue the run (do not convert into fatal "语义事件处理失败").
   * Fail-closed codes (tool_not_allowed, job_not_running, forbidden_control_file)
   * stay non-retryable.
   */
  readonly retryable: boolean;

  constructor(
    code: ControlInputErrorCode,
    message: string,
    path?: string,
    details?: Record<string, unknown>,
  ) {
    super(`[${code}] ${message}`);
    this.name = "ControlInputError";
    this.code = code;
    this.path = path;
    this.details = details;
    this.retryable = AGENT_CORRECTABLE_CONTROL_CODES.has(code);
  }
}

export function invalidNodeReference(path: string, value: unknown): ControlInputError {
  return new ControlInputError(
    CONTROL_INPUT_ERROR_CODES.invalidNodeRef,
    `${INVALID_NODE_REF_MESSAGE} 字段 ${path} 收到类型 ${inputShape(value)}，请使用 canonical UUID。`,
    path,
  );
}

export function invalidReferenceBudget(path: string, count: number, limit: number): ControlInputError {
  return new ControlInputError(
    CONTROL_INPUT_ERROR_CODES.invalidReferenceBudget,
    `${INVALID_REFERENCE_BUDGET_MESSAGE} 字段 ${path} 收到 ${count} 项，最多 ${limit} 项。`,
    path,
  );
}

export function invalidControlPayload(message = INVALID_PAYLOAD_MESSAGE, path?: string): ControlInputError {
  return new ControlInputError(CONTROL_INPUT_ERROR_CODES.invalidPayload, message, path);
}

export function unknownControlField(path: string): ControlInputError {
  return new ControlInputError(
    CONTROL_INPUT_ERROR_CODES.unknownField,
    `${INVALID_PAYLOAD_MESSAGE} 不允许未知字段。`,
    path,
  );
}

export function invalidRole(role: unknown, path = "role", allowed?: readonly string[]): ControlInputError {
  // Shape only — never echo the untrusted role token (may be secret-like or prompt injection).
  const allowHint =
    allowed && allowed.length > 0
      ? ` 允许的 name：${allowed.join(", ")}。`
      : " 请使用 list_available_roles 返回的 name。";
  return new ControlInputError(
    CONTROL_INPUT_ERROR_CODES.invalidRole,
    `Hub 角色必须来自本轮 list_available_roles，字段 ${path} 收到类型 ${inputShape(role)}。${allowHint}`,
    path,
  );
}

export function runtimeImageNotReady(
  path: string,
  details: {
    image_key: string;
    readiness: "preparing" | "unavailable" | "error";
    preparing: boolean;
    error_code: string | null;
    error: string | null;
    task_id: string | null;
    checked_at: string;
  },
): ControlInputError {
  const message = details.readiness === "preparing"
    ? `运行镜像正在准备，请稍后重试：${details.image_key}`
    : `运行镜像当前不可用：${details.image_key}`;
  return new ControlInputError(
    CONTROL_INPUT_ERROR_CODES.runtimeImageNotReady,
    message,
    path,
    details,
  );
}

export function invalidRuntimeImage(path = "runtime_image_key", allowed?: readonly string[]): ControlInputError {
  // Shape only — never echo the untrusted image token back to the sandbox.
  const allowHint =
    allowed && allowed.length > 0
      ? ` 本轮可选 image_key：${allowed.join(", ")}。`
      : " 请使用 list_available_runtime_images 返回的 image_key。";
  return new ControlInputError(
    CONTROL_INPUT_ERROR_CODES.invalidRuntimeImage,
    `Hub 运行镜像必须来自本轮 list_available_runtime_images 的市场 image_key（项目已启用、存在可信版本、且与该角色 CLI 兼容），字段 ${path} 不合法、不在可选集合或与角色 CLI 不兼容。${allowHint}`,
    path,
  );
}

export function invalidAgentCli(path = "agent_cli", allowed?: readonly string[]): ControlInputError {
  const allowHint = allowed && allowed.length > 0
    ? ` 允许值：${allowed.slice(0, 20).join(", ")}${allowed.length > 20 ? "…" : ""}。`
    : " 请使用 list_available_agent_clis 返回的 agent_cli。";
  return new ControlInputError(
    CONTROL_INPUT_ERROR_CODES.invalidAgentCli,
    `Hub Agent CLI 必须来自本轮 list_available_agent_clis（项目已启用白名单），字段 ${path} 不合法或不在可选集合。${allowHint}`,
    path,
    allowed && allowed.length > 0 ? { allowed: allowed.slice(0, 50) } : undefined,
  );
}

export function invalidCredential(path = "provider", allowed?: readonly string[]): ControlInputError {
  const allowHint = allowed && allowed.length > 0
    ? ` 允许 provider 共 ${allowed.length} 个：${allowed.slice(0, 20).join(", ")}${allowed.length > 20 ? "…" : ""}。`
    : " 请使用 list_available_providers 返回的 provider 字段（禁止提交 credential/account UUID）。";
  return new ControlInputError(
    CONTROL_INPUT_ERROR_CODES.invalidCredential,
    `Hub Provider 插件必须来自本轮 list_available_providers（项目已启用且 active），字段 ${path} 不合法或不在可选集合。${allowHint}`,
    path,
    allowed && allowed.length > 0 ? { allowed: allowed.slice(0, 50) } : undefined,
  );
}

export function invalidModel(path = "model_ref", allowed?: readonly string[]): ControlInputError {
  const hint = allowed && allowed.length > 0
    ? ` 可选模型：${allowed.slice(0, 30).join(", ")}${allowed.length > 30 ? "…" : ""}。`
    : " 请使用本轮 list_available_providers 返回的 model_ref。";
  return new ControlInputError(
    CONTROL_INPUT_ERROR_CODES.invalidModel,
    `Hub 模型必须来自本轮 Provider capability catalog，字段 ${path} 不合法或不兼容。${hint}`,
    path,
    allowed && allowed.length > 0 ? { allowed: allowed.slice(0, 50) } : undefined,
  );
}

const HUB_RUNTIME_IMAGE_RESOLUTION_RE =
  /AGENT_CLI_IMAGE_INCOMPATIBLE|没有可用的可信运行镜像|runtime image binding has no matching|trusted runtime image binding has no consistent immutable/i;

/** 冻快照失败里属于镜像/CLI 兼容的部分，应映射为 invalid_runtime_image 而不是 500。 */
export function isHubRuntimeImageResolutionError(error: unknown): boolean {
  for (let current: unknown = error; current; current = current instanceof Error ? current.cause : undefined) {
    const message = current instanceof Error ? current.message : String(current);
    if (HUB_RUNTIME_IMAGE_RESOLUTION_RE.test(message)) return true;
  }
  return false;
}

export function invalidVerification(message: string, path = "verification"): ControlInputError {
  return new ControlInputError(CONTROL_INPUT_ERROR_CODES.invalidVerification, message, path);
}
