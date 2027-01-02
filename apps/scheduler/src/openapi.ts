import { VerificationMetadataChange } from "./verify-metadata.js";
import { ProjectKnowledgeRetirementPatch, ProjectKnowledgeRetirementResponse } from "./settings-validation.js";
/**
 * DeepSonar HTTP API OpenAPI 3 文档（机器可读 schema）。
 * 端点：GET /openapi.json、GET /schema（同源）、GET /schema.md（人类可读摘要）。
 * 与 skills/deepsonar-management/references/api.md 对齐；改路由时请同步更新本文件与该 md。
 */
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { assetCorrection, assetDelete, assetDetails, assetDirectory, assetPolicyResponses, assetRetentionSweep, assetUpdate, assetUpload, assetVersion } from "./domains/shared-assets/management-contract.js";
import {
  AttemptFailureCode, AttemptRecovery, DeviceLeaseReleaseResponse, HumanRequestGuidance, LLM_PROVIDER_PROTOCOLS, MAX_PROVIDER_CONCURRENCY,
  SharedAssetInputsList, TaskContract, TaskGoalReviewRequest, FindingVerifyStatusBody, VulnologyOverrideBody,
  RuntimeToolRequestStatusSchema, SupportToolRequestBody, SupportToolRequestResponse,
} from "@deepsonar/shared-types";
import { PlanGoalReviewBinding } from "./domains/plan-protocol/criterion-model.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_SCOPES } from "./auth.js";
import { config } from "./config.js";
import { INVALID_PAYLOAD, MAX_ISSUE_PATH_LENGTH } from "./http-validation-error.js";
import { FINDING_DISPOSITIONS } from "./finding-disposition.js";
import { PLATFORM_EXPORT_MODULES, PlatformExportPreset } from "./transfer/export-request.js";
import { RUNTIME_IMAGE_REGISTRY_CHANNELS } from "./runtime-image-registry-contract.js";
import { CanvasDetailResponseSchema, CanvasWaitAttributionSchema, LatestFinishedJobSchema, UnfinishedTaskDiagnosticSchema } from "./domains/canvas/openapi.js";
import { retainedKinds } from "./domains/project-task/retry-retention.js";
import { KNOWLEDGE_MANAGEMENT_OPERATIONS } from "./domains/project-knowledge/openapi.js";
import { PROGRAM_ELIGIBILITY_OPERATIONS, PROGRAM_ELIGIBILITY_OPENAPI_SCHEMAS } from "./domains/program-eligibility/openapi.js";
import { FINDING_RELATION_OPERATIONS, FINDING_RELATION_SCHEMAS } from "./domains/project-finding-research/relation-openapi.js";
import { FINDING_QUALITY_OPERATIONS, FINDING_QUALITY_SCHEMAS } from "./domains/project-finding-research/quality-openapi.js";
import { DELIVERY_AUTOMATION_OPERATIONS } from "./domains/delivery-automation/openapi.js";
import { PROJECT_GOAL_AUTOPILOT_OPENAPI_SCHEMAS, PROJECT_GOAL_AUTOPILOT_OPERATIONS } from "./domains/project-goal-autopilot/openapi.js";
import {
  REJECTED_COMPLETION_CAUSES,
  WAITING_CATEGORIES,
  WAITING_CLASSIFICATION_STATUSES,
} from "./domains/job-control/recovery-diagnostics.js";

const AttemptDiagnosticProperties = {
  failure_reason: { type: "string", nullable: true, enum: [...AttemptFailureCode.options, null],
    description: "单次执行的结构化失败分类。other 表示现有记录未确认具体原因，非失败执行为 null。" },
  recovery: { type: "string", nullable: true, enum: [...AttemptRecovery.options, null],
    description: "重试方式与执行结果分别记录。准备重试和准入延期为 auto_provision_retry，auto_retry 包括有调度证据的重试、布尔交接标记与同次原因一致的验证回落，以及有调度器成功审计且精确绑定直接后继的原生只读摘要续做。交接证据冲突或缺失时不推断已交接。人工重跑必须有指向本次失败与直接后继的审计。尚未记录到后续执行为 none，有后续执行但来源未确认为 unknown，非失败执行为 null。" },
};

const TaskContractFeedbackSchema = {
  type: "object",
  required: ["code", "path", "message", "suggestion"],
  properties: {
    code: { type: "string" }, path: { type: "string" },
    message: { type: "string" }, suggestion: { type: "string" },
  },
};
const TaskContractFeedbackListSchema = { type: "array", items: TaskContractFeedbackSchema };

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 尝试定位仓库内 Management Skill 的 api.md */
export function resolveApiMarkdownPath(): string | null {
  const candidates = [
    path.resolve(HERE, "../../../skills/deepsonar-management/references/api.md"),
    path.resolve(process.cwd(), "skills/deepsonar-management/references/api.md"),
    path.resolve(process.cwd(), "../../skills/deepsonar-management/references/api.md"),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

export function loadApiMarkdown(): string | null {
  const p = resolveApiMarkdownPath();
  if (!p) return null;
  return readFileSync(p, "utf8");
}

type HttpMethod = "get" | "post" | "put" | "patch" | "delete";

export interface Op {
  method: HttpMethod;
  path: string;
  summary: string;
  description?: string;
  scope?: string | null; // null = 豁免鉴权
  tags: string[];
  body?: Record<string, unknown>;
  bodyContentType?: string;
  query?: Record<string, unknown>;
  requiredQuery?: readonly string[];
  headers?: Record<string, unknown>;
  requiredHeaders?: readonly string[];
  responses?: Record<string, unknown>;
  successStatus?: "200" | "201" | "202";
}

const ErrorSchema = {
  type: "object",
  properties: {
    error: { type: "string", description: "人类可读错误信息" },
    error_code: { type: "string", description: "稳定机器可读错误代码（若该错误提供）" },
  },
  required: ["error"],
};

const InvalidPayloadResponse = {
  description: "请求格式无效，只返回出错字段的路径和校验码。",
  content: { "application/json": { schema: {
    type: "object",
    additionalProperties: false,
    required: ["error", "error_code", "issues"],
    properties: {
      error: { type: "string", enum: ["invalid request"] },
      error_code: { type: "string", enum: [INVALID_PAYLOAD] },
      issues: { type: "array", items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "code"],
        properties: { path: { type: "string", maxLength: MAX_ISSUE_PATH_LENGTH }, code: { type: "string" } },
      } },
    },
  } } },
};

const SnapshotConflictProperties = {
  stale_fields: { type: "array", items: { type: "string" } },
  resolution_error: { type: "string" },
  next_action: { type: "string" },
  repair: { type: "object", additionalProperties: true },
};
const SnapshotConflictResponse = {
  description: "当前角色与凭据不匹配时返回 SNAPSHOT_STALE，stale_fields 包含 current_snapshot_unresolvable，next_action 为 fix-current-configuration。",
  content: { "application/json": { schema: {
    ...ErrorSchema, properties: { ...ErrorSchema.properties, ...SnapshotConflictProperties },
  } } },
};

const TaskRetentionProperties = {
  ...ErrorSchema.properties,
  retained: {
    type: "object", additionalProperties: { type: "integer", minimum: 1 },
    description: "仅返回非零计数。quality_observations 为质量观测数，external_duplicates 为本次清理范围外的重复处置数，external_jobs 和 external_reports 为外部执行和报告引用数。",
  },
  retained_kinds: { type: "array", items: { type: "string", enum: retainedKinds } },
  retained_reason: { type: "string", enum: ["device_history", "governance_records"] },
  next_action: { type: "string" },
};
const TaskConflictResponse = {
  description: "操作冲突。保留记录阻止清理时返回 TASK_DELETE_KNOWLEDGE_RETAINED、分类、计数与下一步。",
  content: { "application/json": { schema: { ...ErrorSchema, properties: TaskRetentionProperties } } },
};

const AssetReadErrors = {
  "409": { description: "资产状态不允许查阅、读取中换版，或原件与记录的长度、SHA-256 不一致", content: { "application/json": { schema: ErrorSchema } } },
  "503": { description: "原件暂时不可用、读取繁忙（asset_read_busy）或平台维护中，可稍后重试", content: { "application/json": { schema: ErrorSchema } } },
};
const AssetContentResponses = {
  "200": {
    description: "校验后的完整文件，按版本记录的媒体类型作为附件返回",
    headers: { "X-Shared-Asset-Version-Id": { description: "本次下载的不可变版本标识", schema: { type: "string", format: "uuid" } } },
    content: { "*/*": { schema: { type: "string", format: "binary" } } },
  },
  ...AssetReadErrors,
};
const AttachmentReadDescription = "同时需要 tasks:read 与 assets:read。按画布、消息、版本三者的关联复查发送时的项目附件。允许原引用读取归档版本，隔离时拒绝。按块核对完整文件的长度和 SHA-256，发送前复查资产状态。";
const AttachmentPreviewSchema = {
  type: "object", additionalProperties: false,
  required: ["filename", "version_id", "version", "content_sha256", "content_type", "total_bytes", "previewable", "format", "truncated", "preview_bytes", "reason", "content"],
  properties: {
    filename: { type: "string" }, version_id: { type: "string", format: "uuid" }, version: { type: "integer", minimum: 1 },
    content_sha256: { type: "string", pattern: "^[0-9a-f]{64}$" }, content_type: { type: "string" }, total_bytes: { type: "integer", minimum: 0 },
    previewable: { type: "boolean" }, format: { type: "string", enum: ["text", "markdown", "json", "binary"] },
    truncated: { type: "boolean" }, preview_bytes: { type: "integer", minimum: 0 },
    reason: { type: "string", nullable: true }, content: { type: "string", nullable: true },
  },
};

const WaitingClassificationSignalsSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "unresolved_effect_count",
    "unresolved_effect_kinds",
    "human_subject_kind",
    "rejected_completion_count",
    "rejected_completion_verified",
    "rejected_completion_cause",
    "rejected_completion_error_codes",
    "platform_recovery_failed",
    "completion_accepted",
    "plan_objective_stopped",
  ],
  properties: {
    unresolved_effect_count: { type: "integer", minimum: 0 },
    unresolved_effect_kinds: { type: "array", items: { type: "string" } },
    human_subject_kind: { type: "string", nullable: true },
    rejected_completion_count: { type: "integer", minimum: 0 },
    rejected_completion_verified: {
      type: "boolean",
      nullable: true,
      description: "仅表示回执内核身份核对结论（派生事件 ID、event_dedup/Attempt 归属与 4xx/5xx accepted:false），不等于平台死路归因已确认",
    },
    rejected_completion_cause: {
      type: "string",
      nullable: true,
      enum: [...REJECTED_COMPLETION_CAUSES, null],
      description: "被拒完成达上限且身份核对通过时的受控归因：platform_blocker / model_correctable / mixed / unconfirmed；未达上限或身份未核对通过时为 null",
    },
    rejected_completion_error_codes: {
      type: "array",
      items: { type: "string" },
      description: "仅含受控白名单内的去重排序拒绝码，绝不回显业务文本或未识别错误码",
    },
    platform_recovery_failed: {
      type: "boolean",
      description: "最新 Attempt 是否存在经内核身份核验的 completion_recovery 平台恢复停止/失败事实",
    },
    completion_accepted: { type: "boolean" },
    plan_objective_stopped: { type: "boolean" },
  },
};

const UnresolvedEffectDiagnosticSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "effect_id",
    "effect_kind",
    "status",
    "step",
    "created_at",
    "updated_at",
    "ledger_settlement_status",
    "ledger_usage_tokens",
    "operator_settled",
    "replay_policy",
    "attempt_id",
  ],
  properties: {
    effect_id: { type: "string", format: "uuid" },
    effect_kind: { type: "string" },
    status: { type: "string", enum: ["unknown", "effect_pending"] },
    step: { type: "integer" },
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
    ledger_settlement_status: { type: "string", nullable: true },
    ledger_usage_tokens: { type: "integer", nullable: true },
    operator_settled: { type: "boolean" },
    replay_policy: { type: "string" },
    attempt_id: { type: "string", format: "uuid" },
  },
};

const WaitingClassificationResponseSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items", "count", "limit", "project_scoped"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "job_id",
          "project_id",
          "canvas_id",
          "type",
          "status",
          "created_at",
          "started_at",
          "finished_at",
          "category",
          "signals",
          "budget",
        ],
        properties: {
          job_id: { type: "string", format: "uuid" },
          project_id: { type: "string", format: "uuid" },
          canvas_id: { type: "string", nullable: true },
          type: { type: "string" },
          status: { type: "string", enum: [...WAITING_CLASSIFICATION_STATUSES] },
          created_at: { type: "string", format: "date-time" },
          started_at: { type: "string", format: "date-time", nullable: true },
          finished_at: { type: "string", format: "date-time", nullable: true },
          category: { type: "string", enum: [...WAITING_CATEGORIES] },
          signals: WaitingClassificationSignalsSchema,
          budget: {
            type: "object",
            nullable: true,
            additionalProperties: false,
            required: ["usage_status", "remaining_tokens", "deadline_exhausted"],
            properties: {
              usage_status: { type: "string", nullable: true, enum: ["known", "pending", "unknown", null] },
              remaining_tokens: { type: "integer", nullable: true },
              deadline_exhausted: { type: "boolean" },
            },
          },
        },
      },
    },
    count: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: 100 },
    project_scoped: { type: "boolean" },
  },
};

const RecoveryDiagnosticsResponseSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "job_id",
    "status",
    "project_id",
    "classification",
    "unresolved_effects",
    "usage_awaiting_verification",
    "settled_usage_unknown",
    "repair_budget",
    "next_actions",
  ],
  properties: {
    job_id: { type: "string", format: "uuid" },
    status: { type: "string" },
    project_id: { type: "string", format: "uuid" },
    classification: {
      type: "object",
      additionalProperties: false,
      required: ["category", "signals"],
      properties: {
        category: { type: "string", enum: [...WAITING_CATEGORIES] },
        signals: WaitingClassificationSignalsSchema,
      },
    },
    unresolved_effects: { type: "array", items: UnresolvedEffectDiagnosticSchema },
    usage_awaiting_verification: { type: "array", items: UnresolvedEffectDiagnosticSchema },
    settled_usage_unknown: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["effect_id", "effect_kind", "attempt_id", "settled_via", "ledger_settlement_status"],
        properties: {
          effect_id: { type: "string", format: "uuid" },
          effect_kind: { type: "string" },
          attempt_id: { type: "string", format: "uuid" },
          settled_via: { type: "string", enum: ["operator-settlement"] },
          ledger_settlement_status: { type: "string", nullable: true },
        },
      },
    },
    repair_budget: {
      type: "object",
      nullable: true,
      additionalProperties: false,
      required: ["receipt_ref", "attempt_id", "usage_status", "known_tokens", "remaining_tokens", "deadline"],
      properties: {
        receipt_ref: { type: "string" },
        attempt_id: { type: "string" },
        usage_status: { type: "string", enum: ["known", "pending", "unknown"] },
        known_tokens: { type: "integer", minimum: 0 },
        remaining_tokens: { type: "integer", nullable: true },
        deadline: { type: "string", format: "date-time", nullable: true },
      },
    },
    next_actions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["action", "path", "note"],
        properties: {
          action: { type: "string" },
          method: { type: "string", enum: ["POST"] },
          path: { type: "string" },
          note: { type: "string" },
        },
      },
    },
  },
};

const ProjectExportSchema = {
  type: "object",
  properties: {
    preset: { type: "string", default: "configuration", enum: ["configuration", "project_full", "evidence_archive", "custom"] },
    modules: { type: "array", items: { type: "string" } },
    include_blobs: { type: "boolean", default: false, description: "仅携带消息或已定稿报告明确引用的原件。默认只带引用。" },
    allow_active_jobs: { type: "boolean" },
    credentials: {
      type: "object",
      properties: { mode: { type: "string", enum: ["excluded", "metadata"] } },
    },
  },
};
const HistorySummarySchema = {
  type: "object", nullable: true, additionalProperties: false,
  required: ["mode", "messages", "reports", "unrecorded_reports", "references", "originals", "original_bytes"],
  properties: {
    mode: { type: "string", enum: ["references_only", "with_originals"] },
    messages: { type: "integer", minimum: 0 }, reports: { type: "integer", minimum: 0 },
    unrecorded_reports: { type: "integer", minimum: 0 }, references: { type: "integer", minimum: 0 },
    originals: { type: "integer", minimum: 0 }, original_bytes: { type: "integer", minimum: 0 },
  },
};
const ExportViewSchema = {
  type: "object", required: ["id", "status", "scope"],
  properties: {
    id: { type: "string", format: "uuid" }, scope: { type: "string" }, status: { type: "string" },
    download_allowed: { type: "boolean", description: "项目包是否具备所需的记录和原件读取权限，实际下载前再次核对。" },
    asset_history: HistorySummarySchema,
  },
};

const TaskExecutionControlResponseSchema = {
  type: "object",
  additionalProperties: false,
  required: ["canvas_id", "execution_state", "active_count", "pending_count", "changed"],
  properties: {
    canvas_id: { type: "string", format: "uuid" },
    execution_state: { type: "string", enum: ["pausing", "paused", "running"] },
    active_count: {
      type: "integer",
      minimum: 0,
      description: "仍在安全收尾的 claimed/provisioning/running/waiting_human Job 数；pending 不计入",
    },
    pending_count: { type: "integer", minimum: 0 },
    changed: { type: "boolean" },
  },
};


const PlatformUpdateStatusSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "checked_at", "current_version", "available_version", "available_commit_sha",
    "available_schema_version", "changelog_url", "update_available", "schema_rebuild_needed",
    "check_error", "registry_source", "missing",
  ],
  properties: {
    checked_at: { type: "string", format: "date-time", nullable: true },
    current_version: { type: "string", description: "当前部署版本核心（X.Y.Z）；只来自 DEEPSONAR_VERSION" },
    available_version: { type: "string", nullable: true, description: "清单中的可升级平台版本；无更新或检查失败时为 null" },
    available_commit_sha: { type: "string", nullable: true },
    available_schema_version: { type: "integer", nullable: true, minimum: 1, description: "目标 Release 的 DeepSonar SCHEMA_VERSION" },
    changelog_url: { type: "string", nullable: true, maxLength: 500 },
    update_available: { type: "boolean", description: "仅当可用版本严格大于当前版本时为 true" },
    schema_rebuild_needed: { type: "boolean", description: "有可用更新且目标 schema_version 大于当前 SCHEMA_VERSION" },
    check_error: { type: "string", nullable: true, maxLength: 500, description: "GitHub 不可达等检查错误；不影响领取与业务" },
    registry_source: { type: "string", nullable: true, description: "remote / bundled / upload" },
    missing: { type: "boolean", description: "尚未写入过检查结果" },
  },
};

const PlatformClaimsStatusSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "claims_paused", "reason", "note", "paused_by", "paused_at", "state", "drained",
    "in_flight", "pending", "waiting_human", "effect_pending_attempts", "unknown_effect_attempts",
  ],
  properties: {
    changed: { type: "boolean", description: "仅 pause / resume 返回：本次请求是否改变了持久化状态" },
    claims_paused: { type: "boolean" },
    reason: { type: "string", nullable: true, enum: ["platform_upgrade", "maintenance", null] },
    note: { type: "string", nullable: true, maxLength: 500 },
    paused_by: { type: "string", nullable: true, description: "操作者标签（主体类型:名称），不含凭据" },
    paused_at: { type: "string", format: "date-time", nullable: true },
    state: {
      type: "string",
      enum: ["running", "pausing", "paused"],
      description: "running=未暂停；pausing=已暂停但仍有在途 Job 或未结算外部效果；paused=已暂停且排空",
    },
    drained: { type: "boolean", description: "in_flight.total、effect_pending_attempts、unknown_effect_attempts 均为 0" },
    in_flight: {
      type: "object",
      additionalProperties: false,
      required: ["claimed", "provisioning", "running", "total"],
      properties: {
        claimed: { type: "integer", minimum: 0 },
        provisioning: { type: "integer", minimum: 0 },
        running: { type: "integer", minimum: 0 },
        total: { type: "integer", minimum: 0 },
      },
    },
    pending: { type: "integer", minimum: 0, description: "已入队、暂停期间不会被领取的 Job 数" },
    waiting_human: { type: "integer", minimum: 0, description: "等待人工的 Job 数；不计入排空判定" },
    effect_pending_attempts: { type: "integer", minimum: 0 },
    unknown_effect_attempts: {
      type: "integer",
      minimum: 0,
      description: "仍有阻断性 unknown 外部效果的 Attempt 数（豁免同源 gatewayUsageAwaitingVerification 用量待核实请求）",
    },
  },
};

const FactVerificationSchema = {
  type: "object",
  nullable: true,
  additionalProperties: false,
  required: ["finding_id", "evidence_kind", "outcome", "subject_revision"],
  properties: {
    finding_id: { type: "string", format: "uuid" },
    evidence_kind: { type: "string", enum: ["review", "test"] },
    outcome: { type: "string", enum: ["supports", "refutes", "inconclusive"] },
    subject_revision: { type: "string", maxLength: 500 },
  },
};

const FactFindingSchema = {
  type: "object",
  nullable: true,
  additionalProperties: false,
  required: ["id", "node_id", "title", "severity", "verify_status"],
  properties: {
    id: { type: "string", format: "uuid" },
    node_id: { type: "string", format: "uuid" },
    title: { type: "string" },
    severity: { type: "string", nullable: true },
    verify_status: { type: "string" },
  },
};

const FactJobSchema = {
  type: "object",
  nullable: true,
  additionalProperties: false,
  required: ["id", "type", "status"],
  properties: {
    id: { type: "string", format: "uuid" },
    type: { type: "string" },
    status: { type: "string" },
  },
};

const FactUsageSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "finding_usage", "attention_required", "reasons", "next_action", "report_quantity_gate", "used_by_finding_ids", "used_by_findings_truncated", "integrity"],
  properties: {
    kind: { type: "string", enum: ["observation", "verification"] },
    finding_usage: { type: "string", enum: ["none", "linked", "used", "unknown"] },
    attention_required: { type: "boolean" },
    reasons: { type: "array", items: { type: "string" } },
    next_action: { type: "string", enum: ["none", "review_fact", "inspect_finding", "inspect_job", "inspect_plan"] },
    report_quantity_gate: { type: "boolean", description: "是否当前参与报告的声明数量门禁；只对 verified 且含有效声明数量的 Fact 为 true。" },
    used_by_finding_ids: { type: "array", maxItems: 10, items: { type: "string", format: "uuid" } },
    used_by_findings_truncated: { type: "boolean" },
    integrity: {
      type: "object", additionalProperties: false, required: ["status", "blockers"],
      properties: {
        status: { type: "string", enum: ["not_applicable", "not_checked", "ok", "blocked", "unknown"] },
        blockers: { type: "array", items: { type: "object", additionalProperties: false, required: ["code", "fact_id"], properties: {
          code: { type: "string" }, fact_id: { type: "string", format: "uuid", nullable: true },
        } } },
      },
    },
  },
};

const FactUsageDetailSchema = {
  ...FactUsageSchema,
  required: [...FactUsageSchema.required, "plan_usage", "plan_usage_truncated"],
  properties: {
    ...FactUsageSchema.properties,
    plan_usage: { type: "array", maxItems: 64, items: { type: "object", additionalProperties: false,
      required: ["plan_job_id", "criterion_id", "state", "reasons"], properties: {
        plan_job_id: { type: "string", format: "uuid", nullable: true },
        criterion_id: { type: "string", nullable: true },
        state: { type: "string" },
        binding_state: { type: "string" },
        reasons: { type: "array", items: { type: "string" } },
      } } },
    plan_usage_truncated: { type: "boolean" },
  },
};

const FactSummarySchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "canvas_id", "title", "description", "verification_status", "job_id", "created_at", "updated_at", "verification", "finding", "job", "usage"],
  properties: {
    id: { type: "string", format: "uuid" },
    canvas_id: { type: "string", format: "uuid" },
    title: { type: "string" },
    description: { type: "string", maxLength: 500 },
    verification_status: { type: "string", enum: ["unverified", "verifying", "verified", "rejected", "needs_human"] },
    job_id: { type: "string", format: "uuid", nullable: true },
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
    verification: FactVerificationSchema,
    finding: FactFindingSchema,
    job: FactJobSchema,
    usage: FactUsageSchema,
  },
};

const TaskResumeJobSchema = {
  type: "object",
  additionalProperties: true,
  required: ["id", "status"],
  properties: {
    id: { type: "string", format: "uuid" },
    type: { type: "string" },
    status: { type: "string" },
  },
};

const TaskResumeResponseSchema = {
  type: "object",
  additionalProperties: true,
  required: ["canvas_id", "action"],
  properties: {
    canvas_id: { type: "string", format: "uuid" },
    action: {
      type: "string",
      enum: ["already_running", "rerun_interrupted_jobs", "resume_job", "wake_hub", "start_now"],
    },
    jobs: {
      type: "array",
      description: "实际重新入队或已活动的 Job。rerun_interrupted_jobs 返回全部启动中断 Worker。",
      items: TaskResumeJobSchema,
    },
    job: { ...TaskResumeJobSchema, nullable: true },
    effects_replayed: {
      type: "boolean",
      description: "批量重跑固定为 false；旧 Attempt 的 unknown/never effect 不自动重放。",
    },
    message: { type: "string" },
    convergence: { type: "object", additionalProperties: true },
  },
};

const EvidenceFileSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "path", "kind", "bytes", "sha256"],
  properties: {
    name: { type: "string" },
    path: { type: "string" },
    kind: { type: "string", enum: ["main", "subagent", "vendor_export", "stream", "otlp"] },
    bytes: { type: "integer", minimum: 0 },
    sha256: {
      type: "string",
      nullable: true,
      description: "inflight mutable stream 为 null；finalized 文件为完整 SHA-256。",
    },
    inflight: { type: "boolean" },
  },
};

const JobEvidenceResponseSchema = {
  type: "object",
  additionalProperties: false,
  required: ["transcript_uri", "manifest"],
  properties: {
    transcript_uri: { type: "string", nullable: true },
    manifest: {
      type: "object",
      additionalProperties: false,
      required: ["v", "job_id", "cli", "session_id", "created_at", "finalized_at", "files"],
      properties: {
        v: { type: "integer", enum: [1] },
        job_id: { type: "string", format: "uuid" },
        cli: { type: "string" },
        session_id: { type: "string", nullable: true },
        created_at: { type: "string", format: "date-time" },
        finalized_at: { type: "string", format: "date-time", nullable: true },
        files: { type: "array", items: EvidenceFileSchema },
        capture_error: {
          type: "string",
          description: "Session 无法从已销毁沙箱归档时的明确原因；不代表存在伪造 Session。",
        },
        synthetic: { type: "boolean" },
        inflight: { type: "boolean" },
        truncated: { type: "boolean" },
      },
    },
  },
};

const RuntimeRegistryChannelErrorSchema = {
  type: "object",
  additionalProperties: false,
  required: ["error", "error_code"],
  properties: {
    error: { type: "string", minLength: 1 },
    error_code: {
      type: "string",
      enum: ["RUNTIME_REGISTRY_CHANNEL_UPDATE_FAILED", "PROJECT_SCOPE_FORBIDDEN"],
    },
  },
};

const RuntimeImageChannelUnavailableSchema = {
  type: "object",
  additionalProperties: false,
  required: ["error", "error_code", "channel", "task"],
  properties: {
    error: { type: "string", minLength: 1 },
    error_code: { type: "string", enum: ["RUNTIME_IMAGE_CHANNEL_UNAVAILABLE"] },
    channel: { type: "string", enum: [...RUNTIME_IMAGE_REGISTRY_CHANNELS] },
    image_key: { type: "string", minLength: 1 },
    task: { type: "object", nullable: true, additionalProperties: true },
  },
};

/** 核心 API 操作表（OpenAPI paths 的单一来源） */
function listTimeQuery(field: string) {
  const format = "与另一端成对传入，UTC 毫秒时间戳 YYYY-MM-DDTHH:mm:ss.sssZ";
  return {
    time_from: { type: "string", format: "date-time", description: `${field}起点（含），${format}` },
    time_before: { type: "string", format: "date-time", description: `${field}终点（不含），${format}` },
  };
}

const FINDING_REPORT_DOWNLOAD_SCOPE = "单项报告需要 findings:read。若该 Finding 有人工引用，且该版冻结输入含这些引用或无法核实，还需 tasks:read，否则返回 403。";

const RetirementSource = {
  type: "string", enum: ["project", "project_null", "project_invalid", "global", "system_default"],
  description: "project 为项目指定值，project_null 和 project_invalid 分别表示项目存量空值和非法值按系统默认判定，global 为继承全局，system_default 为全局未提供有效值。",
};
const RetirementThreshold = {
  type: "object", required: ["value", "source"], additionalProperties: false,
  properties: { value: { type: "integer" }, source: RetirementSource },
};
const RetirementIssue = {
  type: "object", readOnly: true, additionalProperties: false, required: ["status", "problems", "repair"],
  description: "仅当存量下架配置损坏时返回。只标明受影响的受管字段或异常类别，不包含未知键名和非法值。",
  properties: {
    status: { type: "string", enum: ["needs_repair"] },
    problems: { type: "array", minItems: 1, uniqueItems: true, items: {
      type: "string", enum: ["idle_days", "negative_tasks", "enabled_at", "unknown_keys", "invalid_structure"],
    } },
    repair: { type: "string", description: "人工修正方式及清空范围。" },
  },
};
const ProjectSettingsResponses = {
  "400": {
    description: "项目 ID 或请求参数无效。存量下架配置异常时仍返回 200 和修正提示。",
    content: { "application/json": { schema: ErrorSchema } },
  },
  "200": {
    type: "object", required: ["knowledge_retirement", "effective_knowledge_retirement"], additionalProperties: true,
    properties: {
      knowledge_retirement: {
        ...z.toJSONSchema(ProjectKnowledgeRetirementResponse, { target: "openapi-3.0" }),
        description: "只返回有具体值且所有别名都合法的项目覆盖。无覆盖时为 null，仅含存量空值或异常项时为 {}。存量空值来源为 project_null。",
      },
      knowledge_retirement_issue: RetirementIssue,
      effective_knowledge_retirement: {
        type: "object", readOnly: true, additionalProperties: false, required: ["idle_days", "negative_tasks", "enabled_at"],
        properties: {
          idle_days: RetirementThreshold,
          negative_tasks: RetirementThreshold,
          enabled_at: {
            type: "object", additionalProperties: false, required: ["value", "source", "provisional"],
            properties: {
              value: { type: "string", format: "date-time" }, source: RetirementSource,
              provisional: { type: "boolean", description: "为 true 时启用时间仅供观察，不据此按闲置下架。" },
            },
          },
        },
      },
    },
  },
};

const OPS: Op[] = [
  ...PROGRAM_ELIGIBILITY_OPERATIONS,
  ...FINDING_RELATION_OPERATIONS,
  ...FINDING_QUALITY_OPERATIONS,
  ...KNOWLEDGE_MANAGEMENT_OPERATIONS,
  ...DELIVERY_AUTOMATION_OPERATIONS,
  ...PROJECT_GOAL_AUTOPILOT_OPERATIONS,
  // 设备准入与管理面（#505 阶段 1）：平台是权威，写操作后把期望集合整集推给 rig broker。
  { method: "get", path: "/devices", summary: "设备登记列表（含在途租约与 rig 准入状态；不返回租约 token）", scope: "tasks:read", tags: ["Devices"] },
  { method: "post", path: "/devices", summary: "登记或更新设备（无权管理原归属或目标归属返回 403，已出租或有在途租约返回 409）", scope: "admin", tags: ["Devices"] },
  { method: "patch", path: "/devices/{id}", summary: "设备管理动作（enable / maintenance / revoke）；有在途租约时 revoke 返回 409", scope: "admin", tags: ["Devices"] },
  { method: "delete", path: "/devices/{id}", summary: "删除设备登记（有在途租约时 409，需先强制释放）", scope: "admin", tags: ["Devices"] },
  { method: "get", path: "/device-leases", summary: "设备租约列表（按 job / project / device / state 过滤）", scope: "tasks:read", tags: ["Devices"] },
  {
    method: "post", path: "/device-leases/{id}/release", scope: "admin", tags: ["Devices"],
    summary: "强制释放该 Job 的在途设备租约，返回平台释放数与各 rig 的准入推送结果",
    responses: { "200": z.toJSONSchema(DeviceLeaseReleaseResponse, { target: "openapi-3.0" }) },
  },
  { method: "get", path: "/devices/{id}/events", summary: "设备控制面事件时间线（append-only）", scope: "tasks:read", tags: ["Devices"] },
  // meta
  {
    method: "get",
    path: "/health",
    summary: "存活检查（含产品版本、runtime image、dispatcher 与 OpenSandbox readiness）",
    scope: null,
    tags: ["Meta"],
    responses: {
      "200": {
        type: "object",
        additionalProperties: false,
        required: ["ok", "ready", "version"],
        oneOf: [
          { required: ["git_revision", "runtime_images", "dispatcher", "opensandbox", "ts"] },
          { required: ["maintenance", "maintenance_ready", "upgrade_phase", "upgrade_generation", "upgrade_runtime_role", "upgrade_target_version"] },
        ],
        properties: {
          ok: { type: "boolean" },
          ready: { type: "boolean" },
          maintenance: { type: "boolean", enum: [true] },
          maintenance_ready: { type: "boolean", description: "候选启动检查完成；不表示已接受业务写入" },
          upgrade_phase: { type: "string" },
          upgrade_generation: { type: "string" },
          upgrade_runtime_role: { type: "string" },
          upgrade_target_version: { type: "string" },
          version: {
            type: "string",
            description: "部署版本：只认 DEEPSONAR_VERSION（不回退镜像 tag）；未设置时为空字符串，不用 workspace package.json",
          },
          git_revision: {
            type: "string",
            description: "运行中 scheduler 的 git revision（DEEPSONAR_GIT_REVISION / OPENCONTAINERS_IMAGE_REVISION）；用于对照目标 commit 是否已部署生效（#636）",
          },
          runtime_images: { type: "object", additionalProperties: true, description: "启动镜像状态 status、轮次 attempt、总数 required、retry_at。详细进度见 GET /health/startup。" },
          dispatcher: { type: "object", additionalProperties: true },
          concurrency_limits: {
            type: ["object", "null"],
            description: "当前生效并发配额；字段 null 表示不限，整个对象 null 表示读数不可用",
            properties: Object.fromEntries(["maxGlobalJobs", "maxJobsPerProject", "maxConcurrentProvisioning"]
              .map(key => [key, { type: ["integer", "null"], minimum: 1, maximum: 1000 }])),
          },
          opensandbox: {
            type: "object",
            additionalProperties: false,
            required: ["level", "ready", "error", "checkedAt"],
            properties: {
              level: { type: "string", enum: ["ok", "error", "unconfigured", "skipped"] },
              ready: { type: "boolean", description: "管理面可用且创建和上传熔断未阻止试派。跳过 OpenSandbox 时为真。" },
              error: { type: ["string", "null"], description: "管理面探针的固定失败码，区分超时、HTTP 状态码、响应格式、配置和连接失败。" },
              checkedAt: { type: ["string", "null"], format: "date-time", description: "最近一次检查完成时间。未检查时为 null。" },
              upload_circuit: { type: "object", additionalProperties: true },
              create_circuit: {
                type: "object",
                additionalProperties: true,
                description: "沙箱 create 熔断状态（#1046/#1119），包含 closed | open | half_open、episode、openedAt、lastTripReason 与窗口内 recentFailures。open 期间新 claim 暂停。冷却后进入 half_open，观察到半开的进程在 claim 数据库锁内按 claimed/provisioning 计数限制一个创建名额，全局配额不限时仍生效。出站前重查 episode，过期准入记为 provision_admission_deferred 并重新等待，保留真实创建失败重试额度。当前 episode 的 canary 成功关闭熔断，失败重新打开。状态在进程内，多副本或重启没有共享 episode 的保证。",
              },
            },
          },
          ts: { type: "integer" },
        },
      },
    },
  },
  {
    method: "get", path: "/health/startup", scope: "tasks:read", tags: ["Meta"],
    summary: "控制台健康状态与运行环境准备进度",
    description: "返回正常健康响应及 runtime_images.progress（completed、stage、pull_attempt、downloaded_bytes、total_bytes）。未知字节数为 null。仅平台级 images:read 主体可见 image、version 和 failure。维护期返回 503。",
  },
  { method: "get", path: "/openapi.json", summary: "OpenAPI 3 JSON schema", scope: null, tags: ["Meta"] },
  { method: "get", path: "/schema", summary: "API schema（默认 OpenAPI JSON；?format=markdown 返回 Markdown）", scope: null, tags: ["Meta"] },
  { method: "get", path: "/schema.md", summary: "API Markdown 文档", scope: null, tags: ["Meta"] },
  {
    method: "get", path: "/metrics", scope: "admin", tags: ["Meta"],
    summary: "全平台 Prometheus 指标",
    description: "仅未绑定项目的 admin 可读取。启用认证时，缺少或无效的 Bearer 返回 401，缺少 admin 返回 403。绑定项目的 admin 返回 403 PROJECT_SCOPE_FORBIDDEN。本地关闭认证且未携带 Token 时使用内部管理员身份。",
    responses: {
      "200": { description: "Prometheus 文本", content: { "text/plain": { schema: { type: "string" } } } },
    },
  },
  {
    method: "get",
    path: "/workers",
    summary: "执行面 worker 节点注册表（不含凭据）",
    scope: "admin",
    tags: ["Runtime"],
  },
  {
    method: "get",
    path: "/workers/{id}/probe-state",
    summary: "只读：该宿主探针轮次状态（当前令牌、已发起/未知时刻、停派状态），用于人工确认是否可解锁",
    description: "仅未绑定项目的平台级 admin actor 可读取；项目限定 token 返回 403 PROJECT_SCOPE_FORBIDDEN 并写拒绝审计，宿主不存在返回 404 WORKER_NOT_FOUND。",
    scope: "admin",
    tags: ["Runtime"],
  },
  {
    method: "post",
    path: "/workers/{id}/probe-state/clear",
    summary: "按核对过的轮次解除 Worker 探针滞留",
    description: "仅已认证且未绑定项目的 admin 可调用。先确认宿主侧本轮创建已结束且无残留探针。解锁与审计同事务提交，不直接恢复派发。项目限定令牌返回 403 PROJECT_SCOPE_FORBIDDEN 并审计，节点不存在返回 404 WORKER_NOT_FOUND，轮次不匹配或未滞留返回 409 WORKER_PROBE_STATE_CONFLICT。",
    scope: "admin",
    tags: ["Runtime"],
    body: {
      type: "object", additionalProperties: false, required: ["expected_token"],
      properties: {
        expected_token: { type: "string", pattern: "^(?:0|[1-9][0-9]{0,18})$", description: "原样传入 GET 返回的 check_token（非负 bigint 十进制字符串）" },
      },
    },
    responses: { "200": { type: "object", required: ["cleared"], properties: { cleared: { type: "boolean", enum: [true] } } } },
  },
  {
    method: "post",
    path: "/workers/register",
    summary: "Worker 持 bootstrap 与升级准入凭据注册；同 identity 重登记必须验证原节点 token 并保留租约",
    headers: {
      "X-DeepSonar-Worker-Generation-Token": { type: "string", description: "受管 generation 非空时必需；独立于 bootstrap token，只由宿主分发" },
      "X-DeepSonar-Worker-Node-Token": { type: "string", description: "同 node_id 重新准入时必需，不能改 endpoint/protocol/kind" },
    },
    scope: null,
    tags: ["Runtime"],
    body: {
      type: "object",
      additionalProperties: false,
      required: ["node_id", "endpoint", "opensandbox_api_key", "capacity", "protocol_version", "platform_version", "deployment_generation"],
      properties: {
        node_id: { type: "string", description: "非保留 id；已有节点重新准入须提供原节点 token" },
        protocol_version: { type: "integer", minimum: 1, description: "注册 agent 协议版本，不是 OpenSandbox 版本" },
        platform_version: { type: "string", description: "注册 agent 所属平台 Release 版本" },
        deployment_generation: { type: "string", description: "宿主分发的升级 generation，初始部署为空" },
        endpoint: {
          type: "string",
          description: "host:port，无 scheme。拒绝 loopback / link-local / 169.254.0.0/16 / 不可路由地址；可选 CIDR/hostname allowlist",
        },
        protocol: { type: "string", enum: ["http", "https"] },
        opensandbox_api_key: { type: "string" },
        capacity: {
          type: "object",
          additionalProperties: false,
          required: ["max_sandboxes", "memory_mib", "cpu"],
          properties: {
            max_sandboxes: { type: "integer", minimum: 1 },
            memory_mib: { type: "integer", minimum: 256 },
            cpu: { type: "integer", minimum: 1 },
          },
        },
        labels: { type: "object", additionalProperties: { type: "string" } },
      },
    },
  },
  {
    method: "post",
    path: "/workers/heartbeat",
    summary: "Worker 持节点 token 心跳；旧版本/generation 仅记存活并保持 unavailable，不得自行解除 fence",
    description: "请求可带 protocol_version、platform_version、deployment_generation。受管代次心跳还须携当前 generation token；缺失或不匹配不得新领任务。公开版本/代次与旧节点 token 不能冒充新代。恢复准入必须携原节点 token 与当前 generation token 显式重新注册。",
    headers: { "X-DeepSonar-Worker-Generation-Token": { type: "string", maxLength: 512 } },
    scope: null,
    tags: ["Runtime"],
  },
  {
    method: "delete",
    path: "/workers/{id}",
    summary: "管理员显式 forget 无租约节点；仍有租约返回 409，不得级联删除执行证据",
    scope: "admin",
    tags: ["Runtime"],
  },

  // human authentication (API Token auth remains separate)
  {
    method: "get",
    path: "/auth/status",
    summary: "用户认证状态与首次种子状态",
    scope: null,
    tags: ["Auth"],
    responses: {
      "200": {
        description: "认证与默认管理员提示状态",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["auth_required", "has_users", "bootstrap_available", "default_admin_credentials_active"],
              properties: {
                auth_required: { type: "boolean" },
                has_users: { type: "boolean" },
                bootstrap_available: { type: "boolean", deprecated: true, enum: [false] },
                default_admin_credentials_active: { type: "boolean", deprecated: true, enum: [false] },
                session_ttl_days: { type: "integer" },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "post",
    path: "/auth/login",
    summary: "用户名密码登录",
    description:
      "任意密码校验（含成功）按规范化用户名+客户端 IP 限制 5 次/5 分钟，并按 IP 限制 20 次/5 分钟。超限返回 429 LOGIN_RATE_LIMITED，不泄露用户是否存在。成功登录占额且不清桶。",
    scope: null,
    tags: ["Auth"],
    body: {
      type: "object",
      required: ["username", "password"],
      properties: { username: { type: "string" }, password: { type: "string", format: "password" } },
    },
    responses: {
      "429": {
        description: "登录校验次数超限",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["error", "error_code"],
              properties: {
                error: { type: "string" },
                error_code: { type: "string", enum: ["LOGIN_RATE_LIMITED"] },
                retry_after_sec: { type: "integer", minimum: 1 },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "post",
    path: "/auth/bootstrap",
    summary: "首个管理员仅能由部署密码文件初始化；HTTP 引导已停用",
    scope: null,
    tags: ["Auth"],
    body: {
      type: "object",
      required: ["username", "password"],
      properties: { username: { type: "string" }, password: { type: "string", format: "password" }, display_name: { type: "string" } },
    },
  },
  { method: "post", path: "/auth/logout", summary: "注销当前用户会话", scope: "projects:read", tags: ["Auth"] },
  {
    method: "get",
    path: "/auth/me",
    summary: "当前认证主体",
    scope: "authenticated",
    tags: ["Auth"],
    responses: {
      "200": {
        description: "Current actor and user projection",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                auth_required: { type: "boolean" },
                authenticated: { type: "boolean" },
                actor: {
                  type: "object",
                  nullable: true,
                  properties: {
                    type: { type: "string" },
                    name: { type: "string" },
                    role: { type: "string", nullable: true },
                    project_id: { type: "string", format: "uuid", nullable: true },
                    scopes: { type: "array", items: { type: "string" } },
                  },
                },
                user: { type: "object", nullable: true, additionalProperties: true },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "post",
    path: "/auth/change-password",
    summary: "修改当前用户密码并刷新会话",
    scope: "projects:read",
    tags: ["Auth"],
    body: {
      type: "object",
      required: ["current_password", "new_password"],
      properties: { current_password: { type: "string", format: "password" }, new_password: { type: "string", format: "password" } },
    },
  },
  {
    method: "post",
    path: "/auth/change-username",
    summary: "修改当前用户登录名并刷新会话",
    scope: "projects:read",
    tags: ["Auth"],
    body: {
      type: "object",
      required: ["current_password", "new_username"],
      properties: { current_password: { type: "string", format: "password" }, new_username: { type: "string" } },
    },
  },

  // dashboard
  {
    method: "get",
    path: "/dashboard/overview",
    summary: "态势运营总览聚合",
    description:
      "P0 运营看板只读聚合：项目/任务/Job/默认人类关注口径 Finding 总量与状态分布（按所属项目有效 minVerifySeverity 收敛并排除 refuted/false_positive/archived/rejected_fp）、开放处置的待人工发现数（totals.open_needs_human_findings，distributions.findings 保留原始 verify_status 分布键含 refuted/inconclusive）、次级计数 totals.below_threshold_findings 与 totals.excluded_or_archived_findings、今日与近 7 日（Asia/Shanghai）新建/完成任务与新增 Finding、活跃项目 Top N 与最近活动。列表上限不足以做总量时不要前端全量拉取。项目级 token 只看到本项目。",
    scope: "projects:read",
    tags: ["Dashboard"],
    responses: {
      "200": {
        description: "运营总览",
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["generated_at", "calendar_timezone", "totals", "distributions", "periods", "trend_7d", "active_projects", "recent_activity"],
              properties: {
                generated_at: { type: "string", format: "date-time" },
                calendar_timezone: { type: "string", enum: ["Asia/Shanghai"] },
                totals: {
                  type: "object",
                  additionalProperties: false,
                  required: ["projects", "tasks", "jobs", "findings", "open_needs_human_findings"],
                  properties: {
                    projects: { type: "integer", minimum: 0 },
                    tasks: { type: "integer", minimum: 0 },
                    jobs: { type: "integer", minimum: 0 },
                    findings: { type: "integer", minimum: 0 },
                    open_needs_human_findings: { type: "integer", minimum: 0 },
                    below_threshold_findings: { type: "integer", minimum: 0 },
                    excluded_or_archived_findings: { type: "integer", minimum: 0 },
                  },
                },
                distributions: {
                  type: "object",
                  additionalProperties: false,
                  required: ["projects", "tasks", "jobs", "findings"],
                  properties: {
                    projects: { type: "array", items: { $ref: "#/components/schemas/DashboardStatusBucket" } },
                    tasks: { type: "array", items: { $ref: "#/components/schemas/DashboardStatusBucket" } },
                    jobs: { type: "array", items: { $ref: "#/components/schemas/DashboardStatusBucket" } },
                    findings: { type: "array", items: { $ref: "#/components/schemas/DashboardStatusBucket" } },
                  },
                },
                periods: {
                  type: "object",
                  additionalProperties: false,
                  required: ["today", "last_7d"],
                  properties: {
                    today: { $ref: "#/components/schemas/DashboardPeriodCounts" },
                    last_7d: { $ref: "#/components/schemas/DashboardPeriodCounts" },
                  },
                },
                trend_7d: {
                  type: "array",
                  items: {
                    allOf: [
                      { $ref: "#/components/schemas/DashboardPeriodCounts" },
                      { type: "object", required: ["date"], properties: { date: { type: "string", format: "date" } } },
                    ],
                  },
                },
                active_projects: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["id", "name", "status", "active_jobs", "task_count", "finding_count", "last_activity_at"],
                    properties: {
                      id: { type: "string", format: "uuid" },
                      name: { type: "string" },
                      status: { type: "string", enum: ["active", "archived"] },
                      active_jobs: { type: "integer", minimum: 0 },
                      task_count: { type: "integer", minimum: 0 },
                      finding_count: { type: "integer", minimum: 0 },
                      last_activity_at: { type: "string", format: "date-time", nullable: true },
                    },
                  },
                },
                recent_activity: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["id", "kind", "title", "at", "project_id", "project_name", "canvas_id"],
                    properties: {
                      id: { type: "string" },
                      kind: { type: "string", enum: ["task", "job", "finding"] },
                      title: { type: "string" },
                      at: { type: "string", format: "date-time" },
                      project_id: { type: "string", format: "uuid" },
                      project_name: { type: "string" },
                      canvas_id: { type: "string", nullable: true },
                      status: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "get",
    path: "/dashboard/ops",
    summary: "态势运营指标（P1/P2 服务端契约）",
    description:
      "只读运营聚合，不替代 GET /dashboard/overview。Finding 统计与 overview 对齐，统一按所属项目有效 minVerifySeverity 收敛并排除 refuted/false_positive/archived/rejected_fp；totals 另附可选次级计数 below_threshold_findings 与 excluded_or_archived_findings。snapshot 走 current 平面（Finding severity/disposition/verify 分布、高风险未闭环、项目/任务覆盖、并发水位）；throughput 走 history 平面（近 7 日 Asia/Shanghai 终态成功率、耗时、角色对比、失败原因）。成功率分母为 succeeded|failed|timeout|orphan|cancelled；waiting_human 不算失败。jobs.concurrency.active 与 utilization 仅统计实际占用执行槽位的 claimed|provisioning|running，不包含 pending 与 waiting_human。confirmed_vuln 不是高风险未闭环。项目级 token 只看到本项目。",
    scope: "projects:read",
    tags: ["Dashboard"],
    responses: {
      "200": {
        description: "运营指标",
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["generated_at", "calendar_timezone", "query_planes", "totals", "findings", "jobs"],
              properties: {
                generated_at: { type: "string", format: "date-time" },
                calendar_timezone: { type: "string", enum: ["Asia/Shanghai"] },
                query_planes: {
                  type: "object",
                  additionalProperties: false,
                  required: ["snapshot", "throughput"],
                  properties: {
                    snapshot: { type: "string", enum: ["current"] },
                    throughput: { type: "string", enum: ["history"] },
                  },
                },
                totals: {
                  type: "object",
                  additionalProperties: false,
                  required: ["projects", "tasks", "jobs", "findings"],
                  properties: {
                    projects: { type: "integer", minimum: 0 },
                    tasks: { type: "integer", minimum: 0 },
                    jobs: { type: "integer", minimum: 0 },
                    findings: { type: "integer", minimum: 0 },
                    below_threshold_findings: { type: "integer", minimum: 0 },
                    excluded_or_archived_findings: { type: "integer", minimum: 0 },
                  },
                },
                findings: { type: "object" },
                jobs: {
                  type: "object",
                  properties: {
                    failure_reasons: {
                      type: "array", description: "近七个上海日历日结束的失败执行，按结构化失败码统计。",
                      items: { type: "object", properties: {
                        key: { type: "string", enum: AttemptFailureCode.options }, count: { type: "integer", minimum: 0 },
                      } },
                    },
                    manual_recovery: {
                      type: "object", required: ["manual_rerun", "recovered", "ratio"],
                      properties: {
                        manual_rerun: { type: "integer", minimum: 0, description: "人工重跑且直接后继成功的失败执行数" },
                        recovered: { type: "integer", minimum: 0, description: "仅计人工重跑或平台自动恢复（含验证交接及原生只读摘要续做）来源明确且直接后继成功的失败执行数" },
                        ratio: { type: "number", nullable: true, description: "manual_rerun / recovered，无符合条件的样本时为 null，不能按 0% 展示" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "get",
    path: "/dashboard/usage",
    summary: "用量账本看板",
    description:
      "按 observed_at 汇总 job_usage_ledger。series 和 models 含 settled、unknown、not_reported 计数。unconfirmed_models 列出未确认请求数最多的 8 项，保留零 token 项并区分 main 和 observational_memory。reconciliation 含本期已确认零用量 settled_zero、未确认涉及的去重 unconfirmed_jobs 和 unconfirmed_tasks、按项目和任务归组的 affected_tasks。期前仍未确认的 prior 只列 unknown 和 not_reported 笔数。period=day|week|month 按北京时间。自定义 from/to 日历日含首尾，ISO 时刻含起点不含终点，跨度最长 366 天。可选 project_id，项目级 token 只看到本项目。仅 projects:read 时 task_details_visible=false，tasks 与 reconciliation.affected_tasks 为空数组。另有 tasks:read 才返回本期任务明细并允许按 canvas_id 查询，指定画布时附加 task_context_trend。不定价。",
    scope: "projects:read",
    tags: ["Dashboard"],
    query: {
      period: { type: "string", enum: ["day", "week", "month", "custom"] },
      from: { type: "string", description: "自定义起点：YYYY-MM-DD（上海日历日）或 ISO 时刻" },
      to: { type: "string", description: "自定义终点：YYYY-MM-DD（含当日）或 ISO 时刻" },
      project_id: { type: "string", format: "uuid" },
      canvas_id: { type: "string", format: "uuid" },
    },
    responses: {
      "200": { description: "用量账本聚合" },
      "400": { description: "period 不是 day/week/month/custom，或自定义时间非法、倒序、超长或缺失" },
      "403": { description: "项目范围不匹配、缺少项目读取权限或指定画布时缺少 tasks:read" },
    },
  },
  {
    method: "get",
    path: "/dashboard/summary-audit",
    summary: "项目状态摘要审计",
    description:
      "只读核对 goal_dispatcher 历史记录中的持久化提示词字节/字符（dispatched_prompt，不证明模型提供方收到完整上下文）、持久化 project_summary 的重序列化 JSON 字节/字符（basis=reserialized_persisted_project_summary，非原始请求字节或 token 数）、模型提供方输入用量与不可取得数据（未知不显示为零），以及截断、遗漏、陈旧与失败标识；提供方费用未记录时恒为 unavailable。本端点为只读查询（read_only=true），不改写历史记录，不返回原始摘要正文、提示词或凭据。响应字段 integrity_scope 显式标明聚合完整性计数口径：持有 findings:read 时为 all_sections，否则为 visible_sections_only（仅统计当前可见分段，不计发现截断）。权限矩阵：仅 projects:read 时返回聚合 totals/series/projects（不含发现截断计数），run_details_visible=false 且 runs 为空；另有 tasks:read 时返回单次运行元数据与非发现分段字节；另有 findings:read 时才返回 findings_summary/recent_confirmed_findings 分段及 summary_findings_truncated 标记与计数。period=day|week|month 按北京时间，自定义 from/to 最长 366 天。可选 project_id，项目级 token 仅看到本项目。",
    scope: "projects:read",
    tags: ["Dashboard"],
    query: {
      period: { type: "string", enum: ["day", "week", "month", "custom"] },
      from: { type: "string", description: "自定义起点：YYYY-MM-DD（上海日历日）或 ISO 时刻" },
      to: { type: "string", description: "自定义终点：YYYY-MM-DD（含当日）或 ISO 时刻" },
      project_id: { type: "string", format: "uuid" },
    },
    responses: {
      "200": { description: "状态摘要审计聚合" },
      "400": { description: "period 或自定义时间范围非法" },
      "403": { description: "项目范围不匹配或缺少 projects:read" },
    },
  },
  {
    method: "get",
    path: "/dashboard/quality",
    summary: "质量指标（#445 Phase 1）",
    description:
      "只读派生确认率、误报率、Verify 分歧率、人工介入率与单 Finding 成本信号。从 Job / Finding / Verify / Usage Ledger 聚合，不改变 Hub 决策。可选 project_id / canvas_id 收窄到项目或任务；项目级 token 只看到本项目。query_plane=current。",
    scope: "projects:read",
    tags: ["Dashboard"],
    query: {
      project_id: { type: "string", format: "uuid" },
      canvas_id: { type: "string", format: "uuid" },
    },
    responses: {
      "200": { description: "质量指标快照" },
    },
  },
  {
    method: "get",
    path: "/dashboard/quality/replay",
    summary: "Hub 回放基线（#445 Phase 1）",
    description:
      "按固定 hub_replay schema_version=1 从现有 hub_reason Job / hub_decision 事件派生回放记录。recalled_experiences 在 Phase 1 恒为空。不改变 Hub 决策。可选 project_id / canvas_id / limit（默认 50，最大 200）。query_plane=history。",
    scope: "projects:read",
    tags: ["Dashboard"],
    query: {
      project_id: { type: "string", format: "uuid" },
      canvas_id: { type: "string", format: "uuid" },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    },
    responses: {
      "200": { description: "Hub 回放基线" },
    },
  },
  {
    method: "get",
    path: "/projects/{id}/quality",
    summary: "项目质量指标",
    description: "与 GET /dashboard/quality?project_id= 相同的只读质量快照，固定项目范围。",
    scope: "projects:read",
    tags: ["Dashboard"],
    responses: {
      "200": { description: "项目质量指标" },
      "404": { description: "项目不存在" },
    },
  },
  {
    method: "get",
    path: "/projects/{id}/quality/replay",
    summary: "项目 Hub 回放基线",
    description: "与 GET /dashboard/quality/replay?project_id= 相同的固定格式回放记录。",
    scope: "projects:read",
    tags: ["Dashboard"],
    query: {
      limit: { type: "integer", minimum: 1, maximum: 200 },
    },
    responses: {
      "200": { description: "项目 Hub 回放基线" },
      "404": { description: "项目不存在" },
    },
  },
  {
    method: "get",
    path: "/canvases/{id}/quality",
    summary: "任务质量指标",
    description: "与 GET /dashboard/quality?canvas_id= 相同的只读质量快照，固定任务画布范围。",
    scope: "tasks:read",
    tags: ["Dashboard"],
    responses: {
      "200": { description: "任务质量指标" },
      "404": { description: "画布不存在" },
    },
  },
  {
    method: "get",
    path: "/canvases/{id}/quality/replay",
    summary: "任务 Hub 回放基线",
    description: "与 GET /dashboard/quality/replay?canvas_id= 相同的固定格式回放记录。",
    scope: "tasks:read",
    tags: ["Dashboard"],
    query: {
      limit: { type: "integer", minimum: 1, maximum: 200 },
    },
    responses: {
      "200": { description: "任务 Hub 回放基线" },
      "404": { description: "画布不存在" },
    },
  },

  // projects
  { method: "get", path: "/projects", summary: "项目列表", scope: "projects:read", tags: ["Projects"] },
  {
    method: "post",
    path: "/projects",
    summary: "创建项目",
    description: "创建项目空间；未传 traffic_audit 时不创建流量审计策略行，沿用平台默认开启策略（enabled=true、allow_tls_decryption=true，审计记录 traffic_audit_policy_provided=false / omitted_default_enabled）；传入 traffic_audit 时按调用方提交值与 audit_logs 同事务落库（仅记录服务端观察到的调用方提交策略，不替代 UI 交互证明）。",
    scope: "projects:write",
    tags: ["Projects"],
    body: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        traffic_audit: {
          type: "object",
          required: ["enabled"],
          properties: {
            enabled: { type: "boolean" },
            allow_tls_decryption: { type: "boolean" },
          },
        },
      },
    },
  },
  { method: "get", path: "/projects/{id}", summary: "项目详情", scope: "projects:read", tags: ["Projects"] },
  {
    method: "get",
    path: "/projects/{id}/findings/summary",
    summary: "项目风险聚合（不受 Finding 列表窗口截断）",
    description: "与 Finding 列表共用筛选与默认人类关注口径（按项目 minVerifySeverity 收敛并排除 refuted/false_positive/archived/rejected_fp；显式传 attention_scope、fingerprint、severity 或已驳回/归档筛选时按显式口径计算）。total 为当前筛选记录数；project_total 为活跃默认口径全量；project_all_total 为三互斥桶总和；below_threshold_count 为低于门槛原语数；excluded_or_archived_count 为已驳回/归档/确认误报数；min_verify_severity 为项目生效门槛；distinct_by_fingerprint / distinct_by_cluster 为去重口径的独立漏洞数（不合并记录）。聚合在同一数据库快照计算。",
    scope: "findings:read",
    tags: ["Findings"],
    query: {
      ...listTimeQuery("首次发现时间"),
      include_verification_escalations: { type: "boolean", description: "另附项目当日 UTC 分类计数、策略缺口数和最近五个样本 ID，不受列表筛选影响。" },
      canvas_id: { type: "string", description: "逗号分隔的来源画布 UUID，收窄聚合范围" },
      severity: { type: "string" },
      profile: { type: "string" },
      category: { type: "string" },
      verify_status: { type: "string" },
      disposition: { type: "string" },
      fingerprint: { type: "string" },
      attention_scope: {
        type: "string",
        enum: ["default", "below_threshold", "excluded_or_archived", "all"],
        description: "可选展示范围：default（达标活跃）、below_threshold（低于门槛原语）、excluded_or_archived（已驳回/归档/确认误报）、all（全量）",
      },
      q: { type: "string", maxLength: 200 },
    },
  },
  {
    method: "get",
    path: "/projects/{id}/reports",
    summary: "项目报告聚合（任务总报告版本 + 各 confirmed Finding 独立报告）",
    description: "只读编组已有 task_reports 与 finding_reports；不派发、不改版本。可选 canvas_id 收窄到单个任务。指定时间范围时只返回区间内成功生成的版本，每条已确认发现取区间内最新版本，省略无匹配的任务和发现。",
    scope: "tasks:read",
    tags: ["Reports"],
    query: {
      ...listTimeQuery("报告生成时间"),
      canvas_id: { type: "string", format: "uuid", description: "只返回该任务画布的报告编组" },
    },
  },
  {
    method: "patch",
    path: "/projects/{id}",
    summary: "更新项目",
    scope: "projects:write",
    tags: ["Projects"],
    body: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        status: { type: "string", enum: ["active", "archived"] },
      },
    },
  },
  { method: "post", path: "/projects/{id}/archive", summary: "归档项目", scope: "projects:write", tags: ["Projects"] },

  // shared assets
  { method: "get", path: "/projects/{id}/shared-assets", summary: "项目共享资产目录", scope: "assets:read", tags: ["Shared Assets"], ...assetDirectory },
  { method: "post", path: "/projects/{id}/shared-assets", summary: "上传项目共享资产（x-asset-key 指定逻辑路径）", scope: "assets:write", tags: ["Shared Assets"], ...assetUpload },
  { method: "get", path: "/projects/{id}/shared-assets/policy", summary: "项目共享资产策略（含平台开关与保留期设置）", scope: "assets:read", tags: ["Shared Assets"], responses: assetPolicyResponses },
  { method: "patch", path: "/projects/{id}/shared-assets/policy", summary: "更新共享资产策略。自动归档不含永久删除，另以 purge_enabled 显式授权巡检及任务重试、删除时清除工件", scope: "assets:write", tags: ["Shared Assets"], responses: assetPolicyResponses, body: { type: "object", additionalProperties: false, properties: { platform_enabled: { type: "boolean" }, purge_enabled: { type: "boolean" }, retention_enabled: { type: "boolean" }, retention_days: { type: "integer", minimum: 1, maximum: 3650, nullable: true }, canvas_artifact_retention_days: { type: "integer", minimum: 1, maximum: 365 }, archived_purge_days: { type: "integer", minimum: 1, maximum: 3650 } } } },
  { method: "post", path: "/projects/{id}/shared-assets/retention/sweep", summary: "默认预览。dry_run=false 仅执行可恢复归档；永久删除还须项目授权并逐项回传 confirm_purge 清单，全部阶段共用 limit", scope: "assets:write", tags: ["Shared Assets"], ...assetRetentionSweep },
  { method: "get", path: "/findings/{id}/shared-assets", summary: "Finding 只读工作包目录", scope: "assets:read", tags: ["Shared Assets"], ...assetDirectory },
  { method: "post", path: "/findings/{id}/shared-assets", summary: "上传 Finding 共享资产", scope: "assets:write", tags: ["Shared Assets"], ...assetUpload },
  { method: "get", path: "/platform/shared-assets", summary: "平台共享资产目录（管理员）", scope: "assets:manage", tags: ["Shared Assets"], ...assetDirectory },
  { method: "post", path: "/platform/shared-assets", summary: "上传平台共享资产（管理员）", scope: "assets:manage", tags: ["Shared Assets"], ...assetUpload },
  { method: "post", path: "/shared-assets/{id}/archive", summary: "归档共享资产（保留历史版本，拒绝隔离资产）", scope: "assets:write", tags: ["Shared Assets"] },
  {
    method: "post",
    path: "/shared-assets/{id}/promote",
    summary: "将画布级工件提升为项目可复用共享资产（project_reusable）",
    description: "要求 assets:read 和 assets:write，缺少 assets:read 返回 403 ASSETS_READ_REQUIRED。仅限活跃的 project 作用域共享资产，平台资产与 Finding 资产禁止提升。",
    scope: "assets:write",
    tags: ["Shared Assets"],
    responses: {
      "200": assetDetails,
      "400": { description: "资产 ID 非法", content: { "application/json": { schema: ErrorSchema } } },
      "403": { description: "缺少 assets:read（ASSETS_READ_REQUIRED）、无权提升或非项目级共享资产（平台/Finding 资产禁止提升）", content: { "application/json": { schema: ErrorSchema } } },
      "404": { description: "资产不存在", content: { "application/json": { schema: ErrorSchema } } },
      "409": { description: "资产已隔离或已归档", content: { "application/json": { schema: ErrorSchema } } },
    },
  },
  {
    method: "post", path: "/shared-assets/{id}/restore", summary: "恢复归档资产，拒绝与活跃文件同名或互为父子路径的键",
    scope: "assets:write", tags: ["Shared Assets"],
    description: "平台资产另需管理员权限。恢复成功时记录 restored_at，重新计算保留期。",
    responses: {
      "409": {
        description: "资产已隔离、未归档或路径冲突。父子路径冲突时，仅对同时具有 assets:read 的调用者返回冲突键和方向。",
        content: { "application/json": { schema: {
          type: "object", required: ["error"],
          properties: {
            error: { type: "string", enum: ["asset_quarantined", "asset_not_archived_conflict", "asset_restore_key_conflict"] },
            conflict_key: { type: "string", description: "同一作用域内冲突的活跃逻辑键" },
            conflict_direction: { type: "string", enum: ["ancestor", "descendant"], description: "活跃逻辑键是待恢复键的父路径或子路径" },
          },
        } } },
      },
    },
  },
  { method: "patch", path: "/shared-assets/{id}/review-hold", summary: "保留或解除项目资产的人工审核保护，保护期间禁止永久删除", scope: "assets:write", tags: ["Shared Assets"], body: { type: "object", additionalProperties: false, required: ["review_hold"], properties: { review_hold: { type: "boolean" } } } },
  { method: "get", path: "/shared-assets/{id}/content", summary: "下载活跃资产当前版本，校验完整文件后返回", scope: "assets:read", tags: ["Shared Assets"], responses: AssetContentResponses },
  { method: "get", path: "/shared-assets/{id}/preview", summary: "预览活跃资产当前版本，校验完整文件后截断文本（上限 128 KiB）", scope: "assets:read", tags: ["Shared Assets"], responses: AssetReadErrors },
  { method: "get", path: "/shared-assets/{id}", summary: "只读当前文件信息和分类依据，不读取正文", scope: "assets:read", tags: ["Shared Assets"], responses: { "200": assetDetails } },
  { method: "patch", path: "/shared-assets/{id}", summary: "编辑共享资产正文或说明", scope: "assets:write", tags: ["Shared Assets"], ...assetUpdate },
  { method: "patch", path: "/shared-assets/{id}/classification", summary: "更正当前版本分类", scope: "assets:write", tags: ["Shared Assets"], ...assetCorrection },
  { method: "post", path: "/shared-assets/{id}/versions", summary: "上传共享资产新版本", scope: "assets:write", tags: ["Shared Assets"], ...assetVersion },
  { method: "delete", path: "/shared-assets/{id}", summary: "删除共享资产（拒绝隔离资产，存在历史 Job/消息引用时转为归档）", scope: "assets:write", tags: ["Shared Assets"], ...assetDelete },
  { method: "get", path: "/projects/{id}/workspace-snapshots", summary: "项目级只读工作区快照清单（#2016）", scope: "assets:read", tags: ["Shared Assets"] },
  { method: "get", path: "/projects/{id}/canvases/{canvasId}/workspace-snapshots", summary: "Canvas 只读工作区快照清单（#1512）", scope: "assets:read", tags: ["Shared Assets"] },
  { method: "post", path: "/projects/{id}/canvases/{canvasId}/workspace-snapshots", summary: "发布 Canvas 只读工作区快照（source_baseline / build_and_index_cache / analysis_context，tar.gz 持久化前硬拒凭据与路径逃逸）", description: "配额仅计活跃版本。版本号按全部状态和有效历史审计递增。", scope: "assets:write", tags: ["Shared Assets"], bodyContentType: "application/gzip", body: { type: "string", format: "binary" }, responses: { "503": { description: "workspace_snapshot_blob_gc_pending：同摘要内容尚在清理隔离中，核清前禁止重新发布。" } } },
  { method: "get", path: "/projects/{id}/canvases/{canvasId}/workspace-snapshots/{snapshotId}", summary: "查看 Canvas 工作区快照元数据", scope: "assets:read", tags: ["Shared Assets"] },
  { method: "get", path: "/projects/{id}/canvases/{canvasId}/workspace-snapshots/{snapshotId}/archive", summary: "下载 Canvas 工作区快照归档（撤销或归档后拒绝）", scope: "assets:read", tags: ["Shared Assets"] },
  { method: "post", path: "/projects/{id}/canvases/{canvasId}/workspace-snapshots/{snapshotId}/revoke", summary: "撤销 Canvas 工作区快照（立即阻断新交付，不声称收回已读副本）", scope: "assets:write", tags: ["Shared Assets"], body: { type: "object", additionalProperties: false, properties: { reason: { type: "string" } } } },
  { method: "post", path: "/projects/{id}/canvases/{canvasId}/workspace-snapshots/{snapshotId}/archive", summary: "归档 Canvas 工作区快照（存在活跃 Job/Attempt 引用时拒绝）", description: "释放活跃配额，提交后回收只读卷。历史挂载及其快照和内容保留供只读审计，无作业引用的快照在宽限期后清理。", scope: "assets:write", tags: ["Shared Assets"] },

  // tasks / canvases
  {
    method: "post",
    path: "/projects/{id}/tasks",
    summary: "创建任务（铸画布 + 入口 job）",
    description: "可选 task_contract 使用共享版本化 schema；原始 content 保留。非安全缺项返回字段级 warning，必要条件阻塞返回 409 且不创建 Canvas/Job；派发前重新核验当前边界。自由文本未提供契约时返回未评估提示，不按 Markdown 标题拒绝。",
    successStatus: "201",
    responses: {
      "201": {
        description: "任务已创建；warning 不表示失败，不应因此重复创建",
        content: { "application/json": { schema: {
          type: "object", required: ["canvas_id", "job", "task_contract_warnings"],
          properties: {
            canvas_id: { type: "string" }, job: { type: "object" },
            scheduled_start_at: { type: "string", format: "date-time", nullable: true },
            task_contract_warnings: TaskContractFeedbackListSchema,
          },
        } } },
      },
      "409": {
        description: "必要契约条件阻塞、shared_asset_inputs 提交前升版冲突（shared_asset_input_superseded，需用户确认且保留草稿）或配置冲突时不创建任务。" + SnapshotConflictResponse.description,
        content: { "application/json": { schema: {
          type: "object", properties: {
            ...ErrorSchema.properties, ...SnapshotConflictProperties,
            requires_user_confirmation: { type: "boolean" },
            preserve_draft: { type: "boolean" },
            shared_asset_input_errors: { type: "array", items: { type: "object" } },
            task_contract_warnings: TaskContractFeedbackListSchema,
            task_contract_blockers: TaskContractFeedbackListSchema,
          },
        } } },
      },
    },
    scope: "tasks:write",
    tags: ["Tasks"],
    body: {
      type: "object",
      required: ["title", "content"],
      properties: {
        title: { type: "string" },
        content: { type: "string" },
        task_contract: {
          ...z.toJSONSchema(TaskContract, { target: "openapi-3.0", io: "input" }),
          description: "可选结构化契约；JSON UTF-8 最多 20,000 字节，prerequisites.id 必须唯一。已提供契约不论 outcome 省略/task_defined/bounty_submission，都要求目标、资产、范围、证据和验收判据完整；缺项阻塞创建/派发。研究候选须引用同任务 Fact、整个冻结契约摘要与目标判据。赏金仅附加规则：unknown 可补证但拒绝候选，supplied 来源为 operator_supplied，不认证官方真实性。研究候选不等于技术确认、高置信提交资格或任务成功。模板建议不自动成为验收承诺；权限仅能收窄，凭据仅引用，预算为规划字段。",
        },
        allow_egress: { type: "boolean", description: "省略时继承项目默认值" },
        kind: {
          type: "string",
          enum: ["standard", "compose"],
          default: "standard",
          description: "普通任务从空画布开始；组合续挖任务必须显式选择历史 Finding",
        },
        seed_finding_ids: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          uniqueItems: true,
          items: { type: "string", format: "uuid" },
          description: "仅 compose 可用；同项目、未否定处置的具体 Finding UUID（含 pending 等未确认状态）",
        },
        environment: {
          type: "object",
          additionalProperties: false,
          description:
            "可选目标环境（#1219）：software / version 各 1–80 字符，未知子字段会被拒。创建期写入 Canvas target 并冻结进 Job 快照，知识检索按它判定适用性（Web 表单暂未接入，API 调用可直接传）。",
          properties: {
            software: { type: "string", minLength: 1, maxLength: 80 },
            version: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
        scheduled_start_at: {
          type: "string",
          format: "date-time",
          description: "定时开始（ISO-8601）；到点前 Job 保持 pending。与 schedule_beijing_8am 同时给出时以本字段为准",
        },
        shared_asset_inputs: {
          ...z.toJSONSchema(SharedAssetInputsList, { target: "openapi-3.0", io: "input" }),
          description: "可选精确共享资产版本引用数组（上限见 MAX_SHARED_ASSET_INPUTS，每项为 version_id + 64 位小写 content_sha256）；Hub 保持 catalog_readonly 零挂载，提供时冻结到画布并透传给实际执行 Worker 作为初始交付，省略时执行 Worker 默认零初始挂载并按需调用 request_shared_asset 补取。提交前若所选文件已升版，返回 409 shared_asset_input_superseded 且不静默替换。",
        },
        schedule_beijing_8am: {
          type: "boolean",
          description: "为 true 时在下一北京时间 08:00（Asia/Shanghai）开始；scheduled_start_at 优先",
        },
        device: {
          type: "object",
          additionalProperties: false,
          description:
            "真实设备接入（#495 / #504）：声明设备需求，冻结进 Job 快照；需要项目先 PATCH /projects/{id}/settings device_access_enabled=true，否则 409 device_not_authorized。已实现 transport=adb / hdc 且 exclusive=true；设备数据面由沙箱直连 rig 端点，因此设备任务必须允许出网（network_policy.allow_egress=true），否则同样 409 device_not_authorized（#506）。",
          properties: {
            transport: { type: "string", enum: ["adb", "hdc", "serial", "ssh", "net"], description: "已实现 adb 与 hdc（需 DEEPSONAR_DEVICE_TRANSPORTS 开启）；其余取值在契约中保留，传入会被拒（409 device_not_authorized）" },
            key: { type: "string", description: "指定具体设备 key（默认由 broker 分配匹配设备）" },
            model: { type: "string" },
            exclusive: { type: "boolean", default: true },
            ttl_sec: { type: "integer", minimum: 60, maximum: 86400, default: 1800 },
            roles: {
              type: "array",
              items: { type: "string" },
              default: ["test"],
              description: "需要设备租约的角色名（缺省只给 test）；Hub/report/verify 不占用设备",
            },
          },
        },
        plan_objective: {
          type: "object",
          additionalProperties: false,
          required: ["expected_revision", "goal", "completion", "budget"],
          description: "可选授权用户 Plan v2 目标（初始 expected_revision 为 null 或 \"0\"）；省略时 Hub 仍可按平台/项目默认预算自主启用 Plan v2（origin=scheduler_default，require_operator_attestation=false）。",
          properties: {
            expected_revision: { type: ["string", "null"], pattern: "^(?:0|[1-9][0-9]{0,19})$" },
            goal: { type: "string", minLength: 8, maxLength: 4000 },
            require_operator_attestation: { type: "boolean", default: true, description: "为 true 时收口强制要求每条判据具备操作员正向评价；为 false 时 DAG 完成后按常规 Verify/报告门收口" },
            completion: {
              type: "object",
              additionalProperties: false,
              required: ["mode", "description"],
              properties: {
                mode: { type: "string", enum: ["all_tasks", "any_blocking_resolved", "explicit_result"] },
                description: { type: "string", minLength: 8, maxLength: 4000 },
                required_outputs: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 500 } },
              },
            },
            budget: {
              type: "object",
              additionalProperties: false,
              required: ["max_tasks", "max_rounds", "max_no_progress_rounds", "max_parallel_tasks"],
              properties: {
                max_tasks: { type: "integer", minimum: 1, maximum: 1000 },
                max_rounds: { type: "integer", minimum: 1, maximum: 1000 },
                max_no_progress_rounds: { type: "integer", minimum: 0, maximum: 100 },
                max_parallel_tasks: { type: "integer", minimum: 1, maximum: 32 },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "post",
    path: "/projects/{id}/events",
    summary: "注入外部事件（source+event_id 幂等）",
    responses: { "409": SnapshotConflictResponse },
    scope: "tasks:write",
    tags: ["Tasks"],
    body: {
      type: "object",
      required: ["source", "event_id", "event_type"],
      properties: {
        source: { type: "string" },
        event_id: { type: "string" },
        event_type: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        data: { type: "object", additionalProperties: true },
      },
    },
  },
  {
    method: "get",
    path: "/projects/{id}/canvases",
    summary: "画布列表",
    description: "默认及 status=active 将已收口的知识整理移入 status=knowledge_history。status=archived 与 status=all 沿用画布状态。每项投影 execution_state、execution_active_count、pending_count 与 has_running_job（布尔只读字段，仅在该画布存在至少 1 项 status='running' 的 Job 时为 true；仅 pending / claimed / provisioning / waiting_human 时为 false，与 execution_state 及「正在推进」口径独立）。",
    scope: "tasks:read",
    tags: ["Tasks"],
    query: {
      status: { type: "string", enum: ["active", "archived", "all", "knowledge_history"] },
      ...listTimeQuery("任务创建时间"),
    },
    responses: {
      "200": {
        type: "array",
        items: {
          type: "object",
          required: ["id", "title", "status", "job_count", "active_count", "execution_active_count", "pending_count", "has_running_job", "execution_state", ...LatestFinishedJobSchema.required, ...CanvasWaitAttributionSchema.required],
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            target_json: { type: "object" },
            created_at: { type: "string", format: "date-time" },
            status: { type: "string", enum: ["active", "archived"] },
            archived_at: { type: "string", format: "date-time", nullable: true },
            job_count: { type: "integer", minimum: 0 },
            active_count: { type: "integer", minimum: 0 },
            execution_active_count: { type: "integer", minimum: 0 },
            pending_count: { type: "integer", minimum: 0 },
            has_running_job: {
              type: "boolean",
              description: "画布是否存在至少 1 项 jobs.status='running' 的工作（按画布计数；仅等待、领取或准备环境时为 false；已请求暂停但仍有 running 工作时仍为 true）",
            },
            execution_state: { type: "string", enum: ["pausing", "paused", "running"] },
            started_at: { type: "string", format: "date-time", nullable: true },
            ended_at: { type: "string", format: "date-time", nullable: true },
            root_status: { type: "string", nullable: true },
            report_status: { type: "string", nullable: true },
            finding_count: { type: "integer", minimum: 0, description: "达标且未驳回/归档/判误报的默认关注发现数（#2011）。" },
            confirmed_count: { type: "integer", minimum: 0, description: "默认关注口径下已确认的漏洞数（#2011）。" },
            confirmed_open_count: { type: "integer", minimum: 0, description: "默认关注口径下已确认且处置状态为 open 的漏洞数（#1940 / #2011）。" },
            needs_human_finding_count: { type: "integer", minimum: 0, description: "默认关注口径下待人工确认且未归档/未判误报的漏洞数（#1940 / #2011）。" },
            below_threshold_finding_count: { type: "integer", minimum: 0, description: "未驳回/归档但低于项目 minVerifySeverity 的原语数（#2011）。" },
            excluded_or_archived_finding_count: { type: "integer", minimum: 0, description: "已驳回（refuted/false_positive）、归档（archived）或确认误报（rejected_fp）的记录数（#2011）。" },
            succeeded_report_count: { type: "integer", minimum: 0, description: "已成功生成的任务总报告数（#1940 注意力收敛只读统计）。" },
            ...LatestFinishedJobSchema.properties,
            ...CanvasWaitAttributionSchema.properties,
            last_job_id: { type: "string", format: "uuid", nullable: true, description: "最近创建的工作编号，按 created_at、id 依次降序选取。" },
            last_job_status: { type: "string", nullable: true },
            last_job_priority: { type: "integer", nullable: true },
            last_job_at: { type: "string", format: "date-time", nullable: true },
            unfinished_diagnostic: UnfinishedTaskDiagnosticSchema,
          },
        },
      },
    },
  },
  { method: "get", path: "/canvases/{id}", summary: "画布节点与边", description: "canvas 投影 execution_state、execution_active_count、pending_count 与 has_running_job。", scope: "tasks:read", tags: ["Tasks"], responses: { "200": CanvasDetailResponseSchema } },
  {
    method: "get",
    path: "/canvases/{id}/broadcasts",
    summary: "Fact/Finding 广播投递账本",
    description: "返回广播计划及注入 Agent 会话的投递状态；injected 不表示 Agent 已阅读或处理。响应不含广播正文、摘要或哈希。",
    scope: "tasks:read",
    tags: ["Tasks"],
    query: { limit: { type: "integer", minimum: 1, maximum: 1000, default: 500 } },
    responses: {
      "200": {
        type: "object",
        additionalProperties: false,
        required: ["canvas_id", "items", "total", "truncated"],
        properties: {
          canvas_id: { type: "string" },
          total: { type: "integer", minimum: 0 },
          truncated: { type: "boolean" },
          items: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id", "source_job_id", "source_node_id", "source_node_type", "target_job_id", "target_node_id", "target_node_type", "target_node_title", "target_role", "target_role_kind", "attempt", "delivery_status", "title", "error", "planned_at", "delivered_at"],
              properties: {
                id: { type: "string", format: "uuid" },
                source_job_id: { type: "string", format: "uuid" },
                source_node_id: { type: "string", format: "uuid" },
                source_node_type: { type: "string", enum: ["fact", "finding"] },
                target_job_id: { type: "string", format: "uuid" },
                target_node_id: { type: "string", format: "uuid", nullable: true },
                target_node_type: { type: "string", enum: ["intent", "job", "report"], nullable: true },
                target_node_title: { type: "string", nullable: true },
                target_role: { type: "string", nullable: true },
                target_role_kind: { type: "string", nullable: true },
                attempt: { type: "integer", minimum: 1 },
                delivery_status: { type: "string", enum: ["planned", "injected", "failed", "unknown"] },
                title: { type: "string" },
                error: { type: "string", nullable: true },
                planned_at: { type: "string", format: "date-time" },
                delivered_at: { type: "string", format: "date-time", nullable: true },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "get",
    path: "/canvases/{id}/messages",
    summary: "人工消息投递账本",
    description: "返回人工消息的传输与显式确认状态。delivery_blocked_reason 可返回 no_active_attempt、runtime_unavailable、resume_pending 或 planned_timeout，未开始投递超过 10 分钟时标为 failed。injected 仅表示已注入 Agent 会话；只有 acknowledged 表示 Agent 调用了 ack_human_message。",
    scope: "tasks:read",
    tags: ["Tasks"],
    query: { limit: { type: "integer", minimum: 1, maximum: 500, default: 100 } },
  },
  {
    method: "get", path: "/canvases/{id}/messages/{messageId}/attachments/{versionId}/preview",
    summary: "只读预览原消息附件", description: AttachmentReadDescription,
    scope: "tasks:read", tags: ["Tasks", "Shared Assets"], responses: { "200": AttachmentPreviewSchema, ...AssetReadErrors },
  },
  {
    method: "get", path: "/canvases/{id}/messages/{messageId}/attachments/{versionId}/content",
    summary: "下载原消息附件", description: AttachmentReadDescription,
    scope: "tasks:read", tags: ["Tasks", "Shared Assets"], responses: AssetContentResponses,
  },
  {
    method: "post",
    path: "/canvases/{id}/messages",
    summary: "发送人工消息或回复指定人工请求",
    responses: { "409": SnapshotConflictResponse },
    description: "message_id 是客户端 UUID 幂等键；同 ID 更改目标、hub_mode、resume_from_job_id、parallel_dispatch 授权位、版本、正文或附件返回 409。target.kind=hub 在无活跃 Hub 时尝试自动唤醒，若任务已归档、已完成交付或 Hub 轮次达上限则返回结构化 409（HUB_WAKE_CANVAS_ARCHIVED / HUB_WAKE_TASK_FINISHED / HUB_WAKE_BUDGET_EXHAUSTED / HUB_WAKE_UNAVAILABLE）；支持可选 hub_mode（auto | fresh | resume）与 resume_from_job_id（仅限同画布终态历史 Hub）：底层仍创建新 hub_reason Job 并保持历史只读不可变，导入范围严格限定于所选历史 Hub 自身对话与该轮消息（scope=selected_hub_only，不混入其他成员或其他轮次消息），画布已有活跃 Hub 时携带 resume_from_job_id 返回 409 HUB_RESUME_CONFLICT_ACTIVE_HUB，源无效返回 409 HUB_RESUME_SOURCE_INVALID；符合安全投影边界的 Pi 旧 Hub 优先走 restricted_native 受限原生对话导入，DSH 或含压缩/OM 的旧 Hub 自动降级为 structured_excerpt 结构化摘录续接并在 202 回执（hub_resume）、审计及过程流诊断中如实标注；普通消息（parallel_dispatch 省略或 false）严格保持 canvas_busy 与 waiting_human 调度门禁不变，仅显式传入 target.parallel_dispatch=true 时才授权目标 Hub 豁免 canvas_busy（仍遵守 activeHub、waiting_human、pendingHubOlder、root_finished 与 Plan v2 约束）并记入审计；若任务处于暂停态，202 响应携带 canvas_paused=true 仅标明保存时的画布暂停状态，不阻止已有活跃 Attempt 接收投递，也不承诺解除暂停后的具体调度时机。target.kind=request 须携带 request_id/expected_revision，先保存回复并返回 202/reply_saved；断点准备、暂停或外部效果阻塞时回复仍保留。Scheduler 经文件完整性、旧进程退出、预算、快照、授权及队列准入后分配唯一新执行；泛 job/hub 消息不能恢复 waiting_human。附件仍需同项目 active project-scope 与 assets:read。注入 unknown 不自动重发，ACK 与完成分别记账。",
    scope: "tasks:write",
    tags: ["Tasks"],
    body: {
      type: "object",
      additionalProperties: false,
      required: ["message_id", "target", "body"],
      properties: {
        message_id: { type: "string", format: "uuid" },
        target: {
          type: "object",
          additionalProperties: false,
          required: ["kind"],
          properties: {
            kind: { type: "string", enum: ["hub", "job", "request"] },
            hub_mode: { type: "string", enum: ["auto", "fresh", "resume"], description: "kind=hub 时可选：auto（默认）、fresh（新开干净 Hub）、resume（续接指定历史 Hub，须配合 resume_from_job_id）" },
            resume_from_job_id: { type: "string", format: "uuid", description: "kind=hub 且续接历史 Hub 时指定同画布终态 hub_reason Job ID" },
            parallel_dispatch: { type: "boolean", description: "kind=hub 时可选，默认 false；仅显式为 true 时授权 Hub 豁免 canvas_busy 并行增派新工作（仍遵守 waiting_human 与既有内核门禁）" },
            node_id: { type: "string", format: "uuid", description: "kind=job 时必填" },
            request_id: { type: "string", format: "uuid", description: "kind=request 时必填，精确绑定当前人工请求" },
            expected_revision: { type: "integer", minimum: 0, description: "kind=request 时必填，请求当前 revision" },
          },
        },
        body: { type: "string", minLength: 1, maxLength: 8000 },
        attachment_version_ids: { type: "array", maxItems: 20, uniqueItems: true, items: { type: "string", format: "uuid" }, default: [], description: "同项目、scope_type=project、status=active 的附件版本；非空时调用者还必须拥有 assets:read（assets:manage/admin 隐式满足）" },
      },
    },
  },
  {
    method: "post",
    path: "/canvases/{id}/human-nodes/{nodeId}/ignore",
    summary: "忽略未处理的人工介入",
    description: "只忽略非等待执行的 open human 节点。waiting_human 返回 409 HUMAN_REPLY_REQUIRED，须回复对应请求或明确取消；忽略不授权新执行。已忽略节点幂等返回，不表示 Agent ACK 或任务完成。",
    scope: "jobs:control",
    tags: ["Tasks"],
  },
  { method: "get", path: "/canvases/{id}/summary", summary: "画布 L0 骨架（带 durable revision）", description: "canvas 投影 execution_state、execution_active_count、pending_count 与 has_running_job。", scope: "tasks:read", tags: ["Tasks"], responses: { "200": CanvasDetailResponseSchema } },
  {
    method: "get",
    path: "/canvases/{id}/delta",
    summary: "按 durable revision 读取画布 L0 增量（过旧游标返回 CURSOR_GAP）",
    description: "返回 L0 增量与画布生命周期聚合（含 execution_state、execution_active_count、pending_count 与 has_running_job）。",
    scope: "tasks:read",
    tags: ["Tasks"],
    query: { since: { type: "string", pattern: "^[0-9]+$" } },
    requiredQuery: ["since"],
    responses: { "200": LatestFinishedJobSchema },
  },
  {
    method: "get",
    path: "/canvases/{id}/coverage",
    summary: "分页查询画布覆盖前沿定列条目与五态统计（#1579）",
    description:
      "按 Canvas 分页读取 canvas_coverage_items（支持 status 与 surface_kind 筛选）及全画布五态汇总计数（untested/in_progress/tested/blocked/ruled_out）。只作覆盖视图，不替代 Verify 与 goal_review。",
    scope: "tasks:read",
    tags: ["Tasks"],
    query: {
      status: { type: "string", enum: ["untested", "in_progress", "tested", "blocked", "ruled_out"] },
      surface_kind: { type: "string", enum: ["endpoint", "module", "boundary", "role_matrix", "asset", "other"] },
      limit: { type: "integer", minimum: 1, maximum: 100 },
      offset: { type: "integer", minimum: 0, maximum: 10000 },
    },
    responses: {
      "200": { description: "覆盖前沿分页条目与五态统计" },
      "400": { description: "查询参数非法" },
      "404": { description: "画布不存在" },
    },
  },
  {
    method: "get",
    path: "/projects/{id}/coverage",
    summary: "只读分页查询项目级共享覆盖面视图与跨画布去重提示（#1849 P2-2）",
    description:
      "复用 canvas_coverage_items.project_id 分页读取项目下覆盖条目（支持 status、surface_kind、canvas_id、exclude_canvas_id、q 与 limit<=200），返回全项目五态汇总 summary 与按 item_key 聚合的跨画布去重提示 dedupe_hints。只作规划与去重视图，不替代 Verify 与 goal_review。",
    scope: "tasks:read",
    tags: ["Tasks"],
    query: {
      status: { type: "string", enum: ["untested", "in_progress", "tested", "blocked", "ruled_out"] },
      surface_kind: { type: "string", enum: ["endpoint", "module", "boundary", "role_matrix", "asset", "other"] },
      canvas_id: { type: "string", minLength: 1, maxLength: 128 },
      exclude_canvas_id: { type: "string", minLength: 1, maxLength: 128 },
      q: { type: "string", maxLength: 256 },
      limit: { type: "integer", minimum: 1, maximum: 200 },
      offset: { type: "integer", minimum: 0, maximum: 10000 },
    },
    responses: {
      "200": { description: "项目级覆盖前沿分页条目、五态统计与跨画布去重提示" },
      "400": { description: "查询参数非法" },
      "403": { description: "跨项目越权" },
      "404": { description: "项目不存在" },
    },
  },
  { method: "get", path: "/canvases/{id}/nodes/{nodeId}", summary: "画布节点 L1 详情", scope: "tasks:read", tags: ["Tasks"] },
  {
    method: "get",
    path: "/canvases/{id}/facts",
    summary: "画布 Fact 分页列表",
    description: "按 created_at,id 降序 keyset 分页；四类筛选支持逗号分隔多值，同一参数内按 OR 匹配。Finding 关联仅来自同项目、同画布 canonical Finding 与直接结构化证据边。",
    scope: "tasks:read",
    tags: ["Tasks"],
    query: {
      limit: { type: "integer", minimum: 1, maximum: 50, default: 50 },
      after: { type: "string", maxLength: 512 },
      verification_status: { type: "string", description: "逗号分隔，最多 20 个；值为 unverified|verifying|verified|rejected|needs_human" },
      evidence_kind: { type: "string", description: "逗号分隔，最多 20 个；值为 review|test" },
      finding_id: { type: "string", description: "逗号分隔，最多 50 个 Finding UUID" },
      job_id: { type: "string", description: "逗号分隔，最多 50 个 Job UUID" },
    },
    responses: {
      "200": {
        type: "object",
        additionalProperties: false,
        required: ["items", "after", "next_cursor", "has_more", "watermark", "live"],
        properties: {
          items: { type: "array", items: FactSummarySchema },
          after: { type: "string", nullable: true },
          next_cursor: { type: "string", nullable: true },
          has_more: { type: "boolean" },
          watermark: { type: "string" },
          live: { type: "boolean" },
        },
      },
    },
  },
  {
    method: "get",
    path: "/canvases/{id}/facts/summary",
    summary: "画布 Fact 任务级聚合统计（不受 50 条分页窗口截断）",
    description: "只读统计该任务画布下全部 Fact 的 verification_status 分桶计数、canonical Finding 支持/反驳冲突数及最近事实更新时间；复用 tasks:read 与项目范围校验，不改写事实。",
    scope: "tasks:read",
    tags: ["Tasks"],
    responses: {
      "200": {
        type: "object",
        additionalProperties: false,
        required: ["canvas_id", "total", "verification_status", "conflict_count", "latest_updated_at"],
        properties: {
          canvas_id: { type: "string", format: "uuid" },
          total: { type: "integer", minimum: 0 },
          verification_status: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["key", "count"],
              properties: {
                key: { type: "string" },
                count: { type: "integer", minimum: 0 },
              },
            },
          },
          conflict_count: { type: "integer", minimum: 0 },
          latest_updated_at: { type: "string", format: "date-time", nullable: true },
        },
      },
    },
  },
  {
    method: "get",
    path: "/canvases/{id}/facts/{nodeId}",
    summary: "画布 Fact 完整详情与直接证据链路",
    scope: "tasks:read",
    tags: ["Tasks"],
    responses: {
      "200": {
        type: "object",
        additionalProperties: false,
        required: ["fact", "finding", "job", "trace"],
        properties: {
          fact: {
            type: "object",
            additionalProperties: false,
            required: ["id", "canvas_id", "title", "description", "body_json", "verification_status", "job_id", "created_at", "updated_at", "verification", "usage"],
            properties: {
              id: { type: "string", format: "uuid" },
              canvas_id: { type: "string", format: "uuid" },
              title: { type: "string" },
              description: { type: "string" },
              body_json: { type: "object", additionalProperties: true },
              usage: FactUsageDetailSchema,
              verification_status: { type: "string", enum: ["unverified", "verifying", "verified", "rejected", "needs_human"] },
              job_id: { type: "string", format: "uuid", nullable: true },
              created_at: { type: "string", format: "date-time" },
              updated_at: { type: "string", format: "date-time" },
              verification: FactVerificationSchema,
            },
          },
          finding: FactFindingSchema,
          job: FactJobSchema,
          plan_criterion_source: { type: "object", nullable: true, additionalProperties: true, description: "当前 Artifact/Job/Attempt 与留存文件内容版本、eligible 和不可用原因；不包含文件原文。" },
          plan_bindings: { type: "object", additionalProperties: true, description: "最近 32 条操作员判据绑定审计及 truncated；完整决策留在 append-only audit_logs。" },
          goal_review_options: { type: "object", additionalProperties: true, description: "最多20条可显式关联的目标评审身份、判据、expected_review_sha256及阻塞原因；与证据来源共享8MiB预算。可选项不是操作员授权。" },
          control_check_diagnosis: { type: "object", nullable: true, additionalProperties: true, description: "观察模式只读对照检查三维诊断（material_claim / retained_integrity / execution_assurance=not_attested）；普通观察 Fact 为 null，不阻断既有确认硬门。" },
          trace: {
            type: "object",
            additionalProperties: false,
            required: ["nodes", "edges"],
            properties: {
              nodes: { type: "array", maxItems: 101, items: { type: "object", additionalProperties: true } },
              edges: { type: "array", maxItems: 100, items: { type: "object", additionalProperties: true } },
            },
          },
        },
      },
    },
  },
  {
    method: "patch",
    path: "/canvases/{id}/facts/{nodeId}/verification",
    summary: "人工更新 Fact 验证态",
    description: "证据信任收口，不改写 Finding verify_status/disposition。人可写 verified|rejected|needs_human；不能写 unverified/verifying。rejected→verified 必须先 reopen 到 needs_human。数量门禁只认 verified。可选 plan_binding 必须同时提供 verified 和 note；它是明确操作员判据评价，不改变派发或 Finding 状态。来源必须为同 Canvas 的成功 Job/Attempt、当前 Artifact 和实际留存证据；版本冲突返回 409。",
    scope: "jobs:control",
    tags: ["Tasks"],
    body: {
      type: "object",
      additionalProperties: false,
      required: ["status"],
      properties: {
        status: { type: "string", enum: ["verified", "rejected", "needs_human"] },
        note: { type: "string", minLength: 1, maxLength: 2000 },
        plan_binding: {
          type: "object", additionalProperties: false,
          required: ["plan_job_id", "plan_sha256", "criterion_id", "expected_source_sha256", "expected_binding_id", "assessment", "observation"],
          properties: {
            plan_job_id: { type: "string", format: "uuid" },
            plan_sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
            criterion_id: { type: "string", pattern: "^(completion|output-(?:[0-9]|[12][0-9]|3[01]))$" },
            expected_source_sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
            expected_binding_id: { type: "string", format: "uuid", nullable: true },
            assessment: { type: "string", enum: ["satisfies", "contradicts", "inconclusive"] },
            observation: { type: "string", enum: ["positive", "negative", "unspecified"] },
            goal_review: { ...z.toJSONSchema(PlanGoalReviewBinding, { target: "openapi-3.0", io: "input" }),
              description: "可选的显式附加证明。操作员确认目标判据如何覆盖当前Plan判据；Plan必须冻结同一任务契约，关联评审与原始证据持续重验，不授予新的完成authority。" },
          },
        },
      },
    },
    responses: {
      "200": {
        type: "object",
        additionalProperties: false,
        required: ["fact"],
        properties: { fact: FactSummarySchema },
      },
      "409": {
        description: "非 Fact 节点、非法迁移、Plan/证据版本过期、来源不可用或绑定修订冲突",
        content: { "application/json": { schema: ErrorSchema } },
      },
    },
  },
  {
    method: "get",
    path: "/canvases/{id}/finding-research",
    summary: "画布语义去重与相对优先级账本",
    description: "只读投影 finding_research_runs / clusters / members。排序与归并不改写 verify_status、severity 或报告门禁；失败 run 显式保留 error。",
    scope: "findings:read",
    tags: ["Findings"],
  },
  {
    method: "post",
    path: "/projects/{id}/finding-research/recluster",
    summary: "项目级显式重聚类（支持 dry-run 预览与冲突审计）",
    description: "对项目全部 Finding 按最新研究去重规则（上游 Bug/CVE/修复提交锚点、规范化 location 与防长摘要稀释相似度）幂等重聚类。默认 dry_run=true 仅只读预览归组变动与簇内 verify_status/disposition/severity 冲突；显式 dry_run=false 时仅写入 finding_research* 表并清理孤立 cluster，对含相反验证/处置结论（has_opposing_verdict）的冲突簇跳过归属改写以保留独立可见性，绝不修改 findings 表的 verify_status、severity 或 disposition。",
    scope: "findings:write",
    tags: ["Findings"],
    body: {
      type: "object",
      additionalProperties: false,
      properties: {
        dry_run: { type: "boolean", default: true, description: "默认 true 只读预览；设为 false 时落库更新 finding_research* 表。" },
        include_singletons: { type: "boolean", default: false, description: "是否在响应中附带单成员组全集。" },
      },
    },
    responses: {
      "200": {
        type: "object",
        additionalProperties: false,
        required: ["status", "project_id", "dry_run", "run_id", "model", "prompt_revision", "summary", "duplicate_clusters", "changes", "conflicts", "skipped_finding_ids"],
        properties: {
          status: { type: "string", enum: ["succeeded", "noop"] },
          project_id: { type: "string", format: "uuid" },
          dry_run: { type: "boolean" },
          run_id: { type: "string", format: "uuid", nullable: true },
          model: { type: "string" },
          prompt_revision: { type: "string" },
          summary: {
            type: "object",
            additionalProperties: false,
            required: [
              "total_findings",
              "canonical_count",
              "duplicate_count",
              "cluster_count",
              "duplicate_cluster_count",
              "changed_count",
              "conflict_cluster_count",
              "opposing_verdict_cluster_count",
              "skipped_opposing_verdict_cluster_count",
              "skipped_opposing_verdict_finding_count",
            ],
            properties: {
              total_findings: { type: "integer", minimum: 0 },
              canonical_count: { type: "integer", minimum: 0 },
              duplicate_count: { type: "integer", minimum: 0 },
              cluster_count: { type: "integer", minimum: 0 },
              duplicate_cluster_count: { type: "integer", minimum: 0 },
              changed_count: { type: "integer", minimum: 0 },
              conflict_cluster_count: { type: "integer", minimum: 0 },
              opposing_verdict_cluster_count: { type: "integer", minimum: 0 },
              skipped_opposing_verdict_cluster_count: { type: "integer", minimum: 0 },
              skipped_opposing_verdict_finding_count: { type: "integer", minimum: 0 },
            },
          },
          duplicate_clusters: { type: "array", items: { type: "object", additionalProperties: true } },
          clusters: { type: "array", items: { type: "object", additionalProperties: true } },
          changes: { type: "array", items: { type: "object", additionalProperties: true } },
          conflicts: { type: "array", items: { type: "object", additionalProperties: true } },
          skipped_finding_ids: { type: "array", items: { type: "string", format: "uuid" } },
        },
      },
      "400": { description: "无效项目 ID 或请求体", content: { "application/json": { schema: ErrorSchema } } },
      "403": { description: "缺少 findings:write 权限或跨项目访问被拒", content: { "application/json": { schema: ErrorSchema } } },
      "404": { description: "项目不存在", content: { "application/json": { schema: ErrorSchema } } },
    },
  },
  {
    method: "post",
    path: "/tasks/{canvasId}/pause",
    summary: "暂停任务领取新 Job（已运行 Job 安全收尾）",
    scope: "jobs:control",
    tags: ["Tasks"],
    responses: { "200": TaskExecutionControlResponseSchema },
  },
  {
    method: "post",
    path: "/tasks/{canvasId}/start",
    summary: "解除任务暂停并唤醒调度",
    description: "不清除定时计划，也不重试 failed/orphan/cancelled Job；归档任务返回 409。",
    scope: "jobs:control",
    tags: ["Tasks"],
    responses: { "200": TaskExecutionControlResponseSchema, "409": SnapshotConflictResponse },
  },
  {
    method: "post",
    path: "/tasks/{canvasId}/resume-session",
    summary: "继续任务：优先使用旧冻结快照批量重跑启动中断 Worker（同 Job ID、新 Attempt）",
    description:
      "画布无活动 Job 时，先将全部启动中断的 role Worker 原地重新入队；旧 Attempt 与 unknown/never effect 保留且不自动重放。批次或单 Job 中任一冻结快照相对当前受治理身份过期时返回 409 SNAPSHOT_STALE 与 job_ids，不会静默使用旧模型；调用方应逐 Job 使用 rerun-current。无中断批次时才恢复单个可恢复 Job或唤醒 Hub。唤醒 Hub 时若当前 RoleConfig/Credential 无法解析，同样返回 409 SNAPSHOT_STALE。",
    scope: "jobs:control",
    tags: ["Tasks"],
    responses: { "200": TaskResumeResponseSchema, "409": SnapshotConflictResponse },
  },
  {
    method: "post",
    path: "/tasks/{canvasId}/retry",
    summary: "重试任务（清空历史后从意图重跑）",
    description: "保留画布与工作区快照，清空运行数据后按当前配置重新创建入口任务。存在质量观测、外部重复处置等保留引用时返回 409；当前配置无法解析时返回 409 SNAPSHOT_STALE。两种情况均不清空数据。",
    scope: "jobs:control",
    tags: ["Tasks"],
    successStatus: "201",
    responses: { "409": {
      description: TaskConflictResponse.description + SnapshotConflictResponse.description,
      content: { "application/json": { schema: {
        ...ErrorSchema, properties: { ...TaskRetentionProperties, ...SnapshotConflictProperties },
      } } },
    } },
  },
  {
    method: "get",
    path: "/tasks/{canvasId}/retry-availability",
    summary: "查询清空重试的当前阻塞原因",
    description: "只读查询归档状态、活动执行和历史保留引用。使用与重试相同的 jobs:control 和项目范围。allowed 表示本次查询通过这些检查，实际重试仍在事务内重新校验保留引用及当前执行配置。",
    scope: "jobs:control",
    tags: ["Tasks"],
    responses: { "200": { type: "object", required: ["allowed"], properties: {
      allowed: { type: "boolean" }, ...TaskRetentionProperties,
    } } },
  },
  {
    method: "patch",
    path: "/tasks/{canvasId}",
    summary: "更新任务标题、内容或授权用户目标（不改写已冻结 Job 快照）",
    description:
      "同步 canvases.title 与 target_json.title/content/goal，并更新 root 节点标题/body。plan_objective 使用 expected_revision 做用户 CAS；只影响后续 Hub 读图、新派生 Job 与显式重试，不改写已在跑或已结束 Job 的 agent_snapshot_json、Attempt 或事件。归档任务返回 409 TASK_ARCHIVED。",
    scope: "tasks:write",
    tags: ["Tasks"],
    body: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        content: { type: "string", minLength: 1, maxLength: 20000, description: "必要背景、边界与完成标准；同步写入 target_json.content 与 goal" },
        plan_objective: {
          type: "object",
          additionalProperties: false,
          required: ["expected_revision", "goal", "completion", "budget"],
          description: "授权用户的目标 CAS 修订（可接管 scheduler_default 目标并升级为 origin=user，不重置 lifetime 预算）；模型不能提交或弱化此对象。历史 Job/Attempt 保持不可变。",
          properties: {
            expected_revision: { type: ["string", "null"], pattern: "^(?:0|[1-9][0-9]{0,19})$" },
            goal: { type: "string", minLength: 8, maxLength: 4000 },
            require_operator_attestation: { type: "boolean", default: true, description: "为 true 时收口强制要求每条判据具备操作员正向评价；为 false 时 DAG 完成后按常规 Verify/报告门收口" },
            completion: {
              type: "object",
              additionalProperties: false,
              required: ["mode", "description"],
              properties: {
                mode: { type: "string", enum: ["all_tasks", "any_blocking_resolved", "explicit_result"] },
                description: { type: "string", minLength: 8, maxLength: 4000 },
                required_outputs: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 500 } },
              },
            },
            budget: {
              type: "object",
              additionalProperties: false,
              required: ["max_tasks", "max_rounds", "max_no_progress_rounds", "max_parallel_tasks"],
              properties: {
                max_tasks: { type: "integer", minimum: 1, maximum: 1000 },
                max_rounds: { type: "integer", minimum: 1, maximum: 1000 },
                max_no_progress_rounds: { type: "integer", minimum: 0, maximum: 100 },
                max_parallel_tasks: { type: "integer", minimum: 1, maximum: 32 },
              },
            },
          },
        },
      },
    },
    responses: {
      "200": {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "target_json", "plan_objective", "has_active_jobs", "snapshot_rewritten", "message"],
        properties: {
          id: { type: "string", format: "uuid" },
          project_id: { type: "string", format: "uuid" },
          title: { type: "string" },
          status: { type: "string" },
          archived_at: { type: ["string", "null"] },
          target_json: { type: "object", additionalProperties: true },
          plan_objective: { type: ["object", "null"], additionalProperties: true, description: "当前授权用户目标及其 CAS revision" },
          has_active_jobs: { type: "boolean" },
          snapshot_rewritten: { type: "boolean", enum: [false] },
          message: { type: "string" },
        },
      },
    },
  },
  // jobs
  {
    method: "post",
    path: "/jobs",
    summary: "直接创建 job",
    scope: "tasks:write",
    tags: ["Jobs"],
    body: {
      type: "object",
      required: ["project_id", "type"],
      properties: {
        project_id: { type: "string", format: "uuid" },
        type: {
          type: "string",
          description:
            "已注册的公开角色名，或管理员专用的 platform_status_native_summary。该摘要只接受 project_id、type、pty_continuation=checkpoint_once 和可选空 payload。调度器从项目批准目录选择 Pi 或 Claude Code、Anthropic 模型和可信 base 镜像。其他系统任务类型仍由调度器创建。verify 仅用于现有运行镜像冒烟检查。",
        },
        title: { type: "string" },
        payload: { type: "object", additionalProperties: true, properties: {
          goal_review: { ...z.toJSONSchema(TaskGoalReviewRequest, { target: "openapi-3.0", io: "input" }),
            oneOf: [{ required: ["finding_id"], not: { required: ["fact_id"] } }, { required: ["fact_id"], not: { required: ["finding_id"] } }],
            description: "Independent execution-source goal review request. Exactly one finding_id or task-result fact_id with candidate_artifact_id. Reuses the source Canvas in this project; the host freezes source/contract/evidence versions. This does not grant permissions or submission eligibility." },
        } },
        priority: { type: "integer", description: "可选；必须等于系统固定调度档位" },
        timeout_sec: { type: "integer" },
        stall_sec: { type: "integer", minimum: 0, description: "本 Job 产出停滞窗口；0 关闭。优先于角色/项目/平台。" },
        shell_command_timeout_sec: { type: "integer", minimum: 10, maximum: 10800, description: "本 Job 单条 Shell 命令超时（秒，10–10800）；仅作用于受治理 CLI 的 bash/shell 命令，不覆盖文件读写、MCP 或子代理调用。" },
        max_requests: { type: "integer", minimum: 0, description: "本 Job Token 请求上限；0 不限制。" },
        pty_continuation: { type: "string", enum: ["checkpoint_once"], description: "真实管理员用户在创建期显式授权一次 PTY 续做。固定只读摘要必须提供该字段。冻结快照须使用当前注册的 Pi 或 Claude Code 持久会话适配器，且共享资产数组为空。其他离线候选仅记录许可。旧效果保持禁止重放。" },
        shared_asset_inputs: {
          ...z.toJSONSchema(SharedAssetInputsList, { target: "openapi-3.0", io: "input" }),
          description: "可选精确共享资产版本引用数组（上限见 MAX_SHARED_ASSET_INPUTS，version_id + content_sha256）；服务端按当前授权活跃范围核验去重并标记为初始交付，越权不披露存在性，升版冲突返回 409 shared_asset_input_superseded。",
        },
      },
    },
    responses: {
      "400": { description: "固定只读摘要缺少显式许可，或包含额外输入。" },
      "403": { description: "项目范围不匹配，或调用方不是已认证管理员用户。" },
      "409": {
        description: "运行镜像尚未准备完成时可轮询 pull-status。固定只读摘要无法冻结项目、模型、真实沙箱或创建期许可时也返回 409。" + SnapshotConflictResponse.description,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["error", "error_code"],
              properties: {
                error: { type: "string" },
                ...SnapshotConflictProperties,
                error_code: { type: "string", enum: ["runtime_image_not_ready", "NATIVE_STATUS_SUMMARY_UNAVAILABLE", "PTY_CONTINUATION_CONSENT_DENIED", "SNAPSHOT_STALE", "unsupported_config"] },
                image_key: { type: "string", nullable: true },
                readiness: { type: "string", enum: ["ready", "preparing", "unavailable", "error"] },
                preparing: { type: "boolean" },
                task_id: { type: "string", nullable: true },
                checked_at: { type: "string", format: "date-time" },
                poll: {
                  type: "object",
                  properties: { path: { type: "string", enum: ["/runtime-images/registry/pull-status"] } },
                },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "get",
    path: "/jobs",
    summary: "Job 列表",
    description: "返回 Job 基础列（含 parent_job_id 用于关联 Hub 轮次与派生子运行），并按冻结快照投影 agent_cli、model、upstream_model、role_name、credential_provider、role_config_version 与 runtime_image_key。waiting_human 项包含与详情同源的 Scheduler execution_state，区分人工决定、配置/授权等待和未知效果对账；该建议不是恢复授权。分页不变，其他状态不额外读取恢复投影。",
    scope: "tasks:read",
    tags: ["Jobs"],
    query: { project_id: { type: "string", format: "uuid" }, status: { type: "string" } },
  },
  {
    method: "get",
    path: "/jobs/{id}",
    summary: "Job 详情（含事件）",
    description:
      "current 平面快照：Job 的 component_materialization_pack 表示冻结组件，runtime_evidence.prepared_component_pack 是已准备文件的组件包指纹。Job 行、provenance（native/import）与同请求附带的近期事件。导入 Job 默认 historical/readonly。完整事件时间线请走 GET /jobs/{id}/events。human_request 独立有界读取最近持久 human 事件，不受首批 50 条事件影响；无事件为 null，旧 Attempt 或终态的请求只作历史。execution_state.accepted_history_ref 引用持久接受事件；历史接受不授予当前等待、修正或恢复权限。provision_diagnostics 为清理前已持久化的 host 失败诊断，通过原 Attempt 的不可变 system-audit 引用按当前 Job/项目重新验证，仅返回固定阶段/状态/布尔信号及来源；不含 audit 元数据、env、SDK 原文或容器日志，不证明 no-start/用量结算。历史无引用不猜测或回填，条数上限见 provision-failure-evidence.ts。plan_gaps 提供当前 Plan 内容 SHA、判据 ID 与文本（未加载绑定）；权威绑定状态由冻结报告与 Fact 详情读取。device_binding 只投影平台已记录的设备事实：需求是否冻结在快照或只写在画布、角色是否命中、Job 是否真的拿到过租约；没有连接结果记录时明确说明未记录，不把沙箱内探测失败当作设备不可用。",
    scope: "tasks:read",
    tags: ["Jobs"],
    responses: {
      "200": {
        type: "object",
        required: ["human_request", "human_continuation"],
        properties: {
          attempts: {
            type: "array", description: "按执行序号倒序排列，诊断与设备绑定使用同一来源。",
            items: { type: "object", properties: {
              id: { type: "string", format: "uuid" }, attempt_no: { type: "integer" }, ...AttemptDiagnosticProperties,
            } },
          },
          gateway_stream_diagnostic: {
            type: "object", nullable: true,
            description: "同一次执行末次主请求的只读观测。仅跳过已确认的观察记忆请求，身份不明或审计无法唯一匹配时返回未知。HTTP 为网关所见，可能已由适配器转换。排队信号不能证明请求受理、执行、计费或允许重试。",
            properties: {
              match_status: { type: "string", enum: ["matched", "unknown"] },
              category: { type: "string", enum: ["upstream_queue_reported", "upstream_error", "stream_truncated", "malformed_json", "other_stream_diagnostic", "unknown"] },
              http_status: { type: "integer", nullable: true },
              client_error_category: { type: "string", enum: ["malformed_sse_json", "compaction_failed", "runner_error", "none"] },
            },
          },
          device_binding: {
            type: "object",
            description: "#1211 设备绑定诊断：区分未声明需求、尚无执行记录、角色无需设备、申请进度未确认、设备申请失败、申请结果未记录及有租约但无连接结果，并按 Attempt 分档（最多 20 个 Attempt、32 条租约，超出显式截断）。acquire_failed 只认同次执行的结构化设备失败码（优先 outcome_json.reason，缺失时读取 state_json.outcome.reason），不从「Attempt 失败」反推调用过 broker；lease_unrecorded 覆盖 job_attempts.status 中除 active 外的全部终态（succeeded/failed/timeout/orphan/cancelled/interrupted/unknown）与带错误记录的无租约情形，终态原因不复读原文。只读投影，不申请租约、不改调度判断；connection_result_recorded 为 false 时不得解释为连接失败。",
            properties: {
              state: { type: "string", enum: ["not_declared", "not_attempted", "not_applying", "attempted_no_lease", "acquire_failed", "lease_unrecorded", "lease_recorded_unverified"] },
              reason: { type: "string" },
              snapshot_requirement: { type: "object", nullable: true },
              canvas_requirement: { type: "object", nullable: true },
              role_matched: { type: "boolean" },
              leases: { type: "array", maxItems: 32, items: { type: "object" } },
              lease_count: { type: "integer", minimum: 0 },
              leases_truncated: { type: "boolean" },
              attempts: {
                type: "array", maxItems: 20,
                description: "最近 20 个 Attempt 的独立分档（按 attempt_no 倒序）：顶层 state 跟随最新 Attempt；分档判定用全量租约计数，不依赖 32 条显示窗口。不复读错误原文。",
                items: { type: "object", properties: {
                  attempt_id: { type: "string", format: "uuid" },
                  attempt_no: { type: "integer", nullable: true },
                  ...AttemptDiagnosticProperties,
                  state: { type: "string", enum: ["not_declared", "not_attempted", "not_applying", "attempted_no_lease", "acquire_failed", "lease_unrecorded", "lease_recorded_unverified"] },
                  reason: { type: "string" },
                  leases: { type: "array", maxItems: 32, items: { type: "object" } },
                } },
              },
              attempts_truncated: { type: "boolean" },
              connection_result_recorded: { type: "boolean" },
            },
          },
          process_diagnostics: {
            type: "array", maxItems: 64,
            description: "精确绑定 Job/Attempt/Sandbox/Process/原 agent_run 的宿主审计。固定终止类别、实际宿主 kill caller、连接存活时长、来自持久化 worker_sandbox_leases 的平台 worker_id（无租约或 Kubernetes 诚实记 null，不猜代理地址）、PTY DELETE 结果和已核验沙箱销毁结果，不含原始日志、命令、URL 或凭据。退出码未知保持 null，host_kill 不证明 OOM。失败或超时保留 unknown 与旧凭据撤销状态，无合法断点的自动整 Job 恢复尚未交付。",
            items: { type: "object", properties: {
              audit_id: { type: "string" }, observed_at: { type: "string", format: "date-time" },
              observation: { type: "object" }, sandbox_cleanup: { type: "object", nullable: true },
            } },
          },
          effect_reconciliation: {
            type: "object",
            description: "#1624 只读未决记录分列投影：区分阻塞收口/需核验的未决外部效果（blocking_effects）与仅待核实用量的网关请求（usage_awaiting_verification）；不修改账本或 replay_policy，也不授予结清权限。",
            required: ["blocking_effects", "usage_awaiting_verification"],
            properties: {
              blocking_effects: {
                type: "array",
                items: {
                  type: "object",
                  required: [
                    "effect_row_id", "effect_id", "job_id", "job_type", "job_status",
                    "attempt_id", "effect_kind", "status", "replay_policy",
                    "missing_evidence", "owner_role", "diagnostics_path",
                  ],
                  properties: {
                    effect_row_id: { type: "string", format: "uuid" },
                    effect_id: { type: "string" },
                    job_id: { type: "string", format: "uuid" },
                    job_type: { type: "string" },
                    job_status: { type: "string" },
                    attempt_id: { type: "string", format: "uuid" },
                    effect_kind: { type: "string" },
                    status: { type: "string", enum: ["effect_pending", "unknown"] },
                    replay_policy: { type: "string" },
                    ledger_settlement_status: { type: "string", nullable: true },
                    missing_evidence: { type: "string" },
                    owner_role: { type: "string", enum: ["admin", "platform_administrator"] },
                    diagnostics_path: { type: "string" },
                    settlement_path: { type: "string", nullable: true },
                  },
                },
              },
              usage_awaiting_verification: {
                type: "array",
                items: {
                  type: "object",
                  required: [
                    "effect_row_id", "effect_id", "job_id", "job_type", "job_status",
                    "attempt_id", "effect_kind", "status", "replay_policy",
                    "missing_evidence", "owner_role", "diagnostics_path",
                  ],
                  properties: {
                    effect_row_id: { type: "string", format: "uuid" },
                    effect_id: { type: "string" },
                    job_id: { type: "string", format: "uuid" },
                    job_type: { type: "string" },
                    job_status: { type: "string" },
                    attempt_id: { type: "string", format: "uuid" },
                    effect_kind: { type: "string" },
                    status: { type: "string", enum: ["effect_pending", "unknown"] },
                    replay_policy: { type: "string" },
                    ledger_settlement_status: { type: "string", nullable: true },
                    missing_evidence: { type: "string" },
                    owner_role: { type: "string", enum: ["admin", "platform_administrator"] },
                    diagnostics_path: { type: "string" },
                    settlement_path: { type: "string", nullable: true },
                  },
                },
              },
            },
          },
          human_continuation: {
            type: "object", nullable: true,
            description: "请求和断点的管理摘要，不含文件正文、路径、密钥或运行权限；回复保存不代表已启动或完成。",
            properties: {
              id: { type: "string", format: "uuid" }, revision: { type: "integer", minimum: 0 },
              status: { type: "string", enum: ["open", "answered", "dismissed", "closed"] },
              checkpoint_status: { type: "string", enum: ["preparing", "ready", "blocked"] },
              checkpoint_error_code: { type: "string", nullable: true }, resume_error_code: { type: "string", nullable: true },
              mode: { type: "string", enum: ["structured"] },
              overdue_at: { type: "string", nullable: true, format: "date-time" },
              resumed_at: { type: "string", nullable: true, format: "date-time" },
              checkpoint_expires_at: { type: "string", format: "date-time" },
              remaining_execution_ms: { type: "number", nullable: true, minimum: 0 },
            },
          },
          human_request: {
            type: "object", nullable: true, additionalProperties: false,
            required: ["event_id", "attempt_id", "created_at", "current", "payload"],
            properties: {
              event_id: { type: "string", format: "uuid" },
              attempt_id: { type: "string", format: "uuid", nullable: true },
              created_at: { type: "string", format: "date-time" },
              current: { type: "boolean", description: "仅最新活动且未取消 Attempt 的运行中或人工等待请求可为 true；不授予回复或恢复权限。" },
              payload: {
                type: "object", additionalProperties: false,
                properties: {
                  reason: { type: "string" },
                  subject: { type: "object" },
                  guidance: z.toJSONSchema(HumanRequestGuidance, { target: "openapi-3.0" }),
                },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "get",
    path: "/jobs/{id}/gateway-upstream-errors",
    summary: "Job 的上游失败审计回读（只读，显式拉取）",
    description:
      "按 project_id + resource_id 且 at >= Job created_at 回读 gateway.upstream_error 审计，最多 10 条；"
      + "只含平台稳定码、HTTP 状态、body_state、attempt_id、caller_request_id（由调用方提供，仅用于关联、不是可信归因）与观测时间，"
      + "不含上游正文。项目不一致或 Job 创建前的审计行一律排除。这些条件可利用 project/at 索引缩小候选范围，"
      + "但扫描成本尚未实测；该回读由显式请求触发，不挂在 Job 详情的轮询上。",
    scope: "tasks:read",
    tags: ["Jobs"],
    responses: {
      "200": {
        description: "上游失败的平台稳定码审计回读（最多 10 条，项目边界与时间下界见说明）",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["items"],
              properties: {
                items: {
                  type: "array",
                  maxItems: 10,
                  items: {
                    type: "object",
                    required: ["status", "code", "body_state", "at"],
                    properties: {
                      status: { type: "integer", minimum: 100, maximum: 599 },
                      code: { type: "string", enum: ["gateway_upstream_rejected", "gateway_upstream_unavailable", "gateway_upstream_queue_reported"] },
                      body_state: { type: "string", enum: ["observed", "not_counted", "incomplete"] },
                      caller_request_id: { type: "string", format: "uuid", nullable: true },
                      attempt_id: { type: "string", format: "uuid", nullable: true },
                      at: { type: "string", format: "date-time" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "get",
    path: "/jobs/{id}/events",
    summary: "Job 语义事件分页",
    description:
      "history 平面：accepted 语义事件按 (created_at, id) 追加分页；含 attempt_id（导入历史可空）。迟到事件不入账本。不是 live 旁路，不能当作实时流。",
    scope: "tasks:read",
    tags: ["Jobs"],
    query: {
      cursor: { type: "string" },
      after: { type: "string" },
      limit: { type: "integer", minimum: 1 },
    },
  },
  {
    method: "get",
    path: "/jobs/{id}/evidence",
    summary: "Job 原始证据 manifest（含有界 synthetic inflight 回退）",
    description:
      "finalized manifest 缺失但 attempts/*/stream.ndjson 存在时返回有界 synthetic/inflight manifest。已销毁沙箱中的 Session 不会伪造，原因通过 capture_error 返回。",
    scope: "tasks:read",
    tags: ["Jobs"],
    responses: { "200": JobEvidenceResponseSchema },
  },
  {
    method: "get",
    path: "/jobs/{id}/evidence/runtime",
    summary: "按完整归档和 JSON Pointer 回读 Pi RPC 载荷",
    description: "只读当前 Job manifest 中所选 Attempt 的 immutable vendor_export RPC JSON，不读沙箱路径。校验完整源字节与 manifest/请求 SHA 后，先执行 Pi 观察记忆脱敏，再解析 RFC 6901 pointer；空 pointer 返回完整 JSON。value 不使用预览截断。source 描述源归档；bytes/sha256 描述实际选中值（字符串为 UTF-8，其他值为 JSON）。可选 bytes 校验选中值长度。读取字节/并发预算以 runtime-evidence.ts 为准；缺失、不可见、哈希/长度不符、非法指针或超预算均明确拒绝。此接口不触发 Agent 输入或控制副作用。",
    scope: "tasks:read",
    tags: ["Jobs"],
    query: {
      path: { type: "string", required: true, description: "$piArchive.path / $piRef 对应的 Attempt 留存相对路径" },
      attempt_id: { type: "string", required: true },
      sha256: { type: "string", required: true, description: "完整脱敏 RPC JSON 的 SHA-256" },
      pointer: { type: "string", description: "RFC 6901 JSON Pointer，默认空串选择根 JSON" },
      bytes: { type: "integer", minimum: 0, description: "可选的选中值 UTF-8/JSON 字节数断言" },
    },
  },
  {
    method: "get",
    path: "/jobs/{id}/evidence/session",
    summary: "查看 Agent CLI Session",
    description:
      "默认返回主 Session / vendor export。query path 选择 manifest 中的 main / subagent / vendor_export 文件。Pi 观察记忆先对完整归档作脱敏投影，再按 SESSION_VIEW_MAX_BYTES（见 evidence.ts）截断；含 projection 时其 bytes/sha256 描述脱敏全文，meta 仍描述不可变源归档。artifacts 列出全部可切换归档。",
    scope: "tasks:read",
    tags: ["Jobs"],
    query: {
      path: { type: "string", description: "manifest 中的 Session 归档相对路径" },
    },
  },
  {
    method: "get",
    path: "/jobs/{id}/evidence/session/download",
    summary: "下载 Agent CLI Session",
    description: "下载所选 Session 全文。query path 与查看接口相同，默认主 Session。Pi 观察记忆按与预览相同的规则脱敏，不改写源归档或 manifest。发生投影时返回 x-deepsonar-session-projection=pi-memory-redacted 和描述实际下载字节的 Content-Digest；原始来源哈希仍见 manifest。",
    scope: "tasks:read",
    tags: ["Jobs"],
    query: {
      path: { type: "string", description: "manifest 中的 Session 归档相对路径" },
    },
  },
  {
    method: "get",
    path: "/jobs/{id}/evidence/stream",
    summary: "读取已确认的过程流",
    description:
      "只读本机 BLOB_DIR 上的 evidence NDJSON/manifest。信封为 items；source 恒为 evidence。持久化确认点为 appendNormalized 落盘后；游标/去重键为 attempt_id:seq。本副本看不到文件时 visibility=unavailable，不把空页当成零丢失。未落盘窗口标 unpersisted。WS /ws 在 unavailable 时以 4415 STREAM_UNAVAILABLE 关闭。stream-bus 只作非权威投递，不是补读源，也不从过程流重放控制副作用。",
    scope: "tasks:read",
    tags: ["Jobs"],
  },
  {
    method: "patch",
    path: "/jobs/{id}/priority",
    summary: "校验并写入 pending Job 的固定调度档位",
    scope: "jobs:control",
    tags: ["Jobs"],
    body: {
      type: "object",
      required: ["priority"],
      properties: { priority: { type: "integer", description: "不得跨越固定语义档位" } },
    },
  },
  { method: "post", path: "/jobs/{id}/cancel", summary: "取消 job", scope: "jobs:control", tags: ["Jobs"] },
  {
    method: "post", path: "/jobs/{id}/effects/{effectId}/settlement",
    summary: "由管理员以单条人工证据结清历史 effect", scope: "admin", tags: ["Jobs"],
    description: "仅同 Job 的非活动历史 unknown/effect_pending。项目限定 admin 仍受资源归属约束；jobs:control 和 Job token 不授予此权限。同 operation_id、相同规范化 payload 重放原结清结果；同 key 改内容或另 key 覆盖已结清证据返回409。活动/排队 Job 或活动 Attempt 返回409 EFFECT_KERNEL_OWNED，原生结算锁竞争返回409 EFFECT_SETTLEMENT_BUSY。成功仅写 effect 的人工证据与认证主体；不重排 Job、不改 replay_policy、不补写未知用量或退还预算，也不等于维修链已恢复。",
    body: { type: "object", additionalProperties: false, required: ["outcome", "evidence", "operation_id"], properties: {
      outcome: { type: "string", enum: ["not_applied", "applied_run_terminated", "delivered"] },
      evidence: { type: "string", minLength: 8, maxLength: 512, description: "管理员确认结果的书面依据；trim 后校验，不填凭据或 Provider 原文" },
      operation_id: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9._:-]{1,128}$", description: "同 effect 的稳定操作标识；传输重试保持内容不变" },
    } },
  },
  {
    method: "get", path: "/jobs/{id}/recovery-diagnostics",
    summary: "读取单 Job 的未结清效果、修正预算与下一步诊断", scope: "admin", tags: ["Jobs"],
    description: "只读管理面：按 NFR-REL-009 分列该 Job 的阻塞外部效果（unresolved_effects，含账本结算态与用量是否已知，不含 effect error 原文）与待核实用量的网关请求（usage_awaiting_verification，不阻塞业务收口且不推荐管理员结清），并输出与 /jobs/waiting-classification 同源的 classification（回执身份核对不等于平台死路归因已确认）、修正预算状态与既有动作入口引用，不执行任何动作。当 status=waiting_human、category=confirmed_platform_dead_end、无未决外部效果且 completion_accepted=false 时，next_actions 会映射受治理非成功收口动作 close_dead_end_job（POST /jobs/{id}/dead-end-closeout）。settled_usage_unknown 另列已人工结清但用量账本仍缺失/未知的效果，只给读取入口（不重复建议结清、不补零、不放宽预算）；人工看原文走 /jobs/{id}/evidence*。项目限定 admin 仍受资源归属约束。",
    responses: { "200": RecoveryDiagnosticsResponseSchema },
  },
  {
    method: "post", path: "/jobs/{id}/dead-end-closeout",
    summary: "由管理员受治理收口已确认平台死路的历史 waiting_human Job", scope: "admin", tags: ["Jobs"],
    description: "仅在 status=waiting_human、classification=confirmed_platform_dead_end、unresolved_effects 为空且最新内核核验 mark_job_done 回执不为 persisted_deferred 时将 Job 置为 cancelled 并同步 canvas_nodes；写入审计。违反任一硬门返回 409。",
    body: { type: "object", additionalProperties: false, properties: {
      reason: { type: "string", maxLength: 500 },
    } },
  },
  {
    method: "get", path: "/jobs/waiting-classification",
    summary: "跨 Job 等待与终态恢复分类盘点", scope: "admin", tags: ["Jobs"],
    description: "只读跨 Job 诊断：对 waiting_human/failed/timeout/orphan 按内核事实给主分类（unknown_effects / confirmed_platform_dead_end / model_repair_exhausted / unconfirmed_repair_exhausted / human_decision / authorized_operator / no_signal），附带未结清效果计数与 kind、人工等待主题（subject 先看 type：finding 类投影为 finding，platform_blocker 按合法 kind，其余不猜）、被拒完成次数、回执身份核对（rejected_completion_verified）、受控拒绝归因（rejected_completion_cause 与白名单 rejected_completion_error_codes）、最新 Attempt 平台恢复失败事实（platform_recovery_failed）、objective 停止与修正预算状态。回执身份核对不等于归因已确认：达到修正上限时先逐条核对事件 ID 派生、event_dedup/Attempt 归属与 4xx/5xx accepted:false，再读取受控 result.body.error_code 与平台恢复停止事实——仅当 objective 停止、platform_recovery_failed 为真，或全部已核验回执均为平台阻塞码（如 COMPLETION_EFFECT_UNKNOWN / REPAIR_USAGE_UNKNOWN 等）时才判 confirmed_platform_dead_end；全部为模型可修正拒绝码（如 invalid_done / INVALID_REPORT_CITATIONS / HUMAN_REPLY_ACK_REQUIRED 等）时归为 model_repair_exhausted；历史缺码、未识别码或平台/模型混合时归为 unconfirmed_repair_exhausted（次数已耗尽、原因未确认）；仅形状相似而身份核对不通过时不判死路或耗尽。含 project_id（逗号多选包含条件，每个 id 都要逐个在当前 admin 范围内，任一越界整体 403）；项目限定 admin 即使不带 project_id 也会强制收敛到自身项目，过滤值不是授权。status 子集与 limit（≤100）；不返回业务文本，单 Job 细节走 /jobs/{id}/recovery-diagnostics。",
    query: {
      project_id: { type: "string", description: "逗号分隔的项目 UUID（包含条件，逐项校验项目范围）" },
      status: { type: "string", description: "逗号分隔的状态子集：waiting_human/failed/timeout/orphan" },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
    },
    responses: { "200": WaitingClassificationResponseSchema },
  },
  {
    method: "post",
    path: "/jobs/{id}/continuations",
    summary: "保存历史失败任务回复并创建受原预算约束的新任务",
    description: "显式管理入口先幂等保存回复，再校验合法检查点、原始账本、有效执行时钟、原修正期限、当前授权和 Plan 剩余派发名额。202 表示新 Job 已排队，409 返回稳定 blocker 且已保存回复可查询。原 failed 与历史执行身份保留。",
    scope: "jobs:control", tags: ["Jobs"], successStatus: "202",
    body: { type: "object", additionalProperties: false, required: ["mutation_id", "request_id", "expected_revision"],
      oneOf: [{ required: ["reply"] }, { required: ["saved_reply_message_id"] }],
      properties: { mutation_id: { type: "string", format: "uuid" }, request_id: { type: "string", format: "uuid" },
        expected_revision: { type: "integer", minimum: 0 }, saved_reply_message_id: { type: "string", format: "uuid" },
        reply: { type: "object", additionalProperties: false,
          required: ["message_id", "body"], properties: { message_id: { type: "string", format: "uuid" },
            body: { type: "string", minLength: 1, maxLength: 8000 }, attachment_version_ids: {
              type: "array", maxItems: 32, items: { type: "string", format: "uuid" } } } } } },
  },
  {
    method: "post",
    path: "/jobs/{id}/resume",
    summary: "使用旧冻结快照重新执行（同 Job、新 Attempt）",
    description:
      "仅 failed/timeout/orphan/waiting_human。导入时由活动状态归档的 cancelled Job 返回 409 JOB_IMPORTED_READONLY，不可续跑。可恢复的导入 Job 仍须过当前治理 admission；身份漂移或当前配置无法解析时返回 409 SNAPSHOT_STALE，并提示调用 rerun-current。成功时保留画布和旧 Attempt/effect，清理执行元数据并原子转 pending。响应含 provenance。",
    scope: "jobs:control",
    tags: ["Jobs"],
  },
  {
    method: "post",
    path: "/jobs/{id}/rerun",
    summary: "按创建时的冻结快照人工重跑",
    description: "与 resume 共用快照、终态、预算和权限校验。成功入队时审计绑定最新失败执行与预期后继序号。保留历史执行和外部效果。",
    scope: "jobs:control",
    tags: ["Jobs"],
  },
  {
    method: "post",
    path: "/jobs/{id}/rerun-current",
    summary: "按当前配置重新执行（同 Job、新 Attempt、保留画布）",
    description:
      "仅 failed/timeout/orphan/waiting_human。导入 cancelled（活动归档）返回 409 JOB_IMPORTED_READONLY。可恢复的导入 Job 按当前治理完整重冻后再入队，不恢复历史 token/沙箱/密钥。持有 Dispatcher admission lock，并按 Canvas→Job 加锁。payload/parent/canvas/Intent/Fact/Finding 与旧 Attempt/effect 保持不变。响应含 provenance。waiting_human 且断点不可用（断点封存失败或已过期）时，可用 body {abandon_checkpoint:true} 显式放弃旧现场：关闭当前人工请求并记录 close_reason=abandoned_checkpoint，同 Job 以新 Attempt、按当前配置执行；现场仍为 ready 或没有可放弃请求时返回 409 CHECKPOINT_ABANDON_NOT_APPLICABLE，不放宽凭据保护、不恢复原生会话。",
    scope: "jobs:control",
    tags: ["Jobs"],
  },

  // findings / reports
  {
    method: "get",
    path: "/findings",
    summary: "Finding 列表（SARIF 对齐）",
    description: "筛选字段支持逗号分隔多选；不同维度 AND。默认按所属项目有效 minVerifySeverity 收敛并排除 refuted/false_positive/archived/rejected_fp；显式传 attention_scope、fingerprint、severity 或已驳回/归档状态筛选时尊重显式条件。带 limit/cursor 返回游标页，按 created_at/id 降序，列表为当前可变视图。技术验证、严重度与语义研究排序分列返回：research / dedupe_cluster_id / canonical_finding_id / priority_score 不改写 verify_status。没有 tasks:read 时，普通列表和分页列表的 evidence_refs_json 都隐藏该 Finding 历次人工引用的证据，包括人工再次引用的原有证据。",
    scope: "findings:read",
    tags: ["Findings"],
    query: {
      ...listTimeQuery("首次发现时间"),
      project_id: { type: "string", description: "逗号分隔的项目 UUID（同维度 OR）" },
      canvas_id: { type: "string" },
      severity: { type: "string" },
      profile: { type: "string" },
      category: { type: "string" },
      verify_status: { type: "string" },
      disposition: { type: "string", description: `逗号分隔的处置状态：${FINDING_DISPOSITIONS.join(", ")}` },
      fingerprint: { type: "string", description: "逗号分隔的 fingerprint 精确匹配（跨 Job 身份查询，不合并记录）" },
      attention_scope: {
        type: "string",
        enum: ["default", "below_threshold", "excluded_or_archived", "all"],
        description: "可选展示范围：default（达标活跃）、below_threshold（低于门槛原语）、excluded_or_archived（已驳回/归档/确认误报）、all（全量）",
      },
      q: { type: "string", maxLength: 200, description: "标题、位置、摘要、指纹的不区分大小写字面子串；%/_ 不作通配符" },
      limit: { type: "integer", minimum: 1, maximum: 50 },
      cursor: { type: "string" },
    },
  },
  {
    method: "get",
    path: "/findings/{id}",
    summary: "Finding 完整详情与结构化验证追踪",
    description: "project_research_features 仅显示当前来源匹配的特征计算状态/字段覆盖；权威身份不足且关系质量门未验收，不返回跨任务同问题建议。trace 仅投影同画布的结构化来源、review/test 证据、Fact/Intent 有向流、Verify 轮次与 exact Hub 关联；不从 prompt 推断关系。research / cluster_members / last_research_run 是语义去重与相对优先级，不改写 verify_status、severity 或报告门禁。derived_from_findings 为只读同项目来源发现摘要（id/title/severity/verify_status/disposition/canvas_id），严格受 findings:read 与同项目作用域约束，绝不泄露跨项目记录且不改写来源发现状态。disposition_history 给出逐次人工处置（by 和 at 分别取自该次审计的 actor_id 和 at）与该次追加的证据目标（evidence_id/artifact_id/job_id/canvas_id/statement/kind，不含原始 uri）。没有 tasks:read 时省略历史和报告 Job 的 report_input_json，并从 evidence_refs_json 和 verification_jobs[].payload_json.finding.artifact_refs 隐藏该 Finding 历次人工引用的证据。原有证据被人工再次引用时也隐藏，原证据与历史 Job 不变。",
    scope: "findings:read",
    tags: ["Findings"],
    query: {
      view: {
        type: "string",
        enum: ["full", "trace"],
        description: "可选投影模式：默认 full 返回完整详情；trace 仅返回只读验证追踪（不持有写锁，跳过证据字节校验与附表加载）",
      },
    },
  },
  {
    method: "get",
    path: "/findings/{id}/candidates",
    summary: "当前有效的持久词法候选",
    description: "只读活动代的规范双端词法候选；每次复核当前来源摘要与权限，隐藏过期端点。25条关系窗口加1条lookahead，失效过滤后不补扫；next_cursor推进原关系窗口。游标绑定主体与活动代/规则，变化409要求刷新。明确pending/running/succeeded/failed/stale与重建中；没有同问题/同根因、传递分组或自动处置。内部证据元信息摘要只用于失效，不返回证据内容或证据摘要；声明哈希仍读取原文，行数预算不是严格字节上限。",
    scope: "findings:read",
    tags: ["Findings"],
    query: { cursor: { type: "string", maxLength: 2048, description: "前页游标；省略从当前活动代首窗口读取" } },
  },
  {
    method: "get",
    path: "/findings/{id}/lexical-search",
    summary: "跨任务 Finding 有界词法检索",
    description: "仅对当前项目按 UUID seek 的128条来源窗口排名，另读1条判断后续窗口，返回最多25项；不是全项目top-K或持久关系。相似仅为声明文本线索，身份/版本/根因仍未知；不读取Evidence或共享资产。每次请求重新鉴权。cursor绑定主体声明摘要与规则，主体变化返回409 CURSOR_GAP，需刷新。rank_truncated标记窗口内结果截断；无结果不表示明确不同。",
    scope: "findings:read",
    tags: ["Findings"],
    query: { cursor: { type: "string", maxLength: 2048, description: "上一窗口返回的不透明游标；省略从头扫描" } },
  },
  {
    method: "get",
    path: "/findings/{id}/duplicates",
    summary: "同项目跨 canvas 的重复候选（只读）",
    description: "在同一 project 内跨 canvas 返回 fingerprint 精确匹配、location 前缀匹配（双向 starts_with）与同 canvas research cluster 成员的并集，每条标注 match_reason= fingerprint_equal | location_prefix | same_research_cluster。只读：不合并记录、不改写 verify_status/disposition，也不承诺自动判重。显式 project_id 与本记录项目不一致时返回 403 CROSS_PROJECT_DUPLICATE_QUERY；候选不返回证据正文或凭据。",
    scope: "findings:read",
    tags: ["Findings"],
    query: {
      project_id: { type: "string", format: "uuid", description: "仅允许与本记录相同的项目；跨项目显式拒绝" },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    },
  },
  {
    method: "get",
    path: "/findings/{id}/evidence-trace",
    summary: "Finding Fact↔Evidence 只读溯源（确认依据可复查）",
    description: "按 used_fact_ids 解析 canvas Fact 节点（非 artifact_evidence FK）；诊断缺失引用、错误类型、跨项目/画布、来源失败、修订不符；source_event 绑定真实当前成功 Attempt，精确 URI 以共享 8 MiB 预算重读保留字节，不以 manifest 摘要或后缀匹配冒充观测。facts.retained_bytes_verified 仅表示字节核验；runtime_claim_structured 表示 Agent 声明形状，execution_assurance 固定 not_attested，runtime_proof=false；每条 Fact 附带观察模式只读 control_check_diagnosis（material_claim / retained_integrity / execution_assurance=not_attested，分离引用记录是否同一记录、双方宿主实测字节是否相同与未实测未知态，不阻断既有确认硬门）。replay.kind=evidence_integrity_check，不运行命令，也不改写 Verify、Plan 或提交资格。content_integrity_digest 为历史冻结摘要，与 Hub gate_fingerprint / evidence_signature 分离。不扩大 findings:read 权限。",
    scope: "findings:read",
    tags: ["Findings"],
  },
  {
    method: "patch",
    path: "/findings/{id}/disposition",
    summary: "人工更新 Finding 处置态",
    description: "disposition 为人工业务闭环；confirmed_vuln 是人工确认的事实，可独立于 verify_status 且不改写它（#1264）；可带 evidence_refs（≤10 个本项目 artifact_evidence id，越界 400 EVIDENCE_REF_NOT_FOUND）。duplicate 必须同时提供 duplicate_of（同 project、存在、非自身），用来把「已提交同族重复」与平台 refuted/inconclusive 分开；非 duplicate 处置不接受 duplicate_of。没有 tasks:read 时，响应的 evidence_refs_json 隐藏本次和此前人工引用的证据，含人工再次引用的原有证据。",
    scope: "findings:write",
    tags: ["Findings"],
    body: {
      type: "object",
      required: ["disposition"],
      additionalProperties: false,
      properties: {
        disposition: { type: "string", enum: [...FINDING_DISPOSITIONS] },
        note: { type: "string", maxLength: 2000 },
        duplicate_of: { type: "string", format: "uuid", description: "仅 disposition=duplicate 时必填，必须同 project 且不是自身" },
        evidence_refs: {
          type: "array",
          maxItems: 10,
          description: "可核查证据：本项目已存在的 artifact_evidence id，追加写入且去重；越界或不存在返回 400 EVIDENCE_REF_NOT_FOUND",
          items: { type: "string", format: "uuid" },
        },
      },
    },
  },
  {
    method: "post",
    path: "/findings/{id}/verification-metadata",
    summary: "依据同画布独立证据更正或撤销验证元数据",
    description: "需 findings:read 与 findings:write。expected_change_id 与当前 verification_metadata.change_id 一致，首次更正为 null。只能提交与平台复算一致的修订、来源范围及证据锚点。归属或证据异常、过期或重复撤销返回 409。不会改变技术判定或人工处置。",
    scope: "findings:write",
    tags: ["Findings"],
    body: z.toJSONSchema(VerificationMetadataChange, { target: "openapi-3.0", io: "input" }) as Record<string, unknown>,
  },
  {
    method: "patch",
    path: "/findings/{id}/verify-status",
    summary: "人工处理等待中的 Finding 技术验证",
    description: "needs_human 分支要求等待人工的 Hub。inconclusive 分支仅接受 needs_human 且无活动执行、未决效果或开放轮次，必须提交原因、当前 subject revision/状态/最后轮次和 mutation_id。同编号同决定重放，同编号不同决定或过期状态返回409。新增独立终结轮次，审计与状态同事务。",
    scope: "findings:write",
    tags: ["Findings"],
    body: z.toJSONSchema(FindingVerifyStatusBody, { target: "openapi-3.0", io: "input" }) as Record<string, unknown>,
  },
  {
    method: "post",
    path: "/findings/{id}/vulnology/override",
    summary: "管理员记录 Finding 的 Vulnology 形式化验证复核备注",
    description: "仅限 admin 权限，必填原因与当前 subject_revision（不匹配返回 409）。同事务写入不可变审计（finding.vulnology.override）与内部复核备注，绝不解除或绕过自动形式化/完整性门禁，不伪造 formal_verified=true，不改写历史验证轮次或 verify_status，且导出报告不披露内部操作人标识与备注正文。",
    scope: "admin",
    tags: ["Findings"],
    body: z.toJSONSchema(VulnologyOverrideBody, { target: "openapi-3.0", io: "input" }) as Record<string, unknown>,
    responses: {
      "200": {
        type: "object",
        additionalProperties: false,
        required: ["finding_id", "verify_status", "formal_verified", "blocking", "override", "vulnology"],
        properties: {
          finding_id: { type: "string", format: "uuid" },
          verify_status: { type: "string" },
          formal_verified: { type: "boolean" },
          blocking: { type: "boolean" },
          override: {
            type: "object",
            required: ["actor_id", "actor_type", "reason", "overridden_at", "subject_revision", "prior_status"],
            properties: {
              actor_id: { type: "string" },
              actor_type: { type: "string" },
              reason: { type: "string" },
              overridden_at: { type: "string" },
              subject_revision: { type: "string", nullable: true },
              prior_status: { type: "string", nullable: true },
            },
          },
          vulnology: { type: "object", additionalProperties: true, nullable: true },
        },
      },
      "400": { description: "复核原因或 subject_revision 缺失/非法", content: { "application/json": { schema: ErrorSchema } } },
      "403": { description: "非平台管理员（缺少 admin 权限）", content: { "application/json": { schema: ErrorSchema } } },
      "404": { description: "Finding 不存在", content: { "application/json": { schema: ErrorSchema } } },
      "409": { description: "subject_revision 缺失或与当前对象不一致", content: { "application/json": { schema: ErrorSchema } } },
    },
  },
  {
    method: "post",
    path: "/findings/{id}/verify",
    summary: "人工强制创建下一轮 Verify",
    description: "显式人工动作可绕过严重度与已有证据门，但不绕过活动 Verify 唯一约束、最大轮次、画布归属和锁序。独立 Verify 的新主体快照和图上下文排除人工处置引用。",
    scope: "jobs:control",
    tags: ["Findings"],
    successStatus: "202",
    body: {
      type: "object",
      additionalProperties: false,
      properties: { reason: { type: "string", minLength: 1, maxLength: 2000 } },
    },
    responses: {
      "202": {
        type: "object",
        additionalProperties: false,
        required: ["finding_id", "verify_job_id", "round_id", "attempt", "resumed_job_id"],
        properties: {
          finding_id: { type: "string", format: "uuid" },
          verify_job_id: { type: "string", format: "uuid" },
          round_id: { type: "string", format: "uuid" },
          attempt: { type: "integer", minimum: 1 },
          resumed_job_id: { type: "string", format: "uuid", nullable: true },
        },
      },
    },
  },
  {
    method: "post",
    path: "/findings/{id}/evidence-jobs",
    summary: "人工创建结构化补证 Job",
    description: "Scheduler 创建全新的 review/test Job，并冻结 finding_id、runtime snapshot、priority 与 verification_followup。",
    scope: "jobs:control",
    tags: ["Findings"],
    successStatus: "202",
    body: {
      type: "object",
      additionalProperties: false,
      required: ["role"],
      properties: { role: { type: "string", enum: ["review", "test"] } },
    },
    responses: {
      "202": {
        type: "object",
        additionalProperties: false,
        required: ["finding_id", "job_id", "role", "resumed_job_id"],
        properties: {
          finding_id: { type: "string", format: "uuid" },
          job_id: { type: "string", format: "uuid" },
          role: { type: "string", enum: ["review", "test"] },
          resumed_job_id: { type: "string", format: "uuid", nullable: true },
        },
      },
    },
  },
  {
    method: "get",
    path: "/findings/{id}/reports",
    summary: "按版本倒序列出单项报告，供历史查阅",
    scope: "findings:read",
    tags: ["Reports"],
    responses: { "200": { type: "array", items: { type: "object", required: ["id", "version", "status", "summary_json", "created_at"],
      properties: { id: { type: "string", format: "uuid" }, version: { type: "integer" }, status: { type: "string" },
        summary_json: { type: "object" }, openui_uri: { type: "string", nullable: true },
        openui_sha256: { type: "string", nullable: true }, error: { type: "string", nullable: true },
        created_at: { type: "string", format: "date-time" } } } } },
  },
  {
    method: "get",
    path: "/findings/{id}/report",
    summary: "读取最新单 Finding 报告元数据",
    scope: "findings:read",
    tags: ["Reports"],
  },
  {
    method: "post",
    path: "/findings/{id}/report",
    summary: "为 confirmed Finding 生成或刷新版本化报告",
    description: "同一 Finding 最多一个活动报告；刷新追加版本，不改写 Finding 技术状态。默认走免 LLM 沙箱的确定性模板直出，且默认拒绝低于项目 minVerifySeverity 或已驳回/归档/确认误报的 Finding；显式传 llm_polish=true 时启用模型润色，显式传 include_all=true 时允许绕过门槛/归档过滤生成全量单条报告。两种生成模式均在冻结输入前排除人工处置引用。",
    scope: "jobs:control",
    tags: ["Reports"],
    body: {
      type: "object",
      additionalProperties: false,
      properties: {
        llm_polish: { type: "boolean", description: "是否启用模型润色" },
        include_all: { type: "boolean", description: "设为 true 时放行低于门槛或已驳回/归档/确认误报的 Finding" },
      },
    },
  },
  {
    method: "get",
    path: "/canvases/{id}/report",
    summary: "画布最新任务报告元数据",
    description: "新任务报告的冻结输入包含有界 Plan 审计缺口，Markdown 附带只读说明；模型完成声明不构成判据满足，缺少证据绑定为 unknown。历史报告不回写。",
    scope: "tasks:read",
    tags: ["Reports"],
    responses: {
      "200": {
        type: "object",
        required: ["id", "canvas_id", "project_id", "version", "status", "input_uri", "input_sha256"],
        properties: {
          id: { type: "string", format: "uuid" },
          canvas_id: { type: "string" },
          project_id: { type: "string", format: "uuid" },
          version: { type: "integer", minimum: 1 },
          status: { type: "string", enum: ["pending", "generating", "succeeded", "failed"] },
          input_uri: { type: "string" },
          input_sha256: { type: "string" },
          markdown_uri: { type: "string", nullable: true },
          sarif_uri: { type: "string", nullable: true },
          summary_json: { type: "object", additionalProperties: true },
          error: { type: "string", nullable: true },
        },
      },
      "404": {
        description: "任务报告尚未生成，返回当前服务端完成门阻塞原因",
        type: "object",
        required: ["error", "reason", "blocking_findings"],
        properties: {
          error: { type: "string" },
          reason: {
            type: "string",
            enum: [
              "canvas_not_found",
              "root_not_found",
              "root_not_ready",
              "active_work",
              "unsettled_effect",
              "no_role_work",
              "plan_not_ready",
              "findings_not_converged",
              "report_not_dispatched",
              "report_failed",
            ],
          },
          root_status: { type: "string", nullable: true },
          min_verify_severity: { type: "string", nullable: true },
          blockers: { type: "array", items: { type: "string" } },
          blocking_findings: {
            type: "array",
            items: {
              type: "object",
              required: ["finding_id", "title", "verify_status", "issue"],
              properties: {
                finding_id: { type: "string" },
                title: { type: "string" },
                severity: { type: "string", nullable: true },
                verify_status: { type: "string" },
                issue: { type: "string" },
              },
            },
          },
          blocking_effects: {
            type: "array",
            description: "#1624 阻塞画布收口与报告生成的未决外部效果（独立窗口查询，不含仅待核实用量的网关请求）。",
            items: { type: "object" },
          },
          blocking_effects_truncated: {
            type: "boolean",
            description: "#1624 blocking_effects 是否超出返回上限被截断。",
          },
          usage_awaiting_verification: {
            type: "array",
            description: "#1624 不阻塞业务收口但仍待核实用量的网关请求（独立窗口查询，原账本与 replay_policy 保持不变）。",
            items: { type: "object" },
          },
          usage_awaiting_verification_truncated: {
            type: "boolean",
            description: "#1624 usage_awaiting_verification 是否超出返回上限被截断。",
          },
        },
      },
    },
  },
  {
    method: "get",
    path: "/canvases/{id}/reports",
    summary: "按版本倒序读取画布任务报告历史",
    scope: "tasks:read",
    tags: ["Reports"],
  },
  {
    method: "get",
    path: "/canvases/{id}/report/availability",
    summary: "读取任务报告完成门状态",
    description: "报告尚未生成时返回服务端权威的 Root、活跃工作、阈值和阻塞 Finding 状态；不修改任务状态。",
    scope: "tasks:read",
    tags: ["Reports"],
    responses: {
      "200": {
        type: "object",
        required: ["reason", "blocking_findings"],
        properties: {
          reason: { type: "string" },
          root_status: { type: "string", nullable: true },
          min_verify_severity: { type: "string", nullable: true },
          blockers: { type: "array", items: { type: "string" } },
          blocking_findings: {
            type: "array",
            items: {
              type: "object",
              required: ["finding_id", "title", "verify_status", "issue"],
              properties: {
                finding_id: { type: "string" },
                title: { type: "string" },
                severity: { type: "string", nullable: true },
                verify_status: { type: "string" },
                issue: { type: "string" },
              },
            },
          },
          blocking_effects: {
            type: "array",
            description: "#1624 阻塞画布收口与报告生成的未决外部效果（独立窗口查询，不含仅待核实用量的网关请求）。",
            items: { type: "object" },
          },
          blocking_effects_truncated: {
            type: "boolean",
            description: "#1624 blocking_effects 是否超出返回上限被截断。",
          },
          usage_awaiting_verification: {
            type: "array",
            description: "#1624 不阻塞业务收口但仍待核实用量的网关请求（独立窗口查询，原账本与 replay_policy 保持不变）。",
            items: { type: "object" },
          },
          usage_awaiting_verification_truncated: {
            type: "boolean",
            description: "#1624 usage_awaiting_verification 是否超出返回上限被截断。",
          },
        },
      },
    },
  },
  {
    method: "get", path: "/reports/{id}/citations", summary: "列出定稿时明确引用的共享资产",
    description: "按任务或单项报告的读取权限返回 recorded 与 items。旧版未记录与已记录但没有引用分开表达。reference_only 表示只迁移了引用。",
    scope: "tasks:read | findings:read", tags: ["Reports"], responses: { "200": { type: "object", required: ["recorded", "items"], properties: {
      recorded: { type: "boolean" }, items: { type: "array", items: { type: "object",
        required: ["version_id", "content_sha256", "version", "filename", "bytes", "reference_only", "source_instance_id", "source_project_id", "source_version_id"], properties: {
        version_id: { type: "string", format: "uuid" }, content_sha256: { type: "string" }, version: { type: "integer" },
        filename: { type: "string" }, bytes: { type: "integer" }, reference_only: { type: "boolean" },
        source_instance_id: { type: "string", format: "uuid", nullable: true }, source_project_id: { type: "string", format: "uuid", nullable: true },
        source_version_id: { type: "string", format: "uuid", nullable: true },
      } } },
    } } },
  },
  {
    method: "get", path: "/reports/{id}/citations/{versionId}/preview", summary: "预览报告引用的固定版本",
    description: "同时要求报告可读和 assets:read。复核当前项目策略、隔离状态和完整内容。仅保留引用时不查找替代文件。",
    scope: "tasks:read | findings:read", tags: ["Reports", "Shared Assets"], responses: { "200": AttachmentPreviewSchema, ...AssetReadErrors },
  },
  {
    method: "get", path: "/reports/{id}/citations/{versionId}/content", summary: "下载报告引用的固定版本",
    description: "同时要求报告可读和 assets:read。下载重新核对引用、权限、隔离与完整内容。",
    scope: "tasks:read | findings:read", tags: ["Reports", "Shared Assets"], responses: AssetContentResponses,
  },
  {
    method: "get",
    path: "/reports/{id}/markdown",
    summary: "下载 Markdown 报告",
    description: `仅返回服务端已生成的 Markdown 文件；响应为 attachment，不是 JSON。${FINDING_REPORT_DOWNLOAD_SCOPE}`,
    scope: "tasks:read | findings:read",
    tags: ["Reports"],
    responses: {
      "200": {
        description: "Markdown attachment",
        headers: {
          "Content-Disposition": {
            description: "安全的 report-<id>.md 下载文件名",
            schema: { type: "string" },
          },
        },
        content: { "text/markdown": { schema: { type: "string", format: "binary" } } },
      },
    },
  },
  {
    method: "get",
    path: "/reports/{id}/sarif",
    summary: "下载 SARIF 报告",
    description: "仅返回服务端已生成的 SARIF 2.1.0 文件；响应为 attachment，不是 JSON。默认仅包含达标且未驳回/归档/确认误报的 confirmed Finding；显式传 include_all=true 时按冻结 input_uri 导出全部 confirmed Finding。",
    scope: "tasks:read",
    tags: ["Reports"],
    query: {
      include_all: { type: "boolean", description: "设为 true 时包含低于门槛或已驳回/归档/确认误报的 confirmed Finding" },
    },
    responses: {
      "200": {
        description: "SARIF attachment",
        headers: {
          "Content-Disposition": {
            description: "安全的 report-<id>.sarif 下载文件名",
            schema: { type: "string" },
          },
        },
        content: { "application/sarif+json": { schema: { type: "string", format: "binary" } } },
      },
    },
  },
  {
    method: "get",
    path: "/reports/{id}/openui",
    summary: "下载 OpenUI Lang 交互报告源码",
    description: `仅返回服务端已校验落盘的 OpenUI Lang 只读报告源文件；响应为 attachment。${FINDING_REPORT_DOWNLOAD_SCOPE}`,
    scope: "tasks:read | findings:read",
    tags: ["Reports"],
    responses: {
      "200": {
        description: "OpenUI Lang attachment",
        headers: {
          "Content-Disposition": {
            description: "安全的 report-<id>.openui 下载文件名",
            schema: { type: "string" },
          },
        },
        content: { "text/plain": { schema: { type: "string", format: "binary" } } },
      },
    },
  },
  {
    method: "get",
    path: "/reports/{id}/html",
    summary: "下载离线交互式 HTML 报告",
    description: `零外网 CDN 的单文件离线交互报告，内联 Markdown 底稿与 OpenUI 源码。${FINDING_REPORT_DOWNLOAD_SCOPE}`,
    scope: "tasks:read | findings:read",
    tags: ["Reports"],
    responses: {
      "200": {
        description: "Offline interactive HTML attachment",
        headers: {
          "Content-Disposition": {
            description: "安全的 report-<id>.html 下载文件名",
            schema: { type: "string" },
          },
        },
        content: { "text/html": { schema: { type: "string", format: "binary" } } },
      },
    },
  },
  {
    method: "post",
    path: "/canvases/{id}/report/retry",
    summary: "失败报告重试",
    scope: "jobs:control",
    tags: ["Reports"],
    responses: {
      "200": {
        type: "object",
        required: ["ok"],
        properties: { ok: { type: "boolean" }, report_id: { type: "string", format: "uuid" } },
      },
      "409": {
        description: "报告尚未失败、已经成功或不满足重试门禁",
        content: { "application/json": { schema: ErrorSchema } },
      },
    },
  },
  {
    method: "post",
    path: "/canvases/{id}/report/refresh",
    summary: "按当前收敛输入刷新任务报告",
    description: "输入摘要不变时幂等返回；发生变化时追加版本，不覆盖历史报告。",
    scope: "jobs:control",
    tags: ["Reports"],
  },

  // settings
  { method: "get", path: "/global-settings", summary: "全局规则", scope: "agents:read", tags: ["Settings"] },
  {
    method: "patch",
    path: "/global-settings",
    summary: "合并更新全局规则",
    scope: "agents:write",
    tags: ["Settings"],
    body: {
      type: "object",
      required: ["rules"],
      properties: {
        rules: {
          type: "object",
          additionalProperties: true,
          properties: {
            ...Object.fromEntries(["maxGlobalJobs", "maxJobsPerProject", "maxConcurrentProvisioning"]
              .map(key => [key, { type: ["integer", "null"], minimum: 1, maximum: 1000 }])),
            maxConcurrentByProvider: {
              type: "object", additionalProperties: false,
              description: "按模型协议更新全局并发上限。省略保留原值，0 暂停新领取，null 取消该协议的上限。",
              properties: Object.fromEntries(LLM_PROVIDER_PROTOCOLS.map(provider => [provider,
                { type: ["integer", "null"], minimum: 0, maximum: MAX_PROVIDER_CONCURRENCY },
              ])),
            },
            knowledge_retirement_enabled_at: { type: ["string", "null"], description: "知识闲置自动下架的全局启用时间（UTC ISO-8601，不得晚于当前时间）；null 表示回到 provisional 未核实" },
            knowledge_retirement_negative_tasks: { type: ["integer", "null"], minimum: 1, maximum: 1000, description: "知识按版本负评自动下架的独立根任务数阈值；null 回退默认 5" },
            knowledge_retirement_idle_days: { type: ["integer", "null"], minimum: 1, maximum: 3650, description: "知识闲置自动下架天数阈值；null 回退默认 365" },
            verification_escalation: { type: "object", additionalProperties: false, required: ["policy_gap_promote_threshold"],
              properties: { v: { type: "integer", enum: [1] }, policy_gap_promote_threshold: { type: "integer", minimum: 1, maximum: 1000, default: 5 } } },
            knowledge_retirement_grace_days: { type: ["integer", "null"], minimum: 1, maximum: 365, description: "知识自动下架后的保护/可恢复宽限期（天）；null 回退默认 30" },
            traffic_audit_retention_days: { type: ["integer", "null"], minimum: 1, maximum: 3650, description: "流量审计全局默认保留天数（1–3650）；null 回退默认 30 天，保留期内不设大小上限，仅影响新采集记录" },
          },
          description: "全局规则。maxGlobalJobs / maxJobsPerProject 缺省为 null（不限），maxConcurrentProvisioning 缺省为 2（未存覆盖的旧部署升级后亦按 2 生效；显式 null 或 PROVISION_CONCURRENCY=unlimited 为不限），三项均接受 null（不限）或 1–1000 整数、拒绝 0；knowledge_retirement_grace_days 与 traffic_audit_retention_days 仅限全局配置；其余知识下架字段可在项目设置顶层 knowledge_retirement 中按短名覆盖；stallSec / jobTokenMaxRequests 为 0–上限（0=不限制）；shellCommandTimeoutSec 为 10–10800 秒单条 Shell 命令超时（仅作用于受治理 CLI 的 bash/shell 命令，不覆盖文件读写、MCP 或子代理调用）；auditTimeoutSec / verifyTimeoutSec / provisionTimeoutSec 为配置中心第一批；maxConcurrentJobs 只能写在项目设置。",
        },
      },
    },
  },
  {
    method: "get",
    path: "/platform/updates",
    summary: "平台版本发现：最近一次清单同步检查结果",
    description: "#740 P1 第 2 片：只读。比较当前部署版本与 runtime-image-registry.json 的 platform 段（或 legacy platform_version）。GitHub 不可达时只返回 check_error。项目级 token 拒绝（403 PLATFORM_UPDATE_PROJECT_TOKEN_FORBIDDEN）。不提供升级 apply。",
    scope: "admin",
    tags: ["Settings"],
    responses: { "200": PlatformUpdateStatusSchema },
  },
  {
    method: "get",
    path: "/platform/claims",
    summary: "平台级全局暂停领取状态与在途数量",
    description: "#740：持久化在 PostgreSQL，所有 Scheduler 副本在 claim advisory lock 内读取；重启后保持。项目级 token 拒绝（403 PLATFORM_CLAIMS_PROJECT_TOKEN_FORBIDDEN）。",
    scope: "tasks:read",
    tags: ["Settings"],
    responses: { "200": PlatformClaimsStatusSchema },
  },
  {
    method: "post",
    path: "/platform/claims/pause",
    summary: "开启平台级全局暂停领取（新 Job 仍可入队但不领取）",
    description: "只阻止新的 pending → claimed，不取消、不杀、不重放在途 Job。同一原因重复调用幂等（changed=false）；已因其他原因暂停返回 409 PLATFORM_CLAIMS_ALREADY_PAUSED。写审计 platform.claims_pause。",
    scope: "admin",
    tags: ["Settings"],
    body: {
      type: "object",
      additionalProperties: false,
      required: ["reason"],
      properties: {
        reason: { type: "string", enum: ["platform_upgrade", "maintenance"] },
        note: { type: "string", minLength: 1, maxLength: 500 },
      },
    },
    responses: {
      "200": PlatformClaimsStatusSchema,
      "400": InvalidPayloadResponse,
      "409": { description: "已因其他原因暂停", content: { "application/json": { schema: ErrorSchema } } },
    },
  },
  {
    method: "post",
    path: "/platform/claims/resume",
    summary: "解除平台级全局暂停领取并唤醒调度",
    description: "未暂停时幂等（changed=false）。可选 reason：仅当当前暂停原因一致时解除，否则 409 PLATFORM_CLAIMS_PAUSE_REASON_MISMATCH。写审计 platform.claims_resume。",
    scope: "admin",
    tags: ["Settings"],
    body: {
      type: "object",
      additionalProperties: false,
      properties: {
        reason: { type: "string", enum: ["platform_upgrade", "maintenance"] },
      },
    },
    responses: {
      "200": PlatformClaimsStatusSchema,
      "400": InvalidPayloadResponse,
      "409": { description: "暂停原因不一致，未解除", content: { "application/json": { schema: ErrorSchema } } },
    },
  },
  { method: "get", path: "/projects/{id}/settings", summary: "项目规则与 Agent 配置", description: "credential_ids_configured 表示 enabled_credential_ids 是否显式收紧；false 时数组为空但范围动态继承项目可访问凭据，读取不写入配置。", scope: "agents:read", tags: ["Settings"], responses: ProjectSettingsResponses },
  {
    method: "get",
    path: "/readiness",
    summary: "Global task readiness/preflight",
    description: "Read-only checks for governed Hub/Worker RoleConfig, Credential and CLI/model compatibility, connection/model evidence, trusted real-mode runtime images, and network/material policy. Secrets, env names and arbitrary OCI refs are never returned.",
    scope: "agents:read",
    tags: ["Settings"],
    query: {
      allow_egress: { type: "string", enum: ["true", "false"], description: "Optional task network override; does not persist or create a task." },
      material_source: { type: "string", enum: ["workspace_or_offline", "external_or_workspace", "declared", "unspecified"] },
    },
    responses: { "200": { $ref: "#/components/schemas/ReadinessResponse" } },
  },
  {
    method: "get",
    path: "/projects/{id}/readiness",
    summary: "Project task readiness/preflight",
    description: "Uses the project role enablement list and effective network default; allow_egress simulates one task override only.",
    scope: "agents:read",
    tags: ["Settings"],
    query: {
      allow_egress: { type: "string", enum: ["true", "false"], description: "Optional task network override; does not persist or create a task." },
      material_source: { type: "string", enum: ["workspace_or_offline", "external_or_workspace", "declared", "unspecified"] },
    },
    responses: { "200": { $ref: "#/components/schemas/ReadinessResponse" } },
  },
  {
    method: "patch",
    path: "/projects/{id}/settings",
    summary: "更新项目规则与 Agent 配置",
    description: "在同一事务中锁项目行及被引用凭据，校验保留和新增账号引用均存在、active 且对项目可见；省略模型字段也不能绕过。失效引用返回 400 provider_credential_allowlist_stale，配置不变。缺键不收紧，显式 [] 禁止所有凭据；不自动删除白名单键。缺省/回退模型须与缺省账号配置自洽。",
    scope: "agents:write",
    tags: ["Settings"],
    responses: {
      ...ProjectSettingsResponses,
      "400": {
        description: "请求校验失败、旧镜像策略、凭据引用失效或下架策略修正不完整。整次修改不写入；存量下架异常不阻断其他设置更新。",
        content: { "application/json": { schema: {
          ...ErrorSchema,
          properties: {
            ...ErrorSchema.properties, code: { type: "string" },
            issues: InvalidPayloadResponse.content["application/json"].schema.properties.issues,
            knowledge_retirement_issue: RetirementIssue,
          },
        } } },
      },
    },
    body: {
      type: "object",
      properties: {
        knowledge_retirement: {
          ...z.toJSONSchema(ProjectKnowledgeRetirementPatch, { target: "openapi-3.0", io: "input" }),
          description: "项目知识自动下架覆盖。idle_days 为闲置天数，negative_tasks 为确认采用后给出负评的独立根任务数，enabled_at 为不晚于当前时间的 UTC 启用时间（YYYY-MM-DDTHH:mm:ss.sssZ）。省略或传 {} 保留原值（含存量 null），字段传 null 删除该项并继承全局，整个对象传 null 清空全部覆盖。非空策略修改必须同时修正所有非法字段，并移除全部未知键；非对象配置只能显式整项清空。宽限期 grace_days 仅限全局。",
        },
        enabled_agent_clis: { type: "array", minItems: 1, items: { type: "string", enum: ["pi", "dsh"] } },
        enabled_credential_ids: { type: "array", items: { type: "string", format: "uuid" }, description: "显式收紧凭据范围；省略不改变，空数组禁止所有凭据。" },
        default_agent_cli: { type: "string", enum: ["pi", "dsh"], nullable: true, description: "仅跨CLI候选的明确偏好；null清除" },
        default_credential_id: { type: "string", format: "uuid", nullable: true },
        default_model_ref: { type: "string", nullable: true, description: "绑定缺省账号的模型 ID；null 清除，省略时保留并按账号模型配置重验。" },
        fallback_model_refs: { type: "array", maxItems: 16, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 200 }, description: "绑定缺省账号的有序回退模型；清除缺省账号时一起清除。" },
        allow_model_catalog_passthrough: { type: "boolean", description: "显式项目应急授权；默认按账号配置的模型名单校验，不以探测目录授予选模权限。" },
        rules: {
          type: "object",
          additionalProperties: true,
          description: "项目规则覆盖。maxConcurrentJobs 为 0–1000 或 null（清除后继承全局 maxJobsPerProject，全局不限则不限）；0 暂停该项目新 claim；不得修改全局并发键。",
        },
        device_access_enabled: {
          type: "boolean",
          nullable: true,
          description: "真实设备接入（#495）项目级 opt-in；默认关，null 清除。未 opt-in 的项目无法为任务申请设备租约（409 device_not_authorized）。",
        },
      },
    },
  },

  // roles
  {
    method: "get",
    path: "/agent-roles",
    summary: "角色注册表（含调度器分配色）",
    description: "读取全局角色注册表。项目限定 token 可读取注册表，但不能创建、修改或删除角色（写操作返回 403 PROJECT_SCOPE_FORBIDDEN）。",
    scope: "agents:read",
    tags: ["Roles"],
  },
  {
    method: "post",
    path: "/agent-roles",
    summary: "创建角色（颜色由调度器分配）",
    description: "仅 unscoped/admin actor 可修改全局角色注册表；项目限定 token 返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "agents:write",
    tags: ["Roles"],
    body: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "即 job.type" },
        title: { type: "string" },
        description: { type: "string" },
      },
    },
  },
  {
    method: "patch",
    path: "/agent-roles/{id}",
    summary: "更新角色（name 不可改）",
    description: "{id} 是 agent_roles.id UUID，不是角色名。非 UUID 返回 400 INVALID_ROLE_ID。仅 unscoped/admin actor 可修改全局角色注册表；项目限定 token 返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "agents:write",
    tags: ["Roles"],
  },
  {
    method: "delete",
    path: "/agent-roles/{id}",
    summary: "删除 Hub 可下发角色（系统/Hub 角色 409）",
    description: "{id} 是 agent_roles.id UUID，不是角色名。非 UUID 返回 400 INVALID_ROLE_ID。仅 unscoped/admin actor 可修改全局角色注册表；项目限定 token 返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "agents:write",
    tags: ["Roles"],
  },
  { method: "get", path: "/projects/{id}/roles", summary: "项目视角角色启用清单", scope: "agents:read", tags: ["Roles"] },

  // role-configs
  {
    method: "get",
    path: "/role-configs/global",
    summary: "全局 RoleConfig 清单",
    description: "项目限定 token 可读取全局 RoleConfig（#690：响应不再含凭据绑定；credentials 恒为空数组）。",
    scope: "agents:read",
    tags: ["RoleConfig"],
  },
  {
    method: "get",
    path: "/role-configs/bindable",
    summary: "RoleConfig 元数据清单（全局/项目）",
    description: "项目限定 token 只能看到全局与本项目 RoleConfig。#690：can_bind 恒为 false，不再返回凭据绑定字段。",
    scope: "agents:read",
    tags: ["RoleConfig", "Credentials"],
    responses: {
      "200": {
        description: "Bindable RoleConfig metadata",
        content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/BindableRoleConfig" } } } },
      },
    },
  },
  {
    method: "patch",
    path: "/role-configs/{id}/agent-cli",
    summary: "仅更新全局 RoleConfig 的 CLI 偏好（null 清除）",
    description: "{id} 是 role_configs.id UUID（GET /role-configs/bindable 的 id），不是角色名。非 UUID 返回 400 INVALID_ROLE_CONFIG_ID。项目 RoleConfig 返回 400 PROJECT_ROLE_IDENTITY_FORBIDDEN。不改写配置文件。#690：RoleConfig 不再绑定凭据。",
    scope: "agents:write",
    tags: ["RoleConfig"],
    body: {
      type: "object",
      additionalProperties: false,
      required: ["agent_cli"],
      properties: {
        agent_cli: { type: "string", enum: ["pi", "dsh"], nullable: true },
      },
    },
  },
  {
    method: "patch",
    path: "/role-configs/{id}/runtime-image",
    summary: "仅更新全局 RoleConfig 的 runtime_image_key（Provider 绑定列表用）",
    description: "{id} 是 role_configs.id UUID（GET /role-configs/bindable 的 id），不是角色名。非 UUID 返回 400 INVALID_ROLE_CONFIG_ID。项目 RoleConfig 返回 400，项目不得写入 runtime_image_key；镜像由平台目录与 Hub 提案决定；全局配置的 null 表示系统默认底座（deepsonar-base）。",
    scope: "agents:write",
    tags: ["RoleConfig", "RuntimeImages"],
    body: {
      type: "object",
      additionalProperties: false,
      required: ["runtime_image_key"],
      properties: {
        runtime_image_key: { type: "string", nullable: true },
      },
    },
  },
  {
    method: "post",
    path: "/role-configs/{id}/acknowledge-builtin",
    summary: "确认已知悉内置角色提示词基线更新（不改写用户自定义层）",
    description: "{id} 是 role_configs.id UUID。仅内置角色支持；非内置角色返回 400 BUILTIN_BASELINE_NOT_FOUND。须传入 expected_builtin_sha256（可选 expected_version）绑定界面所见基线。缺少摘要返回 400 EXPECTED_BUILTIN_SHA256_REQUIRED，格式错误返回 400 invalid_payload。基线或版本不一致返回 409（BUILTIN_BASELINE_CHANGED / ROLE_CONFIG_VERSION_CONFLICT），不覆盖最新记录。",
    scope: "agents:write",
    tags: ["RoleConfig"],
    body: {
      type: "object",
      additionalProperties: false,
      required: ["expected_builtin_sha256"],
      properties: {
        expected_builtin_sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
        expected_version: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    method: "post",
    path: "/role-configs/{id}/reset-instructions",
    summary: "重置内置角色提示词层为默认（append + NULL）",
    description: "{id} 是 role_configs.id UUID。仅内置角色支持；非内置角色返回 400 BUILTIN_BASELINE_NOT_FOUND。须传入 expected_version 绑定用户确认重置时所见版本。缺少版本返回 400 EXPECTED_VERSION_REQUIRED，格式错误返回 400 invalid_payload。若已被并发修改返回 409 ROLE_CONFIG_VERSION_CONFLICT 并保留最新内容。",
    scope: "agents:write",
    tags: ["RoleConfig"],
    body: {
      type: "object",
      additionalProperties: false,
      required: ["expected_version"],
      properties: {
        expected_version: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    method: "put",
    path: "/role-configs/global/{roleId}",
    summary: "全局 RoleConfig upsert（声明式全量替换）",
    description: "{roleId} 是 agent_roles.id UUID（GET /agent-roles 的 id，或 GET /role-configs/bindable 的 role_id），不是角色名（如 explore）。非 UUID 返回 400 INVALID_ROLE_ID。仅 unscoped/admin actor 可写全局 RoleConfig；项目限定 token 返回 403 PROJECT_SCOPE_FORBIDDEN。#690：不再接受 credentials / pi_extensions。",
    scope: "agents:write",
    tags: ["RoleConfig"],
    body: { $ref: "#/components/schemas/RoleConfigInput" },
  },
  {
    method: "get",
    path: "/projects/{id}/role-configs",
    summary: "项目 RoleConfig 来源清单",
    description: "项目限定 token 只能读取所属项目。#690：RoleConfig 响应不再含凭据绑定。",
    scope: "agents:read",
    tags: ["RoleConfig"],
  },
  {
    method: "put",
    path: "/projects/{id}/role-configs/{roleId}",
    summary: "项目 RoleConfig 覆盖 upsert",
    description: "{roleId} 是 agent_roles.id UUID（不是角色名）。非 UUID 的项目 id 返回 400 INVALID_ID，非 UUID 的 roleId 返回 400 INVALID_ROLE_ID。项目限定 token 只能写所属项目 RoleConfig；runtime_image_key 非 null 返回 400，项目不得写入 runtime_image_key；镜像由平台目录与 Hub 提案决定；跨项目访问返回 403 PROJECT_SCOPE_FORBIDDEN。#757：不接受 agent_cli / model；请使用项目 Agent 偏好。#690：不再接受 credentials / pi_extensions。",
    scope: "agents:write",
    tags: ["RoleConfig"],
    body: { allOf: [{ $ref: "#/components/schemas/RoleConfigInput" }, { not: { anyOf: [{ required: ["agent_cli"] }, { required: ["model"] }] } }] },
  },
  {
    method: "delete",
    path: "/projects/{id}/role-configs/{roleId}",
    summary: "删除项目覆盖，回落全局",
    description: "{roleId} 是 agent_roles.id UUID（不是角色名）。非 UUID 的项目 id 返回 400 INVALID_ID，非 UUID 的 roleId 返回 400 INVALID_ROLE_ID。项目限定 token 只能删除所属项目 RoleConfig 覆盖；跨项目访问返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "agents:write",
    tags: ["RoleConfig"],
  },

  // trusted runtime image catalog / marketplace
  {
    method: "get",
    path: "/runtime-images",
    summary: "镜像市场列表（可按项目和关键字过滤）。#691：项目不再钉版本；返回 project_enabled / visible_project_ids，版本跟随平台 channel 最新 trusted。",
    scope: "images:read",
    tags: ["Runtime Images"],
    query: { project_id: { type: "string", format: "uuid" }, search: { type: "string" } },
  },
  {
    method: "get",
    path: "/runtime-images/contract-selftest",
    summary: "只读自检：catalog tools_manifest_sha256 与本地镜像双哈希比对",
    description: "对当前目录每个 image key 的当前版本，尝试在本机 Docker 比对 catalog 登记的 tools_manifest_sha256 与镜像内 /opt/deepsonar/tool-manifest.json 的文件字节哈希及内嵌 manifest.sha256。双口径接受规则与 #633 / OpenSandbox provision 一致（任一匹配即通过）。本地不存在的镜像返回 skipped_not_local，不使整次自检失败。ok 仅在所有非 skipped 项 match 时为 true。禁止把手工 UPDATE tools_manifest_sha256 当作长期缓解。",
    scope: "images:read",
    tags: ["Runtime Images"],
    responses: {
      "200": {
        description: "自检结果",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["ok", "checked_at", "results"],
              additionalProperties: false,
              properties: {
                ok: { type: "boolean" },
                checked_at: { type: "string", format: "date-time" },
                results: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["image_key", "catalog_sha256", "match", "status"],
                    additionalProperties: false,
                    properties: {
                      image_key: { type: "string" },
                      version: { type: "string", nullable: true },
                      digest: { type: "string", nullable: true },
                      image_ref: { type: "string", nullable: true },
                      catalog_sha256: { type: "string", nullable: true },
                      file_bytes_sha256: { type: "string", nullable: true },
                      embedded_sha256: { type: "string", nullable: true },
                      match: { type: "boolean", nullable: true },
                      status: {
                        type: "string",
                        enum: ["ok", "mismatch", "skipped_not_local", "skipped_no_catalog_hash", "error"],
                      },
                      detail: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "get",
    path: "/runtime-images/registry",
    summary: "获取静态注册表及官方环境覆盖的最新清单",
    scope: "images:read",
    tags: ["Runtime Images"],
    description: "仅返回经过解析校验的不可变 @sha256:64hex 版本；未核实的官方 digest 不会被静态清单伪造。响应保留 schema/images 字段，并附 selected_channel=github|dockerhub|aliyun-acr、source=remote|bundled、fallback、error（脱敏）、checked_at 与按 image_key 关联的 image_status（readiness/preparing/error_code/task_id/phase，操作员可见 immutable_ref）。selected_channel 由平台全局设置决定，不接受 query、env 或请求体覆盖。私有 GitHub Release 可通过 DEEPSONAR_RUNTIME_REGISTRY_GITHUB_TOKEN 读取；凭据只发往 github.com/api.github.com。",
    responses: {
      "200": {
        description: "注册表清单与平台选中的官方分发通道",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["schema", "images", "selected_channel"],
              properties: {
                schema: { type: "string", enum: ["deepsonar.registry/v1", "deepsonar.registry/v2"] },
                schema_version: { type: "integer", enum: [1, 2] },
                images: { type: "array", items: { type: "object", additionalProperties: true } },
                selected_channel: { type: "string", enum: [...RUNTIME_IMAGE_REGISTRY_CHANNELS] },
                source: { type: "string", enum: ["remote", "bundled", "upload"] },
                fallback: { type: "boolean" },
                error: { type: "string", nullable: true },
                stale: { type: "boolean", description: "#761：本次拉取瞬时失败，响应仍为上次成功清单；不单独触发平台更新失败提示。" },
                consecutive_failures: { type: "integer", minimum: 0, description: "#761：连续拉取失败次数。" },
                last_success_at: { type: "string", format: "date-time", description: "#761：最近一次成功拉取时间。" },
                checked_at: { type: "string", format: "date-time" },
                image_status: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["image_key", "readiness", "preparing", "checked_at", "phase"],
                    properties: {
                      image_key: { type: "string" },
                      immutable_ref: { type: "string", nullable: true },
                      readiness: { type: "string", enum: ["ready", "preparing", "unavailable", "error"] },
                      preparing: { type: "boolean" },
                      error_code: { type: "string", nullable: true },
                      error: { type: "string", nullable: true },
                      checked_at: { type: "string", format: "date-time" },
                      task_id: { type: "string", nullable: true },
                      phase: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "patch",
    path: "/runtime-images/registry/channel",
    summary: "切换官方运行时镜像分发通道",
    description: "仅 unscoped/admin actor 可在 github、dockerhub、aliyun-acr 间修改平台全局通道；项目限定 token 返回 403 PROJECT_SCOPE_FORBIDDEN。先异步准备全局默认与现存项目有效镜像；缺图时把引用加入本机拉取队列并返回 202 preparing/saved:false 与当前整队列 pull-status，旧通道保持有效，准备完成后重试才提交。与项目启用共用同一队列，不抢占以免丢掉已入队项。绝不跨通道回退，历史 Job 快照不改写。",
    scope: "images:manage",
    tags: ["Runtime Images"],
    body: {
      type: "object",
      additionalProperties: false,
      required: ["channel"],
      properties: {
        channel: { type: "string", enum: [...RUNTIME_IMAGE_REGISTRY_CHANNELS] },
      },
    },
    responses: {
      "200": {
        description: "通道已切换",
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["selected_channel", "previous_channel"],
              properties: {
                selected_channel: { type: "string", enum: [...RUNTIME_IMAGE_REGISTRY_CHANNELS] },
                previous_channel: { type: "string", enum: [...RUNTIME_IMAGE_REGISTRY_CHANNELS] },
              },
            },
          },
        },
      },
      "202": {
        description: "镜像尚未就绪或已有准备任务，通道未落库",
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["status", "saved", "selected_channel", "proposed_channel", "task"],
              properties: {
                status: { type: "string", enum: ["preparing"] },
                saved: { type: "boolean", enum: [false] },
                selected_channel: { type: "string", enum: [...RUNTIME_IMAGE_REGISTRY_CHANNELS] },
                proposed_channel: { type: "string", enum: [...RUNTIME_IMAGE_REGISTRY_CHANNELS] },
                task: { type: "object", additionalProperties: true },
              },
            },
          },
        },
      },
      "400": InvalidPayloadResponse,
      "403": { description: "项目限定 token 不得修改全局通道", content: { "application/json": { schema: RuntimeRegistryChannelErrorSchema } } },
      "500": { description: "全局通道更新失败", content: { "application/json": { schema: RuntimeRegistryChannelErrorSchema } } },
    },
  },
  {
    method: "post",
    path: "/runtime-images/registry/sync",
    summary: "同步当前部署内置镜像市场文件",
    description: "重新读取并校验当前部署内的注册表文件与环境变量覆盖，幂等同步官方产品和版本到本地数据库；不会联网获取任意 URL。仅 unscoped/admin actor；项目限定 token 返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "images:manage",
    tags: ["Runtime Images"],
  },
  {
    method: "post",
    path: "/runtime-images/registry/pull",
    summary: "异步拉取同步后的远程不可变镜像",
    description: "仅按平台当前 selected_channel 后台执行无 shell 的 docker pull；默认每个官方产品只拉最新一条可用版本（历史 trusted digest 保留给 pin/Job 快照，不批量预热）。缺少该通道引用时返回 409 RUNTIME_IMAGE_CHANNEL_UNAVAILABLE，绝不跨通道降级。本地 raw image ID 不会进入任务。仅 unscoped/admin actor；项目限定 token 返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "images:manage",
    tags: ["Runtime Images"],
    responses: {
      "400": InvalidPayloadResponse,
      "409": {
        description: "所选官方镜像通道没有可用的可信不可变引用",
        content: { "application/json": { schema: RuntimeImageChannelUnavailableSchema } },
      },
    },
  },
  {
    method: "post",
    path: "/runtime-images/registry/reconcile",
    summary: "对账运行时镜像在各节点的本地版本",
    description: "默认只读：从受信 Worker registry 枚举远端节点（含离线/过期节点），本地节点检查平台当前所需的不可变 digest；远端尚无镜像 inspect 平面，明确返回 unsupported，不用 Scheduler 宿主结果冒充。请求体 `repair: true` 仅对本地缺失 digest 发起受治理的定向拉取（digest 不变，返回 202 与拉取任务）；远端检查与修复尚未实现。仅 unscoped/admin actor；项目限定 token 返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "images:manage",
    tags: ["Runtime Images"],
    responses: { "400": InvalidPayloadResponse },
  },
  {
    method: "get",
    path: "/runtime-images/registry/pull-status",
    summary: "查询运行时镜像异步拉取状态",
    description: "返回当前或最近一次持久化的拉取任务（queued/running/succeeded/failed/interrupted）。Scheduler 重启把 in-flight 标为 interrupted（error_code=scheduler_restarted），不自动 resume；无历史时返回 idle。条目可按 image_key / immutable ref、task_id、phase、error_code 与时间戳关联。",
    scope: "images:read",
    tags: ["Runtime Images"],
    responses: {
      "200": {
        description: "当前或最近一次拉取任务；无历史时为 idle",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["task_id", "status", "phase", "total", "completed", "items", "checked_at"],
              properties: {
                task_id: { type: "string", nullable: true },
                purpose: { type: "string" },
                status: { type: "string", enum: ["idle", "queued", "running", "succeeded", "failed", "interrupted"] },
                phase: { type: "string" },
                started_at: { type: "string", format: "date-time", nullable: true },
                finished_at: { type: "string", format: "date-time", nullable: true },
                interrupted_at: { type: "string", format: "date-time", nullable: true },
                interrupt_reason: { type: "string", nullable: true },
                error_code: { type: "string", nullable: true },
                error: { type: "string", nullable: true },
                total: { type: "integer" },
                completed: { type: "integer" },
                checked_at: { type: "string", format: "date-time" },
                items: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["image_key", "image_ref", "status"],
                    properties: {
                      image_key: { type: "string" },
                      image_ref: { type: "string" },
                      status: { type: "string", enum: ["queued", "running", "succeeded", "failed"] },
                      phase: { type: "string" },
                      error: { type: "string", nullable: true },
                      error_code: { type: "string", nullable: true },
                      started_at: { type: "string", format: "date-time", nullable: true },
                      finished_at: { type: "string", format: "date-time", nullable: true },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  {
    method: "post",
    path: "/runtime-images/{id}/detect-local",
    summary: "只读检测本地 Docker 运行时镜像",
    description: "输入 runtime image product UUID 与 image_ref（可为本地 tag）；服务端使用无 shell docker image inspect 返回存在性、Id、RepoDigests、os/arch、契约/产品/工具清单标签、不可变采用引用与 reasons。检测不会写库，也不会因 mutable tag 自动信任。",
    scope: "images:read",
    tags: ["Runtime Images"],
    body: {
      type: "object",
      required: ["image_ref"],
      properties: { image_ref: { type: "string", description: "本地 tag、digest 或完整 sha256 image ID" } },
    },
  },
  {
    method: "post",
    path: "/runtime-images/{id}/adopt-local",
    summary: "管理员显式采用已检测的本地运行时镜像",
    description: "仅适用于官方产品；第三方镜像仍须走导入、准入扫描与批准。接口再次 inspect 防 TOCTOU，要求 expected_image_id 与当前 Id 一致，并通过 contract、产品 image-key/toolset 兼容标签、/opt/deepsonar/tool-manifest.json 门禁。优先采用匹配产品仓库 RepoDigest，否则使用完整 sha256 image ID；写入 trusted/local-only 与审计，不自动授权项目。",
    scope: "images:approve",
    tags: ["Runtime Images"],
    body: {
      type: "object",
      required: ["image_ref", "expected_image_id"],
      properties: {
        image_ref: { type: "string" },
        expected_image_id: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        version: { type: "string" },
      },
    },
  },
  {
    method: "post",
    path: "/runtime-images/{id}/official-digest",
    summary: "登记官方镜像 registry 或本地构建 digest",
    description: "默认 source=registry，仅接受 allowlist 内的 name@sha256:64hex；source=local-build 时仅允许 local-docker、官方产品和完整 sha256:64hex 本地 image ID，服务端通过无 shell docker image inspect 校验 contract、产品 image-key/toolset 兼容标签与工具清单路径后直接 trusted，不创建扫描记录，不进入 registry 导出清单。旧版 tools-manifest/toolset 标签仍受兼容门禁约束。",
    scope: "images:approve",
    tags: ["Runtime Images"],
    body: {
      type: "object",
      required: ["image_ref"],
      properties: {
        image_ref: { type: "string", description: "registry: name@sha256:64hex；local-build: sha256:64hex" },
        version: { type: "string" },
        source: { type: "string", enum: ["registry", "local-build"], default: "registry" },
      },
    },
  },
  { method: "get", path: "/runtime-images/{id}", summary: "镜像、不可变版本与准入扫描证据", scope: "images:read", tags: ["Runtime Images"] },
  {
    method: "post",
    path: "/runtime-images/import",
    summary: "导入第三方 OCI 镜像到隔离区",
    description: "平台级目录写入。仅 unscoped/admin actor；项目限定 token 返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "images:manage",
    tags: ["Runtime Images"],
    body: {
      type: "object",
      required: ["image_key", "name", "publisher", "image_ref"],
      properties: {
        image_key: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        publisher: { type: "string" },
        source_url: { type: "string", format: "uri" },
        image_ref: { type: "string", description: "受 registry allowlist 限制；tag 将由准入 Worker 解析为 digest" },
        version: { type: "string" },
        registry_credential_id: { type: "string", format: "uuid" },
      },
    },
  },
  {
    method: "post",
    path: "/runtime-images/manual-digest",
    summary: "管理员手动登记非官方镜像 digest 并直接信任",
    description: "需要 images:approve（admin 隐式拥有）。仅允许 registry allowlist 内的不可变 @sha256:64hex；不创建准入扫描记录，调用方必须自行承担绕过扫描的供应链风险。官方产品不能通过此接口绕过官方约束，非官方镜像仍需项目显式启用。",
    scope: "images:approve",
    tags: ["Runtime Images"],
    body: {
      type: "object",
      required: ["image_key", "name", "publisher", "image_ref"],
      properties: {
        image_key: { type: "string", description: "非官方产品 key" },
        name: { type: "string" },
        description: { type: "string" },
        publisher: { type: "string" },
        source_url: { type: "string", format: "uri" },
        image_ref: { type: "string", description: "必须是 registry/path@sha256:64hex，且 registry 在 allowlist 内" },
        version: { type: "string" },
      },
    },
  },
  {
    method: "post",
    path: "/runtime-image-versions/{id}/rescan",
    summary: "将镜像版本重新送入准入扫描",
    description: "平台级准入操作。仅 unscoped/admin actor；项目限定 token 返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "images:manage",
    tags: ["Runtime Images"],
  },
  {
    method: "post",
    path: "/runtime-image-versions/{id}/status",
    summary: "批准、拒绝、禁用或撤销镜像版本",
    scope: "images:approve",
    tags: ["Runtime Images"],
    body: {
      type: "object",
      required: ["status"],
      properties: {
        status: { type: "string", enum: ["trusted", "rejected", "disabled", "revoked"] },
        reason: { type: "string" },
      },
    },
  },
  {
    method: "get",
    path: "/runtime-image-versions/{id}/usage",
    summary: "反向查询使用该镜像版本的 Job、项目与 Finding 数量",
    description: "平台管理员看全局 usage；项目限定 actor 只返回自身项目的 Job/项目/Finding 元数据。",
    scope: "images:read",
    tags: ["Runtime Images"],
  },
  {
    method: "get",
    path: "/runtime-images/tools/observability",
    summary: "查询镜像各版本工具清单与单工具直接调用观测（#1957）",
    description: "严格只读；默认仅返回当前最新可信版本，查询历史非当前可信版本需显式传 include_historical=true 或指定 version_id。区分 observed_used / no_direct_usage_observed / partial_no_usage_observed / uncollected / no_runs 五态，未知数值返回 null 而非 0。项目限定 actor 仅返回自身项目统计。",
    scope: "images:read",
    tags: ["Runtime Images"],
  },
  {
    method: "get",
    path: "/runtime-images/tool-requests",
    summary: "查询镜像工具需求及去重认同数（#1957）",
    description: "父需求汇总已合并子需求的认同，按任务、项目、维护者分别去重。status=merged 仅统计各子需求直接收到的认同和理由。项目视图只展示本项目参与的需求和本项目的计数、理由、建议来源。展示和搜索父需求来源时，优先使用本项目直接提交的来源，其次使用本项目在子需求中提交的来源。",
    query: { status: z.toJSONSchema(RuntimeToolRequestStatusSchema, { target: "openapi-3.0", io: "input" }) },
    scope: "images:read",
    tags: ["Runtime Images"],
  },
  {
    method: "post",
    path: "/runtime-images/tool-requests",
    summary: "维护者提交镜像工具需求（#1957）",
    description: "仅限平台维护者（拒绝项目级 token）。重复需求按 (target_image_key, normalized_tool_key) 自动归并认同，不会自动安装或修改镜像。",
    scope: "images:manage",
    tags: ["Runtime Images"],
    body: {
      type: "object",
      required: ["target_image_key", "tool_name", "reason"],
      properties: {
        target_image_key: { type: "string" },
        tool_name: { type: "string" },
        tool_kind: { type: "string", enum: ["cli", "python_package", "script", "security_tool", "other"] },
        reason: { type: "string" },
        suggested_source: { type: "string" },
      },
    },
  },
  {
    method: "post",
    path: "/runtime-images/tool-requests/{id}/support",
    summary: "维护者认同（点赞）镜像工具需求（#1957）",
    description: "同一维护者在父需求或已合并子需求上已有认同，均返回 already_supported，不重复计数或刷新更新时间。首次认同返回 supported。不会自动安装或修改镜像。",
    scope: "images:manage",
    tags: ["Runtime Images"],
    body: z.toJSONSchema(SupportToolRequestBody, { target: "openapi-3.0", io: "input" }),
    responses: { "200": z.toJSONSchema(SupportToolRequestResponse, { target: "openapi-3.0" }) },
  },
  {
    method: "post",
    path: "/runtime-images/tool-requests/{id}/review",
    summary: "维护者人工审议镜像工具需求（#1957）",
    description: "记录 open/under_review/planned/implemented/rejected/merged 决策与依据，写入 audit_logs；不改变任何镜像、授权或运行中任务。",
    scope: "images:approve",
    tags: ["Runtime Images"],
    body: {
      type: "object",
      required: ["status"],
      properties: {
        status: { type: "string", enum: ["open", "under_review", "planned", "implemented", "rejected", "merged"] },
        decision_reason: { type: "string" },
        resolved_in_version: { type: "string" },
        merged_into_id: { type: "string", format: "uuid" },
      },
    },
  },
  {
    method: "put",
    path: "/projects/{id}/runtime-images/{imageId}",
    summary: "项目排除/启用可信镜像（#691）。拒绝 version_id / pin_policy。deepsonar-base 不可停用；第三方须在 visible_project_ids 内。本机缺层时把不可变引用入队，返回 202 preparing/saved:false 与整队列 pull-status。该项就绪后才落库；Job 执行期仍只 inspect。",
    scope: "images:manage",
    tags: ["Runtime Images"],
    body: {
      type: "object",
      required: ["enabled"],
      properties: {
        enabled: { type: "boolean" },
        version_id: { type: ["string", "null"], format: "uuid", description: "#691 已拒绝：提交此字段返回 RUNTIME_IMAGE_PROJECT_PIN_FORBIDDEN" },
        pin_policy: { type: "string", enum: ["follow", "hold"], description: "#691 已拒绝：提交此字段返回 RUNTIME_IMAGE_PROJECT_PIN_FORBIDDEN" },
      },
    },
  },


  {
    method: "patch",
    path: "/runtime-images/{id}/visibility",
    summary: "平台设置第三方镜像可见项目集合（#691）。官方镜像拒绝；变更写 audit_logs。",
    scope: "images:manage",
    tags: ["Runtime Images"],
    body: {
      type: "object",
      required: ["visible_project_ids"],
      properties: {
        visible_project_ids: { type: "array", items: { type: "string", format: "uuid" }, maxItems: 200 },
      },
    },
  },
  {
    method: "get",
    path: "/projects/{id}/skill-sources",
    summary: "项目 Skill 源可用性（#691：trust 源默认可用，仅可显式停用）",
    description: "返回平台 Skill 源（含 auto_update 与 effective_auto_update 状态）及本项目启用态；首次读取会把历史 RoleConfig modules_json 引用的源种子为启用（#603）。",
    scope: "skills:read",
    tags: ["Skills"],
  },
  {
    method: "put",
    path: "/projects/{id}/skill-sources/{sourceId}",
    summary: "启用/停用项目 Skill 源",
    description: "项目控制面白名单；未启用源不可进入本项目 Job 快照（#603）。",
    scope: "skills:write",
    tags: ["Skills"],
    body: {
      type: "object",
      required: ["enabled"],
      properties: {
        enabled: { type: "boolean" },
      },
    },
  },

  // skill sources
  { method: "get", path: "/skill-sources", summary: "模块源列表", scope: "skills:read", tags: ["Skills"] },
  { method: "get", path: "/skill-sources/{id}", summary: "模块源目录详情", scope: "skills:read", tags: ["Skills"] },
  {
    method: "post",
    path: "/skill-sources",
    summary: "登记模块源",
    description:
      "新源默认隔离（quarantined）且未启用：登记成功不等于已可运行，也不自动信任。#953：名称重复返回 409，body 的 existing 字段指向已登记源，调用方应改为对该源同步/信任/启用，而不是重复登记。项目上下文登记与平台登记使用同一套 URL 校验、默认隔离与审计；登记不改变其它项目的授权。",
    scope: "skills:write",
    tags: ["Skills"],
    body: {
      type: "object",
      required: ["name", "repo_url"],
      properties: {
        name: { type: "string" },
        repo_url: { type: "string", description: "仅 https，host 受 DEEPSONAR_GIT_ALLOWED_HOSTS 约束" },
        branch: { type: "string", default: "main" },
      },
    },
  },
  { method: "post", path: "/skill-sources/{id}/sync", summary: "检查官方发行目录或同步第三方候选目录", scope: "skills:write", tags: ["Skills"] },
  {
    method: "post",
    path: "/skill-sources/{id}/trust",
    summary: "信任审批",
    scope: "skills:write",
    tags: ["Skills"],
    body: {
      type: "object",
      required: ["trust_status"],
      properties: {
        trust_status: { type: "string", enum: ["quarantined", "trusted", "disabled"] },
        enabled: { type: "boolean" },
      },
    },
  },
  {
    method: "patch",
    path: "/skill-sources/{id}/auto-update",
    summary: "设置模块源自动更新策略",
    description:
      "平台作用域管理接口（#1569）：按源设置 auto_update（default/on/off），需带 expected_epoch 与 expected_instance_id。仅对 trusted+enabled 源生效；切为 on 时立即触发一次同步与自动发布，并写 audit_logs。",
    scope: "skills:write",
    tags: ["Skills"],
    body: {
      type: "object",
      required: ["auto_update", "expected_epoch", "expected_instance_id"],
      properties: {
        auto_update: { type: "string", enum: ["default", "on", "off"] },
        expected_epoch: { type: "string" },
        expected_instance_id: { type: "string", format: "uuid" },
      },
    },
  },
  {
    method: "post",
    path: "/skill-sources/official-skills/recover",
    summary: "显式可审计恢复 v0.8.3 漏种的官方 DeepSonar-Skills 业务源",
    description: "仅面向平台管理员（非项目限定 skills:write）。用于此前已由 v0.8.2 升级至 v0.8.3 时因重建漏种而缺少 f250... 的实例：显式核对无 f250... 删除审计、内置源 f150... 已指向 DeepSonar.git 且无同 ID/同名/同规范地址冲突后，在同一事务内补建 f250...、继承平台信任/启停与项目级停用记录并写入 audit_logs；支持 dry_run 预演，绝不凭缺行自动复活。",
    scope: "skills:write",
    tags: ["Skills"],
    successStatus: "201",
    body: {
      type: "object",
      additionalProperties: false,
      required: ["confirm", "reason"],
      properties: {
        confirm: { type: "boolean", enum: [true], description: "必须显式传 true 确认当前实例确属漏种而非主动删除" },
        reason: { type: "string", minLength: 8, maxLength: 512, description: "恢复操作依据，写入审计记录" },
        dry_run: { type: "boolean", description: "仅校验冲突与继承策略，不写入数据库" },
      },
    },
  },
  { method: "delete", path: "/skill-sources/{id}", summary: "删除模块源", scope: "skills:write", tags: ["Skills"] },

  // credentials
  { method: "get", path: "/credentials", summary: "凭据列表（settings_config 含明文 API Key；ciphertext 不返回；含 active_concurrency 占用）", scope: "agents:read", tags: ["Credentials"] },
  {
    method: "get",
    path: "/credentials/providers",
    summary: "Server-owned Provider/account catalog",
    scope: "agents:read",
    tags: ["Credentials"],
    responses: {
      "200": {
        description: "Authoritative provider catalog",
        content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/ProviderAccountCatalogItem" } } } },
      },
    },
  },
  { method: "get", path: "/credentials/{id}", summary: "凭据详情（健康、模型目录、绑定影响与 active_concurrency；settings_config 含明文 API Key）", scope: "agents:read", tags: ["Credentials"] },
  {
    method: "get",
    path: "/credentials/{id}/impact",
    summary: "凭据只读影响投影（Job / 项目引用 / 历史 token 与账本引用 / 活动扫描）",
    scope: "agents:read",
    tags: ["Credentials"],
    responses: {
      "200": {
        description: "有界影响投影。recoverable = failed/timeout/orphan（可被 resume 原地恢复）；scans.active = queued/claimed/running 的镜像准入扫描。",
        content: { "application/json": { schema: { $ref: "#/components/schemas/CredentialImpact" } } },
      },
    },
  },
  {
    method: "post",
    path: "/credentials",
    summary: "登记凭据（AES-GCM 加密）",
    description: "创建模型凭据时，metadata.base_url 缺省则从 settings_config 提取地址并保存。原生路由不能同时声明顶层 headers。非法请求头返回 400，地址冲突返回 400 GATEWAY_PROVIDER_ENDPOINT_MISMATCH。",
    scope: "agents:write",
    tags: ["Credentials"],
    body: {
      type: "object",
      required: ["name", "provider", "secret"],
      properties: {
        name: { type: "string" },
        kind: { type: "string", enum: ["llm_provider", "git", "oci_registry"] },
        provider: { type: "string", description: "LLM 允许统一网关 gateway（Magpie / 多协议，推荐）、anthropic（Anthropic Messages）或 openai（OpenAI 兼容）；OCI 使用 registry host" },
        secret: { type: "string" },
        project_id: { type: "string", format: "uuid", nullable: true },
        agent_cli: { type: "string", enum: ["pi", "dsh"], nullable: true, description: "可选；默认为 null（CLI 无关共享凭据，按 Provider 协议兼容全部支持 CLI；gateway 禁止限定单一 CLI，#1554）" },
        settings_config: { type: "object", additionalProperties: true, description: "扁平配置使用顶层 headers。Pi providers 和 DSH YAML 使用对应路由的 headers。未提供方言配置时运行时按目标 CLI 自动合成。" },
        meta: { type: "object", additionalProperties: true },
        metadata: {
          type: "object",
          additionalProperties: false,
          properties: {
            base_url: { type: "string", format: "uri", description: "仅 http/https；不得含 userinfo/query/fragment。gateway 必须提供地址或可从配置提取地址。" },
            model_selection_mode: { type: "string", enum: ["all_discovered", "allowlist"] },
            enabled_models: { type: "array", maxItems: 200, items: { type: "string", maxLength: 200 } },
            default_model: { type: "string", maxLength: 200, description: "默认模型或 Magpie 路由组 ID（例如 group/daily-coding）" },
            gateway_vendor: { type: "string", enum: ["magpie", "generic"] },
            gateway_version: { type: "string", maxLength: 64 },
            wire_protocol: { type: "string", enum: ["openai-responses", "openai-completions", "anthropic-messages"] },
            reasoning: { type: "string", maxLength: 64 },
            context_window_tokens: { type: "integer", minimum: 1024, maximum: 10000000 },
            model_concurrency: { type: "object", additionalProperties: { type: "integer", minimum: 0, maximum: 1000 } },
            max_concurrent: { type: "integer", minimum: 0, maximum: 1000 },
            registry: { type: "string", description: "OCI registry host/path（不含 scheme/userinfo/query/fragment）" },
            username: { type: "string", maxLength: 200, description: "OCI registry account name（非密钥）" },
          },
          description: "服务器拥有固定字段白名单；未知或 secret-like key 一律拒绝",
        },
      },
    },
  },
  {
    method: "patch",
    path: "/credentials/{id}",
    summary: "更新 Credential 配置（空密钥 / [已保存密钥] 表示不修改已有 API Key）",
    description: "迁移到 gateway 自动清除旧 CLI 绑定，可同时提交带 headers 的扁平配置。只有 gateway 在 metadata.base_url 缺省时从有效 settings_config 提取地址并保存。变更协议或 CLI 绑定前必须等关联任务结束。成功时仅返回凭据，不改写已有任务的冻结快照。",
    scope: "agents:write",
    tags: ["Credentials"],
    body: {
      type: "object",
      properties: {
        name: { type: "string" },
        provider: { type: "string" },
        project_id: { type: "string", format: "uuid", nullable: true },
        metadata: { $ref: "#/components/schemas/CredentialMetadata" },
        agent_cli: { type: "string", enum: ["pi", "dsh"], nullable: true, description: "可选；设为 null 表示 CLI 无关共享凭据（#1554）；gateway 不可绑定单一 CLI" },
        settings_config: { type: "object", additionalProperties: true, description: "完整 CLI 配置（可含明文 API Key）；空密钥或 [已保存密钥] 表示保留原值。Pi providers 与 DSH YAML 的请求头写入对应路由的 headers；修改原生地址时同步更新 metadata.base_url。" },
        meta: { type: "object", additionalProperties: true },
      },
    },
    responses: {
      "400": {
        description: "参数或请求头无效、原生路由配置含顶层 headers、连接地址与原生地址不一致（GATEWAY_PROVIDER_ENDPOINT_MISMATCH）、统一网关缺少有效地址或显式限定单一 CLI（CREDENTIAL_CLI_INCOMPATIBLE）",
        content: { "application/json": { schema: ErrorSchema } },
      },
      "409": {
        description: "仍有未结束任务使用此凭据。affected_jobs 仅列出调用方可见的关联任务。",
        content: { "application/json": { schema: {
          type: "object", required: ["error", "error_code", "affected_jobs"],
          properties: {
            error: { type: "string" },
            error_code: { type: "string", enum: ["CREDENTIAL_IN_USE_BY_RUNNING_JOBS"] },
            affected_jobs: {
              type: "array",
              items: {
                type: "object", required: ["id", "status"],
                properties: {
                  id: { type: "string", format: "uuid" },
                  status: { type: "string", enum: ["pending", "claimed", "provisioning", "running", "waiting_human"] },
                },
              },
            },
          },
        } } },
      },
    },
  },
  {
    method: "post",
    path: "/credentials/{id}/rotate",
    summary: "轮换密钥",
    scope: "agents:write",
    tags: ["Credentials"],
    body: { type: "object", required: ["secret"], properties: { secret: { type: "string" } } },
  },
  {
    method: "delete",
    path: "/credentials/{id}",
    summary: "删除已保存的 Provider 账号",
    description: "有 pending 或 active/frozen Job（claimed/provisioning/running/waiting_human）时返回 409 CREDENTIAL_IN_USE。failed/timeout/orphan 可恢复历史不阻挡删除，影响投影仍列出。有 queued/claimed/running 镜像准入扫描时返回 409 CREDENTIAL_SCAN_IN_USE。任何项目 enabled_credential_ids/default_credential_id 引用仍存在时返回 409 CREDENTIAL_PROJECT_REFERENCE 和 next_action；完整性检查覆盖所有项目，impact 只展示 actor 可见项目。删除与项目设置写入共用事务级凭据行锁，不自动改项目白名单。吊销所有关联 job_tokens 并在删除凭据时解绑；保留 token 历史请求/额度与 job_usage_ledger 引用，不重置预算、不改写历史 Job 快照（#690：无 RoleConfig 凭据绑定）。响应与审计不含密文；项目凭据审计保留 project_id。",
    scope: "agents:write",
    tags: ["Credentials"],
    query: {
    },
    responses: {
      "200": {
        description: "已删除",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["ok", "id"],
              properties: {
                ok: { type: "boolean" },
                id: { type: "string", format: "uuid" },
                unbound_role_config_count: { type: "integer" },
                revoked_job_token_count: { type: "integer" },
              },
            },
          },
        },
      },
      "409": {
        description: "仍被 pending/active Job、活动镜像准入扫描或项目账号配置引用，或删除发生冲突",
        content: {
          "application/json": {
            schema: {
              allOf: [
                { $ref: "#/components/schemas/Error" },
                {
                  type: "object",
                  properties: {
                    error_code: {
                      type: "string",
                      enum: ["CREDENTIAL_IN_USE", "CREDENTIAL_SCAN_IN_USE", "CREDENTIAL_PROJECT_REFERENCE", "CREDENTIAL_CHANGED"],
                    },
                    impact: { $ref: "#/components/schemas/CredentialImpact" },
                    next_action: { type: "string", description: "项目引用拒绝时提供移除/替换引用的指引，不建议删除白名单键扩大授权。" },
                  },
                },
              ],
            },
          },
        },
      },
    },
  },
  {
    method: "post",
    path: "/credentials/{id}/status",
    summary: "启用/禁用凭据",
    scope: "agents:write",
    tags: ["Credentials"],
    body: {
      type: "object",
      required: ["status"],
      properties: { status: { type: "string", enum: ["active", "disabled", "rotation_required"] } },
    },
  },
  { method: "post", path: "/credentials/{id}/test", summary: "连接测试", description: "推理失败返回脱敏、有界的上游错误摘要，清理 C0/C1 控制字符。可补充模型目录；回写核对密钥版本、settings、CLI 与项目，探测期间配置变化返回 409。", scope: "agents:write", tags: ["Credentials"] },
  { method: "post", path: "/credentials/{id}/models", summary: "从 Provider 实时获取模型目录", scope: "agents:write", tags: ["Credentials"] },
  {
    method: "post",
    path: "/credentials/models/preview",
    summary: "使用本次填写的密钥预览草稿模型目录，不读取已存密钥或更新凭据",
    scope: "agents:write",
    tags: ["Credentials"],
    body: {
      type: "object",
      required: ["provider", "secret"],
      properties: {
        agent_cli: { type: "string", enum: ["pi", "dsh"], nullable: true },
        provider: { type: "string", enum: ["gateway", "anthropic", "openai"] },
        secret: { type: "string", minLength: 1, maxLength: 4096 },
        base_url: { type: "string", format: "uri" },
        metadata: { $ref: "#/components/schemas/CredentialMetadata" },
        settings_config: { type: "object", additionalProperties: true },
      },
    },
  },
  { method: "get", path: "/credentials/{id}/models", summary: "读取已持久化的安全模型目录", scope: "agents:read", tags: ["Credentials"] },
  {
    method: "get",
    path: "/credentials/{id}/compatibility",
    summary: "校验 Credential 与 Agent CLI/模型兼容性",
    scope: "agents:read",
    tags: ["Credentials"],
    query: {
      agent_cli: { type: "string", enum: ["pi", "dsh"] },
      model: { type: "string", minLength: 1, maxLength: 200 },
    },
  },

  // tokens
  {
    method: "get",
    path: "/tokens",
    summary: "API Token 列表",
    description: "仅返回调用者可以管理的 Token。项目限定 actor 只看见本项目且 scopes 不超过自身的 Token。",
    scope: "tokens:manage",
    tags: ["Tokens"],
  },
  {
    method: "post",
    path: "/tokens",
    summary: "创建 API Token（明文仅返回一次）",
    description: "scopes 必须是调用者有效 scopes 的子集；非管理员不能授予 admin。项目限定 actor 只能创建本项目 Token，忽略或拒绝空/跨项目 project_id（403 SCOPE_EXCEEDS_ACTOR / PROJECT_MISMATCH）。",
    scope: "tokens:manage",
    tags: ["Tokens"],
    body: {
      type: "object",
      required: ["name", "scopes"],
      properties: {
        name: { type: "string" },
        scopes: { type: "array", items: { type: "string" } },
        project_id: { type: "string", format: "uuid", nullable: true },
        expires_in_days: { type: "integer" },
      },
    },
  },
  {
    method: "post",
    path: "/tokens/{id}/revoke",
    summary: "吊销 Token",
    description: "按项目归属与 scope 子集过滤；跨项目 403 PROJECT_MISMATCH，超出调用者权限 403 SCOPE_EXCEEDS_ACTOR。",
    scope: "tokens:manage",
    tags: ["Tokens"],
  },
  {
    method: "post",
    path: "/tokens/{id}/rotate",
    summary: "轮换 Token",
    description: "沿用旧 Token 的 scope/project，权限不会扩大。跨项目或超出调用者权限分别返回 PROJECT_MISMATCH / SCOPE_EXCEEDS_ACTOR。",
    scope: "tokens:manage",
    tags: ["Tokens"],
  },

  // audit
  { method: "get", path: "/audit-logs", summary: "审计日志", scope: "admin", tags: ["Admin"] },

  // network traffic audit (#1484)
  {
    method: "get",
    path: "/projects/{id}/traffic-audit-policy",
    summary: "读取项目网络流量审计策略",
    description: "返回项目级受管流量审计开关、TLS 解密开关（无策略行时默认两项均为开启，仍受 allow_egress 约束；显式关闭记录保持关闭）以及全局/项目两级保留天数配置（retention_days 为有效天数，retention_days_override 为项目单独覆盖或 null 继承全局默认；保留期内不设大小上限）。",
    scope: "projects:read",
    tags: ["TrafficAudit"],
  },
  {
    method: "patch",
    path: "/projects/{id}/traffic-audit-policy",
    summary: "更新项目网络流量审计策略",
    description: "更新项目级流量审计策略；无策略行默认开启采集与 TLS 解密（仍受 allow_egress=true 约束），可按项目单独关闭 TLS 解密或关闭采集（关闭审计时同步关闭解密），并可设置 retention_days（1–3650 单独覆盖，或传 null 恢复继承全局默认；仅影响新采集记录）。变更与 audit_logs 同事务落库。",
    scope: "projects:write",
    tags: ["TrafficAudit"],
  },
  {
    method: "get",
    path: "/canvases/{id}/surface-traffic",
    summary: "暴露面树只读脱敏流量路径聚合（#1698）",
    description:
      "仅查询当前画布同项目下未软删除的 traffic_class=target 记录，只消费带显式公开依据的可信路由模板（普通 canvas_coverage_items 不充当公开模板来源；尚无此类来源时仅返回粗粒度合计 unmatched_observations / unmatched_summary 与空 items）；HTTP 方法仅返回固定标准枚举，其余一律合并为 OTHER；绝不回显原始请求段、未知方法、query、Header、Cookie、Token 或正文，绝不回写 canvas_coverage_items。",
    scope: "tasks:read",
    tags: ["TrafficAudit"],
    query: {
      limit: { type: "integer", minimum: 1, maximum: 1000, default: 500 },
    },
    responses: {
      "200": { description: "脱敏归一化后的目标流量路径聚合列表（只读）" },
      "400": { description: "画布 ID 或查询参数非法" },
      "403": { description: "权限不足或跨项目访问被拒绝" },
      "404": { description: "画布不存在" },
    },
  },
  {
    method: "get",
    path: "/canvases/{id}/traffic",
    summary: "任务视角网络流量证据",
    description: "汇总任务及其子 Job 的授权可见网络流量记录与采集会话状态，区分未观察到流量与未接入/不完整/失败；支持按 job_id/job_ids、attempt_id/attempt_ids 多选筛选、sort_dir=asc|desc 排序（默认 desc）与按 (observed_at, seq, id) 的稳定 keyset 游标分页（cursor / next_cursor），支持 include_facets=false 与 include_total=false 跳过分面/总数聚合实现首屏与翻页零阻塞。",
    scope: "tasks:read",
    tags: ["TrafficAudit"],
    query: {
      job_id: { type: "string", format: "uuid" },
      job_ids: { type: "string", description: "逗号分隔的 Job UUID 列表（上限 100）" },
      attempt_id: { type: "string", format: "uuid" },
      attempt_ids: { type: "string", description: "逗号分隔的 Attempt UUID 列表（上限 100）" },
      sort_dir: { type: "string", enum: ["asc", "desc"] },
      limit: { type: "integer", minimum: 1, maximum: 200 },
      cursor: { type: "string", maxLength: 512, description: "上一页返回的 next_cursor，不得与 offset 混用" },
      include_facets: { type: "boolean", default: true, description: "是否随主列表同步返回分面与会话（false 时由 /facets 异步加载）" },
      include_total: { type: "boolean", default: true, description: "是否计算精确总条数（false 时 total 返回 null，仅查询 limit+1 判定 has_more）" },
    },
  },
  {
    method: "get",
    path: "/canvases/{id}/traffic/facets",
    summary: "任务视角网络流量分面与会话异步加载",
    description: "独立于列表分页，按当前筛选范围异步返回级联范围分面、采集会话与精确总条数。",
    scope: "tasks:read",
    tags: ["TrafficAudit"],
    query: {
      job_id: { type: "string", format: "uuid" },
      job_ids: { type: "string", description: "逗号分隔的 Job UUID 列表（上限 100）" },
      attempt_id: { type: "string", format: "uuid" },
      attempt_ids: { type: "string", description: "逗号分隔的 Attempt UUID 列表（上限 100）" },
    },
  },
  {
    method: "get",
    path: "/projects/{id}/traffic",
    summary: "项目视角网络流量证据",
    description: "仅汇总本项目下全部任务的授权可见流量记录，无项目权限拒绝返回列表、计数或详情；支持按 canvas_id/canvas_ids、job_id/job_ids、attempt_id/attempt_ids 多选筛选、sort_dir=asc|desc 排序（默认 desc）与按 (observed_at, seq, id) 的稳定 keyset 游标分页（cursor / next_cursor），支持 include_facets=false 与 include_total=false 快速首屏与滚动懒加载。",
    scope: "tasks:read",
    tags: ["TrafficAudit"],
    query: {
      canvas_id: { type: "string" },
      canvas_ids: { type: "string", description: "逗号分隔的任务 Canvas ID 列表（上限 100，均须属于该项目）" },
      job_id: { type: "string", format: "uuid" },
      job_ids: { type: "string", description: "逗号分隔的 Job UUID 列表（上限 100）" },
      attempt_id: { type: "string", format: "uuid" },
      attempt_ids: { type: "string", description: "逗号分隔的 Attempt UUID 列表（上限 100）" },
      sort_dir: { type: "string", enum: ["asc", "desc"] },
      limit: { type: "integer", minimum: 1, maximum: 200 },
      cursor: { type: "string", maxLength: 512, description: "上一页返回的 next_cursor，不得与 offset 混用" },
      include_facets: { type: "boolean", default: true, description: "是否随主列表同步返回分面与会话（false 时由 /facets 异步加载）" },
      include_total: { type: "boolean", default: true, description: "是否计算精确总条数（false 时 total 返回 null，仅查询 limit+1 判定 has_more）" },
    },
  },
  {
    method: "get",
    path: "/projects/{id}/traffic/facets",
    summary: "项目视角网络流量分面与会话异步加载",
    description: "独立于列表分页，按当前筛选范围异步返回级联范围分面、采集会话与精确总条数。",
    scope: "tasks:read",
    tags: ["TrafficAudit"],
    query: {
      canvas_id: { type: "string" },
      canvas_ids: { type: "string", description: "逗号分隔的任务 Canvas ID 列表（上限 100，均须属于该项目）" },
      job_id: { type: "string", format: "uuid" },
      job_ids: { type: "string", description: "逗号分隔的 Job UUID 列表（上限 100）" },
      attempt_id: { type: "string", format: "uuid" },
      attempt_ids: { type: "string", description: "逗号分隔的 Attempt UUID 列表（上限 100）" },
    },
  },
  {
    method: "get",
    path: "/traffic-audit",
    summary: "全局视角网络流量审计检索",
    description: "权限范围内的跨项目/任务检索，列表、搜索、计数与项目视角共用同一访问边界，不绕过项目隔离；支持 project_ids、canvas_ids、job_ids、attempt_ids 多选范围过滤、sort_dir=asc|desc 排序（默认 desc）与按 (observed_at, seq, id) 的稳定 keyset 游标分页（cursor / next_cursor），支持 include_facets=false 与 include_total=false 快速首屏与滚动懒加载。",
    scope: "tasks:read",
    tags: ["TrafficAudit"],
    query: {
      project_id: { type: "string", format: "uuid" },
      project_ids: { type: "string", description: "逗号分隔的项目 UUID 列表（上限 100；项目作用域 Token 跨项目拒绝）" },
      canvas_id: { type: "string" },
      canvas_ids: { type: "string", description: "逗号分隔的任务 Canvas ID 列表（上限 100）" },
      job_id: { type: "string", format: "uuid" },
      job_ids: { type: "string", description: "逗号分隔的 Job UUID 列表（上限 100）" },
      attempt_id: { type: "string", format: "uuid" },
      attempt_ids: { type: "string", description: "逗号分隔的 Attempt UUID 列表（上限 100）" },
      sort_dir: { type: "string", enum: ["asc", "desc"] },
      limit: { type: "integer", minimum: 1, maximum: 200 },
      cursor: { type: "string", maxLength: 512, description: "上一页返回的 next_cursor，不得与 offset 混用" },
      include_facets: { type: "boolean", default: true, description: "是否随主列表同步返回分面与会话（false 时由 /facets 异步加载）" },
      include_total: { type: "boolean", default: true, description: "是否计算精确总条数（false 时 total 返回 null，仅查询 limit+1 判定 has_more）" },
    },
  },
  {
    method: "get",
    path: "/traffic-audit/facets",
    summary: "全局视角网络流量分面与会话异步加载",
    description: "独立于列表分页，按当前授权与筛选范围异步返回级联范围分面、采集会话与精确总条数。",
    scope: "tasks:read",
    tags: ["TrafficAudit"],
    query: {
      project_id: { type: "string", format: "uuid" },
      project_ids: { type: "string", description: "逗号分隔的项目 UUID 列表（上限 100；项目作用域 Token 跨项目拒绝）" },
      canvas_id: { type: "string" },
      canvas_ids: { type: "string", description: "逗号分隔的任务 Canvas ID 列表（上限 100）" },
      job_id: { type: "string", format: "uuid" },
      job_ids: { type: "string", description: "逗号分隔的 Job UUID 列表（上限 100）" },
      attempt_id: { type: "string", format: "uuid" },
      attempt_ids: { type: "string", description: "逗号分隔的 Attempt UUID 列表（上限 100）" },
    },
  },
  {
    method: "get",
    path: "/traffic-audit/{id}",
    summary: "按统一证据 ID 查看网络流量详情",
    description: "任务、项目、全局三入口共用同一证据 ID，返回归属、协议、路径证据与原文可见状态。",
    scope: "tasks:read",
    tags: ["TrafficAudit"],
  },
  {
    method: "get",
    path: "/traffic-audit/{id}/raw",
    summary: "读取网络流量证据原文",
    description: "已获项目权限的读者查看未脱敏目标原文；平台控制与模型网关记录不保存可用凭据；超大外置正文返回前 256 KiB 有界预览并标记 body_truncated=true（完整正文通过 /download 流式下载）；已删或本副本不可见返回明确状态码。",
    scope: "tasks:read",
    tags: ["TrafficAudit"],
  },
  {
    method: "get",
    path: "/traffic-audit/{id}/download",
    summary: "流式下载完整网络流量证据或原始请求/响应正文",
    description: "按 part=envelope|request|response 直接从 BlobStore 流式输出完整原始字节，避免大流量正文触发 JSON 内存上限；与 /raw 共用同一项目访问边界。",
    scope: "tasks:read",
    tags: ["TrafficAudit"],
    query: {
      part: { type: "string", enum: ["envelope", "request", "response"], default: "envelope" },
    },
  },
  {
    method: "delete",
    path: "/traffic-audit/{id}",
    summary: "删除网络流量证据原文并留存审计墓碑",
    description: "要求提供删除原因；删除 BlobStore 中主信封与未被引用的外置正文字节，记录墓碑并在同事务写入 audit_logs。",
    scope: "projects:write",
    tags: ["TrafficAudit"],
  },
  {
    method: "post",
    path: "/traffic-audit/cleanup",
    summary: "清理到期网络流量证据",
    description: "按保留期手动触发物理清理：直接删除到期 traffic_evidence_records 行及不再被引用的 Blob 文件（含外置大流量正文 Blob）并写入系统审计日志；Scheduler 后台默认周期性自动执行同一物理清理流程。",
    scope: "admin",
    tags: ["TrafficAudit"],
  },

  // ---------- 平台导入导出（.deepsonarpack） ----------
  {
    method: "post", path: "/projects/{id}/exports/preview", summary: "预览项目数据包的记录、固定引用和原件范围",
    description: "与创建导出使用同一请求。响应包括 modules 和 asset_history，显示消息、报告、引用、原件、原件字节及未记录版本的报告数量。预览不读取原件正文。",
    scope: "exports:write", tags: ["Transfer"],
    body: ProjectExportSchema,
    responses: { "200": { type: "object", required: ["modules", "asset_history"], properties: {
      modules: { type: "array", items: { type: "string" } }, asset_history: HistorySummarySchema,
    } } },
  },
  {
    method: "post",
    path: "/projects/{id}/exports",
    summary: "创建项目导出",
    description:
      "preset=configuration|project_full|evidence_archive|custom。选择任务包含消息与成功的任务报告，选择 findings 还包含单项报告。创建和下载需相应记录读权限，携带原件还需 assets:read。产物落盘后用 GET /exports/:id/download 下载。",
    scope: "exports:write",
    tags: ["Transfer"],
    successStatus: "201",
    body: ProjectExportSchema,
  },
  {
    method: "get",
    path: "/projects/{id}/exports",
    summary: "项目导出列表（最近 50 条）",
    scope: "exports:read",
    tags: ["Transfer"],
    responses: { "200": { type: "array", items: ExportViewSchema } },
  },
  {
    method: "post",
    path: "/platform/exports",
    summary: "创建平台导出（跨项目配置）",
    description:
      "custom 必须选择至少一个模块。platform_full 按全量预设导出，显式传入的模块也须合法。模块按枚举顺序去重。选中 credentials 时默认只导出元数据，excluded 排除该模块。项目作用域的 token 返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "exports:write",
    tags: ["Transfer"],
    successStatus: "201",
    body: {
      type: "object",
      properties: {
        preset: { type: "string", enum: PlatformExportPreset.options, default: "platform_full" },
        modules: { type: "array", items: { type: "string", enum: PLATFORM_EXPORT_MODULES } },
        credentials: ProjectExportSchema.properties.credentials,
      },
      oneOf: [
        { properties: { preset: { enum: ["platform_full"] } } },
        { required: ["preset", "modules"], properties: { preset: { enum: ["custom"] }, modules: { minItems: 1 } } },
      ],
    },
    responses: {
      "400": {
        description: "未知模块返回 UNKNOWN_EXPORT_MODULES，rejected 按首次出现顺序列出不接受的模块名。缺少必选模块或类型错误返回 invalid_payload。",
        content: { "application/json": { schema: {
          ...ErrorSchema,
          properties: { ...ErrorSchema.properties, rejected: { type: "array", items: { type: "string" } } },
        } } },
      },
    },
  },
  {
    method: "get",
    path: "/platform/exports",
    summary: "平台导出列表（最近 50 条）",
    description: "项目作用域的 token 返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "exports:read",
    tags: ["Transfer"],
  },
  { method: "get", path: "/exports/{id}", summary: "导出详情", scope: "exports:read", tags: ["Transfer"], responses: { "200": ExportViewSchema } },
  {
    method: "get",
    path: "/exports/{id}/download",
    summary: "下载导出包",
    description:
      "交付前再次核对项目、记录读权限和包摘要。携带原件时还要核对 assets:read、平台开关及隔离状态。未就绪或校验不符返回 409，过期返回 410。",
    responses: {
      "200": { description: "项目或平台数据包", headers: { "X-Content-SHA256": { schema: { type: "string" } } },
        content: { "application/x-deepsonarpack": { schema: { type: "string", format: "binary" } } } },
      "410": { description: "数据包已过期", content: { "application/json": { schema: ErrorSchema } } },
    },
    scope: "exports:read",
    tags: ["Transfer"],
  },
  {
    method: "post",
    path: "/exports/{id}/cancel",
    summary: "取消导出",
    description: "仅 pending/collecting/packaging 可取消，其他状态 409。无 body。",
    scope: "exports:write",
    tags: ["Transfer"],
  },
  {
    method: "delete",
    path: "/exports/{id}",
    summary: "删除导出记录与产物",
    scope: "exports:write",
    tags: ["Transfer"],
  },
  {
    method: "post",
    path: "/imports",
    summary: "上传 .deepsonarpack",
    description:
      "请求体就是包本体（Content-Type: application/zip 或 application/x-deepsonarpack）；空体或非二进制 400。包内格式为 platform 时需平台权限，项目作用域 token 上传平台包返回 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "imports:write",
    tags: ["Transfer"],
    successStatus: "201",
    body: { type: "string", format: "binary" },
    bodyContentType: "application/x-deepsonarpack",
  },
  { method: "get", path: "/imports/{id}", summary: "导入详情", scope: "imports:read", tags: ["Transfer"] },
  {
    method: "post",
    path: "/imports/{id}/preview",
    summary: "导入预检",
    description: "无 body。预检失败写 data_imports.status=failed 与 error_code，并返回 400。",
    scope: "imports:write",
    responses: { "200": { type: "object", properties: { asset_history: HistorySummarySchema } } },
    tags: ["Transfer"],
  },
  {
    method: "post",
    path: "/imports/{id}/apply",
    summary: "应用导入",
    description:
      "mode=create_new|merge_configuration|merge_platform。含原件时需要 assets:write。任务历史只能随新项目导入。项目作用域 token 只能 merge_configuration 到自己的项目，否则 403 PROJECT_SCOPE_FORBIDDEN / PROJECT_MISMATCH。",
    scope: "imports:write",
    tags: ["Transfer"],
    body: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["create_new", "merge_configuration", "merge_platform"] },
        project_name: { type: "string" },
        target_project_id: { type: "string", format: "uuid" },
        modules: { type: "array", items: { type: "string" } },
        conflict_policy: { type: "string", enum: ["rename", "keep_target", "use_source"] },
        credential_mappings: { type: "object", additionalProperties: { type: "string" } },
      },
    },
  },
  {
    method: "post",
    path: "/imports/{id}/cancel",
    summary: "取消导入",
    description: "仅 uploaded/validating/preview_ready/applying 可取消，其他状态 409。取消成功后，正在应用的数据库变更会回滚。无 body。",
    scope: "imports:write",
    tags: ["Transfer"],
  },
  {
    method: "delete",
    path: "/imports/{id}",
    summary: "删除导入记录与产物",
    scope: "imports:write",
    tags: ["Transfer"],
  },

  // ---------- Finding 评论 / 关联 ----------
  {
    method: "post",
    path: "/findings/{id}/comments",
    summary: "新增 Finding 评论",
    responses: { "409": SnapshotConflictResponse },
    description:
      "request_hub 默认 true：已 confirmed 的 Finding 评论后按既有暂停、轮次等准入尝试唤醒 Hub；已停止 objective 返回 hub.hub_queued=false、reason=plan_objective_stopped，评论仍以 201 保存，但不创建人工节点或清除暂停原因。该请求不具有 run-hub-now 的 manual 权限，也不修改 objective revision/预算。响应 hub 字段回报是否入队及原因（含 not_confirmed / request_hub_false）。",
    scope: "findings:write",
    tags: ["Findings"],
    successStatus: "201",
    body: {
      type: "object",
      required: ["body"],
      properties: {
        body: { type: "string", minLength: 1, maxLength: 8000 },
        request_hub: { type: "boolean" },
      },
    },
  },
  {
    method: "delete",
    path: "/findings/{id}/comments/{commentId}",
    summary: "删除 Finding 评论",
    description: "评论必须属于该 Finding，否则 404。",
    scope: "findings:write",
    tags: ["Findings"],
  },
  {
    method: "post",
    path: "/findings/{id}/links",
    summary: "新增 Finding 关联链接",
    description: "link_type=related|ticket|pr|doc|evidence；url 必须合法且不超过 2000 字符。",
    scope: "findings:write",
    tags: ["Findings"],
    successStatus: "201",
    body: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", maxLength: 2000 },
        title: { type: "string", maxLength: 200 },
        link_type: { type: "string", enum: ["related", "ticket", "pr", "doc", "evidence"] },
      },
    },
  },
  {
    method: "delete",
    path: "/findings/{id}/links/{linkId}",
    summary: "删除 Finding 关联链接",
    description: "链接必须属于该 Finding，否则 404。",
    scope: "findings:write",
    tags: ["Findings"],
  },

  // ---------- 任务归档 / 硬删除 / 活动 Job 批量取消 ----------
  {
    method: "post",
    path: "/tasks/{canvasId}/archive",
    summary: "归档任务（软删除）",
    description:
      "取消活动 Job、吊销 Job Token、暂停 Hub，同步归档活跃工作区快照并释放配额。提交后回收只读卷，保留历史挂载、快照和内容供只读审计。宽限期后仅清理无作业引用的快照及孤儿内容。已归档再调用返回 cancelled_jobs=0。",
    scope: "tasks:write",
    tags: ["Tasks"],
  },
  {
    method: "post",
    path: "/tasks/{canvasId}/unarchive",
    summary: "取消归档任务",
    description: "恢复为 active，不自动唤醒 Hub 或恢复已归档工作区快照。所属项目已归档时 409。",
    scope: "tasks:write",
    tags: ["Tasks"],
  },
  {
    method: "delete",
    path: "/tasks/{canvasId}",
    summary: "硬删除任务数据",
    description:
      "存在知识治理、续做预算、设备租约、质量观测、外部重复处置或外部执行与报告引用时返回 409，保留任务和快照。检查通过后取消活动执行，同事务永久删除全部挂载、工作区快照、运行数据和画布。提交后回收受管卷和零引用内容；删除结果未知时隔离内容并只读核查。",
    scope: "tasks:write",
    tags: ["Tasks"],
    responses: { "409": TaskConflictResponse },
  },
  {
    method: "post",
    path: "/canvases/{id}/jobs/cancel-active",
    summary: "取消画布上全部活动 Job",
    description: "reason 可选（默认“强制退出全部活动 Job”）；逐 Job 回收沙箱、吊销 Job Token 并标记已取消节点。",
    scope: "jobs:control",
    tags: ["Jobs"],
    body: {
      type: "object",
      properties: { reason: { type: "string", maxLength: 500 } },
    },
  },

  // ---------- 画布收敛控制 ----------
  {
    method: "get",
    path: "/canvases/{id}/convergence",
    summary: "读取画布收敛状态",
    description: "返回 convergence、项目规则（minVerifySeverity / maxVerificationRounds / maxNoProgressRounds）与 careSeverities（收效门要关心的严重度）。",
    scope: "tasks:read",
    tags: ["Tasks"],
  },
  {
    method: "post",
    path: "/canvases/{id}/convergence/pause",
    summary: "暂停画布 Hub 收敛",
    description: "body 可选 {reason}；暂停后不再自动开新 Hub 轮次，已入队 Job 不受影响。",
    scope: "jobs:control",
    tags: ["Tasks"],
    body: { type: "object", properties: { reason: { type: "string" } } },
  },
  {
    method: "post",
    path: "/canvases/{id}/convergence/resume",
    summary: "恢复画布 Hub 收敛",
    responses: { "409": SnapshotConflictResponse },
    description: "body 可选 {force_hub}；force_hub=true 时同事务内强制唤醒一轮 Hub。",
    scope: "jobs:control",
    tags: ["Tasks"],
    body: { type: "object", properties: { force_hub: { type: "boolean" } } },
  },
  {
    method: "post",
    path: "/canvases/{id}/convergence/stop-after-gate",
    summary: "收敛门外停止（本轮回合跑完即停）",
    description: "no body；返回 convergence 与项目规则。",
    scope: "jobs:control",
    tags: ["Tasks"],
  },
  {
    method: "post",
    path: "/canvases/{id}/convergence/drain-priority",
    summary: "排空当前优先级层",
    description: "no body；返回画布责任严重度与各优先级剩余计数。",
    scope: "jobs:control",
    tags: ["Tasks"],
  },
  {
    method: "post",
    path: "/canvases/{id}/convergence/run-hub-now",
    summary: "立即唤醒一轮 Hub",
    responses: { "409": SnapshotConflictResponse },
    description: "no body；已有活动 Hub 时不重复入队，返回 ok 与最新 convergence。",
    scope: "jobs:control",
    tags: ["Tasks"],
  },

  // ---------- 用户管理（仅 admin） ----------
  {
    method: "get",
    path: "/users",
    summary: "用户列表",
    description: "只返回公开字段（无密码 hash / 会话）。",
    scope: "admin",
    tags: ["Users"],
  },
  {
    method: "post",
    path: "/users",
    summary: "创建用户",
    description: "role=admin|operator|viewer（默认 operator）；用户名冲突等失败返回 400 与稳定 error_code。",
    scope: "admin",
    tags: ["Users"],
    successStatus: "201",
    body: {
      type: "object",
      required: ["username", "password"],
      properties: {
        username: { type: "string", minLength: 2, maxLength: 64 },
        password: { type: "string", minLength: 8, maxLength: 200 },
        display_name: { type: "string", maxLength: 100 },
        role: { type: "string", enum: ["admin", "operator", "viewer"] },
      },
    },
  },
  {
    method: "patch",
    path: "/users/{id}",
    summary: "更新用户资料 / 角色 / 状态",
    description: "status=disabled 会阻止登录；不存在返回 404。",
    scope: "admin",
    tags: ["Users"],
    body: {
      type: "object",
      properties: {
        display_name: { type: "string", maxLength: 100 },
        role: { type: "string", enum: ["admin", "operator", "viewer"] },
        status: { type: "string", enum: ["active", "disabled"] },
      },
    },
  },
  {
    method: "post",
    path: "/users/{id}/password",
    summary: "重置用户密码",
    description: "密码长度 8..200；成功后不返回密码。",
    scope: "admin",
    tags: ["Users"],
    body: {
      type: "object",
      required: ["password"],
      properties: { password: { type: "string", minLength: 8, maxLength: 200 } },
    },
  },

  // ---------- 运行时镜像本地流程 / 浏览器实时流票据 ----------
  {
    method: "post",
    path: "/runtime-images/registry/apply",
    summary: "应用上传的镜像市场清单",
    description:
      "body 直接是清单对象，或包一层 {registry}。写入记录来源标记为 upload；项目作用域 token 403 PROJECT_SCOPE_FORBIDDEN。",
    scope: "images:manage",
    tags: ["Runtime Images"],
    body: { type: "object", additionalProperties: true },
  },
  {
    method: "post",
    path: "/auth/ws-ticket",
    summary: "签发一次性浏览器 WS 票据",
    description:
      "purpose=stream|terminal（默认 stream）。terminal 需要 admin 或 jobs:control。票据绑定单个 Job、秒级过期，只能消费一次；Job 不在可流式状态返回 409 JOB_NOT_RUNNING，跨项目返回 403 PROJECT_MISMATCH。长期 Token 不会进入 WebSocket URL。",
    scope: "tasks:read",
    tags: ["Auth"],
    body: {
      type: "object",
      required: ["job_id"],
      properties: {
        job_id: { type: "string", format: "uuid" },
        purpose: { type: "string", enum: ["stream", "terminal"] },
      },
    },
  },
];

function pathParams(p: string): Array<{ name: string; in: "path"; required: true; schema: { type: string; format?: string } }> {
  const names = [...p.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  return names.map((name) => {
    const useUuid =
      name === "id" ||
      name === "roleId" ||
      (name.endsWith("Id") && !name.toLowerCase().includes("canvas"));
    return {
      name,
      in: "path" as const,
      required: true as const,
      schema: useUuid ? { type: "string", format: "uuid" } : { type: "string" },
    };
  });
}

function isFullResponse(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  // A JSON Schema may itself carry `description`; only response-specific
  // members distinguish a complete OpenAPI Response Object here.
  return "content" in record || "headers" in record;
}

/** 构建 OpenAPI 3.0 文档对象 */
export function buildOpenApiDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};

  for (const op of OPS) {
    const item = paths[op.path] ?? (paths[op.path] = {});
    const parameters = [
      ...pathParams(op.path),
      ...Object.entries(op.headers ?? {}).map(([name, schema]) => ({
        name, in: "header" as const, required: op.requiredHeaders?.includes(name) ?? false, schema,
      })),
      ...Object.entries(op.query ?? {}).map(([name, schema]) => ({
        name,
        in: "query" as const,
        required: op.requiredQuery?.includes(name) ?? false,
        schema,
      })),
    ];
    const declaredResponses = op.responses ?? {};
    const successStatus = op.successStatus ?? "200";
    const declaredSuccess = declaredResponses[successStatus];
    const successResponse = isFullResponse(declaredSuccess)
      ? declaredSuccess
      : {
          description: "成功",
          content: {
            "application/json": {
              schema: declaredSuccess ?? { type: "object", additionalProperties: true },
            },
          },
        };
    const operation: Record<string, unknown> = {
      summary: op.summary,
      description: op.description,
      tags: op.tags,
      operationId: `${op.method}_${op.path.replace(/[{}/]/g, "_").replace(/_+/g, "_")}`,
      parameters: parameters.length ? parameters : undefined,
      security: op.scope === null ? [] : [{ bearerAuth: [] }],
      "x-deepsonar-scope": op.scope === null ? "exempt" : op.scope,
      responses: {
        [successStatus]: successResponse,
        "400": { description: "参数错误", content: { "application/json": { schema: ErrorSchema } } },
        "401": { description: "未认证", content: { "application/json": { schema: ErrorSchema } } },
        "403": { description: "权限不足", content: { "application/json": { schema: ErrorSchema } } },
        "404": { description: "不存在", content: { "application/json": { schema: ErrorSchema } } },
        "409": { description: "冲突", content: { "application/json": { schema: ErrorSchema } } },
        "503": { description: "维护时拒绝业务访问（PLATFORM_MAINTENANCE），普通重启准备期间仅开放会话和已列明的历史查询（其余返回 RUNTIME_WARMING_UP）", content: { "application/json": { schema: ErrorSchema } } },
        ...Object.fromEntries(Object.entries(declaredResponses).filter(([status]) => status !== successStatus)),
      },
    };
    if (op.body) {
      operation.requestBody = {
        required: true,
        content: {
          [op.bodyContentType ?? "application/json"]: { schema: op.body },
        },
      };
    }
    item[op.method] = operation;
  }

  return {
    openapi: "3.0.3",
    info: {
      title: "DeepSonar Scheduler API",
      version: "0.0.1",
      description:
        "多项目代码审计调度平台 HTTP API。Agent 只提案，调度器是唯一有副作用的执行者。" +
        " `x-deepsonar-scope`：具体 scope 名 = 需要该 scope；`authenticated` = 任意已认证主体；`exempt` = 豁免鉴权。" +
        " 人类可读摘要见 GET /schema.md；Management Skill 契约见 skills/deepsonar-management/references/api.md。" +
        " 运行时镜像官方目录支持 DEEPSONAR_RUNTIME_REGISTRY_GITHUB_TOKEN（仅向 github.com/api.github.com 发送，重定向到 release-assets/objects 时丢弃）。",
    },
    servers: [
      {
        url: `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${config.port}`,
        description: "当前调度器实例",
      },
    ],
    tags: [
      { name: "Meta" },
      { name: "Devices" },
      { name: "Auth" },
      { name: "Dashboard" },
      { name: "Projects" },
      { name: "Tasks" },
      { name: "Project Goal Autopilot" },
      { name: "Delivery Automation" },
      { name: "Jobs" },
      { name: "Findings" },
      { name: "Finding Quality" },
      { name: "Reports" },
      { name: "Settings" },
      { name: "Roles" },
      { name: "RoleConfig" },
      { name: "Runtime Images" },
      { name: "Skills" },
      { name: "Credentials" },
      { name: "Transfer" },
      { name: "Users" },
      { name: "Tokens" },
      { name: "Profiles" },
      { name: "Admin" },
    ],
    paths,
    "x-deepsonar-environment": {
      DEEPSONAR_RUNTIME_REGISTRY_GITHUB_TOKEN: {
        description: "可选的私有 GitHub Release 只读凭据；Scheduler 仅访问固定 SummerSec/DeepSonar 目录，绝不在 API 响应中返回。",
        secret: true,
        used_by: ["GET /runtime-images/registry", "POST /runtime-images/registry/sync"],
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "deepsonar_<env>_<prefix>_<secret>",
          description: "平台 API Token；DEEPSONAR_AUTH_REQUIRED=false 时本地回环可省略",
        },
      },
      schemas: {
        ...FINDING_RELATION_SCHEMAS,
        ...FINDING_QUALITY_SCHEMAS,
        ...PROJECT_GOAL_AUTOPILOT_OPENAPI_SCHEMAS,
        Error: ErrorSchema,
        ...PROGRAM_ELIGIBILITY_OPENAPI_SCHEMAS,
        DashboardStatusBucket: {
          type: "object",
          additionalProperties: false,
          required: ["key", "count"],
          properties: {
            key: { type: "string" },
            count: { type: "integer", minimum: 0 },
          },
        },
        DashboardPeriodCounts: {
          type: "object",
          additionalProperties: false,
          required: ["new_tasks", "completed_tasks", "new_findings"],
          properties: {
            new_tasks: { type: "integer", minimum: 0 },
            completed_tasks: { type: "integer", minimum: 0 },
            new_findings: { type: "integer", minimum: 0 },
          },
        },
        RuntimeRegistryChannelError: RuntimeRegistryChannelErrorSchema,
        CredentialImpact: {
          type: "object",
          required: ["credential_id", "role_configs", "jobs", "scans", "project_references", "usage_history"],
          properties: {
            credential_id: { type: "string", format: "uuid" },
            usage_history: {
              type: "object",
              description: "actor 可见项目的全部历史 token 生成与账本引用计数；删除保留这些历史，不返回 token 或账本内容。",
              required: ["token_generations", "ledger_entries"],
              properties: {
                token_generations: { type: "integer", minimum: 0 },
                ledger_entries: { type: "integer", minimum: 0 },
              },
            },
            role_configs: {
              type: "object",
              required: ["count", "items"],
              properties: {
                count: { type: "integer", minimum: 0 },
                items: { type: "array", items: { type: "object", additionalProperties: true } },
              },
            },
            jobs: {
              type: "object",
              required: ["pending_unclaimed", "active_frozen", "recoverable", "terminal_historical"],
              properties: {
                pending_unclaimed: { $ref: "#/components/schemas/CredentialImpactJobBucket" },
                active_frozen: { $ref: "#/components/schemas/CredentialImpactJobBucket" },
                recoverable: {
                  allOf: [
                    { $ref: "#/components/schemas/CredentialImpactJobBucket" },
                    { description: "failed / timeout / orphan；可被 /jobs/:id/resume 或 resume-session 原地恢复为 pending；不阻挡删除，删除后不能再按原快照 resume" },
                  ],
                },
                terminal_historical: {
                  allOf: [
                    { $ref: "#/components/schemas/CredentialImpactJobBucket" },
                    { description: "succeeded / cancelled；不可恢复，不阻挡删除" },
                  ],
                },
              },
            },
            scans: {
              type: "object",
              required: ["active"],
              properties: {
                active: {
                  type: "object",
                  description: "queued / claimed / running 的 runtime_image_scans，result_json.registry_credential_id 指向该凭据",
                  required: ["count", "items"],
                  properties: {
                    count: { type: "integer", minimum: 0 },
                    items: { type: "array", items: { type: "object", additionalProperties: true } },
                  },
                },
              },
            },
            project_references: {
              type: "object",
              description:
                "#914 引用保护切片：只返回 actor 可见项目的 Provider 配置引用及其完整计数，items 为有界列表。DELETE 独立检查所有项目，返回 409 CREDENTIAL_PROJECT_REFERENCE；不可见引用不进入 impact。需在既有项目 Agent 设置移除或替换引用；不是完整默认账号 UX 交付。",
              required: ["count", "items"],
              properties: {
                count: { type: "integer", minimum: 0 },
                items: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["project_id", "enabled", "default"],
                    properties: {
                      project_id: { type: "string", format: "uuid" },
                      project_name: { type: "string", nullable: true },
                      enabled: { type: "boolean", description: "该项目白名单包含该账号" },
                      default: { type: "boolean", description: "该项目把该账号设为缺省账号" },
                    },
                  },
                },
              },
            },
          },
        },
        CredentialImpactJobBucket: {
          type: "object",
          required: ["count", "items"],
          properties: {
            count: { type: "integer", minimum: 0 },
            items: { type: "array", items: { type: "object", additionalProperties: true } },
          },
        },
        CredentialActiveConcurrency: {
          type: "object",
          required: ["in_use", "max_concurrent"],
          additionalProperties: false,
          properties: {
            in_use: { type: "integer", minimum: 0, description: "claimed/provisioning/running Job 占用（与 dispatcher claim 同口径）" },
            max_concurrent: { type: "integer", minimum: 0, maximum: 1000, nullable: true, description: "账号 max_concurrent；null=未设上限" },
            model_in_use: {
              type: "object",
              additionalProperties: { type: "integer", minimum: 0 },
              description: "upstream_model → 占用；无占用时省略",
            },
          },
          description: "凭据并发可观测（#707 Phase 2）",
        },
        CredentialMetadata: {
          type: "object",
          additionalProperties: false,
          properties: {
            base_url: { type: "string", format: "uri" },
            model_selection_mode: { type: "string", enum: ["all_discovered", "allowlist"] },
            enabled_models: { type: "array", maxItems: 200, items: { type: "string", maxLength: 200 } },
            default_model: { type: "string", maxLength: 200 },
            gateway_vendor: { type: "string", enum: ["magpie", "generic"] },
            gateway_version: { type: "string", maxLength: 64 },
            wire_protocol: { type: "string", enum: ["openai-responses", "openai-completions", "anthropic-messages"] },
            reasoning: { type: "string", maxLength: 64 },
            context_window_tokens: { type: "integer", minimum: 1024, maximum: 10000000 },
            model_concurrency: { type: "object", additionalProperties: { type: "integer", minimum: 0, maximum: 1000 } },
            max_concurrent: { type: "integer", minimum: 0, maximum: 1000 },
            registry: { type: "string" },
            username: { type: "string", maxLength: 200 },
          },
          description: "Server-owned metadata allowlist; secret-like/unknown keys are rejected.",
        },
        CredentialHealth: {
          type: "object",
          required: ["status", "last_tested_at", "error_category", "detail", "model_catalog", "model_catalog_fetched_at"],
          properties: {
            status: { type: "string", enum: ["unknown", "ok", "error"] },
            last_tested_at: { type: "string", format: "date-time", nullable: true },
            error_category: { type: "string", nullable: true },
            detail: { type: "string", nullable: true, maxLength: 300 },
            model_catalog: { type: "array", maxItems: 200, items: { type: "string", maxLength: 200 } },
            model_catalog_fetched_at: { type: "string", format: "date-time", nullable: true },
          },
        },
        ProviderAccountCatalogItem: {
          type: "object",
          additionalProperties: false,
          required: ["provider", "label", "kind", "auth_methods", "compatible_agent_cli", "supports_base_url"],
          properties: {
            provider: { type: "string", maxLength: 50 },
            label: { type: "string" },
            kind: { type: "string", enum: ["llm_provider", "git", "oci_registry"] },
            auth_methods: { type: "array", items: { type: "string", enum: ["api_key", "oauth", "cli_login"] } },
            compatible_agent_cli: { type: "array", items: { type: "string" } },
            supports_base_url: { type: "boolean" },
          },
        },
        BindableRoleConfig: {
          type: "object",
          additionalProperties: false,
          required: [
            "id", "role_id", "role_name", "role_title", "project_id", "project_name", "dsh_task_mode", "version",
            "runtime_image_key", "sandbox_limits_json", "context_window_tokens",
            "credential_id", "credential_name", "credential_kind", "credential_provider", "credential_status", "credential_project_id", "credential_project_name", "scope", "can_bind",
            "credential_provider_valid", "role_kind", "role_builtin",
          ],
          properties: {
            id: { type: "string", format: "uuid" },
            role_id: { type: "string", format: "uuid" },
            role_name: { type: "string" },
            role_title: { type: "string", nullable: true },
            role_kind: { type: "string", enum: ["hub", "system", "role"] },
            role_builtin: { type: "boolean" },
            role_ui_color: { type: "string", nullable: true },
            project_id: { type: "string", format: "uuid", nullable: true },
            project_name: { type: "string", nullable: true },
            agent_cli: { type: "string", nullable: true, description: "仅全局 RoleConfig 暴露；null 表示未指定偏好" },
            dsh_task_mode: { type: "string", enum: ["standard", "ptc"], description: "DSH tool presentation preset; ignored by other CLIs" },
            model: { type: "string", nullable: true },
            context_window_tokens: { type: "integer", minimum: 1024, maximum: 10000000, nullable: true, description: "通用客户端预算，不会提升上游模型能力；Claude 仅冻结展示" },
            runtime_image_key: { type: "string", nullable: true },
            sandbox_limits_json: { $ref: "#/components/schemas/SandboxLimitsOverride" },
            version: { type: "integer" },
            credential_id: { type: "string", format: "uuid", nullable: true },
            credential_name: { type: "string", nullable: true },
            credential_kind: { type: "string", nullable: true },
            credential_provider: { type: "string", nullable: true },
            credential_status: { type: "string", nullable: true },
            credential_project_id: { type: "string", format: "uuid", nullable: true },
            credential_project_name: { type: "string", nullable: true },
            scope: { type: "string", enum: ["global", "project"] },
            image_strategy: { type: "string", nullable: true, description: "#674 removed; always null" },
            can_bind: { type: "boolean" },
            credential_provider_valid: { type: "boolean", nullable: true },
          },
        },
        RuntimeKnobOverride: {
          type: "object",
          additionalProperties: false,
          properties: {
            stallSec: { type: "integer", minimum: 0, maximum: 172800, nullable: true, description: "角色覆盖的产出停滞窗口（秒）；0 关闭；省略继承上层" },
            jobTokenMaxRequests: { type: "integer", minimum: 0, maximum: 1000000, nullable: true, description: "角色覆盖的 Job Token 请求上限；0 不限制" },
            timeoutSec: { type: "integer", minimum: 60, maximum: 172800, nullable: true, description: "角色覆盖的 Job 超时（秒）" },
            shellCommandTimeoutSec: { type: "integer", minimum: 10, maximum: 10800, nullable: true, description: "角色覆盖的单条 Shell 命令超时（秒，10–10800）；仅作用于受治理 CLI 的 bash/shell 命令，不覆盖文件读写、MCP 或子代理调用" },
          },
        },
        SandboxLimitsOverride: {
          type: "object",
          additionalProperties: false,
          description: "全局与项目 RoleConfig 的单沙箱资源配额覆盖；不得超过平台硬上限（DEEPSONAR_SANDBOX_MAX_*，未设置时等于 DEEPSONAR_SANDBOX_*），且不得修改服务端锁定的 capDropAll / noNewPrivileges",
          properties: {
            cpu: { type: "number", minimum: 0.25, maximum: 64 },
            memoryMiB: { type: "integer", minimum: 256, maximum: 131072 },
            pidsLimit: { type: "integer", minimum: 64, maximum: 32768 },
          },
        },
        RoleConfigInput: {
          type: "object",
          properties: {
            expected_config_id: { type: "string", format: "uuid", nullable: true, description: "传 null 表示仅在配置不存在时创建；更新时传所读配置 ID。与 expected_version 分别校验，任一条件不符返回 409 ROLE_CONFIG_VERSION_CONFLICT。两项均省略时无条件创建或覆盖。" },
            expected_version: { type: "integer", minimum: 1, description: "可选。更新全局或项目配置时传入所读版本。版本不符或记录已删除时返回 409 ROLE_CONFIG_VERSION_CONFLICT；新建项目覆盖不传全局 ID 或版本。" },
            agent_cli: { type: "string", enum: ["pi", "dsh"], nullable: true, description: "仅全局；null/省略清除显式CLI偏好" },
            dsh_task_mode: { type: "string", enum: ["standard", "ptc"], default: "standard" },
            model: { type: "string", nullable: true, description: "仅全局模型偏好；项目 RoleConfig 不接受" },
            context_window_tokens: { type: "integer", minimum: 1024, maximum: 10000000, nullable: true, description: "客户端预算，不会提升上游模型能力；Claude 仅冻结展示" },
            env_vars: { type: "object", additionalProperties: { type: "string" } },
            modules: {
              type: "array",
              items: { type: "string" },
              description: "原始 selector：<source_uuid>:<module_id>、<source_uuid>:plugin:<plugin_path> 或 <source_uuid>:source:*",
            },
            skills: { type: "array", items: { type: "object", additionalProperties: true } },
            commands: { type: "array", items: { type: "object", additionalProperties: true } },
            mcps: { type: "array", items: { type: "object", additionalProperties: true } },
            subagents: { type: "array", items: { type: "object", additionalProperties: true } },
            platform_tools: {
              type: "object",
              additionalProperties: { type: "boolean" },
              description: "平台工具启用开关（全量 list 对每个 Agent 可选）；未声明默认启用。仅 mark_job_done 不可关闭。",
            },
            instructions_mode: { type: "string", enum: ["append", "replace"], default: "append", description: "提示词叠加模式：append 在基准层后追加，replace 替换基准层（正文不能为空）" },
            instructions_markdown: { type: "string", nullable: true },
            runtime_image_key: { type: "string", nullable: true, description: "仅全局 RoleConfig 使用；项目覆盖必须传 null，并由平台目录与 Hub 提案选择" },
            sandbox_limits: { $ref: "#/components/schemas/SandboxLimitsOverride" },
            runtime_knobs: { $ref: "#/components/schemas/RuntimeKnobOverride" },
            config_files: {
              type: "array",
              items: {
                type: "object",
                required: ["path", "content"],
                properties: {
                  path: { type: "string" },
                  content: { type: "string" },
                },
              },
            },
          },
        },
        ReadinessResponse: {
          type: "object",
          required: ["schema", "ready", "execution_mode", "scope", "network_policy", "checks", "summary", "generated_at"],
          properties: {
            schema: { type: "string", const: "deepsonar.readiness/v1" },
            ready: { type: "boolean" },
            execution_mode: { type: "string", enum: ["fake", "real"] },
            scope: {
              type: "object",
              required: ["kind", "project_id"],
              properties: {
                kind: { type: "string", enum: ["global", "project"] },
                project_id: { type: "string", format: "uuid", nullable: true },
              },
            },
            network_policy: {
              type: "object",
              required: ["allow_egress", "source", "material_source"],
              properties: {
                allow_egress: { type: "boolean" },
                source: { type: "string", enum: ["global", "project", "task_override"] },
                material_source: { type: "string", enum: ["workspace_or_offline", "external_or_workspace", "declared", "unspecified"] },
              },
            },
            checks: {
              type: "array",
              items: {
                type: "object",
                required: ["code", "state", "severity", "message"],
                properties: {
                  code: { type: "string", description: "Stable machine-readable check code" },
                  state: { type: "string", enum: ["pass", "attention", "fail"] },
                  severity: { type: "string", enum: ["info", "warning", "error"] },
                  message: { type: "string" },
                  fix: {
                    type: "object",
                    nullable: true,
                    properties: {
                      action: { type: "string", enum: ["credentials", "role_config", "rules", "runtime_images"] },
                      scope: { type: "string", enum: ["global", "project"] },
                      project_id: { type: "string", format: "uuid", nullable: true },
                      href: { type: "string" },
                      target: { type: "string" },
                    },
                  },
                  role: { type: "object", nullable: true, additionalProperties: true },
                  credential: { type: "object", nullable: true, additionalProperties: true, description: "Non-sensitive identity only" },
                  runtime_image: { type: "object", nullable: true, additionalProperties: true, description: "Trusted image key/digest summary only" },
                  evidence: { type: "object", nullable: true, additionalProperties: true },
                },
              },
            },
            summary: {
              type: "object",
              required: ["errors", "warnings", "infos"],
              properties: {
                errors: { type: "integer", minimum: 0 },
                warnings: { type: "integer", minimum: 0 },
                infos: { type: "integer", minimum: 0 },
              },
            },
            generated_at: { type: "string", format: "date-time" },
          },
        },
        Scopes: {
          type: "array",
          items: { type: "string", enum: [...ALL_SCOPES] },
          description: "平台 API Token 可用 scope 全集",
        },
      },
    },
    "x-deepsonar-scopes": [...ALL_SCOPES],
    "x-deepsonar-auth-exempt": [
      "/health",
      "/openapi.json",
      "/schema",
      "/schema.md",
      "/auth/status",
      "/auth/login",
      "/auth/bootstrap",
      "/workers/register",
      "/workers/heartbeat",
      "/gateway/*",
    ],
  };
}

/** 端点摘要（给 /schema?format=summary 用） */
export function buildSchemaSummary(): Record<string, unknown> {
  return {
    title: "DeepSonar Scheduler API",
    version: "0.0.1",
    base_url: `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${config.port}`,
    auth: {
      header: "Authorization: Bearer <session or API Token>",
      required_when: "DEEPSONAR_AUTH_REQUIRED=true",
      scopes: [...ALL_SCOPES],
      exempt: [
        "/health",
        "/openapi.json",
        "/schema",
        "/schema.md",
        "/auth/status",
        "/auth/login",
        "/auth/bootstrap",
        "/workers/register",
        "/workers/heartbeat",
        "/gateway/*",
      ],
    },
    documents: {
      openapi_json: "/openapi.json",
      schema: "/schema",
      schema_markdown: "/schema.md",
      management_skill_api_md: "skills/deepsonar-management/references/api.md",
    },
    endpoints: OPS.map((op) => ({
      method: op.method.toUpperCase(),
      path: op.path.replace(/\{(\w+)\}/g, ":$1"),
      summary: op.summary,
      scope: op.scope === null ? "exempt" : op.scope,
      tags: op.tags,
    })),
    errors: {
      "400": "参数/校验失败",
      "401": "未认证或 Token 无效",
      "403": "Scope 不足",
      "404": "资源不存在",
      "409": "冲突",
      "429": "限流",
      "502": "上游失败（Git 等）",
    },
  };
}
