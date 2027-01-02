import type { RepairFeedbackCategory } from "@deepsonar/shared-types";
import { CHROME_RUNTIME_IMAGE_KEYS } from "./domains/role-runtime-snapshot/sandbox-limits.js";
import { redactErrorMessageForLog } from "./safe-error-log.js";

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
  supersedeRoundMismatch: "supersede_round_mismatch",
  supersedePlatformBlockerRequired: "supersede_platform_blocker_required",
  supersedeHumanReply: "supersede_human_reply",
  supersedeConfirmedFinding: "supersede_confirmed_finding",
  supersedeNotEligible: "supersede_not_eligible",
  supersedeConflictUnresolved: "supersede_conflict_unresolved",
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
  workspaceSnapshotBlobGcPending: "workspace_snapshot_blob_gc_pending",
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
  CONTROL_INPUT_ERROR_CODES.supersedeRoundMismatch,
  CONTROL_INPUT_ERROR_CODES.supersedePlatformBlockerRequired,
  CONTROL_INPUT_ERROR_CODES.supersedeHumanReply,
  CONTROL_INPUT_ERROR_CODES.supersedeConfirmedFinding,
  CONTROL_INPUT_ERROR_CODES.supersedeNotEligible,
  CONTROL_INPUT_ERROR_CODES.supersedeConflictUnresolved,
  CONTROL_INPUT_ERROR_CODES.invalidReferenceBudget,
  CONTROL_INPUT_ERROR_CODES.invalidSharedAssetRef,
  CONTROL_INPUT_ERROR_CODES.sharedAssetSha256Mismatch,
  CONTROL_INPUT_ERROR_CODES.sharedAssetDeliveryQuotaExceeded,
]);

export class ControlInputError extends Error {
  readonly code: ControlInputErrorCode;
  readonly path?: string;
  readonly details?: Record<string, unknown>;
  readonly repairCategory?: RepairFeedbackCategory;
  readonly nextAction?: string;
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
    options?: {
      repairCategory?: RepairFeedbackCategory;
      nextAction?: string;
      retryable?: boolean;
    },
  ) {
    super(`[${code}] ${message}`);
    this.name = "ControlInputError";
    this.code = code;
    this.path = path;
    this.details = details;
    this.repairCategory = options?.repairCategory;
    this.nextAction = options?.nextAction;
    this.retryable = options?.retryable ?? AGENT_CORRECTABLE_CONTROL_CODES.has(code);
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

// Plan 任务只能指定角色和镜像，不能提示 Hub 提交不存在的 model_ref 字段。
export function planModelUnavailable(taskPath: string): ControlInputError {
  return new ControlInputError(CONTROL_INPUT_ERROR_CODES.invalidModel,
    "所选角色的模型正在冷却，没有可用的同池账号。", `${taskPath}.role`,
    { expected: { kind: "available_provider_model", cause_code: "provider_credential_health_unavailable" } },
    { repairCategory: "model_correctable", retryable: true,
      nextAction: "请改用有可用模型的已授权角色，或等待冷却结束后用新的幂等键重新提交计划。" });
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

const SNAPSHOT_REPAIR_CATEGORIES: ReadonlySet<RepairFeedbackCategory> = new Set([
  "model_correctable",
  "permanent_failure",
  "transient_retryable",
]);

const MODEL_CATALOG_MISMATCH_CODES: ReadonlySet<string> = new Set([
  "model_not_in_catalog",
  "model_allowlist_unconfigured",
  "MODEL_CATALOG_MISMATCH",
]);

const SNAPSHOT_MESSAGE_MAX = 300;
const SNAPSHOT_CAUSE_MAX_DEPTH = 8;

type StructuredRepairLike = {
  category?: unknown;
  next_action?: unknown;
  path?: unknown;
  message?: unknown;
  code?: unknown;
};

function safeSnapshotMessage(raw: unknown, fallback = "快照配置校验失败"): string {
  const text = typeof raw === "string" ? raw : raw instanceof Error ? raw.message : String(raw ?? "");
  const redacted = redactErrorMessageForLog(text).replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  if (!redacted) return fallback;
  return redacted.length <= SNAPSHOT_MESSAGE_MAX ? redacted : `${redacted.slice(0, SNAPSHOT_MESSAGE_MAX - 1)}…`;
}

function safeRepairCategory(value: unknown): RepairFeedbackCategory {
  return typeof value === "string" && SNAPSHOT_REPAIR_CATEGORIES.has(value as RepairFeedbackCategory)
    ? (value as RepairFeedbackCategory)
    : "model_correctable";
}

function safeNextAction(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = redactErrorMessageForLog(value).replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 240) : undefined;
}

function asStructuredRepair(value: unknown): StructuredRepairLike | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as StructuredRepairLike;
  if (typeof rec.category !== "string" || typeof rec.code !== "string" || typeof rec.message !== "string") {
    return null;
  }
  return rec;
}

/**
 * 严格白名单将 Hub 快照解析里的已知可定位配置/目录/约束错误转换为受控 ControlInputError。
 * 未知异常（如 DB 死锁 40P01、TypeError、网络故障等）一律返回 null，绝不伪装为 4xx 输入错误。
 */
export function classifyHubSnapshotControlError(
  error: unknown,
  options: {
    intentPathPrefix: string;
    allowedImageKeys?: readonly string[];
    allowedAgentClis?: readonly string[];
    allowedProviders?: readonly string[];
    roleName?: string;
  },
): ControlInputError | null {
  if (error instanceof ControlInputError) return error;
  const prefix = options.intentPathPrefix;
  if (isHubRuntimeImageResolutionError(error)) {
    return invalidRuntimeImage(`${prefix}.runtime_image_key`, options.allowedImageKeys);
  }

  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; current && depth < SNAPSHOT_CAUSE_MAX_DEPTH && !seen.has(current); depth += 1) {
    seen.add(current);
    if (typeof current === "object") {
      const rec = current as {
        name?: unknown;
        code?: unknown;
        message?: unknown;
        catalog?: unknown;
        repair?: unknown;
        cause?: unknown;
      };
      const name = typeof rec.name === "string" ? rec.name : "";
      // SnapshotUnresolvableError 仅是外层信封（会拷贝 cause 的 repair/code 但不含 catalog 等域字段），必须下钻至真实 cause。
      if (name === "SnapshotUnresolvableError") {
        current = rec.cause;
        continue;
      }
      const errCode = typeof rec.code === "string" ? rec.code : "";
      if (name === "ChromeRuntimeEgressRequiredError" || errCode === "chrome_runtime_egress_required") {
        // 先过滤画布策略不允许的 Chrome 镜像，再截断上限；空集合时省略 allowed。
        const eligibleAllowedImageKeys = (options.allowedImageKeys ?? [])
          .filter((key) => !CHROME_RUNTIME_IMAGE_KEYS.has(key))
          .slice(0, 30);
        return new ControlInputError(
          CONTROL_INPUT_ERROR_CODES.invalidRuntimeImage,
          safeSnapshotMessage(rec.message, "所选 Chrome 运行镜像需要画布开启 network_policy.allow_egress=true。"),
          `${prefix}.runtime_image_key`,
          {
            expected: {
              kind: "runtime_image_network_policy",
              cause_code: "chrome_runtime_egress_required",
              required_canvas_policy: "network_policy.allow_egress=true",
              ...(eligibleAllowedImageKeys.length > 0 ? { allowed: eligibleAllowedImageKeys } : {}),
            },
          },
          {
            repairCategory: "model_correctable",
            retryable: true,
            nextAction: "当前画布未开启 network_policy.allow_egress=true；请改选非 Chrome 运行镜像后重试，或向人工申请开启画布外网权限。",
          },
        );
      }
      const repair = asStructuredRepair(rec.repair);

      if (
        repair
        && (name === "ModelCatalogMismatchError" || MODEL_CATALOG_MISMATCH_CODES.has(errCode))
      ) {
        const category = safeRepairCategory(repair.category);
        const catalog = Array.isArray(rec.catalog)
          ? rec.catalog.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 30)
          : [];
        const causeCode = MODEL_CATALOG_MISMATCH_CODES.has(errCode) ? errCode : String(repair.code);
        return new ControlInputError(
          CONTROL_INPUT_ERROR_CODES.invalidModel,
          safeSnapshotMessage(repair.message, "所选模型不在 Provider 可用目录中。"),
          `${prefix}.model_ref`,
          {
            expected: {
              kind: "model_catalog",
              cause_code: causeCode,
              ...(catalog.length > 0 ? { allowed: catalog } : {}),
            },
          },
          {
            repairCategory: category,
            nextAction: safeNextAction(repair.next_action),
            retryable: category !== "permanent_failure",
          },
        );
      }

      if ((name === "ProviderCredentialResolveError" || name === "ModelCoolingDownError") && errCode && repair) {
        const category = safeRepairCategory(repair.category);
        const repairPath = typeof repair.path === "string" ? repair.path : "";
        if (repairPath === "model_ref" && errCode === "provider_credential_health_unavailable" && prefix.startsWith("plan.tasks")) {
          return planModelUnavailable(prefix);
        }
        const target = repairPath === "model_ref"
          ? { code: CONTROL_INPUT_ERROR_CODES.invalidModel, path: `${prefix}.model_ref` }
          : repairPath === "agent_cli"
            ? { code: CONTROL_INPUT_ERROR_CODES.invalidAgentCli, path: `${prefix}.agent_cli` }
            : { code: CONTROL_INPUT_ERROR_CODES.invalidCredential, path: `${prefix}.provider` };
        return new ControlInputError(
          target.code,
          safeSnapshotMessage(repair.message, "当前项目没有可用的 Provider 凭据。"),
          target.path,
          {
            expected: {
              kind: "provider_credential_resolution",
              cause_code: errCode,
              ...(options.allowedProviders && options.allowedProviders.length > 0
                ? { allowed_providers: options.allowedProviders.slice(0, 20) }
                : {}),
            },
          },
          {
            repairCategory: category,
            nextAction: safeNextAction(repair.next_action),
            retryable: category !== "permanent_failure",
          },
        );
      }

      if (name === "UnsupportedAgentRuntimeProfileError" || errCode === "unsupported_config") {
        return new ControlInputError(
          CONTROL_INPUT_ERROR_CODES.invalidPayload,
          safeSnapshotMessage(rec.message, "当前 Agent 运行配置不受支持。"),
          prefix,
          {
            expected: {
              kind: "supported_agent_runtime_profile",
              cause_code: "unsupported_config",
            },
          },
          {
            repairCategory: "model_correctable",
            retryable: true,
          },
        );
      }

      const rawMessage = typeof rec.message === "string" ? rec.message : "";
      if (rawMessage) {
        const safeMsg = safeSnapshotMessage(rawMessage);
        if (/未注册的 Agent 角色:/u.test(rawMessage)) {
          return invalidRole(options.roleName ?? "unknown", `${prefix}.role`);
        }
        if (/未知 agent_cli|不在本项目已启用白名单内|仅支持 pi \/ dsh|已移除的 Agent CLI/u.test(rawMessage)) {
          return invalidAgentCli(`${prefix}.agent_cli`, options.allowedAgentClis);
        }
        if (/不在本项目已启用 Provider 白名单内|需要可用的 LLM Provider|属于其他项目，不能用于本项目|Credential .+ 不可用|不兼容.*Provider|独占绑定|不支持的 Provider/u.test(rawMessage)) {
          return invalidCredential(`${prefix}.provider`, options.allowedProviders);
        }
        if (/^cli capability unavailable \(/u.test(rawMessage)) {
          return new ControlInputError(
            CONTROL_INPUT_ERROR_CODES.invalidPayload,
            safeMsg,
            `${prefix}.cli_capability_ids`,
          );
        }
        if (/^component_materialization_failed \(|^PI_EXTENSION_|^PI_OM_SOURCE_|未注册的 Pi 扩展|Pi 扩展 .+ 与镜像 .+ 不兼容/u.test(rawMessage)) {
          return new ControlInputError(
            CONTROL_INPUT_ERROR_CODES.invalidPayload,
            safeMsg,
            `${prefix}.pi_extension_ids`,
          );
        }
        if (/^taskPromptOverride exceeds |^role_definition and role_prompt are mutually exclusive$/u.test(rawMessage)) {
          return new ControlInputError(
            CONTROL_INPUT_ERROR_CODES.invalidPayload,
            safeMsg,
            `${prefix}.role_prompt`,
          );
        }
        if (/不在本项目可用 Skill 源集合内|RoleConfig\.modules_json 必须是字符串数组/u.test(rawMessage)) {
          return new ControlInputError(
            CONTROL_INPUT_ERROR_CODES.invalidPayload,
            safeMsg,
            `${prefix}.role`,
          );
        }
      }

      current = rec.cause;
      continue;
    }
    break;
  }

  return null;
}

export function controlInputRejectionFields(error: ControlInputError): {
  statusCode: 409 | 422 | 503;
  errorCode: ControlInputErrorCode;
  retryable: boolean;
  category?: RepairFeedbackCategory;
  next_action?: string;
  path?: string;
  details?: Record<string, unknown>;
} {
  if (error.details?.accepted_terminal) {
    return {
      statusCode: error.retryable ? 422 : 409,
      errorCode: error.code,
      retryable: false,
      category: "permanent_failure",
      next_action: "终态提案已接受；停止提交冲突终态，等待原提案结算并读取当前状态。",
      ...(error.path ? { path: error.path } : {}),
      ...(error.details ? { details: error.details } : {}),
    };
  }
  const category = error.repairCategory;
  const statusCode = category === "transient_retryable"
    ? 503
    : category === "permanent_failure"
      ? 409
      : error.retryable
        ? 422
        : 409;
  const retryable = category === "transient_retryable"
    ? true
    : category === "permanent_failure"
      ? false
      : error.retryable;
  return {
    statusCode,
    errorCode: error.code,
    retryable,
    ...(category ? { category } : {}),
    ...(error.nextAction ? { next_action: error.nextAction } : {}),
    ...(error.path ? { path: error.path } : {}),
    ...(error.details ? { details: error.details } : {}),
  };
}

export function invalidVerification(message: string, path = "verification"): ControlInputError {
  return new ControlInputError(CONTROL_INPUT_ERROR_CODES.invalidVerification, message, path);
}
