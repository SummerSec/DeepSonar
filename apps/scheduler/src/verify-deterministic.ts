/**
 * 确定性 PoC 验证器调度器接线模块（#1849 P1-2）。
 *
 * 设计边界（严守 AGENTS.md 第 4、5、6 条，零 schema 变更）：
 * 1. 必须在 `taskContractPreflight`、`assertCurrentRuntimeImageKey`、`assertChromeRuntimeEgressAllowed`
 *    通过后、LLM 沙箱 `provision` 之前执行，严禁绕过目标授权、冻结 egress 与镜像白名单策略；
 * 2. 生产启动时由 `registerProductionDeterministicVerifyExecutor` 注册受管沙箱执行器，未配置时保持 `null` 且绝不伪造 `supports`；
 * 3. 任何规范非法、恒真预言机、缺阴性对照、触发与对照摘要相同、`effect_pending`/`unknown`、
 *    `replay_policy="never"`、`authorization_verified !== true` 或 `executor_unavailable` 一律 fail closed，
 *    返回结构化 `fallback` 结果供调用方决定回落常规 `verify_finding` 沙箱执行；
 * 4. 仅当托管执行与客观预言机评估产出合格 `supports` Fact 时，在同一 Canvas-first 事务内：
 *    - 写入权威已终态归属行 `jobs(type='platform_verifier', status='succeeded', parent_job_id=job.id)`，
 *      确保 `collectEvidenceSnapshot` 的 `JOIN jobs` 严格满足 `row.job_type === "platform_verifier"`
 *      且 `source_job_id !== originJobId`（不弱化 `verify.ts` 防伪造门禁，不新增平行表）；
 *    - 调用 `persistPlatformVerifierFact` 落库独立 `canvas_nodes(node_type='fact')` 与 `tested_by` 连边；
 *    - 调用 `finalizeJob(tx, job.id, "succeeded", { summary, verdict: "confirmed" })` 统一收口，
 *      自动进入 `closeVerifyRound` -> `evaluateFindingFactGate` -> `isDeterministicMediumFastTrackEligible`
 *      与 `Vulnology` 门禁（高危/严重仍保留双证门槛，缺证照常回弹）。
 */
import { randomUUID } from "node:crypto";
import type { ProvisionInput, SandboxLimits } from "@deepsonar/runtime-sandbox";
import { PLATFORM_VERIFIER_SOURCE_ROLE, TaskContract } from "@deepsonar/shared-types";
import { config } from "./config.js";
import { finalizeJob, lockCanvasForConvergence } from "./core.js";
import { sql } from "./db.js";
import { asSqlExecutor } from "./db-types.js";
import { recordProvisionFailureEvidence } from "./provision-failure-evidence.js";
import {
  evaluateDeterministicOracle,
  isQualifiedPlatformVerifierFact,
  runManagedDeterministicVerification,
  persistPlatformVerifierFact,
  toDeterministicEvidenceCanvasNodeRow,
  validateDeterministicPocSpec,
  type DeterministicOracleEvaluation,
  type DeterministicVerifierErrorCode,
  type DeterministicVerifierPolicyContext,
  type ManagedDeterministicExecutor,
  type PlatformVerifierFactProjection,
} from "./deterministic-poc-verifier.js";
import { beginEffect, markEffectUnknown, settleEffect, updateAttemptResource } from "./domains/job-attempt/index.js";
import { createSqlJobLifecycleApplication, handoffDeterministicFallbackAttempt } from "./domains/job-lifecycle/application.js";
import { hasHumanOrRepairBoundary } from "./domains/job-control/human-continuation-dispatch.js";
import { frozenSnapshotAllowEgress } from "./domains/role-runtime-snapshot/sandbox-limits.js";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";
import {
  targetAuthorizationRequired,
  targetAuthorizationSnapshot,
} from "./domains/target-authorization/application.js";
import { prepareAttemptTrafficAudit } from "./domains/traffic-audit/provision-hook.js";
import { closeTrafficAuditAttempt } from "./domains/traffic-audit/capture-ingest.js";
import { asJsonRecord, asJsonRecordOrNull } from "./json-record.js";
import { isOfficialRuntimeImageKey } from "./runtime-images.js";
import { warnSwallowedError } from "./safe-error-log.js";
import { planAttemptSharedAssetsPreparation } from "./shared-asset-request-control.js";
import { taskContractDigest } from "./task-outcome-snapshot.js";
import { textField } from "./verify-fact-gate.js";

export type DeterministicVerifySpecSource = "job_payload" | "finding_raw_json";

export interface ExtractedDeterministicVerifySpec {
  rawSpec: unknown;
  source: DeterministicVerifySpecSource;
  policy: DeterministicVerifierPolicyContext;
}

export interface DeterministicVerifyFindingRow {
  id: string;
  project_id?: string | null;
  job_id?: string | null;
  node_id?: string | null;
  raw_json?: unknown;
}

export const NON_FALLBACK_DETERMINISTIC_VERIFY_ERROR_CODES = new Set<DeterministicVerifierErrorCode>([
  "replay_forbidden_effect_unknown",
  "replay_policy_never",
  "target_scope_out_of_bounds",
  "authorization_not_verified",
]);

function rejectStatusForErrorCodes(errorCodes: readonly DeterministicVerifierErrorCode[]): "blocked" | "fallback" {
  return errorCodes.some((code) => NON_FALLBACK_DETERMINISTIC_VERIFY_ERROR_CODES.has(code))
    ? "blocked"
    : "fallback";
}

export interface DeterministicVerifyExecutionResult {
  settled: boolean;
  status: "succeeded" | "fallback" | "blocked" | "skipped";
  outcome: "supports" | "refutes" | "inconclusive" | null;
  findingId: string | null;
  verifierJobId: string | null;
  factNodeId: string | null;
  error_codes: DeterministicVerifierErrorCode[];
  reasons: string[];
  evaluation: DeterministicOracleEvaluation | null;
  fact: PlatformVerifierFactProjection | null;
  /** true 表示确定性执行器已将 Job 状态从 claimed 推进为 provisioning。 */
  enteredProvisioning?: boolean;
  /** 若确定性沙箱已进入 provisioning 后回落常规 LLM 验证，则已完成一沙箱一 Attempt 原子交接的新 Attempt ID。 */
  nextAttemptId?: string;
}

export interface DeterministicVerifyDeps {
  executor?: ManagedDeterministicExecutor | null;
  managedOastTokens?: ReadonlySet<string> | readonly string[] | null;
  verifierJobId?: string;
  loadFinding?: (findingId: string) => Promise<DeterministicVerifyFindingRow | null>;
  enterRunning?: (jobId: string, attemptId: string) => Promise<boolean>;
  persistAndFinalize?: (input: {
    job: Record<string, unknown>;
    finding: DeterministicVerifyFindingRow;
    fact: PlatformVerifierFactProjection;
    summary: string;
  }) => Promise<{ settled: boolean; factNodeId: string | null }>;
}

/** 内部事务回滚哨兵：并发状态变化导致无法收口时安全回滚新写入的 platform_verifier 行。 */
class DeterministicVerifyAbortedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeterministicVerifyAbortedError";
  }
}

/** 取消或失去执行归属后，销毁迟到的沙箱，不再尝试常规建箱。 */
export class DeterministicExecutorCancelledError extends Error {
  constructor() {
    super("verify_job_not_claimed_or_cancelled");
    this.name = "DeterministicExecutorCancelledError";
  }
}

let registeredExecutor: ManagedDeterministicExecutor | null = null;

/** 注册或清除进程级托管确定性复现执行器（生产未配置时保持 null，绝不伪造 supports）。 */
export function setManagedDeterministicExecutor(executor: ManagedDeterministicExecutor | null): void {
  registeredExecutor = executor;
}

/** 读取当前进程级托管确定性复现执行器；未配置时返回 null。 */
export function getManagedDeterministicExecutor(): ManagedDeterministicExecutor | null {
  return registeredExecutor;
}

function readRawDeterministicPoc(
  job: Record<string, unknown>,
  finding?: DeterministicVerifyFindingRow | null,
): { rawSpec: unknown; source: DeterministicVerifySpecSource } | null {
  const payload = asJsonRecord(job.payload_json);
  if (payload.deterministic_poc !== undefined && payload.deterministic_poc !== null) {
    return { rawSpec: payload.deterministic_poc, source: "job_payload" };
  }
  const findingRaw = asJsonRecord(finding?.raw_json);
  if (findingRaw.deterministic_poc !== undefined && findingRaw.deterministic_poc !== null) {
    return { rawSpec: findingRaw.deterministic_poc, source: "finding_raw_json" };
  }
  return null;
}

function uniqueNonEmptyStrings(values: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function buildPolicyFromSnapshot(
  job: Record<string, unknown>,
  finding?: DeterministicVerifyFindingRow | null,
): DeterministicVerifierPolicyContext {
  const snapshot = asJsonRecord(job.agent_snapshot_json);
  const payload = asJsonRecord(job.payload_json);
  const findingRaw = asJsonRecord(finding?.raw_json);
  const verificationState = asJsonRecord(findingRaw.verification_state);
  const runtimeImage = asJsonRecordOrNull(snapshot.runtime_image);
  const taskContract = asJsonRecordOrNull(snapshot.task_contract);
  const targetAuthorization = asJsonRecordOrNull(snapshot.target_authorization);

  const findingId = textField(finding?.id) || textField(job.finding_id);
  const subjectRevision =
    textField(verificationState.subject_revision)
    || textField(payload.subject_revision)
    || "";

  // 只采信冻结快照绑定的唯一镜像 key，严禁由任务载荷或规范自报扩大授权镜像范围。
  const allowedRuntimeImageKeys = uniqueNonEmptyStrings([
    runtimeImage?.image_key,
    snapshot.runtime_image_key,
  ]);

  // 只采信冻结快照内的目标契约/目标授权范围（已通过 schema 校验）。
  const contractTargets = Array.isArray(taskContract?.targets) ? taskContract.targets : [];
  const parsedAuth = targetAuthorizationSnapshot(targetAuthorization);
  const allowedTargetScopes = uniqueNonEmptyStrings([
    ...contractTargets,
    parsedAuth ? `${parsedAuth.adapter}:${parsedAuth.target_id}` : undefined,
    parsedAuth?.target_id,
  ]);

  // 只采信冻结快照内平台签发的一次性 OAST 关联令牌集合。
  const managedOastTokens = Array.isArray(snapshot.managed_oast_tokens)
    ? uniqueNonEmptyStrings(snapshot.managed_oast_tokens)
    : null;

  return {
    findingId,
    subjectRevision,
    allowedRuntimeImageKeys: allowedRuntimeImageKeys.length > 0 ? allowedRuntimeImageKeys : null,
    allowedTargetScopes: allowedTargetScopes.length > 0 ? allowedTargetScopes : null,
    managedOastTokens: managedOastTokens && managedOastTokens.length > 0 ? managedOastTokens : null,
  };
}

/**
 * 判断 Job 是否具备进入确定性复现验证通道的基本资格。
 * 注意：此函数只做低开销资格初筛，真正执行前仍须通过 `validateDeterministicPocSpec` 与托管执行器可用性检查。
 */
export function isDeterministicVerifyJobEligible(
  job: { type?: unknown; finding_id?: unknown; payload_json?: unknown },
  finding?: DeterministicVerifyFindingRow | null,
): boolean {
  if (String(job.type ?? "") !== "verify_finding") return false;
  if (!textField(job.finding_id)) return false;
  const spec = readRawDeterministicPoc(job as Record<string, unknown>, finding);
  return Boolean(spec && typeof spec.rawSpec === "object" && !Array.isArray(spec.rawSpec));
}

/**
 * 从 `job.payload_json.deterministic_poc` 或 `finding.raw_json.deterministic_poc` 提取确定性复现规范，
 * 并基于 Job 冻结快照构建 `DeterministicVerifierPolicyContext`。
 */
export function extractDeterministicVerifySpec(
  job: Record<string, unknown>,
  finding?: DeterministicVerifyFindingRow | null,
): ExtractedDeterministicVerifySpec | null {
  const located = readRawDeterministicPoc(job, finding);
  if (!located) return null;
  return {
    rawSpec: located.rawSpec,
    source: located.source,
    policy: buildPolicyFromSnapshot(job, finding),
  };
}

function summarizePlatformVerifierFact(fact: PlatformVerifierFactProjection): string {
  const det = fact.deterministic_verification;
  return (
    `[deepsonar:platform_verifier] 平台托管确定性复现已通过`
    + `（oracle=${det.oracle_kind}, diff=${det.differential_digest ?? "n/a"}, `
    + `attack_exit=${det.attack_exit_code}, control_exit=${det.control_exit_code ?? "n/a"}）。`
  );
}

function factToQualificationRow(fact: PlatformVerifierFactProjection): Record<string, unknown> {
  const nodeRow = toDeterministicEvidenceCanvasNodeRow(fact);
  const body = asJsonRecord(nodeRow.body_json);
  const verification = asJsonRecord(body.verification);
  return {
    ...verification,
    node_id: fact.node_id,
    job_id: fact.job_id,
    job_type: PLATFORM_VERIFIER_SOURCE_ROLE,
    job_status: "succeeded",
  };
}

async function defaultLoadFinding(findingId: string): Promise<DeterministicVerifyFindingRow | null> {
  const [row] = await sql<DeterministicVerifyFindingRow[]>`
    SELECT id, project_id, job_id, node_id, raw_json
    FROM findings
    WHERE id = ${findingId}
    LIMIT 1`;
  return row ?? null;
}

async function enterDeterministicVerifyRunning(
  jobId: string,
  attemptId: string,
): Promise<boolean> {
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + config.timeouts.leaseTtlSec * 1000);
  return sql.begin(async (txRaw) => {
    const tx = asSqlExecutor(txRaw);
    const [active] = await tx`
      SELECT j.id, j.status
      FROM jobs j
      JOIN job_attempts a ON a.job_id = j.id
      WHERE j.id = ${jobId}
        AND j.status IN ('claimed', 'provisioning')
        AND a.id = ${attemptId}
        AND a.status = 'active'
        AND NOT a.cancel_requested
      FOR UPDATE OF j, a`;
    if (!active) return false;
    const lifecycle = createSqlJobLifecycleApplication(tx);
    if (active.status === "claimed") {
      const provisioned = await lifecycle.transitionJob(jobId, "provisioning");
      if (!provisioned) return false;
    }
    // 只有销毁成功的回调能清除沙箱归属。
    const updatedAttempt = await updateAttemptResource(tx, attemptId, { phase: "provisioned" });
    if (!updatedAttempt) return false;
    const running = await lifecycle.transitionJob(jobId, "running", {
      started_at: now,
      lease_expires_at: leaseExpiresAt,
    });
    return Boolean(running);
  });
}

async function defaultPersistAndFinalize(input: {
  job: Record<string, unknown>;
  finding: DeterministicVerifyFindingRow;
  fact: PlatformVerifierFactProjection;
  summary: string;
}): Promise<{ settled: boolean; factNodeId: string | null }> {
  const verifyJobId = String(input.job.id);
  const canvasId = textField(input.job.canvas_id);
  const projectId = textField(input.job.project_id) || textField(input.finding.project_id);
  if (!canvasId || !projectId) {
    return { settled: false, factNodeId: null };
  }
  const findingNodeId = textField(input.finding.node_id) || null;
  const det = input.fact.deterministic_verification;
  try {
    return await sql.begin(async (txRaw) => {
      const tx = asSqlExecutor(txRaw);
      if (!(await lockCanvasForConvergence(tx, canvasId))) {
        throw new DeterministicVerifyAbortedError("canvas_lock_unavailable");
      }
      // 写入权威已终态的 platform_verifier 归属行（不进入 pending/running，不影响并发配额与 Reaper），
      // 使 collectEvidenceSnapshot 的 JOIN jobs 严格校验 row.job_type === "platform_verifier"。
      await tx`
        INSERT INTO jobs ${tx({
          id: input.fact.job_id,
          project_id: projectId,
          canvas_id: canvasId,
          parent_job_id: verifyJobId,
          finding_id: input.finding.id,
          type: PLATFORM_VERIFIER_SOURCE_ROLE,
          status: "succeeded",
          priority: 0,
          payload_json: {
            verifier: PLATFORM_VERIFIER_SOURCE_ROLE,
            verify_job_id: verifyJobId,
            oracle_kind: det.oracle_kind,
            spec_sha256: det.spec_sha256,
          } as never,
          agent_snapshot_json: {
            name: PLATFORM_VERIFIER_SOURCE_ROLE,
            role_kind: "platform_kernel",
            source_job_id: input.fact.source_job_id,
          } as never,
          started_at: new Date(),
          finished_at: new Date(),
        } as never)}`;
      // SAFETY: 事务句柄提供写入 Fact 所需的标签模板、对象插入和 JSON 编码接口。
      const persisted = await persistPlatformVerifierFact(tx as unknown as Parameters<typeof persistPlatformVerifierFact>[0], {
        canvasId,
        findingNodeId,
        fact: input.fact,
      });
      const finalized = await finalizeJob(tx, verifyJobId, "succeeded", {
        summary: input.summary,
        verdict: "confirmed",
      });
      if (!finalized) {
        throw new DeterministicVerifyAbortedError("verify_job_not_running");
      }
      return { settled: true, factNodeId: persisted.nodeId };
    });
  } catch (error) {
    if (error instanceof DeterministicVerifyAbortedError) {
      return { settled: false, factNodeId: null };
    }
    throw error;
  }
}

/**
 * 执行零大模型托管确定性复现验证并按可信内核边界落库与收口：
 * - 任何预检失败、执行器缺失、授权核验缺失或未达成 `supports` 一律 fail closed，不伪造 `supports`；
 * - 成功时产出独立 `platform_verifier` Fact（`source_job_id !== originJobId`）并经 `finalizeJob` 收口。
 */
export async function executeDeterministicVerifyJob(
  job: Record<string, unknown>,
  attemptId: string,
  deps?: DeterministicVerifyDeps,
): Promise<DeterministicVerifyExecutionResult> {
  const jobId = textField(job.id);
  const findingId = textField(job.finding_id);
  if (String(job.type ?? "") !== "verify_finding" || !findingId) {
    return {
      settled: false,
      status: "skipped",
      outcome: null,
      findingId: findingId || null,
      verifierJobId: null,
      factNodeId: null,
      error_codes: [],
      reasons: [],
      evaluation: null,
      fact: null,
    };
  }

  const finding = await (deps?.loadFinding ?? defaultLoadFinding)(findingId);
  if (!finding) {
    return {
      settled: false,
      status: "fallback",
      outcome: "inconclusive",
      findingId,
      verifierJobId: null,
      factNodeId: null,
      error_codes: ["spec_invalid"],
      reasons: [`找不到待验证 Finding ${findingId}，已拒绝托管确定性验证`],
      evaluation: null,
      fact: null,
    };
  }
  if (job.project_id && finding.project_id && String(finding.project_id) !== String(job.project_id)) {
    return {
      settled: false,
      status: "blocked",
      outcome: "inconclusive",
      findingId,
      verifierJobId: null,
      factNodeId: null,
      error_codes: ["target_scope_out_of_bounds"],
      reasons: ["待验证 Finding 与当前 Verify Job 不属于同一项目，已按 fail closed 拒绝"],
      evaluation: null,
      fact: null,
    };
  }

  const extracted = extractDeterministicVerifySpec(job, finding);
  if (!extracted) {
    return {
      settled: false,
      status: "skipped",
      outcome: null,
      findingId,
      verifierJobId: null,
      factNodeId: null,
      error_codes: [],
      reasons: [],
      evaluation: null,
      fact: null,
    };
  }

  const policy: DeterministicVerifierPolicyContext = {
    ...extracted.policy,
    ...(deps?.managedOastTokens !== undefined ? { managedOastTokens: deps.managedOastTokens } : {}),
  };

  const validated = validateDeterministicPocSpec(extracted.rawSpec, policy);
  if (!validated.ok || !validated.spec) {
    const rejectedEval = evaluateDeterministicOracle(extracted.rawSpec, { attack: null, control: null }, policy);
    return {
      settled: false,
      status: rejectStatusForErrorCodes(validated.error_codes),
      outcome: "inconclusive",
      findingId,
      verifierJobId: null,
      factNodeId: null,
      error_codes: validated.error_codes,
      reasons: validated.reasons,
      evaluation: rejectedEval,
      fact: null,
    };
  }

  const snapshot = asJsonRecord(job.agent_snapshot_json);
  const runtimeImage = asJsonRecordOrNull(snapshot.runtime_image);
  const runtimeKnobs = asJsonRecordOrNull(snapshot.runtime_knobs);
  const sandboxLimitsRaw = asJsonRecordOrNull(snapshot.sandbox_limits);
  const taskContractRaw = snapshot.task_contract;
  const hasTaskContract = taskContractRaw !== undefined && taskContractRaw !== null;
  const hasTargetAuth = snapshot.target_authorization !== undefined && snapshot.target_authorization !== null;
  const taskContractParsed = hasTaskContract ? TaskContract.safeParse(taskContractRaw) : null;
  const parsedTargetAuth = targetAuthorizationSnapshot(snapshot.target_authorization);
  const projectId = textField(job.project_id) || textField(finding.project_id);

  // 普通无契约且无目标授权快照的任务不阻断常规 verify_finding，直接回落。
  if (!hasTaskContract && !hasTargetAuth) {
    return {
      settled: false,
      status: "fallback",
      outcome: "inconclusive",
      findingId,
      verifierJobId: null,
      factNodeId: null,
      error_codes: ["executor_unavailable"],
      reasons: ["任务缺少冻结 task_contract 与 target_authorization，跳过托管确定性验证并回落常规 verify_finding"],
      evaluation: null,
      fact: null,
    };
  }

  let authorizationVerified = false;
  if (parsedTargetAuth) {
    const expiresAtMs = Date.parse(parsedTargetAuth.decision_expires_at);
    const notExpired = Number.isFinite(expiresAtMs) && expiresAtMs > Date.now();
    const projectMatches = !projectId || parsedTargetAuth.project_id === projectId;
    const contractBindingMatches = !taskContractParsed
      ? true
      : taskContractParsed.success
        && parsedTargetAuth.task_contract_sha256 === taskContractDigest(taskContractParsed.data);
    authorizationVerified = notExpired && projectMatches && contractBindingMatches;
  } else if (hasTargetAuth) {
    authorizationVerified = false;
  } else if (taskContractParsed?.success) {
    if (!targetAuthorizationRequired(taskContractParsed.data) && taskContractParsed.data.targets.length > 0) {
      authorizationVerified = true;
    }
  } else {
    // 冻结 task_contract 非法时一律 fail closed，不允许绕过 schema 校验。
    authorizationVerified = false;
  }

  // 未通过目标授权核验属于不可回退阻断，必须在检查 executor 是否可用之前 fail closed 返回 blocked。
  if (!authorizationVerified) {
    return {
      settled: false,
      status: "blocked",
      outcome: "inconclusive",
      findingId,
      verifierJobId: null,
      factNodeId: null,
      error_codes: ["authorization_not_verified"],
      reasons: ["冻结目标授权快照缺失、已过期、项目不匹配或未满足契约授权要求，已 fail closed 阻断"],
      evaluation: {
        ok: false,
        outcome: "inconclusive",
        oracle_kind: validated.spec.expected_oracle.kind,
        verified_attack_sha256: null,
        verified_control_sha256: null,
        differential_digest: null,
        error_codes: ["authorization_not_verified"],
        reasons: ["冻结目标授权快照缺失、已过期、项目不匹配或未满足契约授权要求，已 fail closed 阻断"],
        expected_summary: `oracle=${validated.spec.expected_oracle.kind}`,
        actual_summary: "authorization_not_verified",
        attempted_refutation: [],
      },
      fact: null,
    };
  }

  // P1-1：若冻结快照声明了必须挂载的工作区快照或共享资产初始交付项，而确定性执行器尚未挂载只读卷，
  // 显式 fallback 回常规验证，避免依赖源码/样本的 PoC 在空 /workspace 下被误判为 refutes。
  const hasWorkspaceSnapshots = Array.isArray(snapshot.workspace_snapshots) && snapshot.workspace_snapshots.length > 0;
  // SAFETY: 与常规建箱共用冻结的 Job 快照，只读取共享资产及隔离配置，不读取载荷中的资源声明。
  const assetPlan = planAttemptSharedAssetsPreparation(snapshot as unknown as AgentRuntimeSnapshot, {
    type: "verify_finding",
    payload_json: job.payload_json,
  });
  if (hasWorkspaceSnapshots || assetPlan?.createVolume) {
    return {
      settled: false,
      status: "fallback",
      outcome: "inconclusive",
      findingId,
      verifierJobId: null,
      factNodeId: null,
      error_codes: ["executor_unavailable"],
      reasons: [
        hasWorkspaceSnapshots
          ? "冻结快照包含 workspace_snapshots 只读卷，确定性执行器尚未挂载，已回落常规 verify_finding"
          : "冻结快照包含 shared_assets 初始交付卷，确定性执行器尚未挂载，已回落常规 verify_finding",
      ],
      evaluation: null,
      fact: null,
    };
  }

  const executor = deps?.executor !== undefined ? deps.executor : getManagedDeterministicExecutor();
  if (!executor) {
    return {
      settled: false,
      status: "fallback",
      outcome: "inconclusive",
      findingId,
      verifierJobId: null,
      factNodeId: null,
      error_codes: ["executor_unavailable"],
      reasons: ["托管确定性复现执行器当前不可用，已保持 inconclusive 等待常规验证"],
      evaluation: {
        ok: false,
        outcome: "inconclusive",
        oracle_kind: validated.spec.expected_oracle.kind,
        verified_attack_sha256: null,
        verified_control_sha256: null,
        differential_digest: null,
        error_codes: ["executor_unavailable"],
        reasons: ["托管确定性复现执行器当前不可用，已保持 inconclusive 等待常规验证"],
        expected_summary: `oracle=${validated.spec.expected_oracle.kind}`,
        actual_summary: "executor_unavailable",
        attempted_refutation: [],
      },
      fact: null,
    };
  }

  const originJobId = textField(finding.job_id) || null;
  const verifierJobId = textField(deps?.verifierJobId) || randomUUID();
  if (!originJobId || verifierJobId === originJobId || verifierJobId === jobId) {
    return {
      settled: false,
      status: "fallback",
      outcome: "inconclusive",
      findingId,
      verifierJobId: null,
      factNodeId: null,
      error_codes: ["spec_invalid"],
      reasons: ["确定性验证归属 Job 缺少有效 originJobId 或与 Maker/Verify Job 冲突，已 fail closed 拒绝"],
      evaluation: null,
      fact: null,
    };
  }

  // 人工断点和修复预算绑定指定轮次，必须在原 Attempt 内继续常规验证。
  if (!deps?.persistAndFinalize && await hasHumanOrRepairBoundary(sql, jobId)) {
    return {
      settled: false, status: "fallback", outcome: "inconclusive", findingId,
      verifierJobId: null, factNodeId: null, error_codes: ["executor_unavailable"],
      reasons: ["人工续做或修复绑定要求保留当前验证轮次"], evaluation: null, fact: null,
    };
  }

  const runtimeImageRef = textField(runtimeImage?.image_ref);
  const runtimeImageKey = textField(runtimeImage?.image_key) || textField(snapshot.runtime_image_key);
  const allowEgress = frozenSnapshotAllowEgress(snapshot) === true;
  const expectedContract = textField(runtimeImage?.contract_version) || undefined;
  const expectedToolsManifestSha256 = textField(runtimeImage?.tools_manifest_sha256) || undefined;
  const expectedRuntimeManual = runtimeImage?.manual as ProvisionInput["expectedRuntimeManual"];
  const provisionTimeoutSec = typeof runtimeKnobs?.provision_timeout_sec === "number"
    ? runtimeKnobs.provision_timeout_sec
    : undefined;
  const canvasId = textField(job.canvas_id) || null;
  let trafficAuditEnabled = false;
  let enteredProvisioning = false;
  let provisionSettled = false;
  const provisionEffectId = `deterministic-provision:${attemptId}`;
  const skipped = (evaluation: DeterministicOracleEvaluation | null): DeterministicVerifyExecutionResult => ({
    settled: true, status: "skipped", outcome: null, findingId,
    verifierJobId: evaluation ? verifierJobId : null, factNodeId: null, error_codes: [],
    reasons: ["verify_job_not_claimed_or_cancelled"], evaluation, fact: null, enteredProvisioning,
  });

  let verified: Awaited<ReturnType<typeof runManagedDeterministicVerification>>;
  try {
    verified = await runManagedDeterministicVerification({
      nodeId: randomUUID(),
      verifierJobId,
      rawSpec: extracted.rawSpec,
      policy,
      executor,
      context: {
        verifyJobId: jobId,
        attemptId,
        runtimeImageRef,
        runtimeImageKey,
        allowEgress,
        authorizationVerified,
        ...(sandboxLimitsRaw ? { sandboxLimits: sandboxLimitsRaw as SandboxLimits } : {}),
        ...(provisionTimeoutSec !== undefined ? { provisionTimeoutSec } : {}),
        ...(expectedContract ? { expectedContract } : {}),
        ...(expectedToolsManifestSha256 ? { expectedToolsManifestSha256 } : {}),
        ...(runtimeImageKey ? { requireRuntimeManual: isOfficialRuntimeImageKey(runtimeImageKey) } : {}),
        ...(expectedRuntimeManual !== undefined ? { expectedRuntimeManual } : {}),
        ...(allowEgress && projectId
          ? {
            prepareTrafficAudit: async () => {
              const prepared = await prepareAttemptTrafficAudit({
                projectId,
                canvasId,
                jobId,
                attemptId,
                allowEgress,
                agentRole: "verify_finding",
              });
              if (prepared?.enabled) trafficAuditEnabled = true;
              return prepared;
            },
          }
          : {}),
        ...(deps?.persistAndFinalize
          ? {}
          : {
            beforeProvision: async () => {
              const admitted = await sql.begin(async (txRaw) => {
                const tx = asSqlExecutor(txRaw);
                const [active] = await tx`
                  SELECT j.id
                  FROM jobs j
                  JOIN job_attempts a ON a.job_id = j.id
                  WHERE j.id = ${jobId}
                    AND j.status = 'claimed'
                    AND a.id = ${attemptId}
                    AND a.status = 'active'
                    AND NOT a.cancel_requested
                  FOR UPDATE OF j, a`;
                if (!active) return false;
                const lifecycle = createSqlJobLifecycleApplication(tx);
                const transitioned = await lifecycle.transitionJob(jobId, "provisioning");
                if (!transitioned) return false;
                const started = await beginEffect(tx, attemptId, {
                  effectId: provisionEffectId,
                  kind: "provision",
                  resourceIdentity: {
                    job_id: jobId,
                    attempt_id: attemptId,
                    verifier_job_id: verifierJobId,
                  },
                  intent: {
                    image_ref: runtimeImageRef,
                    network: allowEgress ? "egress" : "none",
                  },
                });
                return Boolean(started);
              });
              if (admitted) enteredProvisioning = true;
              return admitted;
            },
            onProvisionDiagnostic: async diagnostic => {
              await recordProvisionFailureEvidence(sql, { jobId, projectId, attemptId, diagnostic });
            },
            onProvisionFailed: async (error) => {
              if (!enteredProvisioning || provisionSettled) return;
              await sql.begin(async (txRaw) => {
                const tx = asSqlExecutor(txRaw);
                await markEffectUnknown(tx, attemptId, provisionEffectId, error);
              });
            },
            onProvisioned: async (handle) => {
              await sql.begin(async (txRaw) => {
                const tx = asSqlExecutor(txRaw);
                const [owner] = await tx`
                  SELECT j.id FROM jobs j JOIN job_attempts a ON a.job_id = j.id
                  WHERE j.id = ${jobId} AND j.status = 'provisioning'
                    AND a.id = ${attemptId} AND a.status = 'active' AND NOT a.cancel_requested
                    AND a.phase = 'provision.effect_pending'
                  FOR UPDATE OF j, a`;
                if (!owner) throw new DeterministicExecutorCancelledError();
                const updated = await updateAttemptResource(tx, attemptId, { sandboxId: handle.sandboxId });
                if (!updated) throw new DeterministicExecutorCancelledError();
                const [bound] = await tx`UPDATE jobs SET sandbox_id = ${handle.sandboxId}
                  WHERE id = ${jobId} AND status = 'provisioning' RETURNING id`;
                if (!bound) throw new DeterministicExecutorCancelledError();
                const settled = await settleEffect(tx, attemptId, provisionEffectId, {
                  status: "settled",
                  outcome: { result: "provisioned", sandbox_id: handle.sandboxId },
                });
                // 效果未命中时 settleEffect 也会返回活动轮次，必须确认阶段已推进。
                if (settled?.id !== attemptId || settled.phase !== "provisioned") throw new DeterministicExecutorCancelledError();
              });
              provisionSettled = true;
            },
            onDestroyed: async (handle) => {
              if (!provisionSettled) return;
              await updateAttemptResource(asSqlExecutor(sql), attemptId, {
                sandboxId: null,
              }).catch((error) => {
                warnSwallowedError("verify-deterministic", "clear_attempt_sandbox", error);
              });
              await sql`
                UPDATE jobs SET sandbox_id = NULL WHERE id = ${jobId} AND sandbox_id = ${handle.sandboxId}
              `.catch((error) => {
                warnSwallowedError("verify-deterministic", "clear_job_sandbox", error);
              });
            },
          }),
      },
    });
  } catch (error) {
    if (trafficAuditEnabled) {
      await closeTrafficAuditAttempt(jobId, attemptId).catch((closeErr) => {
        warnSwallowedError("verify-deterministic", "close_traffic_audit_on_error", closeErr);
      });
    }
    if (error instanceof DeterministicExecutorCancelledError) return skipped(null);
    if (error instanceof Error && error.name === "DeterministicExecutorUnsupportedError") {
      return {
        settled: false,
        status: "fallback",
        outcome: "inconclusive",
        findingId,
        verifierJobId: null,
        factNodeId: null,
        error_codes: ["executor_unavailable"],
        reasons: [error.message],
        evaluation: {
          ok: false,
          outcome: "inconclusive",
          oracle_kind: validated.spec.expected_oracle.kind,
          verified_attack_sha256: null,
          verified_control_sha256: null,
          differential_digest: null,
          error_codes: ["executor_unavailable"],
          reasons: [error.message],
          expected_summary: `oracle=${validated.spec.expected_oracle.kind}`,
          actual_summary: "executor_unavailable",
          attempted_refutation: [],
        },
        fact: null,
        enteredProvisioning,
      };
    }
    throw error;
  }

  if (
    !verified.ok
    || !verified.fact
    || verified.evaluation.outcome !== "supports"
    || !isQualifiedPlatformVerifierFact(factToQualificationRow(verified.fact), { originJobId })
  ) {
    const status = rejectStatusForErrorCodes(verified.evaluation.error_codes);
    let nextAttemptId: string | undefined;
    if (status === "fallback" && enteredProvisioning && !deps?.persistAndFinalize) {
      const handedOff = await sql.begin(async (txRaw) => {
        return handoffDeterministicFallbackAttempt(asSqlExecutor(txRaw), {
          jobId,
          attemptId,
          reason: "deterministic_verify_fallback",
          outcome: { outcome: verified.evaluation.outcome },
        });
      });
      if (!handedOff) return skipped(verified.evaluation);
      nextAttemptId = String(handedOff.id);
    }
    return {
      settled: false,
      status,
      outcome: verified.evaluation.outcome,
      findingId,
      verifierJobId,
      factNodeId: null,
      error_codes: verified.evaluation.error_codes,
      reasons: verified.evaluation.reasons,
      evaluation: verified.evaluation,
      fact: null,
      enteredProvisioning,
      ...(nextAttemptId ? { nextAttemptId } : {}),
    };
  }

  const entered = await (deps?.enterRunning ?? enterDeterministicVerifyRunning)(jobId, attemptId);
  if (!entered) return skipped(verified.evaluation);

  const summary = summarizePlatformVerifierFact(verified.fact);
  const persisted = await (deps?.persistAndFinalize ?? defaultPersistAndFinalize)({
    job,
    finding,
    fact: verified.fact,
    summary,
  });
  if (!persisted.settled) {
    throw new Error(`deterministic verify job ${jobId} entered running but persistAndFinalize returned unsettled`);
  }

  return {
    settled: true,
    status: "succeeded",
    outcome: "supports",
    findingId,
    verifierJobId,
    factNodeId: persisted.factNodeId,
    error_codes: [],
    reasons: [],
    evaluation: verified.evaluation,
    fact: verified.fact,
  };
}
