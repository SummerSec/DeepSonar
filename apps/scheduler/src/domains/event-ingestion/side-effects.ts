import { findMaterializationComponentByPiExtensionId } from "../extension-materialization/catalog.js";
import { recordHumanRequest } from "../job-control/human-continuation-store.js";
import { notifyProjectGoalAutopilotInTx } from "../project-goal-autopilot/store.js";
import { DeviceNotAuthorizedError, freezeSnapshotDeviceRequirement } from "../device/index.js";
import type { sql } from "../../db.js";
import { freezeJobRuntimeConfiguration } from "../../job-runtime-freeze.js";
import { freezeGoalReviewAssignment } from "../../task-goal-review-source.js";
import { prepareTaskGoalReview } from "../../task-goal-review.js";
import { assertNoGoalReviewAuthority } from "../../task-goal-review-input.js";
import { prepareTaskResult } from "../../task-result-ingestion.js";
import { analysisCompleteGateExpected, type AnalysisGateEffectReconciliation } from "./completion-feedback.js";
import { readCanvasEffectCloseSummary } from "../hub-orchestration/close-gate.js";
import { allowedVerifyTriggerFindingIds } from "../hub-orchestration/waiting-evidence-batch.js";
import { createHash } from "node:crypto";
import { assertNormalizedFindingCandidateGate, resolveOptionalSkillDiscoveryHint } from "../../finding-impact.js";
import { findingSourceDigest } from "../artifacts/model.js";
import { admitTaskOutcomeCandidate } from "../../task-outcome-admission.js";
import {
  DonePayload,
  FactPayload,
  FindingPayload,
  HumanPayload,
  ProgressPayload,
  SubmitPlanPayload,
  SubmitPlanResultPayload,
  allowedPlatformTools,
  isCurrentAgentCli,
  type PlatformToolName,
  type SharedAssetIsolationMode,
  type VerificationEvidence,
  type EffectiveFindingProtocol,
  type FrozenSharedAssetsPolicy,
  type HubRoleDefinitionPayload,
} from "@deepsonar/shared-types";
import { validatePlanDecision } from "../plan-protocol/decision.js";
import { applySubmitPlan, applySubmitPlanResult, isPlanV2PreflightEligible } from "../plan-protocol/index.js";
import {
  drivePlanExecution,
  type PlanExecutionPorts,
  type PlanTaskMaterializationInput,
} from "../plan-protocol/execution.js";
import { readPersistedPlanObjective } from "../plan-protocol/objective.js";
import { buildPlanTaskWorkerPrompt } from "../plan-protocol/runtime-output.js";
import { extractCanvasExplicitSharedAssetInputs, SharedAssetInputValidationError, upsertSharedAssetFrozenCatalog, type SharedAssetSelection } from "../shared-assets/index.js";
import { recordJobWorkspaceSnapshots, resolveAndFreezeWorkspaceSnapshotsForJob, workspaceSnapshotControlError, WorkspaceSnapshotError } from "../workspace-snapshots/index.js";
import {
  freezeAgentSnapshotNetworkPolicy,
  roleNameForJobType,
  type AgentRuntimeSnapshot,
} from "../role-runtime-snapshot/index.js";
import { coolingSnapshotModel, resolvePreparedPlanTasks, runPlanPreflight, type PreflightedPlan } from "./plan-preflight.js";
import type { EventIngestionTransaction } from "./application.js";
import {
  assertHubDecisionCanvasReferences,
  parseHubDecisionPayload,
  type HubDecision,
  type HubIntent,
  type HubReferenceLookup,
} from "../../graph.js";
import {
  ControlInputError,
  classifyHubSnapshotControlError,
  invalidControlPayload,
  invalidRole,
  invalidRuntimeImage,
  invalidAgentCli,
  invalidCredential,
  invalidModel,
  invalidVerification,
  isHubRuntimeImageResolutionError,
} from "../../control-input.js";
import { jobNotRunningError } from "../../event-attribution.js";
import {
  assertHubRuntimeImageReady,
  defaultRuntimeImageKey,
  listHubRuntimeImageCatalog,
} from "../../runtime-images.js";
import {
  listHubAgentCliCatalog,
  listHubProviderCatalog,
} from "../project-agent-allowlist/index.js";
import { normalizeFindingProposal, resolveFindingSeverity } from "../../finding-protocol.js";
import { resolveDerivedFromFindings, sameCanvasDerivedFromTargetNodeIds } from "../../finding-derivation.js";
import {
  assertComposeFindingInScope,
  assertComposeScopedHubIntent,
  composeBoundWorkerPrompt,
} from "../../compose-scope.js";
import { frozenTaskSeeds, TaskSeedInputError } from "../../task-compose.js";
import {
  bindArtifactNode,
  factProposalToArtifact,
  findingArtifactKey,
  findingProposalToArtifact,
  persistArtifact,
} from "../artifacts/index.js";
import { runFindingResearchBestEffort } from "../finding-research/index.js";
import { config } from "../../config.js";
import { resolveReportCitations, type ReportAssetCitation } from "../../report-citations.js";
import { resolveReportOpenUI } from "../../report-openui.js";
import { validateCompletionRecoveryDecision, applyCompletionRecoveryDecision } from "../job-attempt/recovery.js";
import { selectModelsForRequirements } from "../provider-adapter/index.js";
import { modelCoolingDown, ModelCoolingDownError } from "../provider-adapter/model-catalog-health.js";
import { findCompletionProhibition } from "../../prompt-completion-conflict.js";
import { computeHubDecisionRevision, type HubDecisionRevisionLookup } from "../hub-orchestration/decision-revision.js";

export interface EventSideEffectServices {
  hubReferenceLookup?: HubReferenceLookup;
  hubDecisionRevisionLookup?: HubDecisionRevisionLookup;
  hubEdgeBatchInsert?: HubEdgeBatchInsert;
  /**
   * Job.status when the ingest transaction locked the row. Same-turn follow-up
   * events after this ingest already finalized must not use the post-finalize
   * status to fail-and-rollback the close.
   */
  jobStatusAtLock?: string;
  attemptId?: string | null;
  eventId?: string;
  preflightedPlan?: PreflightedPlan;
}

export interface EventIngestionSideEffectApplication {
  preflightDeferredSideEffects(tx: EventIngestionTransaction, jobId: string, type: "hub_decision" | "human", payload: unknown, services?: EventSideEffectServices): Promise<void>;
  preflightPlanSideEffects(tx: EventIngestionTransaction, jobId: string, payload: unknown, services?: EventSideEffectServices): Promise<PreflightedPlan | null>;
  applySideEffects(tx: EventIngestionTransaction, jobId: string, type: string, payload: unknown, services?: EventSideEffectServices): Promise<void>;
  /** Shared Hub Intent materialization seam used by Plan v2 execution. */
  materializePlanTask(tx: EventIngestionTransaction, input: PlanTaskMaterializationInput): Promise<{ created: { id: string }; intentNodeId: string }>;
}

export type SchedulingPurpose = "manual" | "discovery" | "convergence_evidence" | "verify" | "report";

export interface EventProjectRules {
  minVerifySeverity: string;
  maxIntentsPerDecision: number;
  auditTimeoutSec: number;
  maxFollowupsPerJob?: number;
  maxHubRounds?: number;
}

export interface EventRole {
  name: string;
}

export interface HubFindingBinding {
  id: string;
  node_id: string;
  severity: unknown;
  imported?: boolean;
  location?: string | null;
}

export function resolveHubFindingIntent(
  role: string,
  from: readonly string[],
  referenceNodes: ReadonlyMap<string, { node_type: string }>,
  findingByNodeId: ReadonlyMap<string, HubFindingBinding>,
  ambiguousFindingNodeIds: ReadonlySet<string>,
): { finding: HubFindingBinding | null; error?: string } {
  if (role !== "review" && role !== "test") return { finding: null };
  const findingNodeIds = [...new Set(from.filter((id) => referenceNodes.get(id)?.node_type === "finding"))];
  if (findingNodeIds.length === 0) return { finding: null };
  if (findingNodeIds.length > 1) {
    return { finding: null, error: "review/test intent 只能绑定一个 canonical Finding 节点。" };
  }
  const nodeId = findingNodeIds[0];
  if (ambiguousFindingNodeIds.has(nodeId)) {
    return { finding: null, error: "canonical Finding 节点对应多个 Finding 记录，无法安全绑定验证目标。" };
  }
  const finding = findingByNodeId.get(nodeId);
  return {
    finding: finding ?? null,
    error: finding ? undefined : "canonical Finding 节点没有当前项目画布内的 Finding 记录。",
  };
}

export type EventFinalizeResult = {
  reportCitations?: ReportAssetCitation[];
  summary?: string;
  error?: string;
  verdict?: string;
  category?: string;
  single_decision?: string;
};

/** Methods event-ingestion actually calls on verify.ts. */
export interface EventFindingVerification {
  isSeverityInVerifyScope(minSeverity: string, severity: unknown): boolean;
  evaluateAnalysisCompleteGate(
    tx: EventIngestionTransaction,
    canvasId: string,
    options?: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    blockers: string[];
    problems: Array<{
      finding_id?: string;
      severity?: string;
      title?: string;
      verify_status?: string;
      issue?: string;
    }>;
  }>;
  evaluateFollowup(
    tx: EventIngestionTransaction,
    job: Record<string, unknown>,
    finding: Record<string, unknown>,
  ): Promise<void>;
  attachVerificationEvidence(
    tx: EventIngestionTransaction,
    job: Record<string, unknown>,
    nodeId: string,
    canvasId: string,
    verification: unknown,
  ): Promise<boolean>;
  buildVerificationFollowupPayload(
    trigger: Record<string, unknown> | undefined,
    from: string[],
    role: string,
  ): Record<string, unknown> | null;
}

export interface EventIngestionSideEffectPorts {
  findingVerification: EventFindingVerification;
  rulesForProject: (tx: EventIngestionTransaction, projectId: string) => Promise<EventProjectRules>;
  rolesForProject: (tx: EventIngestionTransaction, projectId: string) => Promise<readonly EventRole[]>;
  resolveAgentSnapshotForJob: (
    tx: EventIngestionTransaction,
    projectId: string,
    jobType: string,
    findingIds?: string[],
    options?: {
      runtimeImageKey?: string | null;
      agentCli?: string | null;
      provider?: string | null;
      modelRef?: string | null;
      preflightModel?: string | null;
      modelRequirements?: Record<string, unknown> | null;
      taskPromptOverride?: string | null;
      roleDefinition?: HubRoleDefinitionPayload | null;
      baseRoleName?: string | null;
      cliCapabilityIds?: readonly string[] | null;
      piExtensionIds?: readonly string[] | null;
      isVerificationReview?: boolean;
      isGoalReview?: boolean;
      isolatedMakerJobIds?: readonly string[];
      sharedAssetInputs?: ReadonlyArray<{ version_id: string; content_sha256: string; source?: "explicit_user_input" | "contract_required" }>;
      preserveFrozenInputs?: boolean; canvasId?: string | null; persistFrozenCatalog?: boolean;
      onFrozenCatalogResolved?: (catalog: { revision: string; assets: readonly SharedAssetSelection[] }) => void;
    },
  ) => Promise<AgentRuntimeSnapshot>;
  recordJobSharedAssets: (
    tx: EventIngestionTransaction,
    jobId: string,
    assets: SharedAssetSelection[],
    options?: {
      readonly isolationMode?: SharedAssetIsolationMode | null;
      readonly maxScopeCandidates?: number;
    },
  ) => Promise<void>;
  recordSnapshotSharedAssets?: (
    tx: EventIngestionTransaction,
    jobId: string,
    snapshot: {
      readonly shared_assets?: SharedAssetSelection[];
      readonly shared_assets_catalog_ref?: string | null;
      readonly shared_assets_isolation_mode?: SharedAssetIsolationMode | null;
      readonly shared_assets_policy?: FrozenSharedAssetsPolicy | null;
    },
    options?: { readonly maxScopeCandidates?: number },
  ) => Promise<void>;
  fixedPriorityForJob: (input: { type: string; purpose?: SchedulingPurpose }) => number;
  insertEdgeIfAbsent: (
    tx: EventIngestionTransaction,
    canvasId: string,
    fromId: string,
    toId: string,
    edgeType: string,
  ) => Promise<void>;
  insertEdgesIfAbsentBatch: (tx: EventIngestionTransaction, edges: readonly EventCanvasEdgeInput[]) => Promise<void>;
  findingProtocolForJob: (
    tx: EventIngestionTransaction,
    job: Record<string, unknown>,
  ) => Promise<EffectiveFindingProtocol>;
  finalizeJob: (
    tx: EventIngestionTransaction,
    jobId: string,
    status: "succeeded" | "failed",
    result?: EventFinalizeResult,
  ) => Promise<unknown>;
  /** Production wiring for execution-capable Plan v2 submissions. */
  planExecution?: PlanExecutionPorts;
}

export type EventCanvasEdgeInput = {
  canvasId: string;
  fromId: string;
  toId: string;
  edgeType: string;
};

export type EventHubEdgeBatchInsert = (
  tx: EventIngestionTransaction,
  edges: readonly EventCanvasEdgeInput[],
) => Promise<void>;

type HubEdgeBatchInsert = EventHubEdgeBatchInsert;

function dedupeCanvasEdges(edges: readonly EventCanvasEdgeInput[]): EventCanvasEdgeInput[] {
  const unique = new Map<string, EventCanvasEdgeInput>();
  for (const edge of edges) {
    const key = `${edge.canvasId}\u0000${edge.fromId}\u0000${edge.toId}\u0000${edge.edgeType}`;
    unique.set(key, edge);
  }
  return [...unique.values()];
}

export function sha16(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

async function markJobWaitingHuman(tx: EventIngestionTransaction, jobId: string): Promise<void> {
  await tx`
    UPDATE jobs SET status = 'waiting_human'
    WHERE id = ${jobId} AND status = 'running'`;
  await tx`
    UPDATE canvas_nodes SET status = 'waiting_human', updated_at = now()
    WHERE job_id = ${jobId} AND node_type IN ('job', 'intent', 'report')`;
}

export function createEventIngestionSideEffectApplication(
  ports: EventIngestionSideEffectPorts,
): EventIngestionSideEffectApplication {
  const SEMANTIC_TOOL_BY_EVENT: Readonly<Record<string, PlatformToolName>> = {
    progress: "emit_progress",
    finding: "emit_finding",
    fact: "emit_fact",
    hub_decision: "submit_hub_decision",
    plan: "submit_plan",
    plan_result: "submit_plan_result",
    done: "mark_job_done",
    human: "request_human",
  };

  type SemanticRoleKind = "role" | "hub" | "system";

  const RESERVED_SNAPSHOT_NAMES: Readonly<Record<string, SemanticRoleKind>> = {
    hub_reason: "hub",
    verify: "system",
    verify_finding: "system",
    report: "system",
    goal_dispatcher: "system",
  };

  // A Plan task is a normal Worker Intent.  Keep the distinction explicit at
  // this boundary even though rolesForProject currently queries kind=role:
  // a malformed/reserved registry row must not turn a Plan task into a Hub,
  // Verify, or Report Job.
  const PLAN_FORBIDDEN_WORKER_ROLES = new Set([
    "audit_module",
    "goal_dispatcher",
    "hub",
    "hub_reason",
    "report",
    "system",
    "verify",
    "verify_finding",
  ]);

  // Current built-in Job types may omit `name` and infer it from type.
  // Leftover aliases (`audit_module`, `hub`) are not current identities.
  // Unknown/custom roles must carry their frozen canonical name.
  const SNAPSHOT_NAME_FALLBACK_TYPES = new Set([
    "explore",
    "analyze",
    "review",
    "test",
    "code",
    "audit",
    "hub_reason",
    "verify",
    "verify_finding",
    "report",
    "goal_dispatcher",
  ]);

  function isSemanticRoleKind(value: unknown): value is SemanticRoleKind {
    return value === "role" || value === "hub" || value === "system";
  }

  function semanticJobContract(job: Record<string, unknown>): {
    name: string;
    kind: SemanticRoleKind;
    platformTools: string[] | null;
  } {
    const rawSnapshot = job.agent_snapshot_json;
    if (!rawSnapshot || typeof rawSnapshot !== "object" || Array.isArray(rawSnapshot)) {
      throw new ControlInputError("tool_not_allowed", "Job 快照必须是 JSON object。", "agent_snapshot_json");
    }
    const snapshot = rawSnapshot as Record<string, unknown>;
    const jobType = String(job.type ?? "")
      .trim()
      .toLowerCase();
    if (!jobType) {
      throw new ControlInputError("tool_not_allowed", "Job type 不能为空。", "type");
    }
    if (jobType === "audit_module" || jobType === "hub") {
      throw new ControlInputError("tool_not_allowed", "leftover Job type 已停用，不再映射为当前身份。", "type");
    }
    const typeName = roleNameForJobType(jobType);
    // The persisted Job type is the Scheduler's authority for the role kind.
    // Snapshot role_kind/name are checked against it, never allowed to upgrade a
    // normal worker (for example, `review`) into a Hub.
    const kind: SemanticRoleKind = RESERVED_SNAPSHOT_NAMES[typeName] ?? "role";
    const hasSnapshotName = Object.prototype.hasOwnProperty.call(snapshot, "name");
    if (hasSnapshotName && (typeof snapshot.name !== "string" || !snapshot.name.trim())) {
      throw new ControlInputError("tool_not_allowed", "Job 快照 name 必须是非空字符串。", "name");
    }
    const rawName = hasSnapshotName ? roleNameForJobType((snapshot.name as string).trim().toLowerCase()) : null;
    const canFallbackSnapshotName = SNAPSHOT_NAME_FALLBACK_TYPES.has(jobType);
    if (!rawName && !canFallbackSnapshotName) {
      throw new ControlInputError("tool_not_allowed", "未知 Job type 必须在冻结快照中提供 canonical name。", "name");
    }
    if (!canFallbackSnapshotName && !Object.prototype.hasOwnProperty.call(snapshot, "role_kind")) {
      throw new ControlInputError("tool_not_allowed", "未知 Job type 必须在冻结快照中提供 role_kind。", "role_kind");
    }
    if (!canFallbackSnapshotName && !Object.prototype.hasOwnProperty.call(snapshot, "platform_tools")) {
      throw new ControlInputError(
        "tool_not_allowed",
        "未知 Job type 必须在冻结快照中提供 platform_tools。",
        "platform_tools",
      );
    }
    if (rawName && rawName !== typeName) {
      throw new ControlInputError("tool_not_allowed", "Job 快照角色名称与 Scheduler Job 类型不一致。", "name");
    }
    const snapshotReservedKind = rawName ? RESERVED_SNAPSHOT_NAMES[rawName] : undefined;
    if (snapshotReservedKind && snapshotReservedKind !== kind) {
      throw new ControlInputError("tool_not_allowed", "Job 快照角色与 Scheduler Job 类型不一致。", "role_kind");
    }
    if (Object.prototype.hasOwnProperty.call(snapshot, "role_kind")) {
      if (!isSemanticRoleKind(snapshot.role_kind) || snapshot.role_kind !== kind) {
        throw new ControlInputError(
          "tool_not_allowed",
          "Job 快照 role_kind 与 Scheduler Job 类型不一致。",
          "role_kind",
        );
      }
    }
    const name = kind === "hub" || kind === "system" ? typeName : (rawName ?? typeName);
    let platformTools: string[] | null = null;
    if (Object.prototype.hasOwnProperty.call(snapshot, "platform_tools")) {
      if (!Array.isArray(snapshot.platform_tools) || snapshot.platform_tools.some((tool) => typeof tool !== "string")) {
        throw new ControlInputError("tool_not_allowed", "Job 快照 platform_tools 格式无效。", "platform_tools");
      }
      platformTools = snapshot.platform_tools as string[];
    }
    return { name, kind, platformTools };
  }

  /**
   * Re-apply the frozen Job tool contract at the authoritative ingest boundary.
   * The real executor performs the same check while buffering MCP events, but
   * direct/fake/recovery callers must not be able to skip it.
   */
  function assertSemanticToolAuthority(job: Record<string, unknown>, type: string): void {
    const requiredTool = SEMANTIC_TOOL_BY_EVENT[type];
    if (!requiredTool) return;
    const contract = semanticJobContract(job);
    // 授权只认：平台工具全集是否包含该工具 + Job 冻结快照是否启用。
    // 不再按 role name/kind 硬编码裁剪（配置层已对所有 Agent 开放可选 list）。
    const staticAllowed = allowedPlatformTools(contract.name, contract.kind).includes(requiredTool);
    const snapshotAllowed = contract.platformTools === null || contract.platformTools.includes(requiredTool);
    if (!staticAllowed || !snapshotAllowed) {
      throw new ControlInputError("tool_not_allowed", `${requiredTool} is not authorized for this Job`, requiredTool);
    }
  }

  /** Semantic events are accepted only while the Scheduler still owns a
   * running Job.  The event-ingestion transaction has already locked this row;
   * a late callback against a Job that was already terminal *before* this
   * ingest still rolls back. A follow-up in the same ingest after an earlier
   * event finalized the Job uses the lock-time status so it cannot wipe the
   * successful close. */
  function assertSemanticJobRunning(
    job: Record<string, unknown>,
    type: string,
    services: EventSideEffectServices = {},
  ): void {
    if (!SEMANTIC_TOOL_BY_EVENT[type]) return;
    const statusAtIngest = services.jobStatusAtLock ?? job.status;
    if (statusAtIngest !== "running") {
      throw jobNotRunningError({
        job_id: String(job.id ?? ""),
        job_status: String(statusAtIngest ?? ""),
        attempt_id: services.attemptId ?? null,
        job_seq: null,
        linearization: "job_status_at_lock",
        accepted: false,
        canvas_mutated: false,
      });
    }
  }

  /**
   * Terminal/control events are serialized by the Job lock acquired upstream.
   * Mutex is per current Attempt: a Hub decision may be followed by exactly
   * one done event; human is mutually exclusive with both; each type is
   * single-shot. Prior-attempt rows stay on the Job ledger after resume and
   * must not poison the new Attempt. No active Attempt (tests / recovery)
   * keeps the Job-wide count.
   */
  async function assertTerminalEventHistory(tx: EventIngestionTransaction, jobId: string, type: string): Promise<void> {
    if (!(type in SEMANTIC_TOOL_BY_EVENT) || !["done", "human", "hub_decision"].includes(type)) return;
    const rows = await tx<{ type: string }[]>`
    SELECT type FROM events
    WHERE job_id = ${jobId} AND type IN ('done', 'human', 'hub_decision')
      AND created_at >= COALESCE(
        (
          SELECT created_at FROM job_attempts
          WHERE job_id = ${jobId} AND status = 'active'
          ORDER BY attempt_no DESC
          LIMIT 1
        ),
        '-infinity'::timestamptz
      )
    ORDER BY job_seq`;
    const doneCount = rows.filter((row) => row.type === "done").length;
    const humanCount = rows.filter((row) => row.type === "human").length;
    const hubCount = rows.filter((row) => row.type === "hub_decision").length;
    if (doneCount > 1 || humanCount > 1 || hubCount > 1) {
      throw new ControlInputError("duplicate_tool_call", "同一 Attempt 的终态工具每类只能提交一次。", type);
    }
    if (humanCount > 0 && (doneCount > 0 || hubCount > 0)) {
      throw new ControlInputError(
        "duplicate_tool_call",
        "request_human 不得与 mark_job_done 或 submit_hub_decision 同时提交。",
        type,
      );
    }
    const hubIndex = rows.findIndex((row) => row.type === "hub_decision");
    const doneIndex = rows.findIndex((row) => row.type === "done");
    if (hubIndex >= 0 && doneIndex >= 0 && hubIndex > doneIndex) {
      throw new ControlInputError("duplicate_tool_call", "Hub 决策必须先于 mark_job_done 提交。", type);
    }
  }

  async function validateHumanSubject(
    tx: EventIngestionTransaction,
    job: Record<string, unknown>,
    p: HumanPayload,
  ): Promise<void> {
    if (p.subject.type !== "finding") return;
    const canvasId = (job.canvas_id as string | null) ?? null;
    if (!canvasId) throw new ControlInputError("invalid_human", "Finding 人工请求必须绑定当前 Job 的画布。", "subject.finding_id");
    const [finding] = await tx`
      SELECT f.id, f.severity
      FROM findings f
      JOIN jobs origin ON origin.id = f.job_id AND origin.project_id = f.project_id
      JOIN canvas_nodes source ON source.id = f.node_id
        AND source.canvas_id = ${canvasId} AND source.node_type = 'finding'
      WHERE f.id = ${p.subject.finding_id}
        AND f.project_id = ${job.project_id as string}
        AND origin.canvas_id = ${canvasId}`;
    if (!finding) throw new ControlInputError("invalid_human", "Finding 人工请求只能绑定当前项目、当前画布的 canonical Finding。", "subject.finding_id");
    const rules = await ports.rulesForProject(tx, job.project_id as string);
    if (!ports.findingVerification.isSeverityInVerifyScope(rules.minVerifySeverity, finding.severity)) {
      throw new ControlInputError("invalid_human", "该 Finding 低于当前 Verify 最低关注级别，不得以 Finding 阻塞任务。", "subject.finding_id");
    }
  }

  type HubDecisionTrigger = {
    kind?: string;
    finding_id?: string;
    missing_evidence?: string[];
  };

  async function validateHubDecision(
    tx: EventIngestionTransaction,
    jobId: string,
    job: Record<string, unknown>,
    payload: unknown,
    services: EventSideEffectServices,
    phase: "preflight" | "apply",
    parsedDecision?: HubDecision,
    options: { skipPlanContext?: boolean } = {},
  ) {
    const decision = parsedDecision ?? parseHubDecisionPayload(payload);
    const canvasId = (job.canvas_id as string | null) ?? null;
    if (!canvasId) {
      if (phase === "apply") return null;
      throw new ControlInputError("invalid_payload", "Hub 决策必须绑定当前 Job 的画布。", "canvas_id");
    }
    const triggerKind = (job.payload_json as { trigger?: { kind?: string } } | undefined)?.trigger?.kind;
    if (triggerKind === "completion_recovery" && !decision.recovery) {
      throw new ControlInputError("recovery_not_authorized", "A directed recovery Hub cannot issue ordinary complete or intents", "recovery");
    }
    if (decision.recovery) await validateCompletionRecoveryDecision(tx, job, decision.recovery, {
      final: phase === "apply", eventId: services.eventId, expectedRevision: decision.expected_revision,
    });
    if (decision.expected_revision) {
      const currentRevision = await (services.hubDecisionRevisionLookup ?? computeHubDecisionRevision)(
        tx as never,
        canvasId,
        jobId,
      );
      if (currentRevision !== decision.expected_revision) {
        throw new ControlInputError(
          "hub_decision_revision_conflict",
          "画布决策态已变更，expected_revision 与当前语义版本不一致；请先调用 graph_query 读取最新状态与 hub_decision_revision 后重新评估并重提。",
          "expected_revision",
          {
            expected_revision: decision.expected_revision,
            current_revision: currentRevision,
            expected: {
              kind: "hub_decision_revision",
              current_revision: currentRevision,
            },
          },
        );
      }
    }
    const referenceNodes = await assertHubDecisionCanvasReferences(tx, canvasId, decision, services.hubReferenceLookup);
    const rules = await ports.rulesForProject(tx, job.project_id as string);
    const roles = decision.complete || decision.recovery ? [] : await ports.rolesForProject(tx, job.project_id as string);
    const submittedIntents = decision.intents ?? [];
    if (!options.skipPlanContext && !decision.recovery) {
      await validatePlanDecision(tx,jobId,job,decision.plan_basis,'hub_decision',{
        eventId:services.eventId,final:phase==='apply',maxIntents:rules.maxIntentsPerDecision,
        references:decision.complete?.from ?? submittedIntents[0]?.from ?? [],
      });
    }
    const decisionTrigger = ((job.payload_json as Record<string, unknown> | undefined)?.trigger ?? {}) as HubDecisionTrigger;
    const findingByNodeId = new Map<string, HubFindingBinding>();
    const ambiguousFindingNodeIds = new Set<string>();

    if (decision.complete) {
      const gate = await ports.findingVerification.evaluateAnalysisCompleteGate(tx, canvasId, { excludeJobId: jobId });
      if (!gate.ok) {
        let effectReconciliation: AnalysisGateEffectReconciliation | undefined;
        if (gate.blockers.includes("unsettled_effect") || gate.blockers.includes("plan_unknown_effect")) {
          try {
            const summary = await readCanvasEffectCloseSummary(tx as unknown as typeof sql, canvasId, { excludeJobId: jobId, limit: 5 });
            if (summary.blocking_effects.length > 0) {
              const activeStatuses = new Set(["pending", "claimed", "provisioning", "running"]);
              const hasInactiveBlocker = summary.blocking_effects.some((item) => !activeStatuses.has(item.job_status));
              effectReconciliation = {
                blocking_count: summary.blocking_effects.length,
                truncated: summary.blocking_effects_truncated,
                requires_admin_settlement: hasInactiveBlocker,
                owner_role: "admin",
                verdict: hasInactiveBlocker ? "requires_admin_settlement" : "active_attempt_owned",
              };
            }
          } catch { /* Preserve bounded gate rejection if optional summary read is unavailable in unit mocks. */ }
        }
        throw new ControlInputError(
          "invalid_payload",
          effectReconciliation?.requires_admin_settlement
            ? "Hub complete 被不可自动对账的未决外部效果阻塞；请请求管理员核实宿主证据并单条见证结清，切勿继续空转重提 complete。"
            : "Hub complete 尚未满足当前画布收敛门；请按 expected 补充工作、验证证据或请求人工处理。",
          "complete",
          { expected: analysisCompleteGateExpected({ ...gate, ...(effectReconciliation ? { effect_reconciliation: effectReconciliation } : {}) }) },
        );
      }
      return {
        decision,
        canvasId,
        referenceNodes,
        rules,
        roles,
        submittedIntents,
        decisionTrigger,
        findingByNodeId,
        ambiguousFindingNodeIds,
        composeCanvas: false,
        canvasSharedAssetInputs: [] as ReturnType<typeof extractCanvasExplicitSharedAssetInputs>,
        allowedImageKeys: [] as string[],
      };
    }

    const enabledNames = new Set(roles.map((role) => role.name));
    for (const [index, intent] of submittedIntents.entries()) {
      if (!enabledNames.has(intent.role)) {
        throw invalidRole(intent.role, phase === "preflight" ? `intents.${index}.role` : "intents.role");
      }
      if (intent.role_definition && intent.role_prompt) {
        throw new ControlInputError(
          "invalid_payload",
          "role_definition 与 role_prompt 不能同时提交。",
          phase === "preflight" ? `intents.${index}.role_definition` : "intents.role_definition",
        );
      }
      // #1498：Worker 提示词要求「不要提交完成信号」与平台控制协议互斥。
      // 在创建 Worker 之前就拒绝，避免执行完才记成 Agent 未提交。
      const completionProhibition = findCompletionProhibition(
        intent.prompt,
        intent.role_prompt,
        intent.role_definition?.instructions_markdown,
      );
      if (completionProhibition) {
        const field = completionProhibition.field;
        throw new ControlInputError(
          "invalid_payload",
          `intents.${index}.${field} 与平台控制协议冲突：命中「${completionProhibition.matched}」。Worker 执行结束后必须调用 mark_job_done；「由 Hub 收敛决策」不等于「不提交完成信号」。请改写该句后重新提交。`,
          phase === "preflight" ? `intents.${index}.${field}` : `intents.${field}`,
        );
      }
    }
    // Hub 可提案本轮可选运行镜像（image_key），但只允许平台可见且项目未排除、
    // 存在可信版本、且至少一种治理 CLI 能跑的市场产品。省略时按平台目录与
    // RoleConfig 缺省解析（#691）。preflight 与 apply 都做目录成员校验；提案了 key 时 preflight
    // 再冻一次快照，把 CLI 不兼容收成 invalid_runtime_image，避免 apply 变成 500。
    const catalog = await listHubRuntimeImageCatalog(tx as never, job.project_id as string);
    const allowedImageKeys = catalog.map((entry) => entry.image_key);
    const allowedImageKeySet = new Set(allowedImageKeys);
    const catalogByKey = new Map(catalog.map((entry) => [entry.image_key, entry]));
    const agentCliCatalog = await listHubAgentCliCatalog(tx as never, job.project_id as string);
    const allowedAgentClis = agentCliCatalog.map((entry) => entry.agent_cli);
    const allowedAgentCliSet = new Set<string>(allowedAgentClis);
    const providerCatalog = await listHubProviderCatalog(tx, job.project_id as string);
    const allowedProviders = [...new Set(providerCatalog.map((entry) => entry.provider))];
    const allowedProviderSet = new Set(allowedProviders);
    const providersByName = new Map<string, typeof providerCatalog>();
    for (const entry of providerCatalog) {
      const list = providersByName.get(entry.provider) ?? [];
      list.push(entry);
      providersByName.set(entry.provider, list);
    }
    for (const [index, intent] of submittedIntents.entries()) {
      const key = intent.runtime_image_key;
      const path = phase === "preflight" ? `intents.${index}.runtime_image_key` : "intents.runtime_image_key";
      if (key && !allowedImageKeySet.has(key)) {
        throw invalidRuntimeImage(path, allowedImageKeys);
      }
      const selected = catalogByKey.get(key ?? defaultRuntimeImageKey(intent.role));
      if (selected) assertHubRuntimeImageReady(selected, path);
      const intentCli = intent.agent_cli;
      const cliPath = phase === "preflight" ? `intents.${index}.agent_cli` : "intents.agent_cli";
      if (intentCli && !allowedAgentCliSet.has(intentCli)) {
        throw invalidAgentCli(cliPath, allowedAgentClis);
      }
      const intentProvider = typeof intent.provider === "string" ? intent.provider.trim() : "";
      const providerPath = phase === "preflight" ? `intents.${index}.provider` : "intents.provider";
      if (intentProvider && !allowedProviderSet.has(intentProvider)) {
        throw invalidCredential(providerPath, allowedProviders);
      }
      if (intentCli && intentProvider) {
        const matches = providersByName.get(intentProvider) ?? [];
        if (!matches.some((entry) => entry.compatible_agent_clis.includes(intentCli as typeof entry.compatible_agent_clis[number]))) {
          throw invalidCredential(providerPath, allowedProviders);
        }
      }
      if (intent.model_ref || intent.model_requirements) {
        const providerEntries = intentProvider
          ? (providersByName.get(intentProvider) ?? [])
          : providerCatalog.filter((entry) => entry.is_default);
        const requirements = intent.model_requirements && typeof intent.model_requirements === "object"
          ? intent.model_requirements as Record<string, unknown>
          : {};
        const normalizedRequirements = {
          agent_cli: isCurrentAgentCli(intentCli) ? intentCli : undefined,
          min_context_window: typeof requirements.min_context_window === "number"
            ? requirements.min_context_window
            : typeof requirements.context_window_tokens === "number" ? requirements.context_window_tokens : undefined,
          require_tools: requirements.require_tools === true || requirements.supports_tools === true ? true : undefined,
          require_streaming: requirements.require_streaming === true || requirements.supports_streaming === true ? true : undefined,
          require_structured_output: requirements.require_structured_output === true || requirements.supports_structured_output === true ? true : undefined,
          reasoning_effort: typeof requirements.reasoning_effort === "string" ? requirements.reasoning_effort : undefined,
          max_input_cost_per_1m_usd: typeof requirements.max_input_cost_per_1m_usd === "number"
            ? requirements.max_input_cost_per_1m_usd
            : typeof requirements.max_input_cost_per_million === "number" ? requirements.max_input_cost_per_million : undefined,
          max_output_cost_per_1m_usd: typeof requirements.max_output_cost_per_1m_usd === "number"
            ? requirements.max_output_cost_per_1m_usd
            : typeof requirements.max_output_cost_per_million === "number" ? requirements.max_output_cost_per_million : undefined,
          allow_unverified: requirements.allow_unverified === true,
        };
        const eligible = new Set<string>();
        let accepted = false;
        for (const provider of providerEntries) {
          if (intentCli && !provider.compatible_agent_clis.some(cli => cli === intentCli)) continue;
          const requested = intent.model_ref && provider.resolveModelRef(intent.model_ref, intentCli ?? undefined);
          const matches = selectModelsForRequirements(provider.models, normalizedRequirements);
          for (const model of matches) eligible.add(model.model_id);
          if (requested && modelCoolingDown(provider.credential_id, requested)) continue;
          if (provider.passthrough_allowed || matches.some(model => !requested || model.model_id === requested)) accepted = true;
        }
        if (!accepted) {
          throw invalidModel(`intents.${index}.model_ref`, [...eligible]);
        }
      }
      const intentCliCaps = Array.isArray(intent.cli_capability_ids)
        ? intent.cli_capability_ids.map((id: unknown) => String(id).trim()).filter(Boolean)
        : [];
      const intentPiExt = Array.isArray(intent.pi_extension_ids)
        ? intent.pi_extension_ids.map((id: unknown) => String(id).trim()).filter(Boolean)
        : [];
      if (phase === "preflight" && (key || intentCli || intentProvider || intent.model_ref || intent.model_requirements || intent.role_prompt || intent.role_definition || intentCliCaps.length > 0 || intentPiExt.length > 0)) {
        try {
          await ports.resolveAgentSnapshotForJob(
            tx,
            job.project_id as string,
            intent.role,
            [],
            {
              runtimeImageKey: key,
              agentCli: intentCli ?? null,
              provider: intentProvider || null,
              modelRef: intent.model_ref ?? null,
              modelRequirements: intent.model_requirements ?? null,
              taskPromptOverride: intent.role_prompt ?? null,
              roleDefinition: intent.role_definition ?? null,
              baseRoleName: intent.role_definition ? intent.role : null,
              cliCapabilityIds: intentCliCaps.length > 0 ? intentCliCaps : null,
              piExtensionIds: intentPiExt.length > 0 ? intentPiExt : null,
              isGoalReview: Boolean(intent.goal_review), canvasId, persistFrozenCatalog: false,
            },
          );
        } catch (error) {
          if (isHubRuntimeImageResolutionError(error)) throw invalidRuntimeImage(`intents.${index}.runtime_image_key`, allowedImageKeys);
          throw classifyHubSnapshotControlError(error, {
            intentPathPrefix: `intents.${index}`, allowedImageKeys, allowedAgentClis, allowedProviders, roleName: intent.role,
          }) ?? error;
        }
      }
    }
    if (["verify_rework", "verify_failed"].includes(decisionTrigger.kind ?? "")) {
      for (const [index, intent] of submittedIntents.entries()) {
        if (intent.role !== "review" && intent.role !== "test") {
          throw invalidRole(
            intent.role,
            phase === "preflight" ? `intents.${index}.role` : "intents.role",
            ["review", "test"],
          );
        }
      }
    }

    const findingNodeIds = [
      ...new Set(
        [...referenceNodes.values()]
          .filter((node) => node.node_type === "finding")
          .map((node) => node.id),
      ),
    ];
    const findingRows = findingNodeIds.length
      ? (await tx<HubFindingBinding[]>`
          SELECT f.id, f.node_id, f.severity, false AS imported, f.location
          FROM findings f
          JOIN jobs origin ON origin.id = f.job_id AND origin.project_id = f.project_id
          JOIN canvas_nodes source ON source.id = f.node_id
            AND source.canvas_id = ${canvasId}
            AND source.node_type = 'finding'
          WHERE f.project_id = ${job.project_id as string}
            AND origin.canvas_id = ${canvasId}
            AND f.node_id = ANY(${findingNodeIds}::uuid[])
          UNION ALL
          SELECT f.id, source.id AS node_id,
                 COALESCE(source.body_json->>'severity', f.severity) AS severity,
                 true AS imported,
                 COALESCE(source.body_json->>'location', f.location) AS location
          FROM canvas_nodes source
          JOIN findings f ON f.id = (source.body_json->>'finding_id')::uuid
          WHERE source.canvas_id = ${canvasId}
            AND source.node_type = 'finding'
            AND source.id = ANY(${findingNodeIds}::uuid[])
            AND source.body_json->>'origin' = 'seed'
            AND source.body_json->>'readonly' = 'true'
            AND f.project_id = ${job.project_id as string}`) as HubFindingBinding[]
      : [];
    for (const finding of findingRows) {
      if (findingByNodeId.has(finding.node_id)) {
        ambiguousFindingNodeIds.add(finding.node_id);
        continue;
      }
      findingByNodeId.set(finding.node_id, finding);
    }
    const [canvas] = await tx<{ target_json: unknown }[]>`
      SELECT target_json FROM canvases WHERE id = ${canvasId}`;
    const composeCanvas = ((canvas?.target_json ?? {}) as Record<string, unknown>).kind === "compose";
    const canvasSharedAssetInputs = extractCanvasExplicitSharedAssetInputs(canvas?.target_json);
    const importedSeedNodeIds = new Set(
      [...findingByNodeId.values()].filter((finding) => finding.imported).map((finding) => finding.node_id),
    );
    const permitsNetwork = (canvas?.target_json as { network_policy?: { allow_egress?: boolean } } | null)?.network_policy?.allow_egress === true;
    for (const [index, intent] of submittedIntents.entries()) {
      if (!permitsNetwork && intent.pi_extension_ids?.some((id: string) => findMaterializationComponentByPiExtensionId(id)?.allow_network)) {
        throw new ControlInputError("tool_not_allowed", "该扩展需要任务出网授权，请移除后重新提交。", `intents.${index}.pi_extension_ids`);
      }
      if (composeCanvas) {
        assertComposeScopedHubIntent(
          intent.role,
          intent.from,
          importedSeedNodeIds,
          `intents.${index}.from`,
        );
      }
      const resolution = resolveHubFindingIntent(
        intent.role,
        intent.from,
        referenceNodes,
        findingByNodeId,
        ambiguousFindingNodeIds,
      );
      if (resolution.error) throw invalidVerification(resolution.error, `intents.${index}.from`);
      const finding = resolution.finding;
      if (
        ["verify_rework", "verify_failed"].includes(decisionTrigger.kind ?? "")
        && (!finding || !allowedVerifyTriggerFindingIds(decisionTrigger).has(finding.id))
      ) {
        throw invalidVerification(
          "Verify trigger 必须与 review/test intent 的 canonical Finding 一致，无法绑定验证目标。",
          `intents.${index}.from`,
        );
      }
      if (
        finding
        && !finding.imported
        && !ports.findingVerification.isSeverityInVerifyScope(rules.minVerifySeverity, finding.severity)
      ) {
        throw invalidVerification(
          phase === "preflight"
            ? "该 Finding 低于当前 Verify 最低关注级别，已豁免自动验证。"
            : "该 Finding 低于当前 Verify 最低关注级别，已豁免自动验证；请 complete 或仅处理范围内 Finding。",
          `intents.${index}.from`,
        );
      }
    }
    return {
      decision,
      canvasId,
      referenceNodes,
      rules,
      roles,
      submittedIntents,
      decisionTrigger,
      findingByNodeId,
      ambiguousFindingNodeIds,
      composeCanvas,
      canvasSharedAssetInputs,
      allowedImageKeys,
      allowedAgentClis,
      allowedProviders,
    };
  }

  type HubDecisionValidation = NonNullable<Awaited<ReturnType<typeof validateHubDecision>>>;

  type PreparedHubIntent = {
    it: HubIntent;
    intentPathPrefix: string;
    role: string;
    title: string;
    snapshot: AgentRuntimeSnapshot;
    workerPrompt: string;
    relatedImportedIds: string[];
    applyHubFollowup: boolean;
    verificationFollowup: ReturnType<EventFindingVerification["buildVerificationFollowupPayload"]>;
    followupFindingId: string | null; schedulingPurpose: SchedulingPurpose;
    deferredCatalog: { revision: string; assets: readonly SharedAssetSelection[] } | null;
  };

  async function prepareHubIntent(
    tx: EventIngestionTransaction,
    job: Record<string, unknown>,
    validation: HubDecisionValidation,
    intent: HubIntent,
    services: EventSideEffectServices,
    duplicateMode: "skip" | "reject" | "allow",
    options: { intentPathPrefix?: string; persistFrozenCatalog?: boolean; preflightModel?: string | null } = {},
  ): Promise<PreparedHubIntent | null> {
    const intentPathPrefix = options.intentPathPrefix ?? "intents";
    const {
      canvasId,
      referenceNodes,
      decisionTrigger,
      findingByNodeId,
      ambiguousFindingNodeIds,
      composeCanvas,
      canvasSharedAssetInputs,
      allowedImageKeys,
      allowedAgentClis,
      allowedProviders,
    } = validation;
    const title = intent.description.trim().slice(0, 120);
    if (duplicateMode !== "allow") {
      const duplicate = await tx`
        SELECT 1 FROM canvas_nodes
        WHERE canvas_id = ${canvasId} AND node_type = 'intent' AND title = ${title}
          AND status NOT IN ('succeeded', 'failed', 'cancelled')
        LIMIT 1`;
      if (duplicate.length > 0) {
        if (duplicateMode === "skip") return null;
        throw new ControlInputError(
          "plan_stale_revision",
          "Plan task 已有同标题的活动 Intent；拒绝重复派发并保留当前历史。",
          "plan.tasks",
        );
      }
    }

    const baseRole = intent.role;
    const sourceFinding = resolveHubFindingIntent(
      baseRole,
      intent.from,
      referenceNodes,
      findingByNodeId,
      ambiguousFindingNodeIds,
    ).finding;
    const boundImported = [...new Map(
      intent.from.flatMap((id) => {
        const finding = findingByNodeId.get(id);
        return finding?.imported ? [[finding.node_id, finding] as const] : [];
      }),
    ).values()];
    const relatedImportedIds = boundImported.map((finding) => finding.id);
    const boundLocations = boundImported
      .map((finding) => finding.location)
      .filter((value): value is string => Boolean(value));
    const importedSeedFindingId = sourceFinding?.imported ? sourceFinding.id : relatedImportedIds[0] ?? null;
    const workerPrompt = composeCanvas && boundLocations.length > 0
      ? composeBoundWorkerPrompt(intent.prompt, boundLocations)
      : intent.prompt.trim();
    const trigger = sourceFinding && !sourceFinding.imported
      ? {
          ...decisionTrigger,
          kind: ["verify_rework", "verify_failed"].includes(decisionTrigger.kind ?? "")
            ? decisionTrigger.kind
            : "hub_finding",
          finding_id: sourceFinding.id,
        }
      : decisionTrigger;
    const hubFollowup = ["confirmed_finding", "risk_acceptance_followup", "human_comment"].includes(
      trigger.kind ?? "",
    );
    const verificationFollowup = importedSeedFindingId && sourceFinding?.imported
      ? null
      : ports.findingVerification.buildVerificationFollowupPayload(trigger, intent.from, baseRole);
    const followupFindingId =
      typeof verificationFollowup?.finding_id === "string" ? verificationFollowup.finding_id : null;
    const snapshotFindingIds = [...new Set([
      ...(followupFindingId ? [followupFindingId] : relatedImportedIds),
      ...(intent.goal_review?.finding_id ? [intent.goal_review.finding_id.toLowerCase()] : []),
    ])];
    if (intent.goal_review && snapshotFindingIds.length > 8) {
      throw invalidControlPayload("评审候选不能扩大既有 Finding 关联数量上限。", "intents.goal_review");
    }

    const intentGoalReviewMakerIds: string[] = [];
    if (intent.goal_review) {
      const [artifactRow] = await tx`SELECT job_id::text AS job_id FROM artifacts
        WHERE id = ${intent.goal_review.candidate_artifact_id} AND project_id = ${job.project_id as string}`;
      if (artifactRow?.job_id) intentGoalReviewMakerIds.push(String(artifactRow.job_id));
    }
    const isVerifyReview = baseRole === "review" && Boolean(verificationFollowup || followupFindingId);
    const workerSharedAssetInputs = !isVerifyReview && !intent.goal_review && canvasSharedAssetInputs.length > 0
      ? canvasSharedAssetInputs : undefined;
    let deferredCatalog: { revision: string; assets: readonly SharedAssetSelection[] } | null = null;
    let snapshot: AgentRuntimeSnapshot;
    try {
      snapshot = await freezeAgentSnapshotNetworkPolicy(
        tx,
        canvasId,
        await ports.resolveAgentSnapshotForJob(
          tx,
          job.project_id as string,
          baseRole,
          snapshotFindingIds,
          {
            runtimeImageKey: intent.runtime_image_key ?? null,
            agentCli: intent.agent_cli ?? null,
            provider: intent.provider ?? null,
            modelRef: intent.model_ref ?? null, preflightModel: options.preflightModel,
            modelRequirements: intent.model_requirements ?? null,
            taskPromptOverride: intent.role_prompt ?? null,
            roleDefinition: intent.role_definition ?? null,
            baseRoleName: intent.role_definition ? baseRole : null,
            cliCapabilityIds: Array.isArray(intent.cli_capability_ids) ? intent.cli_capability_ids : null,
            piExtensionIds: Array.isArray(intent.pi_extension_ids) ? intent.pi_extension_ids : null,
            isVerificationReview: isVerifyReview, isGoalReview: Boolean(intent.goal_review), canvasId,
            persistFrozenCatalog: options.persistFrozenCatalog,
            ...(options.persistFrozenCatalog === false ? { onFrozenCatalogResolved: (c) => { deferredCatalog = c; } } : {}),
            ...(intentGoalReviewMakerIds.length > 0 ? { isolatedMakerJobIds: intentGoalReviewMakerIds } : {}),
            ...(workerSharedAssetInputs ? { sharedAssetInputs: workerSharedAssetInputs, preserveFrozenInputs: true } : {}),
          },
        ),
      );
      snapshot = await freezeSnapshotDeviceRequirement(tx, String(job.project_id), canvasId, snapshot);
    } catch (error) {
      if (error instanceof SharedAssetInputValidationError) {
        throw new ControlInputError("invalid_payload", error.message, intentPathPrefix);
      }
      if (error instanceof DeviceNotAuthorizedError) {
        throw new ControlInputError("tool_not_allowed", "画布设备要求尚未获得平台授权，请由管理员核对设备接入配置。", intentPathPrefix);
      }
      throw classifyHubSnapshotControlError(error, {
        intentPathPrefix, allowedImageKeys, allowedAgentClis, allowedProviders, roleName: baseRole,
      }) ?? error;
    }
    // Read-only preparation shared by Control preflight and final ingestion.
    // Final apply resolves again under its transaction before publishing pending.
    try {
      snapshot = (await freezeJobRuntimeConfiguration(tx, {
        projectId: String(job.project_id), type: baseRole, timeoutSec: validation.rules.auditTimeoutSec,
      }, snapshot)).snapshotWithKnobs;
    } catch (error) {
      // Only known host-owned quota failures are classified. Unexpected resolver,
      // DB or schema failures retain their original unknown/error semantics.
      const reason = error instanceof Error ? error.message.split(":", 1)[0] : "";
      if (!["PI_OM_FINITE_ALLOCATION_REQUIRED", "PI_OM_ALLOCATION_EXCEEDS_TOTAL",
        "PI_OM_BACKGROUND_REQUEST_LIMIT_EXCEEDS_ALLOCATION", "PI_OM_PLATFORM_ENV_INVALID",
        "PI_OM_TOTAL_REQUESTS_INVALID", "PI_OM_QUOTA_NOT_PLATFORM_OWNED"].includes(reason)) throw error;
      throw new ControlInputError("pi_om_configuration_invalid",
        "平台 OM 配额配置无法安全冻结；请由平台管理员修复配置，Agent 不得扩大额度。",
        `${intentPathPrefix}.pi_extension_ids`, { expected: { kind: "platform_owned_om_quota", owner: "platform_administrator", reason } });
    }
    if (intent.goal_review) {
      snapshot = await freezeGoalReviewAssignment(tx, String(job.project_id), canvasId, snapshot, intent.goal_review);
    }
    const requestedSnapshotIds = [
      ...(intent.workspace_snapshot_id ? [intent.workspace_snapshot_id] : []),
      ...(intent.workspace_snapshot_ids ?? []),
    ];
    if (requestedSnapshotIds.length > 0) {
      try {
        const frozenWsList = await resolveAndFreezeWorkspaceSnapshotsForJob(tx as unknown as typeof sql, {
          projectId: String(job.project_id),
          canvasId,
          snapshotIds: requestedSnapshotIds,
          expectedSha256ById: intent.workspace_snapshot_id && intent.expected_workspace_snapshot_sha256
            ? { [intent.workspace_snapshot_id]: intent.expected_workspace_snapshot_sha256 }
            : undefined,
          roleKind: snapshot.role_kind ?? "role",
          roleName: baseRole,
        });
        snapshot = { ...snapshot, workspace_snapshots: frozenWsList };
      } catch (error) {
        if (error instanceof WorkspaceSnapshotError) throw workspaceSnapshotControlError(error);
        throw error;
      }
    }
    return {
      it: intent, intentPathPrefix,
      role: baseRole,
      title,
      snapshot,
      workerPrompt,
      relatedImportedIds,
      applyHubFollowup: hubFollowup && !verificationFollowup,
      verificationFollowup,
      followupFindingId,
      schedulingPurpose: verificationFollowup ? "convergence_evidence" : "discovery", deferredCatalog,
    };
  }

  async function materializePreparedHubIntent(
    tx: EventIngestionTransaction,
    job: Record<string, unknown>,
    validation: HubDecisionValidation,
    prepared: PreparedHubIntent,
    services: EventSideEffectServices,
    extras: {
      planContext?: Record<string, unknown>;
      planTask?: {
        taskId: string;
        taskContext: Record<string, unknown>;
        inputs: readonly string[];
        expectedOutputs: readonly string[];
        verification?: unknown;
        dependencyNodeIds: readonly string[];
      };
      legacyPlanContext?: Record<string, unknown>;
    } = {},
  ): Promise<{ created: { id: string }; intentNodeId: string }> {
    const { canvasId, referenceNodes, rules } = validation;
    const {
      it, role, title, snapshot, workerPrompt, relatedImportedIds,
      applyHubFollowup, verificationFollowup, followupFindingId, schedulingPurpose, deferredCatalog,
    } = prepared;
    const planContext = extras.planContext ?? extras.legacyPlanContext;
    const planPrompt = extras.planTask
      ? buildPlanTaskWorkerPrompt(workerPrompt, extras.planTask)
      : workerPrompt;
    const intentPayload: Record<string, unknown> = {
      description: it.description,
      prompt: planPrompt,
      from: it.from,
      ...(it.role_definition ? { role_definition: it.role_definition } : {}),
      ...(it.role_prompt ? { role_prompt: it.role_prompt } : {}),
      ...(it.model_ref ? { model_ref: it.model_ref } : {}),
      ...(it.model_requirements ? { model_requirements: it.model_requirements } : {}),
      ...(extras.planTask
        ? {
            inputs: extras.planTask.inputs,
            expected_outputs: extras.planTask.expectedOutputs,
            ...(extras.planTask.verification !== undefined ? { verification: extras.planTask.verification } : {}),
          }
        : {}),
    };
    const payload: Record<string, unknown> = {
      ...(planContext ? { plan_context: planContext } : {}),
      scheduling_purpose: schedulingPurpose,
      intent: intentPayload,
      ...(applyHubFollowup ? { hub_followup: true } : {}),
      ...((relatedImportedIds.length > 0 || it.goal_review?.finding_id)
        ? { related_finding_ids: [...new Set([...relatedImportedIds, ...(it.goal_review?.finding_id ? [it.goal_review.finding_id.toLowerCase()] : [])])] }
        : {}),
      ...(verificationFollowup
        ? { verification_followup: { ...verificationFollowup, scheduler_owned: true } }
        : {}),
    };
    if (extras.planTask) {
      payload.plan_context = extras.planTask.taskContext;
    }
    if (deferredCatalog) await upsertSharedAssetFrozenCatalog(tx as unknown as typeof sql,
      job.project_id as string, deferredCatalog.revision, deferredCatalog.assets);
    const cooledModel = coolingSnapshotModel(snapshot);
    if (cooledModel) {
      const error = new ModelCoolingDownError(cooledModel);
      throw classifyHubSnapshotControlError(error, { intentPathPrefix: prepared.intentPathPrefix }) ?? error;
    }
    const [roleJob] = await tx`
      INSERT INTO jobs ${tx({
        project_id: job.project_id as string,
        canvas_id: canvasId,
        parent_job_id: job.id as string,
        finding_id: followupFindingId,
        agent_snapshot_json: snapshot as never,
        type: role,
        priority: ports.fixedPriorityForJob({ type: role, purpose: schedulingPurpose }),
        payload_json: payload as never,
        timeout_sec: rules.auditTimeoutSec,
        followup_depth: 0,
      })}
      RETURNING id`;
    if (!roleJob) throw new Error("Hub Intent materialization did not create a Job");
    if (ports.recordSnapshotSharedAssets) {
      await ports.recordSnapshotSharedAssets(tx, roleJob.id as string, snapshot);
    } else {
      await ports.recordJobSharedAssets(tx, roleJob.id as string, snapshot.shared_assets ?? [], {
        isolationMode: snapshot.shared_assets_policy?.isolation_mode ?? snapshot.shared_assets_isolation_mode ?? null,
      });
    }
    if (snapshot.workspace_snapshots?.length) {
      await recordJobWorkspaceSnapshots(tx as unknown as typeof sql, roleJob.id as string, snapshot.workspace_snapshots);
    }

    const [{ next_y }] = await tx<[{ next_y: number }]>`
      SELECT COALESCE(MAX(y), 60) + 140 AS next_y
      FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'intent'`;
    const [intentNode] = await tx`
      INSERT INTO canvas_nodes ${tx({
        canvas_id: canvasId,
        job_id: roleJob.id as string,
        node_type: "intent",
        title,
        body_json: {
          role,
          description: it.description,
          ...(snapshot.ui_color ? { ui_color: snapshot.ui_color } : {}),
          ...(extras.planTask ? { plan_task_id: extras.planTask.taskId, plan_context: extras.planTask.taskContext } : {}),
        } as never,
        x: 1220,
        y: next_y,
        status: "pending",
      })}
      RETURNING id`;
    if (!intentNode) throw new Error("Hub Intent materialization did not create an Intent node");
    await tx`
      UPDATE jobs SET payload_json = payload_json || ${tx.json({ intent_node_id: intentNode.id } as never)}
      WHERE id = ${roleJob.id}`;

    const edges: EventCanvasEdgeInput[] = [];
    for (const from of it.from) {
      const source = referenceNodes.get(from);
      if (source) edges.push({ canvasId, fromId: source.id, toId: intentNode.id as string, edgeType: "from" });
    }
    for (const nodeId of extras.planTask?.dependencyNodeIds ?? []) {
      edges.push({ canvasId, fromId: nodeId, toId: intentNode.id as string, edgeType: "depends_on" });
    }
    if (edges.length === 0) {
      const [fallbackSource] = await tx<{ id: string }[]>`
        SELECT id FROM canvas_nodes
        WHERE canvas_id = ${canvasId}
          AND ((job_id = ${job.id as string} AND node_type IN ('job', 'intent')) OR node_type = 'root')
        ORDER BY CASE WHEN job_id = ${job.id as string} THEN 0 ELSE 1 END, created_at DESC
        LIMIT 1`;
      if (fallbackSource) {
        edges.push({ canvasId, fromId: fallbackSource.id, toId: intentNode.id as string, edgeType: "from" });
      }
    }
    if (edges.length > 0) {
      await (services.hubEdgeBatchInsert ?? ports.insertEdgesIfAbsentBatch)(tx, edges);
    }
    return { created: { id: String(roleJob.id) }, intentNodeId: String(intentNode.id) };
  }

  async function preparePlanTask(
    tx: EventIngestionTransaction,
    input: PlanTaskMaterializationInput,
    options: { lockOwner?: boolean; intentPathPrefix?: string; persistFrozenCatalog?: boolean; preflightModel?: string | null } = {},
  ) {
    const intentPathPrefix = options.intentPathPrefix ?? "plan.tasks";
    if (PLAN_FORBIDDEN_WORKER_ROLES.has(input.task.role.trim().toLowerCase())) {
      throw new ControlInputError("tool_not_allowed", "Plan task 只能使用普通 Worker role，不能派发 Hub、Verify、Report 或 system Job。", `${intentPathPrefix}.role`);
    }
    const [owner] = options.lockOwner === false
      ? await tx`SELECT * FROM jobs WHERE id = ${input.parentJobId} AND project_id = ${input.projectId} AND canvas_id = ${input.canvasId}
          AND type = 'hub_reason' AND agent_snapshot_json->>'role_kind' = 'hub'`
      : await tx`SELECT * FROM jobs WHERE id = ${input.parentJobId} AND project_id = ${input.projectId} AND canvas_id = ${input.canvasId}
          AND type = 'hub_reason' AND agent_snapshot_json->>'role_kind' = 'hub' FOR SHARE`;
    if (!owner) {
      throw new ControlInputError("tool_not_allowed", "Plan v2 task 必须通过当前 Canvas 的 Hub owner 进入既有 Intent 路径。", "revision.plan_job_id");
    }
    const intent: HubIntent = { from: [...input.task.from], role: input.task.role, description: input.task.description,
      prompt: input.task.prompt, ...(input.task.runtime_image_key ? { runtime_image_key: input.task.runtime_image_key } : {}) };
    const decision: HubDecision = { intents: [intent] };
    const validation = await validateHubDecision(tx, input.parentJobId, owner as Record<string, unknown>, decision,
      { eventId: input.dispatchEventId ?? undefined }, "apply", decision, { skipPlanContext: true });
    if (!validation) throw new ControlInputError("invalid_payload", "Plan v2 Intent 缺少 Canvas 准入上下文。", intentPathPrefix);
    const prepared = await prepareHubIntent(tx, owner as Record<string, unknown>, validation, intent,
      { eventId: input.dispatchEventId ?? undefined }, "allow", { ...options, intentPathPrefix });
    if (!prepared) throw new ControlInputError("plan_stale_revision", "Plan v2 Intent 未能进入统一准入路径。", intentPathPrefix);
    if (prepared.snapshot.role_kind !== "role") {
      throw new ControlInputError("tool_not_allowed", "Plan task 的冻结运行时必须是普通 Worker role。", `${intentPathPrefix}.role`);
    }
    return { owner, validation, prepared };
  }

  type PreparedPlanTask = Awaited<ReturnType<typeof preparePlanTask>>;

  async function materializePlanTask(
    tx: EventIngestionTransaction,
    input: PlanTaskMaterializationInput,
  ): Promise<{ created: { id: string }; intentNodeId: string }> {
    return materializePreparedPlanTask(tx, await preparePlanTask(tx, input), input);
  }

  async function materializePreparedPlanTask(
    tx: EventIngestionTransaction,
    entry: PreparedPlanTask,
    input: PlanTaskMaterializationInput,
  ): Promise<{ created: { id: string }; intentNodeId: string }> {
    return materializePreparedHubIntent(tx, entry.owner as Record<string, unknown>, entry.validation, entry.prepared,
      { eventId: input.dispatchEventId ?? undefined }, {
        planContext: input.taskContext,
        planTask: { taskId: input.task.id, taskContext: input.taskContext, inputs: input.task.inputs,
          expectedOutputs: input.task.expected_outputs, verification: input.task.verification,
          dependencyNodeIds: input.dependencyOutputs.flatMap((output) => output.node_ids) },
      });
  }

  async function preflightPlanSideEffects(
    tx: EventIngestionTransaction, jobId: string, payload: unknown, services: EventSideEffectServices = {},
  ): Promise<PreflightedPlan<PreparedPlanTask> | null> {
    const [job] = await tx`SELECT * FROM jobs WHERE id = ${jobId}`;
    if (!job) throw new ControlInputError("job_not_running", "Job 不存在或已不可接受控制输入。", "status");
    assertSemanticJobRunning(job as Record<string, unknown>, "plan", services);
    assertSemanticToolAuthority(job as Record<string, unknown>, "plan");
    await assertTerminalEventHistory(tx, jobId, "plan");
    const parsed = SubmitPlanPayload.safeParse(payload);
    if (!parsed.success) throw new ControlInputError("invalid_payload", "submit_plan 参数不符合 Plan 协议。", "plan");
    if (parsed.data.plan.v !== 2 || typeof job.canvas_id !== "string" || !parsed.data.revision?.plan_job_id || !services.eventId) return null;
    const canvasId = job.canvas_id, projectId = String(job.project_id), planJobId = parsed.data.revision.plan_job_id;
    const [canvas] = await tx<{ target_json: unknown; change_revision: unknown; status: unknown }[]>`
      SELECT target_json, change_revision, status FROM canvases WHERE id = ${canvasId}`;
    const objective = readPersistedPlanObjective(canvas?.target_json);
    if (!canvas || !objective || objective.status !== "active" || parsed.data.revision.objective_id !== objective.objective_id
      || parsed.data.revision.expected_objective_revision !== objective.revision) return null;
    if (!await isPlanV2PreflightEligible(tx, job as Record<string, unknown>, parsed.data as Extract<typeof parsed.data, { plan: { v: 2 } }>, canvasId, projectId, planJobId, objective)) return null;
    const tasks = parsed.data.plan.tasks;
    return runPlanPreflight(tx, {
      eventId: services.eventId, jobId, canvasId, projectId, planJobId,
      objectiveId: objective.objective_id, objectiveRevision: objective.revision, tasks, canvas,
      prepareTask: async (i) => {
        const entry = await preparePlanTask(tx, { canvasId, projectId, parentJobId: planJobId, plan: parsed.data.plan,
          objective, task: tasks[i]!, taskContext: {}, dependencyOutputs: [], dispatchEventId: services.eventId! },
          { lockOwner: false, intentPathPrefix: `plan.tasks.${i}`, persistFrozenCatalog: false });
        return { entry, runtimeImageVersionId: entry.prepared.snapshot.runtime_image?.runtime_image_version_id };
      },
    });
  }

  async function preflightDeferredSideEffects(
    tx: EventIngestionTransaction, jobId: string, type: "hub_decision" | "human", payload: unknown, services: EventSideEffectServices = {},
  ): Promise<void> {
    const [job] = await tx`SELECT * FROM jobs WHERE id = ${jobId}`;
    if (!job) throw new ControlInputError("job_not_running", "Job 不存在或已不可接受控制输入。", "status");
    assertSemanticJobRunning(job as Record<string, unknown>, type, services);
    assertSemanticToolAuthority(job as Record<string, unknown>, type);
    await assertTerminalEventHistory(tx, jobId, type);
    if (type === "human") {
      const parsed = HumanPayload.safeParse(payload);
      if (!parsed.success) throw new ControlInputError("invalid_human", "request_human 参数不符合严格契约。");
      await validateHumanSubject(tx, job as Record<string, unknown>, parsed.data);
      await validatePlanDecision(tx,jobId,job,parsed.data.plan_basis,'human',{eventId:services.eventId});
      return;
    }
    const validation = await validateHubDecision(tx, jobId, job as Record<string, unknown>, payload, services, "preflight");
    if (validation) for (const [index, intent] of validation.submittedIntents.slice(0, validation.rules.maxIntentsPerDecision).entries()) {
      await prepareHubIntent(tx, job as Record<string, unknown>, validation, intent, services, "skip", { intentPathPrefix: `intents.${index}`, persistFrozenCatalog: false });
    }
  }

  async function applySideEffects(
    tx: EventIngestionTransaction,
    jobId: string,
    type: string,
    payload: unknown,
    services: EventSideEffectServices = {},
  ) {
    // Re-parse every payload at the side-effect boundary.  Callers normally
    // arrive through EventEnvelope, but tests, recovery and future adapters may
    // invoke this function directly; no untrusted shape may reach SQL.
    const parsePayload = <T>(
      schema: {
        safeParse(value: unknown): { success: true; data: T } | { success: false };
      },
      value: unknown,
      code: string,
      label: string,
    ): T => {
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new ControlInputError(code as never, `${label} 参数不符合严格契约。`);
      return parsed.data;
    };
    const validatedPayload =
      type === "progress"
        ? parsePayload(ProgressPayload, payload, "invalid_progress", "emit_progress")
        : type === "finding"
          ? parsePayload(FindingPayload, payload, "invalid_payload", "emit_finding")
          : type === "fact"
            ? parsePayload(FactPayload, payload, "invalid_payload", "emit_fact")
            : type === "done"
              ? parsePayload(DonePayload, payload, "invalid_done", "mark_job_done")
              : type === "human"
                ? parsePayload(HumanPayload, payload, "invalid_human", "request_human")
                : type === "plan"
                  ? parsePayload(SubmitPlanPayload, payload, "invalid_payload", "submit_plan")
                  : type === "plan_result"
                    ? parsePayload(SubmitPlanResultPayload, payload, "invalid_payload", "submit_plan_result")
                    : payload;
    // Preserve the fail-fast parse boundary before taking the Job row lock.
    const hubDecision = type === "hub_decision" ? parseHubDecisionPayload(payload) : undefined;
    const [job] = await tx`SELECT * FROM jobs WHERE id = ${jobId} FOR NO KEY UPDATE`;
    if (!job) throw new Error(`job ${jobId} 不存在`);
    assertSemanticJobRunning(job as Record<string, unknown>, type, services);
    assertSemanticToolAuthority(job as Record<string, unknown>, type);
    // Late mark_job_done after this ingest already finalized successfully is
    // idempotent: keep the accepted event, skip a second finalize, and do not
    // fail-and-rollback the close.
    if (
      type === "done"
      && job.status === "succeeded"
      && services.jobStatusAtLock === "running"
    ) {
      return;
    }
    await assertTerminalEventHistory(tx, jobId, type);

    if (type === "plan") {
      const rules = await ports.rulesForProject(tx, job.project_id as string);
      const audit = await applySubmitPlan(tx, jobId, job as Record<string, unknown>, validatedPayload, rules.maxIntentsPerDecision, services.eventId,
        { maxFollowupsPerJob: rules.maxFollowupsPerJob ?? 0, maxHubRounds: rules.maxHubRounds ?? 0, maxIntentsPerDecision: rules.maxIntentsPerDecision, maxNoProgressRounds: config.rules.maxNoProgressRounds });
      if (audit.v === 2) {
        if (!ports.planExecution) {
          throw new ControlInputError("invalid_payload", "Plan v2 execution adapter is unavailable", "plan");
        }
        const revision = (validatedPayload as { revision?: { plan_job_id?: string } }).revision;
        const planJobId = revision?.plan_job_id;
        const canvasId = typeof job.canvas_id === "string" ? job.canvas_id : null;
        if (!planJobId || !canvasId) {
          throw new ControlInputError("invalid_payload", "Plan v2 requires a Canvas-scoped Plan owner", "revision.plan_job_id");
        }
        const [canvas] = await tx<{ target_json: unknown; change_revision: unknown; status: unknown }[]>`
          SELECT target_json, change_revision, status FROM canvases WHERE id=${canvasId} FOR SHARE`;
        const objective = readPersistedPlanObjective(canvas?.target_json);
        if (!objective || !audit.raw) {
          throw new ControlInputError("plan_stale_revision", "Plan v2 user objective is unavailable", "plan.objective_id");
        }
        const projectId = String(job.project_id);
        const rawPlan = audit.raw;
        const preparedByTaskId = await resolvePreparedPlanTasks(tx, {
          eventId: services.eventId, jobId, canvasId, projectId, planJobId,
          objectiveId: objective.objective_id, objectiveRevision: objective.revision,
          tasks: rawPlan.tasks, canvas,
          preflightedPlan: services.preflightedPlan as PreflightedPlan<PreparedPlanTask> | undefined,
          prepareTask: (i, preflightModel) => preparePlanTask(tx, {
            canvasId, projectId, parentJobId: planJobId, plan: rawPlan, objective, task: rawPlan.tasks[i]!,
            taskContext: {}, dependencyOutputs: [], dispatchEventId: services.eventId ?? null,
          }, { intentPathPrefix: `plan.tasks.${i}`, preflightModel }),
        });
        await drivePlanExecution(tx, {
          canvasId, projectId, planJobId, plan: rawPlan, objective, eventId: services.eventId ?? null,
        }, {
          ...ports.planExecution,
          materializePlanTask: async (nestedTx, input) => {
            const cached = preparedByTaskId.get(input.task.id);
            return cached ? materializePreparedPlanTask(nestedTx, cached, input) : materializePlanTask(nestedTx, input);
          },
        });
      }
      return;
    }

    if (type === "plan_result") {
      const audit = await applySubmitPlanResult(tx, jobId, job as Record<string, unknown>, validatedPayload);
      if (audit.v === 2 && audit.raw && audit.result) {
        if (!ports.planExecution) {
          throw new ControlInputError("invalid_payload", "Plan v2 execution adapter is unavailable", "result");
        }
        const canvasId = typeof job.canvas_id === "string" ? job.canvas_id : null;
        if (!canvasId) {
          throw new ControlInputError("invalid_payload", "Plan v2 result requires a Canvas-scoped Plan owner", "result");
        }
        const [canvas] = await tx`SELECT target_json FROM canvases WHERE id=${canvasId} FOR SHARE`;
        const objective = readPersistedPlanObjective(canvas?.target_json);
        if (!objective || objective.objective_id !== audit.raw.objective_id || objective.revision !== audit.raw.objective_revision) {
          throw new ControlInputError("plan_stale_revision", "Plan v2 result 的用户目标 revision 已过期", "result.objective_revision");
        }
        await drivePlanExecution(tx, {
          canvasId,
          projectId: String(job.project_id),
          planJobId: String(jobId),
          plan: audit.raw,
          objective,
          stopReason: ["blocked", "needs_human"].includes(audit.result.outcome)
            ? `model_${audit.result.outcome}`
            : null,
          result: audit.result,
        }, ports.planExecution);
      }
      return;
    }

    if (type === "done") {
      // The real executor performs the same check before buffering terminal
      // state, but ingestion is the authority for direct/recovery callers too.
      // Keep verify's verdict contract and non-verify's clean terminal payload
      // enforced inside the outer event transaction.
      const done = validatedPayload as {
        verdict?: string;
        missing_evidence?: string[];
      };
      const isVerifyJob = job.type === "verify_finding" || job.type === "verify";
      if (isVerifyJob && !done.verdict) {
        throw new ControlInputError("invalid_done", "verify Job 的 mark_job_done 必须提供 verdict。", "verdict");
      }
      if (!isVerifyJob && (done.verdict !== undefined || done.missing_evidence !== undefined)) {
        throw new ControlInputError(
          "invalid_done",
          "非 verify Job 的 mark_job_done 不得提供 verdict 或 missing_evidence。",
          done.verdict !== undefined ? "verdict" : "missing_evidence",
        );
      }
      if (isVerifyJob && done.verdict === "rework" && (!done.missing_evidence || done.missing_evidence.length === 0)) {
        throw new ControlInputError(
          "invalid_done",
          "verdict=rework 必须列出至少一项 missing_evidence。",
          "missing_evidence",
        );
      }
      if (isVerifyJob && done.verdict !== "rework" && done.missing_evidence !== undefined) {
        throw new ControlInputError(
          "invalid_done",
          "只有 verdict=rework 才能提供 missing_evidence。",
          "missing_evidence",
        );
      }
    }

    if (type === "progress") {
      const raw = validatedPayload as { message: string; percent?: number };
      // Scrub control bytes before jsonb write — corrupted CLI/proxy frames can embed NUL (22P05) (#548).
      const p = {
        ...raw,
        message: raw.message.replace(/[\u0000-\u001f\u007f]/gu, " "),
      };
      await tx`
      UPDATE canvas_nodes SET body_json = body_json || ${tx.json({ last_progress: p })}, updated_at = now()
      WHERE job_id = ${jobId} AND node_type = ANY(${["job", "intent"]})
        AND (${job.canvas_id ?? null}::text IS NULL OR canvas_id = ${job.canvas_id ?? null})`;
      await tx`
        UPDATE jobs
        SET heartbeat_at = now()
        WHERE id = ${jobId}`;
      await tx`
        UPDATE jobs
        SET lease_expires_at = now() + (${config.timeouts.leaseTtlSec}::int * interval '1 second')
        WHERE id = ${jobId} AND status = 'running'`;
      return;
    }

    if (type === "finding") {
      const f = validatedPayload as FindingPayload;
      const outcomeAdmission = await admitTaskOutcomeCandidate(tx, job, f.outcome_claim);
      const protocol = await ports.findingProtocolForJob(tx, job as Record<string, unknown>);
      let normalized: ReturnType<typeof normalizeFindingProposal>;
      try {
        normalized = normalizeFindingProposal({ ...f, ...(outcomeAdmission ? { outcome_claim: outcomeAdmission.claim } : {}) }, protocol);
      } catch (error) {
        throw new ControlInputError(
          "invalid_payload",
          `Finding 不符合任务冻结协议：${error instanceof Error ? error.message : "invalid finding protocol"}`,
          f.scoring ? "scoring" : "profile",
        );
      }
      const severity = resolveFindingSeverity(normalized);
      const canvasId = (job.canvas_id as string | null) ?? null;
      let composeSeedFindingIds: Set<string> | undefined;
      if (canvasId) {
        const [canvas] = await tx<{ target_json: unknown }[]>`
          SELECT target_json FROM canvases WHERE id = ${canvasId}`;
        const target = (canvas?.target_json ?? {}) as Record<string, unknown>;
        if (target.kind === "compose") {
          try {
            const seeds = frozenTaskSeeds(target);
            composeSeedFindingIds = new Set(seeds.map((seed) => seed.id.toLowerCase()));
            assertComposeFindingInScope(normalized.location, seeds);
          } catch (error) {
            if (error instanceof TaskSeedInputError) {
              throw invalidControlPayload(error.message, "location");
            }
            throw error;
          }
        }
      }
      const fingerprint = sha16(
        [
          normalized.profile,
          normalized.title.trim().toLowerCase(),
          (normalized.location ?? "").trim(),
          (normalized.rule_id ?? "").trim(),
        ].join("|"),
      );
      const sourceDigest = findingSourceDigest(normalized);
      // The Job row is locked above: same-source submissions serialize before artifacts.
      const [existingFinding] = await tx<{ id: string; source_digest: string | null }[]>`
        SELECT id, source_digest FROM findings WHERE job_id = ${jobId} AND fingerprint = ${fingerprint}`;
      if (existingFinding) {
        if (existingFinding.source_digest !== sourceDigest) {
          throw invalidControlPayload("Finding 来源身份已存在但内容不同或历史来源摘要不可用；emit_finding 不支持修订，请保留原记录并在独立 Job 提交新来源。", "title");
        }
        return;
      }

      const derivedFrom = normalized.derived_from_finding_ids
        ? await resolveDerivedFromFindings(tx, { projectId: job.project_id as string, canvasId, composeSeedFindingIds, rawIds: normalized.derived_from_finding_ids })
        : null;
      assertNormalizedFindingCandidateGate(normalized, {
        outcomeEvidenceRefs: outcomeAdmission?.claim?.evidence_refs,
        derivedFromIds: derivedFrom?.ids,
        skillDiscoveryHint: resolveOptionalSkillDiscoveryHint(job as Record<string, unknown>),
      });

      const artifact = await persistArtifact(tx, {
        projectId: job.project_id as string,
        canvasId,
        jobId,
        sourceEventId: services.eventId ?? null,
        sourceOperation: "emit_finding",
        artifactKey: findingArtifactKey(jobId, fingerprint),
        document: findingProposalToArtifact(normalized, outcomeAdmission, derivedFrom?.artifactRelations ?? []),
      });
      const {
        task_outcome_admission: _untrustedAdmission,
        derived_from_finding_ids: _untrustedDerivedFrom,
        ...sourceRaw
      } = normalized.raw ?? {};
      const [finding] = await tx`
      INSERT INTO findings ${tx({
        project_id: job.project_id,
        job_id: jobId,
        artifact_id: artifact.id,
        fingerprint,
        source_digest: sourceDigest,
        title: normalized.title,
        severity,
        profile: normalized.profile,
        category: normalized.category ?? null,
        tags_json: (normalized.tags ?? []) as never,
        evidence_refs_json: (normalized.evidence_refs ?? []) as never,
        scoring_json: (normalized.scoring ?? {}) as never,
        location: normalized.location ?? null,
        summary: normalized.summary ?? null,
        raw_json: {
          ...sourceRaw,
          ...(outcomeAdmission ? { task_outcome_admission: outcomeAdmission } : {}),
          ...(normalized.vulnology ? { vulnology: normalized.vulnology } : {}),
          ...(normalized.deterministic_poc ? { deterministic_poc: normalized.deterministic_poc } : {}),
          ...(derivedFrom && derivedFrom.ids.length > 0 ? { derived_from_finding_ids: derivedFrom.ids } : {}),
          impact: normalized.impact ?? null,
          ...(normalized.quantities && normalized.quantities.length > 0 ? { quantities: normalized.quantities } : {}),
        } as never,
      })}
      RETURNING *`;
      if (!finding) throw new Error("Finding source insert returned no row");

      // 画布：finding 节点挂在 job 节点下，坐标服务端分配（§3.2）
      const [jobNode] = await tx`
      SELECT id, canvas_id, x, y FROM canvas_nodes
      WHERE job_id = ${jobId} AND node_type = ANY(${["job", "intent"]})`;
      if (jobNode) {
        const [{ count }] = await tx<[{ count: number }]>`
        SELECT COUNT(*)::int AS count FROM canvas_nodes WHERE job_id = ${jobId} AND node_type = 'finding'`;
        const [node] = await tx`
        INSERT INTO canvas_nodes ${tx({
          canvas_id: jobNode.canvas_id,
          job_id: jobId,
          node_type: "finding",
          title: normalized.title,
          body_json: {
            artifact_id: artifact.id,
            profile: normalized.profile,
            category: normalized.category,
            severity,
            score: normalized.scoring?.base_score ?? null,
            score_version: normalized.scoring?.version ?? null,
            location: normalized.location,
            summary: normalized.summary,
            ...(normalized.quantities && normalized.quantities.length > 0 ? { quantities: normalized.quantities } : {}),
          } as never,
          x: jobNode.x + 300,
          y: jobNode.y + count * 140,
          status: "open",
        })}
        RETURNING id`;
        await tx`
        INSERT INTO canvas_edges ${tx({
          canvas_id: jobNode.canvas_id,
          from_node_id: jobNode.id,
          to_node_id: node.id,
          edge_type: "produces",
        })}`;
        for (const targetNodeId of sameCanvasDerivedFromTargetNodeIds(derivedFrom?.targets ?? [], String(jobNode.canvas_id))) {
          await ports.insertEdgeIfAbsent(tx, String(jobNode.canvas_id), node.id as string, targetNodeId, "derived_from");
        }
        await tx`UPDATE findings SET node_id = ${node.id} WHERE id = ${finding.id}`;
        await bindArtifactNode(tx, artifact.id, node.id as string);
      }

      // 规则引擎：达到最低关注级别或未评分的 Finding 自动进入 Verify。
      await ports.findingVerification.evaluateFollowup(tx, job, finding);
      if (canvasId) {
        await runFindingResearchBestEffort(tx, {
          canvasId,
          projectId: job.project_id as string,
          kind: "dedupe",
        });
      }
      return;
    }

    if (type === "fact") {
      // 角色 agent 的发现 → fact 节点（§8.3：agent 只负责把发现写入画布）
      const p = validatedPayload as {
        intent_node_id?: string;
        title?: string;
        description?: string;
        quantities?: FactPayload["quantities"];
        verification?: VerificationEvidence;
        preconditions?: FactPayload["preconditions"];
        artifact?: FactPayload["artifact"];
      };
      if (!p.description) return;
      let canvasId = (job.canvas_id as string) ?? null;
      let intentNode: Record<string, unknown> | null = null;
      if (p.intent_node_id) {
        const [n] = await tx`SELECT * FROM canvas_nodes WHERE id = ${p.intent_node_id}`;
        if (n) {
          intentNode = n;
          canvasId = (n.canvas_id as string) ?? canvasId;
        }
      }
      if (!intentNode) {
        const [jobNode] = await tx`
        SELECT id, canvas_id, x, y FROM canvas_nodes
        WHERE job_id = ${jobId} AND node_type = ANY(${["intent", "job"]})
        ORDER BY CASE node_type WHEN 'intent' THEN 0 ELSE 1 END, created_at ASC
        LIMIT 1`;
        if (jobNode && (!canvasId || String(jobNode.canvas_id) === canvasId)) {
          intentNode = jobNode;
          canvasId = canvasId ?? (jobNode.canvas_id as string);
        }
      }
      if (!canvasId) return;

      assertNoGoalReviewAuthority(p.artifact);
      if (p.artifact?.task_result && p.verification) throw invalidControlPayload("任务结果不能混用 Finding Verify 结论。", "artifact.task_result");
      const taskResult = p.artifact?.task_result ? await prepareTaskResult(tx, job, services.attemptId ?? null, services.eventId ?? null, p.artifact.task_result) : undefined;
      const review = p.artifact?.goal_review ? await prepareTaskGoalReview(tx, job, services.attemptId ?? null, p.artifact.goal_review) : undefined;
      if (review?.duplicate) return;
      const document = factProposalToArtifact({ title: p.title ?? p.description.slice(0, 60), description: p.description,
        quantities: p.quantities, verification: p.verification, preconditions: p.preconditions, artifact: p.artifact });
      if (review) {
        document.kind = "task.goal_evaluation";
        document.extensions.task_goal_review = { ...review.extension };
      }
      if (taskResult) {
        document.kind = "task.result";
        document.extensions.task_result = { ...taskResult.extension };
      }
      const [{ count }] = await tx<[{ count: number }]>`
      SELECT COUNT(*)::int AS count FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'fact'`;
      const artifact = await persistArtifact(tx, {
        projectId: job.project_id as string,
        canvasId,
        jobId,
        sourceEventId: services.eventId ?? null,
        sourceOperation: "emit_fact",
        ...(review ? { artifactKey: review.artifactKey } : {}),
        ...(taskResult ? { artifactKey: taskResult.artifactKey } : {}),
        document,
      });
      const [node] = await tx`
      INSERT INTO canvas_nodes ${tx({
        canvas_id: canvasId,
        job_id: jobId,
        node_type: "fact",
        title: (p.title ?? p.description.slice(0, 60)).slice(0, 200),
        body_json: {
          description: p.description,
          artifact_id: artifact.id,
          ...(review ? { goal_review: p.artifact?.goal_review } : {}),
          ...(taskResult ? { task_result: taskResult.extension } : {}),
          ...(p.quantities && p.quantities.length > 0 ? { quantities: p.quantities } : {}),
          ...(p.preconditions ? { preconditions: p.preconditions } : {}),
        } as never,
        x: ((intentNode?.x as number) ?? 100) + 340,
        y: ((intentNode?.y as number) ?? 100) + count * 140,
        status: "open",
        verification_status: "unverified",
      })}
      RETURNING id`;
      await bindArtifactNode(tx, artifact.id, node.id as string);
      // 'to' 边：意图 → 产出的事实（Cairn Intent.to）
      if (intentNode) {
        await ports.insertEdgeIfAbsent(tx, canvasId, intentNode.id as string, node.id as string, "to");
      }
      // 结构化验证证据：仅 Hub 回弹补证 Job 绑定 finding 时接受
      if (p.verification) {
        const attached = await ports.findingVerification.attachVerificationEvidence(
          tx,
          job,
          node.id as string,
          canvasId,
          p.verification,
        );
        if (!attached) {
          throw invalidVerification("verification 证据未能附着到当前绑定 Finding；本次 fact 已拒绝。", "verification");
        }
      }
      return;
    }

    if (type === "hub_decision") {
      // hub 读图后的决策：complete=目标达成；intents=派发角色 job（§8.3）
      // Re-run the same read-only authority checks inside the final locked
      // transaction so state drift after preflight cannot authorize effects.
      const validation = await validateHubDecision(
        tx,
        jobId,
        job as Record<string, unknown>,
        payload,
        services,
        "apply",
        hubDecision,
      );
      if (!validation) return;
      if (validation.decision.recovery) {
        await applyCompletionRecoveryDecision(tx, job, validation.decision.recovery, services.eventId ?? "", validation.decision.expected_revision);
        return;
      }
      const {
        decision: p,
        canvasId,
        referenceNodes,
        rules,
        roles,
        submittedIntents,
        decisionTrigger,
        findingByNodeId,
        ambiguousFindingNodeIds,
        composeCanvas,
        allowedImageKeys,
      } = validation;
      const insertHubEdges: HubEdgeBatchInsert = async (edgeTx, edges) => {
        const uniqueEdges = dedupeCanvasEdges(edges);
        if (uniqueEdges.length === 0) return;
        await (services.hubEdgeBatchInsert ?? ports.insertEdgesIfAbsentBatch)(edgeTx, uniqueEdges);
      };

      if (p.complete?.description) {
        // Hub complete 只是提案：统一完成门（排除当前仍 running 的 Hub 做门检）
        // **不在此处派 Report**：当前 Hub 尚未 mark_job_done；由 finalizeJob 在 Hub succeeded 后派发，
        // 避免 exclude 后抢跑 Report，也避免 Hub 崩溃时报告先于 Hub 终态。
        const [root] = await tx`
        SELECT id FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'root' LIMIT 1`;
        if (root) {
          await tx`
          UPDATE canvas_nodes SET status = 'analysis_complete',
            body_json = body_json || ${tx.json({ conclusion: p.complete.description })}, updated_at = now()
          WHERE id = ${root.id}`;
          const edges: EventCanvasEdgeInput[] = [];
          for (const fid of p.complete.from) {
            const src = referenceNodes.get(fid);
            if (src)
              edges.push({
                canvasId,
                fromId: src.id,
                toId: root.id as string,
                edgeType: "to",
              });
          }
          await insertHubEdges(tx, edges);
        }
        return;
      }

      const intents = submittedIntents.slice(0, rules.maxIntentsPerDecision);
      const preparedIntents: PreparedHubIntent[] = [];

      for (const [index, it] of intents.entries()) {
        const prepared = await prepareHubIntent(tx, job as Record<string, unknown>, validation, it, services, "skip", { intentPathPrefix: `intents.${index}` });
        if (prepared) preparedIntents.push(prepared);
      }

      if (p.plan_basis && preparedIntents.length!==1) throw new ControlInputError('plan_budget_exhausted','单步补证不得被重复 Intent 跳过或部分派发；请重读当前工作。','intents');
      const intentEdges: EventCanvasEdgeInput[] = [];
      const intentServices = { ...services, hubEdgeBatchInsert: async (_tx: EventIngestionTransaction, edges: readonly EventCanvasEdgeInput[]) => { intentEdges.push(...edges); } };
      for (const prepared of preparedIntents) {
        await materializePreparedHubIntent(
          tx,
          job as Record<string, unknown>,
          validation,
          prepared,
          intentServices,
          p.plan_basis
            ? {
                legacyPlanContext: {
                  plan_job_id: p.plan_basis.plan_job_id,
                  plan_sha256: p.plan_basis.plan_sha256,
                  decision_event_id: services.eventId,
                  scheduler_owned: true,
                },
              }
            : undefined,
        );
      }
      await insertHubEdges(tx, intentEdges);
      return;
    }

    if (type === "done") {
      const { report_citations, openui: rawOpenUI, ...done } = validatedPayload as DonePayload;
      const reportCitations = report_citations ? await resolveReportCitations(tx, jobId, report_citations, services.attemptId ?? undefined) : undefined;
      const openui = rawOpenUI ? await resolveReportOpenUI(tx, jobId, rawOpenUI) : undefined;
      await ports.finalizeJob(tx, jobId, "succeeded", { ...done, ...(reportCitations ? { reportCitations } : {}), ...(openui ? { openui } : {}) });
      return;
    }

    if (type === "human") {
      const p = validatedPayload as HumanPayload;
      const canvasId = (job.canvas_id as string | null) ?? null;
      await validateHumanSubject(tx, job as Record<string, unknown>, p);
      await validatePlanDecision(tx,jobId,job,p.plan_basis,'human',{eventId:services.eventId,final:true});
      await markJobWaitingHuman(tx, jobId);
      await recordHumanRequest(tx as unknown as typeof sql,jobId,String(services.eventId),p);
      await notifyProjectGoalAutopilotInTx(tx as unknown as typeof sql, {
        projectId: job.project_id ? String(job.project_id) : null,
        signal: "task_blocked",
        canvasId,
      });
      const [jobNode] = await tx`
      SELECT id, canvas_id, x, y FROM canvas_nodes
      WHERE job_id = ${jobId} AND node_type = ANY(${["job", "intent"]})
      ORDER BY created_at DESC LIMIT 1`;
      if (jobNode) {
        const [humanNode] = await tx`
        INSERT INTO canvas_nodes ${tx({
          canvas_id: jobNode.canvas_id,
          job_id: jobId,
          node_type: "human",
          title: p.reason.slice(0, 200),
          body_json: {
            reason: p.reason,
            subject: p.subject,
            guidance: p.guidance,
            ...(p.plan_basis ? { plan_basis: p.plan_basis } : {}),
          } as never,
          x: jobNode.x + 150,
          y: jobNode.y - 160,
          status: "open",
        })}
        RETURNING id`;
        if (humanNode) {
          await ports.insertEdgeIfAbsent(tx, jobNode.canvas_id as string, jobNode.id as string, humanNode.id as string, "next");
        }
      }
      return;
    }
  }

  return { preflightDeferredSideEffects, preflightPlanSideEffects, applySideEffects, materializePlanTask };
}
