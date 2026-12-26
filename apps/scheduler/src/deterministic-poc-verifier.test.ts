import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  DeterministicPocSpec,
  DeterministicRunObservation,
  EmitFindingDirectPayload,
  FindingImpact,
  PLATFORM_VERIFIER_SOURCE_ROLE,
  repairFeedbackFromControlRejection,
} from "@deepsonar/shared-types";
import { ControlInputError } from "./control-input.js";
import {
  assertNormalizedFindingCandidateGate,
  evaluateFindingCandidateEvidenceGate,
  evaluateImpactForConfirm,
  isLocatableEvidenceRef,
  isSeverityRationaleGrounded,
  normalizeFindingImpact,
  resolveGroundedObservedImpact,
} from "./finding-impact.js";
import {
  buildPlatformVerifierFact,
  evaluateDeterministicOracle,
  isDeterministicMediumFastTrackEligible,
  isQualifiedPlatformVerifierFact,
  isTautologicalOraclePattern,
  persistPlatformVerifierFact,
  runManagedDeterministicVerification,
  toDeterministicEvidenceCanvasNodeRow,
  validateDeterministicPocSpec,
  type DeterministicRunPair,
  type ManagedDeterministicExecutor,
} from "./deterministic-poc-verifier.js";
import {
  buildEvidenceSnapshot,
  evaluateConfirmGate,
  evaluateFindingFactGate,
  projectVerifyEvidenceForPrompt,
} from "./verify.js";
import { controlRuntimeRejection } from "./domains/platform-api/repair.js";
import { createEventIngestionSideEffectApplication } from "./domains/event-ingestion/side-effects.js";
import { DEFAULT_FINDING_PROTOCOL } from "./finding-protocol.js";

const FINDING_ID = "00000000-0000-4000-8000-000000004401";
const ORIGIN_JOB_ID = "00000000-0000-4000-8000-000000004402";
const VERIFIER_JOB_ID = "00000000-0000-4000-8000-000000004403";
const REVIEW_JOB_ID = "00000000-0000-4000-8000-000000004404";
const PROJECT_ID = "00000000-0000-4000-8000-000000004405";
const CANVAS_ID = "canvas-p4-deterministic";
const FACT_UUID = "00000000-0000-4000-8000-000000004406";
const SUBJECT_REV = "app@rev-2026-p4";

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function makeObservation(input: {
  label: string;
  body: string;
  exit_code: number;
  status_code?: number;
  stderr?: string;
  logcat?: string;
  trace_output?: string;
  oast_receipts?: Array<{ channel: "dns" | "http" | "callback_ipc" | "custom_managed"; token: string; received_at: string }>;
  tamperObservedSha?: string;
  authorization_verified?: boolean;
}) {
  const digest = sha256Hex(`${input.label}:${input.body}:${input.stderr ?? ""}:${input.logcat ?? ""}`);
  return {
    exit_code: input.exit_code,
    ...(input.status_code !== undefined ? { status_code: input.status_code } : {}),
    stdout: input.body,
    stderr: input.stderr ?? "",
    ...(input.logcat !== undefined ? { logcat: input.logcat } : {}),
    ...(input.trace_output !== undefined ? { trace_output: input.trace_output } : {}),
    ...(input.oast_receipts ? { oast_receipts: input.oast_receipts } : {}),
    artifact_uri: `jobs/${VERIFIER_JOB_ID}/attempts/1/${input.label}.log`,
    artifact_sha256: digest,
    observed_sha256: input.tamperObservedSha ?? digest,
    authorization_verified: input.authorization_verified ?? true,
    runtime_digest: `sha256:${"c".repeat(64)}`,
    duration_ms: 42,
  };
}

function basePolicy(overrides: Record<string, unknown> = {}) {
  return {
    findingId: FINDING_ID,
    subjectRevision: SUBJECT_REV,
    allowedRuntimeImageKeys: ["deepsonar-audit", "deepsonar-kali-minimal", "deepsonar-mobile", "deepsonar-reverse"],
    allowedTargetScopes: ["http://127.0.0.1:8080", "pkg://com.example.demo", "bin://target-parser"],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. observed_impact vs potential_impact 拆分与定级/确认门隔离测试
// ---------------------------------------------------------------------------

test("observed_impact 与 potential_impact 拆分：确认门与 severity_rationale 只采信实证影响", () => {
  const parsed = FindingImpact.parse({
    attacker_entry: "普通已登录用户携带另一租户订单号",
    victim_resource: "租户 B 订单详情接口",
    observed_impact: "本轮实测读取到租户 B 订单 #9001 的完整收货地址与金额",
    potential_impact: "若结合未验证的内部管理接口，理论上可能篡改全站结算配置",
    severity_rationale: "基于本轮实测读取到租户 B 订单 #9001 的完整收货地址与金额定级为中危，不把未验证的全站配置篡改计入严重度",
  });
  const normalized = normalizeFindingImpact(parsed);
  assert.equal(normalized?.observed_impact, parsed.observed_impact);
  assert.equal(normalized?.potential_impact, parsed.potential_impact);
  assert.equal(normalized?.severity_rationale, parsed.severity_rationale);
  assert.equal(resolveGroundedObservedImpact(normalized), parsed.observed_impact);
  assert.equal(isSeverityRationaleGrounded(normalized).ok, true);
  assert.equal(evaluateImpactForConfirm("security.vulnerability", normalized).ok, true);

  // 仅提供 potential_impact：绝不能通过确认门，且清晰报出缺少 observed_impact/impact_flow
  const potentialOnly = normalizeFindingImpact({
    attacker_entry: "普通用户",
    victim_resource: "管理后台",
    potential_impact: "若存在未验证的二次反序列化链，可能实现远程代码执行",
    severity_rationale: "若存在未验证的二次反序列化链，可能实现远程代码执行",
  });
  assert.equal(resolveGroundedObservedImpact(potentialOnly), null);
  assert.equal(isSeverityRationaleGrounded(potentialOnly).ok, false);
  const blocked = evaluateImpactForConfirm("security.vulnerability", potentialOnly);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.potential_only, true);
  assert.equal(blocked.severity_rationale_grounded, false);
  assert.ok(blocked.required_missing.includes("impact_flow"));
  assert.ok(blocked.required_missing.includes("observed_impact"));
  assert.ok(blocked.required_missing.includes("severity_rationale_grounded"));

  // 把未验证 potential_impact 原样复制到 observed_impact 或仅用 potential_impact 写 severity_rationale：必须拒绝
  const disguisedObserved = normalizeFindingImpact({
    observed_impact: "可能接管整个集群并窃取所有密钥",
    potential_impact: "可能接管整个集群并窃取所有密钥",
  });
  assert.equal(resolveGroundedObservedImpact(disguisedObserved), null);
  assert.equal(evaluateImpactForConfirm("security.vulnerability", disguisedObserved).ok, false);

  const ungroundedRationale = normalizeFindingImpact({
    observed_impact: "返回目标用户的公开昵称与邮箱后缀",
    potential_impact: "若目标同时开启未验证的 SSO 回调，理论上可接管管理员会话",
    severity_rationale: "若目标同时开启未验证的 SSO 回调，理论上可接管管理员会话，因此定级为严重",
  });
  assert.equal(isSeverityRationaleGrounded(ungroundedRationale).ok, false);
  const rationaleBlocked = evaluateImpactForConfirm("security.vulnerability", ungroundedRationale);
  assert.equal(rationaleBlocked.ok, false);
  assert.ok(rationaleBlocked.required_missing.includes("severity_rationale_grounded"));
});

// ---------------------------------------------------------------------------
// 2. emit_finding 候选质量门禁：拒绝 → RepairFeedback → 修正 → 接受（不中止 Job）
// ---------------------------------------------------------------------------

test("emit_finding 拒绝→RepairFeedback→修正→接受完整同会话闭环（不中止当前 Job）", async () => {
  // 先验证可定位句柄判定（100% 域无关）
  assert.equal(isLocatableEvidenceRef(FACT_UUID), true);
  assert.equal(isLocatableEvidenceRef("shared://project/poc/asan-crash.log"), true);
  assert.equal(isLocatableEvidenceRef("src/parser/frame.cc:142"), true);
  assert.equal(isLocatableEvidenceRef("0x4012a0@libnative.so"), true);
  assert.equal(isLocatableEvidenceRef("sha256:" + "a".repeat(64)), true);
  assert.equal(isLocatableEvidenceRef("todo_or_fixme_comment"), false);
  assert.equal(isLocatableEvidenceRef("line_hit_only"), false);
  assert.equal(isLocatableEvidenceRef("dangerous_function_presence"), false);
  assert.equal(isLocatableEvidenceRef("none"), false);

  // 通过真实 side-effects applySideEffects 跑完整闭环（内存 fake tx）
  const insertedFindings: Array<Record<string, unknown>> = [];
  const jobState = {
    id: ORIGIN_JOB_ID,
    project_id: PROJECT_ID,
    canvas_id: CANVAS_ID,
    type: "audit",
    status: "running",
    agent_snapshot_json: {
      name: "audit",
      role_kind: "role",
      platform_tools: ["emit_finding", "mark_job_done"],
    },
  };
  const fakeTx = Object.assign(
    (parts: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]): unknown => {
      if (!Array.isArray(parts)) return parts;
      const query = parts.join("?").replace(/\s+/gu, " ").trim();
      if (query.startsWith("SELECT * FROM jobs WHERE id =")) return Promise.resolve([jobState]);
      if (query.startsWith("SELECT type FROM events")) return Promise.resolve([]);
      if (query.startsWith("SELECT target_json FROM canvases")) return Promise.resolve([{ target_json: {} }]);
      if (query.startsWith("SELECT id, source_digest FROM findings")) return Promise.resolve([]);
      if (query.startsWith("INSERT INTO artifacts")) return Promise.resolve([{ id: "00000000-0000-4000-8000-000000004499" }]);
      if (query.startsWith("INSERT INTO findings")) {
        const row = { id: FINDING_ID, ...(values[0] as Record<string, unknown>) };
        insertedFindings.push(row);
        return Promise.resolve([row]);
      }
      if (query.startsWith("SELECT id, canvas_id, x, y FROM canvas_nodes")) {
        return Promise.resolve([{ id: "00000000-0000-4000-8000-000000004498", canvas_id: CANVAS_ID, x: 0, y: 0 }]);
      }
      if (query.startsWith("SELECT COUNT(*)::int AS count FROM canvas_nodes")) return Promise.resolve([{ count: 0 }]);
      if (query.startsWith("INSERT INTO canvas_nodes")) return Promise.resolve([{ id: "00000000-0000-4000-8000-000000004497" }]);
      return Promise.resolve([]);
    },
    { json: (value: unknown) => value },
  );

  const sideEffects = createEventIngestionSideEffectApplication({
    findingVerification: {
      isSeverityInVerifyScope: () => false,
      evaluateAnalysisCompleteGate: async () => ({ ok: true, blockers: [], problems: [] }),
      evaluateFollowup: async () => undefined,
      attachVerificationEvidence: async () => true,
      buildVerificationFollowupPayload: () => null,
    },
    rulesForProject: async () => ({
      maxIntentsPerDecision: 4,
      maxFollowupsPerJob: 4,
      maxHubRounds: 6,
      minVerifySeverity: "medium",
      auditTimeoutSec: 3600,
    }),
    rolesForProject: async () => [],
    resolveAgentSnapshotForJob: async () => ({ name: "audit", role_kind: "role", platform_tools: ["emit_finding"] } as never),
    recordJobSharedAssets: async () => undefined,
    fixedPriorityForJob: () => 0,
    insertEdgeIfAbsent: async () => undefined,
    insertEdgesIfAbsentBatch: async () => undefined,
    findingProtocolForJob: async () => DEFAULT_FINDING_PROTOCOL,
    finalizeJob: async () => undefined,
  });

  // 步骤 A：缺少 evidence_refs 的 security.vulnerability 提案被拒 → 返回可修正 ControlInputError → 映射为 RepairFeedback
  const badNoEvidencePayload = EmitFindingDirectPayload.parse({
    title: "订单查询端点存在跨租户越权读取",
    profile: "security.vulnerability",
    severity: "medium",
    location: "src/orders/controller.ts:84",
    summary: "在未校验租户归属的条件下直接根据路径参数 orderId 查询订单记录并返回完整 JSON 响应。",
  });
  let firstError: unknown;
  try {
    await sideEffects.applySideEffects(fakeTx as never, ORIGIN_JOB_ID, "finding", badNoEvidencePayload, {
      jobStatusAtLock: "running",
      eventId: "00000000-0000-4000-8000-000000004411",
    });
  } catch (err) {
    firstError = err;
  }
  assert.ok(firstError instanceof ControlInputError, "缺少证据应抛出可修正 ControlInputError");
  assert.equal(firstError.code, "finding_evidence_insufficient");
  assert.equal(firstError.retryable, true);
  assert.equal(jobState.status, "running", "单次拒绝绝不得中止当前 Job");
  assert.equal(insertedFindings.length, 0);

  const httpBody1 = controlRuntimeRejection({
    operation: "emit_finding",
    code: firstError.code,
    message: firstError.message,
    retryable: firstError.retryable,
    statusCode: firstError.retryable ? 422 : 409,
    path: firstError.path,
    details: firstError.details,
    idempotencyKey: "00000000-0000-4000-8000-000000004411",
  });
  assert.equal(httpBody1.accepted, false);
  assert.equal(httpBody1.retryable, true);
  assert.equal(httpBody1.repair.category, "model_correctable");
  assert.equal(httpBody1.repair.code, "finding_evidence_insufficient");
  assert.equal(httpBody1.repair.path, "evidence_refs");
  assert.match(httpBody1.repair.next_action ?? "", /Idempotency-Key/);

  // 步骤 B：Agent 尝试只填弱信号占位符或只填 potential_impact → 再次返回可修正 RepairFeedback，Job 仍保持 running
  const weakAndPotentialPayload = EmitFindingDirectPayload.parse({
    title: "订单查询端点存在跨租户越权读取",
    profile: "security.vulnerability",
    severity: "high",
    location: "src/orders/controller.ts:84",
    summary: "在未校验租户归属的条件下直接根据路径参数 orderId 查询订单记录并返回完整 JSON 响应。",
    evidence_refs: ["src/orders/controller.ts:84"],
    impact: {
      potential_impact: "理论上如果管理员订单也在同一张表里，可能泄露管理员财务报表",
      severity_rationale: "理论上如果管理员订单也在同一张表里，可能泄露管理员财务报表",
    },
  });
  let secondError: unknown;
  try {
    await sideEffects.applySideEffects(fakeTx as never, ORIGIN_JOB_ID, "finding", weakAndPotentialPayload, {
      jobStatusAtLock: "running",
      eventId: "00000000-0000-4000-8000-000000004412",
    });
  } catch (err) {
    secondError = err;
  }
  assert.ok(secondError instanceof ControlInputError);
  assert.equal(secondError.code, "finding_impact_ungrounded");
  assert.equal(secondError.retryable, true);
  assert.equal(jobState.status, "running");
  const repair2 = repairFeedbackFromControlRejection({
    operation: "emit_finding",
    code: secondError.code,
    message: secondError.message,
    retryable: secondError.retryable,
    path: secondError.path,
    details: secondError.details,
  });
  assert.equal(repair2.category, "model_correctable");
  assert.equal(repair2.path, "impact.observed_impact");
  assert.match(repair2.next_action ?? "", /observed_impact/);

  // 步骤 C：Agent 按 RepairFeedback 补齐可定位实证证据与 observed_impact → 同会话修正并被接受
  const repairedPayload = EmitFindingDirectPayload.parse({
    title: "订单查询端点存在跨租户越权读取",
    profile: "security.vulnerability",
    severity: "medium",
    location: "src/orders/controller.ts:84",
    summary: "在未校验租户归属的条件下直接根据路径参数 orderId 查询订单记录并返回完整 JSON 响应。",
    evidence_refs: [FACT_UUID, "shared://project/orders/idor-diff.http"],
    impact: {
      attacker_entry: "普通已登录租户 A 会话",
      victim_resource: "租户 B 订单详情接口",
      observed_impact: "使用租户 A 会话访问 /api/orders/9001 返回 HTTP 200 及租户 B 订单明细",
      potential_impact: "若批量遍历递增 orderId，可能导出全库历史订单",
      severity_rationale: "按本轮实测读取租户 B 订单明细（observed_impact）定级为中危",
    },
  });
  await sideEffects.applySideEffects(fakeTx as never, ORIGIN_JOB_ID, "finding", repairedPayload, {
    jobStatusAtLock: "running",
    eventId: "00000000-0000-4000-8000-000000004413",
  });
  assert.equal(jobState.status, "running");
  assert.equal(insertedFindings.length, 1);
  assert.deepEqual(insertedFindings[0].evidence_refs_json, [FACT_UUID, "shared://project/orders/idor-diff.http"]);
  assert.equal(
    ((insertedFindings[0].raw_json as Record<string, unknown>).impact as Record<string, unknown>).observed_impact,
    repairedPayload.impact!.observed_impact,
  );

  // 非 security.vulnerability profile（如 general）不受此门禁拦截，保持通用任务兼容
  const generalGate = evaluateFindingCandidateEvidenceGate({
    profile: "general",
    title: "常规架构观察",
    summary: "通用非漏洞记录可不含漏洞实证引用，直接通过候选门禁。",
    evidence_refs: [],
  });
  assert.equal(generalGate.ok, true);

  // 弱信号占位符被明确拦截
  assert.throws(
    () =>
      assertNormalizedFindingCandidateGate({
        profile: "security.vulnerability",
        title: "发现疑似危险函数调用",
        summary: "仅发现 TODO 注释与危险函数存在，尚未确认是否可达或能否触发。",
        evidence_refs: ["todo_or_fixme_comment", "line_hit_only"],
      }),
    (error: unknown) => error instanceof ControlInputError && error.code === "finding_evidence_insufficient",
  );

  // 步骤 D（审查回归）：空 evidence_refs + 恒真/缺对照组/effect=unknown 的伪造 deterministic_poc 必须被拒并返回可修正 RepairFeedback，
  // 修正为合法 deterministic_poc 后才被接受，绝不绕过证据与弱信号门禁
  for (const badPoc of [
    {
      // 缺少 control_baseline + 恒真正则 .*
      runtime_image_key: "deepsonar-audit",
      subject_revision: SUBJECT_REV,
      replay_command: { argv: ["echo", "ok"] },
      expected_oracle: { kind: "log_pattern" as const, pattern: ".*", match_mode: "regex" as const, stream: "stdout" as const, must_not_match_control: true },
    },
    {
      // effect_state = unknown 严禁自动重放
      runtime_image_key: "deepsonar-audit",
      subject_revision: SUBJECT_REV,
      replay_command: { argv: ["replay-http", "--attack"] },
      expected_oracle: { kind: "differential_response" as const, attack_must_contain: "SECRET_ORDER_9001" },
      control_baseline: { description: "benign", replay_command: { argv: ["replay-http", "--benign"] } },
      effect_state: "unknown" as const,
    },
    {
      // replay_policy = never 严禁自动重放
      runtime_image_key: "deepsonar-audit",
      subject_revision: SUBJECT_REV,
      replay_command: { argv: ["replay-http", "--attack"] },
      expected_oracle: { kind: "differential_response" as const, attack_must_contain: "SECRET_ORDER_9001" },
      control_baseline: { description: "benign", replay_command: { argv: ["replay-http", "--benign"] } },
      replay_policy: "never" as const,
    },
  ]) {
    const badPocPayload = EmitFindingDirectPayload.parse({
      title: "尝试用伪造 deterministic_poc 绕过证据门禁",
      profile: "security.vulnerability",
      severity: "medium",
      summary: "仅发现 TODO 注释与危险函数存在，企图用缺少对照组或恒真的 deterministic_poc 绕过门禁。",
      deterministic_poc: badPoc,
    });
    let pocErr: unknown;
    try {
      await sideEffects.applySideEffects(fakeTx as never, ORIGIN_JOB_ID, "finding", badPocPayload, {
        jobStatusAtLock: "running",
        eventId: "00000000-0000-4000-8000-000000004414",
      });
    } catch (err) {
      pocErr = err;
    }
    assert.ok(pocErr instanceof ControlInputError, "伪造/恒真 deterministic_poc 必须被拒绝");
    assert.equal(pocErr.code, "finding_evidence_insufficient");
    assert.equal(pocErr.path, "deterministic_poc");
    assert.equal(pocErr.retryable, true);
    assert.equal(jobState.status, "running", "拒绝伪造 deterministic_poc 不得中止当前 Job");
    const pocRepair = repairFeedbackFromControlRejection({
      operation: "emit_finding",
      code: pocErr.code,
      message: pocErr.message,
      retryable: pocErr.retryable,
      path: pocErr.path,
      details: pocErr.details,
    });
    assert.equal(pocRepair.category, "model_correctable");
    assert.equal(pocRepair.path, "deterministic_poc");
    const expectedObj = pocRepair.expected as Record<string, unknown> | undefined;
    assert.ok(Array.isArray(expectedObj?.error_codes) && expectedObj.error_codes.length > 0);
    assert.ok(Array.isArray(expectedObj?.reasons) && expectedObj.reasons.length > 0);
  }

  // 修正为完整合法且含独立阴性对照的 deterministic_poc 与实证影响后被同会话接受
  const repairedPocPayload = EmitFindingDirectPayload.parse({
    title: "合法 deterministic_poc 修正后同会话接受",
    profile: "security.vulnerability",
    severity: "medium",
    summary: "通过受控差分复现规范并携带独立阴性对照验证跨租户订单泄露问题，满足托管复现契约。",
    impact: {
      observed_impact: "受控差分复现使用租户 A 会话返回 HTTP 200 与租户 B 订单明细，匿名对照返回 HTTP 403。",
    },
    deterministic_poc: {
      runtime_image_key: "deepsonar-audit",
      subject_revision: SUBJECT_REV,
      replay_command: { argv: ["replay-http", "--case", "tenant-a-order-9001.req"] },
      expected_oracle: {
        kind: "differential_response",
        attack_status_code: 200,
        control_status_code: 403,
        attack_must_contain: "TENANT_B_SECRET_ORDER_9001",
      },
      control_baseline: {
        description: "匿名会话对照返回 403",
        replay_command: { argv: ["replay-http", "--case", "anon-order-9001.req"] },
      },
    },
  });
  await sideEffects.applySideEffects(fakeTx as never, ORIGIN_JOB_ID, "finding", repairedPocPayload, {
    jobStatusAtLock: "running",
    eventId: "00000000-0000-4000-8000-000000004415",
  });
  assert.equal(insertedFindings.length, 2);
});

test("emit_finding 覆盖三类安全 profile、拒绝省略 impact、附带非阻塞纯计数 Skill 指针且停止 CVSS 覆盖显式 severity", async () => {
  const { freezeJobSkillCatalog, persistSkillSourceManifest } = await import("./job-skill-catalog.js");
  const { setSharedAssetBlobStoreForTests } = await import("./blob-store/index.js");
  const { contentHashOf } = await import("./skill-sources.js");

  const blobs = new Map<string, Buffer>();
  setSharedAssetBlobStoreForTests({
    async put(uri: string, bytes: Buffer) { blobs.set(uri, Buffer.from(bytes)); },
    async get(uri: string) {
      const data = blobs.get(uri);
      if (!data) throw new Error("missing");
      return data;
    },
    async exists(uri: string) { return blobs.has(uri); },
    async delete(uri: string) { blobs.delete(uri); },
  } as never);

  try {
    const modules = [{
      id: "skill:secret-internal-module-name",
      kind: "skill" as const,
      plugin: "secret-plugin",
      name: "secret-module-name",
      description: "secret module free text must never appear in RepairFeedback",
      files: { "SKILL.md": "# secret skill body" },
    }];
    const contentHash = contentHashOf(modules);
    const catalogDb = (parts: TemplateStringsArray) => {
      const sqlText = parts.join("?");
      if (sqlText.includes("INSERT INTO shared_asset_blobs")) return Promise.resolve([]);
      if (sqlText.includes("FROM skill_sources")) {
        return Promise.resolve([{
          id: "00000000-0000-4000-8000-000000008801",
          source_instance_id: "00000000-0000-4000-8000-000000008802",
          name: "secret-source-name",
          enabled: true,
          trust_status: "trusted",
          last_commit_sha: "abc1234",
          last_content_hash: contentHash,
          module_count: 1,
          catalog_snapshot_hash: manifestHash,
          revocation_epoch: "0",
          project_revocation_epoch: "0",
          synced_at: new Date().toISOString(),
          source_update_pending: false,
        }]);
      }
      return Promise.resolve([]);
    };
    const manifestHash = await persistSkillSourceManifest(catalogDb as never, {
      sourceId: "00000000-0000-4000-8000-000000008801",
      commitSha: "abc1234",
      catalog: modules,
    });
    const frozenCatalog = await freezeJobSkillCatalog(catalogDb as never, PROJECT_ID);

    const insertedFindings: Array<Record<string, unknown>> = [];
    const jobState: Record<string, unknown> = {
      id: ORIGIN_JOB_ID,
      project_id: PROJECT_ID,
      canvas_id: CANVAS_ID,
      type: "audit",
      status: "running",
      agent_snapshot_json: {
        name: "audit",
        role_kind: "role",
        platform_tools: ["emit_finding", "search_skills", "pull_skill", "mark_job_done"],
        job_skill_catalog: frozenCatalog,
      },
    };
    const fakeTx = Object.assign(
      (parts: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]): unknown => {
        if (!Array.isArray(parts)) return parts;
        const query = parts.join("?").replace(/\s+/gu, " ").trim();
        if (query.startsWith("SELECT * FROM jobs WHERE id =")) return Promise.resolve([jobState]);
        if (query.startsWith("SELECT type FROM events")) return Promise.resolve([]);
        if (query.startsWith("SELECT target_json FROM canvases")) return Promise.resolve([{ target_json: {} }]);
        if (query.startsWith("SELECT id, source_digest FROM findings")) return Promise.resolve([]);
        if (query.startsWith("INSERT INTO artifacts")) return Promise.resolve([{ id: "00000000-0000-4000-8000-000000004599" }]);
        if (query.startsWith("INSERT INTO findings")) {
          const row = { id: FINDING_ID, ...(values[0] as Record<string, unknown>) };
          insertedFindings.push(row);
          return Promise.resolve([row]);
        }
        if (query.startsWith("SELECT id, canvas_id, x, y FROM canvas_nodes")) {
          return Promise.resolve([{ id: "00000000-0000-4000-8000-000000004598", canvas_id: CANVAS_ID, x: 0, y: 0 }]);
        }
        if (query.startsWith("SELECT COUNT(*)::int AS count FROM canvas_nodes")) return Promise.resolve([{ count: 0 }]);
        if (query.startsWith("INSERT INTO canvas_nodes")) return Promise.resolve([{ id: "00000000-0000-4000-8000-000000004597" }]);
        return Promise.resolve([]);
      },
      { json: (value: unknown) => value },
    );
    const sideEffects = createEventIngestionSideEffectApplication({
      findingVerification: {
        isSeverityInVerifyScope: () => false,
        evaluateAnalysisCompleteGate: async () => ({ ok: true, blockers: [], problems: [] }),
        evaluateFollowup: async () => undefined,
        attachVerificationEvidence: async () => true,
        buildVerificationFollowupPayload: () => null,
      },
      rulesForProject: async () => ({
        maxIntentsPerDecision: 4,
        maxFollowupsPerJob: 4,
        maxHubRounds: 6,
        minVerifySeverity: "medium",
        auditTimeoutSec: 3600,
      }),
      rolesForProject: async () => [],
      resolveAgentSnapshotForJob: async () => jobState.agent_snapshot_json as never,
      recordJobSharedAssets: async () => undefined,
      fixedPriorityForJob: () => 0,
      insertEdgeIfAbsent: async () => undefined,
      insertEdgesIfAbsentBatch: async () => undefined,
      findingProtocolForJob: async () => DEFAULT_FINDING_PROTOCOL,
      finalizeJob: async () => undefined,
    });

    // 1. 三类安全 profile 均拒绝省略 impact，并返回非阻塞纯计数 Skill 指针（零自由文本）。
    for (const profile of ["security.vulnerability", "security.misconfig", "security.secret"] as const) {
      let err: unknown;
      try {
        await sideEffects.applySideEffects(
          fakeTx as never,
          ORIGIN_JOB_ID,
          "finding",
          EmitFindingDirectPayload.parse({
            title: `${profile} 缺少实证影响`,
            profile,
            severity: "medium",
            location: "src/config/app.ts:12",
            summary: "该安全发现只提供了文件位置但完全省略 impact，应触发可修正 RepairFeedback。",
            evidence_refs: ["src/config/app.ts:12"],
          }),
          { jobStatusAtLock: "running", eventId: "00000000-0000-4000-8000-000000004501" },
        );
      } catch (caught) {
        err = caught;
      }
      assert.ok(err instanceof ControlInputError, `${profile} 省略 impact 必须被拒`);
      assert.equal(err.code, "finding_impact_ungrounded");
      assert.equal(err.path, "impact.observed_impact");
      assert.equal(err.retryable, true);
      assert.equal(jobState.status, "running");
      const repair = repairFeedbackFromControlRejection({
        operation: "emit_finding",
        code: err.code,
        message: err.message,
        retryable: err.retryable,
        path: err.path,
        details: err.details,
      });
      const expected = repair.expected as Record<string, unknown>;
      assert.deepEqual(expected.optional_skill_reference, {
        source_count: 1,
        module_count: 1,
        tools: ["search_skills", "pull_skill"],
        blocking: false,
      });
      assert.doesNotMatch(JSON.stringify(repair), /secret-source-name|secret-module-name|secret module free text/);
    }

    // 2. security.misconfig / security.secret 缺 evidence_refs 同样被拒。
    for (const profile of ["security.misconfig", "security.secret"] as const) {
      const result = evaluateFindingCandidateEvidenceGate({
        profile,
        title: `${profile} 无证据引用`,
        summary: "缺少可定位 evidence_refs。",
        evidence_refs: [],
        impact: { observed_impact: "已观察到风险行为。" },
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.code, "finding_evidence_insufficient");
    }

    // 3. 盲审未授权工具、catalog_hash 篡改、跨项目时 fail closed 不附带 optional_skill_reference。
    const failClosedSnapshots = [
      { name: "blind", platform_tools: ["emit_finding"], job_skill_catalog: frozenCatalog },
      { name: "tampered", platform_tools: ["emit_finding", "search_skills"], job_skill_catalog: { ...frozenCatalog, catalog_hash: "0".repeat(64) } },
      { name: "wrong-project", platform_tools: ["emit_finding", "search_skills"], job_skill_catalog: { ...frozenCatalog, project_id: "00000000-0000-4000-8000-000000009999" } },
    ];
    for (const snap of failClosedSnapshots) {
      jobState.agent_snapshot_json = snap;
      let err: unknown;
      try {
        await sideEffects.applySideEffects(
          fakeTx as never,
          ORIGIN_JOB_ID,
          "finding",
          EmitFindingDirectPayload.parse({
            title: "fail-closed 指针校验",
            profile: "security.misconfig",
            severity: "low",
            summary: "缺少已实证 impact 时，未授权工具、哈希篡改或跨项目的外部技能目录均不得输出任何参考指针。",
            evidence_refs: ["src/config/app.ts:12"],
          }),
          { jobStatusAtLock: "running", eventId: "00000000-0000-4000-8000-000000004502" },
        );
      } catch (caught) {
        err = caught;
      }
      assert.ok(err instanceof ControlInputError);
      const expected = err.details?.expected as Record<string, unknown>;
      assert.equal(expected?.optional_skill_reference, undefined);
    }

    // 4. side-effects CVSS 解耦闭环：显式 low 不被 CVSS 3.1 5.3 (medium) 抬升；省略时回填 medium。
    jobState.agent_snapshot_json = { name: "audit", role_kind: "role", platform_tools: ["emit_finding"] };
    await sideEffects.applySideEffects(
      fakeTx as never,
      ORIGIN_JOB_ID,
      "finding",
      EmitFindingDirectPayload.parse({
        title: "显式 low 不被 CVSS 抬升",
        profile: "security.vulnerability",
        severity: "low",
        location: "src/info/banner.ts:1",
        summary: "低危版本响应头信息暴露，验证显式 low 不会被 CVSS 5.3 覆盖为 medium。",
        evidence_refs: ["src/info/banner.ts:1"],
        impact: { observed_impact: "响应头返回服务端软件版本号，未观测到敏感数据泄露。" },
        scoring: { standard: "CVSS", version: "3.1", vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:N/A:N" },
      }),
      { jobStatusAtLock: "running", eventId: "00000000-0000-4000-8000-000000004503" },
    );
    await sideEffects.applySideEffects(
      fakeTx as never,
      ORIGIN_JOB_ID,
      "finding",
      EmitFindingDirectPayload.parse({
        title: "省略 severity 时回填 CVSS",
        profile: "security.vulnerability",
        location: "src/info/banner.ts:2",
        summary: "未提供显式 severity 但提供了受支持 CVSS 向量时，应回填系统重算定级。",
        evidence_refs: ["src/info/banner.ts:2"],
        impact: { observed_impact: "响应头返回服务端软件版本号，未观测到敏感数据泄露。" },
        scoring: { standard: "CVSS", version: "3.1", vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:N/A:N" },
      }),
      { jobStatusAtLock: "running", eventId: "00000000-0000-4000-8000-000000004504" },
    );
    assert.equal(insertedFindings.length, 2);
    assert.equal(insertedFindings[0].severity, "low");
    assert.equal((insertedFindings[0].scoring_json as Record<string, unknown>).base_score, 5.3);
    assert.equal((insertedFindings[0].scoring_json as Record<string, unknown>).base_severity, "medium");
    assert.equal((insertedFindings[0].scoring_json as Record<string, unknown>).source, "system_recomputed");
    assert.equal(insertedFindings[1].severity, "medium");
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }
});

// ---------------------------------------------------------------------------
// 3. 4 类域无关预言机测试（C/C++ 崩溃、Web 差分、OAST 带外、移动 logcat）
// ---------------------------------------------------------------------------

test("域无关预言机 1：exit_code_crash（C/C++ ASan / 二进制崩溃 Seed）通过且投影为 platform_verifier Fact", async () => {
  const spec = DeterministicPocSpec.parse({
    runtime_image_key: "deepsonar-reverse",
    subject_revision: SUBJECT_REV,
    target_scope: "bin://target-parser",
    replay_command: { argv: ["./parser_asan", "--input", "seeds/crash_uaf.bin"] },
    expected_oracle: {
      kind: "exit_code_crash",
      expected_exit_codes: [134, 139],
      crash_signature_pattern: "ERROR: AddressSanitizer: heap-use-after-free",
      control_expected_exit_code: 0,
    },
    control_baseline: {
      description: "合法最小输入种子在同 ASan 二进制下正常退出 0 且无告警",
      replay_command: { argv: ["./parser_asan", "--input", "seeds/benign.bin"] },
    },
  });

  const executor: ManagedDeterministicExecutor = {
    async execute(): Promise<DeterministicRunPair> {
      return {
        attack: makeObservation({
          label: "asan-attack",
          body: "",
          stderr: "==1234==ERROR: AddressSanitizer: heap-use-after-free on address 0x602000000010",
          exit_code: 134,
        }),
        control: makeObservation({
          label: "asan-control",
          body: "parsed_ok=1\n",
          stderr: "",
          exit_code: 0,
        }),
      };
    },
  };

  const result = await runManagedDeterministicVerification({
    nodeId: "det-fact-crash",
    verifierJobId: VERIFIER_JOB_ID,
    rawSpec: spec,
    policy: basePolicy(),
    executor,
  });

  assert.equal(result.ok, true);
  assert.equal(result.evaluation.outcome, "supports");
  assert.ok(result.fact);
  assert.equal(result.fact.source_role, PLATFORM_VERIFIER_SOURCE_ROLE);
  assert.equal(result.fact.deterministic_verification.authorization_verified, true);
  assert.equal(isQualifiedPlatformVerifierFact(result.fact, { originJobId: ORIGIN_JOB_ID }), true);
  assert.equal(isQualifiedPlatformVerifierFact(result.fact), false, "缺失 originJobId 时必须 fail closed");
  assert.equal(result.fact.deterministic_verification.attack_exit_code, 134);
  assert.equal(result.fact.deterministic_verification.control_exit_code, 0);
  assert.ok(result.fact.attempted_refutation.length > 0);
});

test("域无关预言机 2：differential_response（Web HTTP 跨租户授权差分）", () => {
  const spec = DeterministicPocSpec.parse({
    runtime_image_key: "deepsonar-audit",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080/api/orders",
    replay_command: { argv: ["replay-http", "--case", "tenant-a-reads-tenant-b.req"] },
    expected_oracle: {
      kind: "differential_response",
      attack_status_code: 200,
      control_status_code: 403,
      attack_must_contain: "\"tenant_id\":\"tenant-b-secret-9001\"",
      control_must_not_contain: "\"tenant_id\":\"tenant-b-secret-9001\"",
      require_distinct_body_digest: true,
    },
    control_baseline: {
      description: "未授权匿名会话访问同一订单返回 403 且不含租户 B 字段",
      replay_command: { argv: ["replay-http", "--case", "anon-reads-tenant-b.req"] },
    },
  });

  const evalResult = evaluateDeterministicOracle(
    spec,
    {
      attack: makeObservation({
        label: "http-attack",
        exit_code: 0,
        status_code: 200,
        body: "{\"order_id\":9001,\"tenant_id\":\"tenant-b-secret-9001\",\"amount\":4200}",
      }),
      control: makeObservation({
        label: "http-control",
        exit_code: 0,
        status_code: 403,
        body: "{\"error\":\"forbidden\"}",
      }),
    },
    basePolicy(),
  );
  assert.equal(evalResult.ok, true);
  assert.equal(evalResult.outcome, "supports");
  assert.ok(evalResult.differential_digest);
});

test("域无关预言机 3：oast_receipt（带外回执 / 移动深链回调 / SSRF 托管回执）", () => {
  const managedToken = "ds-oast-9f8e7d6c5b4a";
  const spec = DeterministicPocSpec.parse({
    runtime_image_key: "deepsonar-kali-minimal",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080/webhook",
    replay_command: { argv: ["trigger-oast", "--token", managedToken] },
    expected_oracle: {
      kind: "oast_receipt",
      channel: "http",
      correlation_token: managedToken,
      min_receipts: 1,
      require_zero_control_receipts: true,
    },
    control_baseline: {
      description: "良性白名单地址请求不触发平台 OAST 回执",
      replay_command: { argv: ["trigger-oast", "--benign"] },
    },
  });

  const evalResult = evaluateDeterministicOracle(
    spec,
    {
      attack: makeObservation({
        label: "oast-attack",
        exit_code: 0,
        body: "dispatched",
        oast_receipts: [{ channel: "http", token: managedToken, received_at: "2026-12-24T12:00:00Z" }],
      }),
      control: makeObservation({
        label: "oast-control",
        exit_code: 0,
        body: "dispatched_benign",
        oast_receipts: [],
      }),
    },
    basePolicy({ managedOastTokens: [managedToken] }),
  );
  assert.equal(evalResult.ok, true);
  assert.equal(evalResult.outcome, "supports");

  // 若携带未经平台签发的外部/伪造 OAST token，则按越权 fail closed
  const forgedTokenCheck = validateDeterministicPocSpec(spec, basePolicy({ managedOastTokens: ["ds-other-token-9999"] }));
  assert.equal(forgedTokenCheck.ok, false);
  assert.ok(forgedTokenCheck.error_codes.includes("target_scope_out_of_bounds"));
});

test("域无关预言机 4：log_pattern（移动 Intent / logcat 回执与仿真 trace）", () => {
  const spec = DeterministicPocSpec.parse({
    runtime_image_key: "deepsonar-mobile",
    subject_revision: SUBJECT_REV,
    target_scope: "pkg://com.example.demo",
    replay_command: { argv: ["adb-replay", "am", "start", "-n", "com.example.demo/.ExportedBridge", "--es", "uri", "file:///data/data/com.example.demo/token"] },
    expected_oracle: {
      kind: "log_pattern",
      pattern: "EXPORTED_BRIDGE_LEAK_TOKEN=session_canary_8842",
      match_mode: "literal",
      stream: "logcat",
      must_not_match_control: true,
    },
    control_baseline: {
      description: "发送普通安全 https Intent 时 logcat 不出现 token 泄露行",
      replay_command: { argv: ["adb-replay", "am", "start", "-n", "com.example.demo/.ExportedBridge", "--es", "uri", "https://example.invalid/help"] },
    },
  });

  const evalResult = evaluateDeterministicOracle(
    spec,
    {
      attack: makeObservation({
        label: "mobile-attack",
        exit_code: 0,
        body: "Starting: Intent",
        logcat: "I/Bridge(4120): EXPORTED_BRIDGE_LEAK_TOKEN=session_canary_8842",
      }),
      control: makeObservation({
        label: "mobile-control",
        exit_code: 0,
        body: "Starting: Intent",
        logcat: "I/Bridge(4120): opened safe help link",
      }),
    },
    basePolicy(),
  );
  assert.equal(evalResult.ok, true);
  assert.equal(evalResult.outcome, "supports");
});

// ---------------------------------------------------------------------------
// 4. 防伪造恒真 PoC 负向测试（全部 fail closed）
// ---------------------------------------------------------------------------

test("防伪造预言机负向测试：恒真 exit 0、通配符、缺对照组、同命令对照、摘要篡改、越权范围与 effect=unknown 全部 fail closed", () => {
  assert.equal(isTautologicalOraclePattern(".*", "regex"), true);
  assert.equal(isTautologicalOraclePattern("ok", "literal"), true);
  assert.equal(isTautologicalOraclePattern("200", "literal"), true);

  // 1) Maker 企图把 exit 0 当成崩溃证明（schema + 校验双重拦截）
  const exitZeroSpec = {
    runtime_image_key: "deepsonar-audit",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080",
    replay_command: { argv: ["sh", "-c", "echo ok && exit 0"] },
    expected_oracle: { kind: "exit_code_crash", expected_exit_codes: [0] },
    control_baseline: { description: "baseline", replay_command: { argv: ["true"] } },
  };
  assert.equal(validateDeterministicPocSpec(exitZeroSpec, basePolicy()).ok, false);

  // 2) 恒真通配正则 `.*`
  const wildcardSpec = {
    runtime_image_key: "deepsonar-audit",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080",
    replay_command: { argv: ["echo", "anything"] },
    expected_oracle: { kind: "log_pattern", pattern: ".*", match_mode: "regex", stream: "stdout", must_not_match_control: true },
    control_baseline: { description: "baseline", replay_command: { argv: ["echo", "normal"] } },
  };
  const wildcardCheck = validateDeterministicPocSpec(wildcardSpec, basePolicy());
  assert.equal(wildcardCheck.ok, false);
  assert.ok(wildcardCheck.error_codes.includes("tautological_oracle"));

  // 3) 缺少阴性对照组 control_baseline
  const noControlSpec = {
    runtime_image_key: "deepsonar-audit",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080",
    replay_command: { argv: ["replay-http", "--attack"] },
    expected_oracle: { kind: "differential_response", attack_must_contain: "SENSITIVE_CANARY_DATA_42" },
  };
  const noControlCheck = validateDeterministicPocSpec(noControlSpec, basePolicy());
  assert.equal(noControlCheck.ok, false);
  assert.ok(noControlCheck.error_codes.includes("control_baseline_missing"));

  // 4) 对照组命令与触发组命令完全相同
  const sameCmdSpec = {
    ...noControlSpec,
    control_baseline: { description: "fake control", replay_command: { argv: ["replay-http", "--attack"] } },
  };
  const sameCmdCheck = validateDeterministicPocSpec(sameCmdSpec, basePolicy());
  assert.equal(sameCmdCheck.ok, false);
  assert.ok(sameCmdCheck.error_codes.includes("control_command_identical"));

  // 5) 越出冻结授权范围（未授权镜像 + 未授权目标）
  const outOfScopeSpec = {
    runtime_image_key: "untrusted-custom-image",
    subject_revision: SUBJECT_REV,
    target_scope: "http://169.254.169.254/latest/meta-data",
    replay_command: { argv: ["replay-http", "--attack"] },
    expected_oracle: { kind: "differential_response", attack_must_contain: "SENSITIVE_CANARY_DATA_42" },
    control_baseline: { description: "benign", replay_command: { argv: ["replay-http", "--benign"] } },
  };
  const scopeCheck = validateDeterministicPocSpec(outOfScopeSpec, basePolicy());
  assert.equal(scopeCheck.ok, false);
  assert.ok(scopeCheck.error_codes.includes("runtime_image_out_of_scope"));
  assert.ok(scopeCheck.error_codes.includes("target_scope_out_of_bounds"));

  // 6) effect_state=unknown / effect_pending / replay_policy=never 严禁自动重放
  for (const forbidden of [
    { effect_state: "unknown" as const, expectedCode: "replay_forbidden_effect_unknown" },
    { effect_state: "effect_pending" as const, expectedCode: "replay_forbidden_effect_unknown" },
    { replay_policy: "never" as const, expectedCode: "replay_policy_never" },
  ]) {
    const res = validateDeterministicPocSpec(
      {
        runtime_image_key: "deepsonar-audit",
        subject_revision: SUBJECT_REV,
        target_scope: "http://127.0.0.1:8080",
        replay_command: { argv: ["replay-http", "--attack"] },
        expected_oracle: { kind: "differential_response", attack_must_contain: "SENSITIVE_CANARY_DATA_42" },
        control_baseline: { description: "benign", replay_command: { argv: ["replay-http", "--benign"] } },
        ...("effect_state" in forbidden ? { effect_state: forbidden.effect_state } : {}),
        ...("replay_policy" in forbidden ? { replay_policy: forbidden.replay_policy } : {}),
      },
      basePolicy(),
    );
    assert.equal(res.ok, false);
    assert.ok(res.error_codes.includes(forbidden.expectedCode as never), `got ${JSON.stringify(res)}`);
  }

  // 7) 声明 SHA-256 与平台实测字节不符 → fail closed
  const validSpec = DeterministicPocSpec.parse({
    runtime_image_key: "deepsonar-audit",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080",
    replay_command: { argv: ["replay-http", "--attack"] },
    expected_oracle: { kind: "differential_response", attack_must_contain: "SENSITIVE_CANARY_DATA_42" },
    control_baseline: { description: "benign", replay_command: { argv: ["replay-http", "--benign"] } },
  });
  const tamperedEval = evaluateDeterministicOracle(
    validSpec,
    {
      attack: makeObservation({
        label: "tampered",
        exit_code: 0,
        body: "SENSITIVE_CANARY_DATA_42",
        tamperObservedSha: "f".repeat(64),
      }),
      control: makeObservation({ label: "clean", exit_code: 0, body: "denied" }),
    },
    basePolicy(),
  );
  assert.equal(tamperedEval.ok, false);
  assert.equal(tamperedEval.outcome, "inconclusive");
  assert.ok(tamperedEval.error_codes.includes("digest_missing_or_mismatch"));

  // 8) 对照组同样命中标记（恒真环境）→ fail closed
  const controlTriggeredEval = evaluateDeterministicOracle(
    validSpec,
    {
      attack: makeObservation({ label: "att", exit_code: 0, body: "SENSITIVE_CANARY_DATA_42_A" }),
      control: makeObservation({ label: "ctl", exit_code: 0, body: "SENSITIVE_CANARY_DATA_42_B" }),
    },
    basePolicy(),
  );
  assert.equal(controlTriggeredEval.ok, false);
  assert.equal(controlTriggeredEval.outcome, "inconclusive");
  assert.ok(controlTriggeredEval.error_codes.includes("control_baseline_triggered"));
});

// ---------------------------------------------------------------------------
// 5. Verify 流水线集成：中危确定性快车道 vs 高危独立核验边界 + Prompt 隔离
// ---------------------------------------------------------------------------

test("verify 流水线集成：中危确定性复现走快车道收口，高危坚持独立 review+test 双证边界", async () => {
  const spec = DeterministicPocSpec.parse({
    runtime_image_key: "deepsonar-audit",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080",
    replay_command: { argv: ["replay-http", "--attack"] },
    expected_oracle: {
      kind: "differential_response",
      attack_status_code: 200,
      control_status_code: 403,
      attack_must_contain: "TENANT_B_ORDER_9001",
    },
    control_baseline: {
      description: "无权会话对照返回 403",
      replay_command: { argv: ["replay-http", "--control"] },
    },
  });
  const observations: DeterministicRunPair = {
    attack: makeObservation({ label: "att", exit_code: 0, status_code: 200, body: "TENANT_B_ORDER_9001" }),
    control: makeObservation({ label: "ctl", exit_code: 0, status_code: 403, body: "forbidden" }),
  };
  const evaluation = evaluateDeterministicOracle(spec, observations, basePolicy());
  assert.equal(evaluation.ok, true);

  const verifierFact = buildPlatformVerifierFact({
    nodeId: "platform-verifier-node-1",
    findingId: FINDING_ID,
    verifierJobId: VERIFIER_JOB_ID,
    spec,
    observations,
    evaluation,
  });
  const nodeRow = toDeterministicEvidenceCanvasNodeRow(verifierFact);
  const snapshot = buildEvidenceSnapshot([nodeRow], ORIGIN_JOB_ID);
  assert.equal(snapshot.test.length, 1);
  assert.equal(snapshot.test[0].source_role, PLATFORM_VERIFIER_SOURCE_ROLE);

  // 中危洞 + 平台确定性复现 Fact + 实证 observed_impact → 免额外 LLM review 直接确认
  const mediumFinding = {
    id: FINDING_ID,
    job_id: ORIGIN_JOB_ID,
    profile: "security.vulnerability",
    severity: "medium",
    raw_json: {
      impact: {
        observed_impact: "租户 A 会话可直接读取租户 B 订单 9001",
        potential_impact: "若存在批量遍历可能泄露更多订单",
        severity_rationale: "基于本轮实测读取单条他租户订单（observed_impact）评为中危",
      },
      verification_state: { subject_revision: SUBJECT_REV },
    },
  };
  const mediumDecision = evaluateFindingFactGate(mediumFinding, snapshot, ORIGIN_JOB_ID);
  assert.equal(mediumDecision.strategy.ok, true, `中危确定性复现洞应支持快车道收口: ${JSON.stringify(mediumDecision.strategy)}`);
  assert.equal(mediumDecision.strategy.confirm_reason, "deterministic_platform_verifier_fast_track_passed");
  assert.equal(
    isDeterministicMediumFastTrackEligible({
      findingProfile: "security.vulnerability",
      findingSeverity: "medium",
      facts: snapshot.test,
      originJobId: ORIGIN_JOB_ID,
      findingId: FINDING_ID,
      subjectRevision: SUBJECT_REV,
    }),
    true,
  );

  // 高危洞仅凭平台确定性复现 Fact（缺少独立 review）→ 仍保持独立核验边界，不得跳过 independent_review
  const highFinding = { ...mediumFinding, severity: "high" };
  const highBlocked = evaluateFindingFactGate(highFinding, snapshot, ORIGIN_JOB_ID);
  assert.equal(highBlocked.strategy.ok, false);
  assert.ok(highBlocked.strategy.required_missing.includes("independent_review"));

  // 高危洞补齐独立 review 后正常确认
  const reviewRow = {
    id: "independent-review-node-1",
    job_id: REVIEW_JOB_ID,
    job_type: "review",
    job_status: "succeeded",
    title: "independent review",
    body_json: {
      verification: {
        finding_id: FINDING_ID,
        evidence_kind: "review",
        outcome: "supports",
        subject_revision: SUBJECT_REV,
        expected: "按租户隔离订单",
        actual: "缺少 tenant_id 过滤条件",
        attempted_refutation: ["核对中间件和 SQL 视图，均无租户过滤"],
      },
    },
  };
  const highWithReview = evaluateFindingFactGate(
    highFinding,
    buildEvidenceSnapshot([reviewRow, nodeRow], ORIGIN_JOB_ID),
    ORIGIN_JOB_ID,
  );
  assert.equal(highWithReview.strategy.ok, true);

  // 中危洞若仅有 potential_impact（无 observed_impact）即使确定性复现通过也不得确认
  const mediumPotentialOnly = {
    ...mediumFinding,
    raw_json: {
      impact: { potential_impact: "理论上可能造成更大泄露" },
      verification_state: { subject_revision: SUBJECT_REV },
    },
  };
  const blockedImpact = evaluateFindingFactGate(mediumPotentialOnly, snapshot, ORIGIN_JOB_ID);
  assert.equal(blockedImpact.strategy.ok, false);
  assert.ok(blockedImpact.strategy.required_missing.includes("observed_impact"));

  // Verify Prompt 投影只透出白名单客观字段，不泄露 Maker 自述
  const projected = projectVerifyEvidenceForPrompt(snapshot);
  const projectedTest = (projected.test as Array<Record<string, unknown>>)[0];
  assert.equal(projectedTest.source_role, PLATFORM_VERIFIER_SOURCE_ROLE);
  assert.equal((projectedTest.deterministic_verification as Record<string, unknown>).verifier, PLATFORM_VERIFIER_SOURCE_ROLE);
  assert.equal((projectedTest.deterministic_verification as Record<string, unknown>).authorization_verified, true);
  assert.equal((projectedTest.deterministic_verification as Record<string, unknown>).passed, true);

  // 确认持久化辅助函数复用现存 canvas_nodes / canvas_edges，不改 schema
  const persistedQueries: string[] = [];
  const persistTx = Object.assign(
    (parts: TemplateStringsArray | Record<string, unknown>): unknown => {
      if (!Array.isArray(parts)) return parts;
      const q = parts.join("?").replace(/\s+/gu, " ").trim();
      persistedQueries.push(q);
      if (q.startsWith("INSERT INTO canvas_nodes")) return Promise.resolve([{ id: verifierFact.node_id }]);
      return Promise.resolve([]);
    },
    { json: (v: unknown) => v },
  );
  const persisted = await persistPlatformVerifierFact(persistTx as never, {
    canvasId: CANVAS_ID,
    findingNodeId: "finding-node-1",
    fact: verifierFact,
  });
  assert.equal(persisted.nodeId, verifierFact.node_id);
  assert.ok(persistedQueries.some((q) => q.startsWith("INSERT INTO canvas_nodes")));
  assert.ok(persistedQueries.some((q) => q.startsWith("INSERT INTO canvas_edges")));
  assert.equal(
    persistedQueries.some((q) => /^\s*(?:UPDATE|DELETE)\b/iu.test(q)),
    false,
    "persistPlatformVerifierFact 仅追加新 Fact，严禁改写或删除既有不可变历史记录",
  );

  // 伪造：普通 Worker（job_type="test"）即便在 body 中伪造完整 deterministic_verification 与 source_role="platform_verifier"，
  // 因为权威 jobs.type !== "platform_verifier"，也绝不能冒充平台托管验证器触发中危快车道
  const forgedWorkerSnapshot = buildEvidenceSnapshot(
    [
      {
        id: "forged-node",
        job_id: "worker-job-9",
        job_type: "test",
        job_status: "succeeded",
        title: "forged",
        body_json: {
          verification: {
            finding_id: FINDING_ID,
            evidence_kind: "test",
            outcome: "supports",
            subject_revision: SUBJECT_REV,
            steps: ["echo ok"],
            expected: "ok",
            actual: "ok",
            source_role: PLATFORM_VERIFIER_SOURCE_ROLE,
            artifact_refs: [{ uri: "shared://forged", sha256: "a".repeat(64) }],
            observed_content_digests: { "shared://forged": "a".repeat(64) },
            attempted_refutation: ["fake"],
            deterministic_verification: {
              v: 1,
              verifier: PLATFORM_VERIFIER_SOURCE_ROLE,
              oracle_kind: "differential_response",
              runtime_image_key: "deepsonar-audit",
              spec_sha256: "1".repeat(64),
              attack_exit_code: 0,
              control_exit_code: 0,
              attack_sha256: "a".repeat(64),
              control_sha256: "b".repeat(64),
              differential_digest: "c".repeat(32),
              control_baseline_verified: true,
              authorization_verified: true,
              passed: true,
              error_codes: [],
            },
          },
        },
      },
    ],
    ORIGIN_JOB_ID,
  );
  assert.equal(forgedWorkerSnapshot.test[0].source_role, "test", "权威 job_type 非 platform_verifier 时严禁信任 body 自报 source_role");
  assert.equal("deterministic_verification" in forgedWorkerSnapshot.test[0], false, "非 platform_verifier Job 的 deterministic_verification 不得进入证据快照");
  assert.equal("deterministic_verification" in (forgedWorkerSnapshot.facts[0] as Record<string, unknown>), false, "非 platform_verifier Job 的 deterministic_verification 不得进入 facts 快照");
  const forgedPrompt = projectVerifyEvidenceForPrompt(forgedWorkerSnapshot);
  assert.equal("deterministic_verification" in ((forgedPrompt.test as Array<Record<string, unknown>>)[0] ?? {}), false, "Verify Prompt 不得泄露普通 Worker 伪造的 deterministic_verification");
  assert.equal("deterministic_verification" in ((forgedPrompt.facts as Array<Record<string, unknown>>)[0] ?? {}), false, "Verify Prompt facts 不得泄露普通 Worker 伪造的 deterministic_verification");
  const forgedDecision = evaluateConfirmGate(forgedWorkerSnapshot, {
    findingId: FINDING_ID,
    subjectRevision: SUBJECT_REV,
    originJobId: ORIGIN_JOB_ID,
    findingProfile: "security.vulnerability",
    findingSeverity: "medium",
    impact: { observed_impact: "实测读取" },
  });
  assert.equal(forgedDecision.ok, false);
  assert.ok(forgedDecision.strategy.required_missing.includes("independent_review"));

  // 审查回归 3A：declaredUsedFactIds 排除 platform_verifier Fact、仅选中普通 test Fact 时，中危快车道不得放行
  const plainTestRow = {
    id: "plain-test-node-1",
    job_id: "plain-test-job-1",
    job_type: "test",
    job_status: "succeeded",
    title: "plain test",
    body_json: {
      verification: {
        finding_id: FINDING_ID,
        evidence_kind: "test",
        outcome: "supports",
        subject_revision: SUBJECT_REV,
        steps: ["run check"],
        expected: "403",
        actual: "200",
        artifact_refs: [{ uri: "shared://plain/out.log", sha256: "d".repeat(64) }],
        observed_content_digests: { "shared://plain/out.log": "d".repeat(64) },
        attempted_refutation: ["tested benign control"],
      },
    },
  };
  const mixedSnapshot = buildEvidenceSnapshot([nodeRow, plainTestRow], ORIGIN_JOB_ID);
  const excludedFastTrack = evaluateConfirmGate(mixedSnapshot, {
    findingId: FINDING_ID,
    subjectRevision: SUBJECT_REV,
    originJobId: ORIGIN_JOB_ID,
    findingProfile: "security.vulnerability",
    findingSeverity: "medium",
    impact: { observed_impact: "实测读取租户 B 订单 9001" },
    declaredUsedFactIds: ["plain-test-node-1"],
  });
  assert.equal(excludedFastTrack.ok, false, "declaredUsedFactIds 排除 platform_verifier Fact 时不得跳过 independent_review");
  assert.ok(excludedFastTrack.strategy.required_missing.includes("independent_review"));

  // 审查回归 3B：盲 SSRF（oast_receipt）与同输出字节的崩溃（exit_code_crash）均应通过 isQualifiedPlatformVerifierFact 与中危快车道
  const blindToken = "ds-oast-blind-canary-7788";
  const blindSpec = DeterministicPocSpec.parse({
    runtime_image_key: "deepsonar-kali-minimal",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080/webhook",
    replay_command: { argv: ["trigger-blind-ssrf", "--token", blindToken] },
    expected_oracle: {
      kind: "oast_receipt",
      channel: "dns",
      correlation_token: blindToken,
      min_receipts: 1,
      require_zero_control_receipts: true,
    },
    control_baseline: {
      description: "良性域名不触发带外 DNS 回执，HTTP 响应体与触发组完全相同",
      replay_command: { argv: ["trigger-blind-ssrf", "--benign"] },
    },
  });
  const identicalBodySha = sha256Hex("identical-blind-response");
  const blindObs: DeterministicRunPair = {
    attack: {
      exit_code: 0,
      stdout: "accepted",
      stderr: "",
      oast_receipts: [{ channel: "dns", token: blindToken, received_at: "2026-12-24T12:30:00Z" }],
      artifact_uri: `jobs/${VERIFIER_JOB_ID}/attempts/1/blind-attack.log`,
      artifact_sha256: identicalBodySha,
      observed_sha256: identicalBodySha,
      authorization_verified: true,
      runtime_digest: `sha256:${"e".repeat(64)}`,
    },
    control: {
      exit_code: 0,
      stdout: "accepted",
      stderr: "",
      oast_receipts: [],
      artifact_uri: `jobs/${VERIFIER_JOB_ID}/attempts/1/blind-control.log`,
      artifact_sha256: identicalBodySha,
      observed_sha256: identicalBodySha,
      authorization_verified: true,
      runtime_digest: `sha256:${"e".repeat(64)}`,
    },
  };
  const blindEval = evaluateDeterministicOracle(blindSpec, blindObs, basePolicy({ managedOastTokens: [blindToken] }));
  assert.equal(blindEval.ok, true);
  const blindFact = buildPlatformVerifierFact({
    nodeId: "blind-oast-node-1",
    findingId: FINDING_ID,
    verifierJobId: VERIFIER_JOB_ID,
    spec: blindSpec,
    observations: blindObs,
    evaluation: blindEval,
  });
  assert.equal(isQualifiedPlatformVerifierFact(blindFact, { originJobId: ORIGIN_JOB_ID }), true, "盲 OAST 同响应字节时仍应通过平台验证资格");
  const blindConfirm = evaluateFindingFactGate(
    mediumFinding,
    buildEvidenceSnapshot([toDeterministicEvidenceCanvasNodeRow(blindFact)], ORIGIN_JOB_ID),
    ORIGIN_JOB_ID,
  );
  assert.equal(blindConfirm.strategy.ok, true, "盲 OAST 中危洞应支持确定性快车道确认");
  assert.equal(blindConfirm.strategy.confirm_reason, "deterministic_platform_verifier_fast_track_passed");

  // exit_code_crash 即使 stdout/stderr 字节哈希相同，但退出码明确差分（139 vs 0），也应视为合格平台验证 Fact
  const silentCrashSpec = DeterministicPocSpec.parse({
    runtime_image_key: "deepsonar-reverse",
    subject_revision: SUBJECT_REV,
    target_scope: "bin://target-parser",
    replay_command: { argv: ["./silent_bin", "crash.seed"] },
    expected_oracle: { kind: "exit_code_crash", expected_exit_codes: [139], control_expected_exit_code: 0 },
    control_baseline: { description: "良性种子退出 0", replay_command: { argv: ["./silent_bin", "ok.seed"] } },
  });
  const emptyOutSha = sha256Hex("");
  const silentCrashObs: DeterministicRunPair = {
    attack: {
      exit_code: 139,
      stdout: "",
      stderr: "",
      artifact_uri: `jobs/${VERIFIER_JOB_ID}/attempts/1/crash-empty.log`,
      artifact_sha256: emptyOutSha,
      observed_sha256: emptyOutSha,
      authorization_verified: true,
      runtime_digest: `sha256:${"e".repeat(64)}`,
    },
    control: {
      exit_code: 0,
      stdout: "",
      stderr: "",
      artifact_uri: `jobs/${VERIFIER_JOB_ID}/attempts/1/ok-empty.log`,
      artifact_sha256: emptyOutSha,
      observed_sha256: emptyOutSha,
      authorization_verified: true,
      runtime_digest: `sha256:${"e".repeat(64)}`,
    },
  };
  const silentCrashEval = evaluateDeterministicOracle(silentCrashSpec, silentCrashObs, basePolicy());
  assert.equal(silentCrashEval.ok, true);
  const silentCrashFact = buildPlatformVerifierFact({
    nodeId: "silent-crash-node-1",
    findingId: FINDING_ID,
    verifierJobId: VERIFIER_JOB_ID,
    spec: silentCrashSpec,
    observations: silentCrashObs,
    evaluation: silentCrashEval,
  });
  assert.equal(isQualifiedPlatformVerifierFact(silentCrashFact, { originJobId: ORIGIN_JOB_ID }), true, "无输出但退出码明确差分的崩溃应通过平台验证资格");
});

// ---------------------------------------------------------------------------
// 6. 信任边界加固回归：authorization_verified、Maker 独立性、快车道不豁免约束、不可变历史证据与禁止重放
// ---------------------------------------------------------------------------

test("信任边界负向测试：authorization_verified 为 false 或缺失时一律 fail closed 拒绝通过与快车道", async () => {
  const spec = DeterministicPocSpec.parse({
    runtime_image_key: "deepsonar-audit",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080",
    replay_command: { argv: ["replay-http", "--attack"] },
    expected_oracle: {
      kind: "differential_response",
      attack_status_code: 200,
      control_status_code: 403,
      attack_must_contain: "TENANT_B_ORDER_9001",
    },
    control_baseline: {
      description: "无权会话对照返回 403",
      replay_command: { argv: ["replay-http", "--control"] },
    },
  });

  const validAttack = makeObservation({ label: "att-ok", exit_code: 0, status_code: 200, body: "TENANT_B_ORDER_9001", authorization_verified: true });
  const validControl = makeObservation({ label: "ctl-ok", exit_code: 0, status_code: 403, body: "forbidden", authorization_verified: true });

  // 1) DeterministicRunObservation 契约层面强制要求 authorization_verified（缺失即拒绝解析）
  const { authorization_verified: _omitAttack, ...attackMissingAuth } = validAttack;
  const { authorization_verified: _omitControl, ...controlMissingAuth } = validControl;
  assert.equal(DeterministicRunObservation.safeParse(attackMissingAuth).success, false, "缺失 authorization_verified 不得通过观测契约解析");
  assert.equal(DeterministicRunObservation.safeParse(validAttack).success, true);

  // 2) attack 或 control 的 authorization_verified 为 false / 缺失 → evaluateDeterministicOracle 一律 fail closed
  const cases: Array<{ name: string; attack: unknown; control: unknown }> = [
    { name: "attack authorization_verified=false", attack: { ...validAttack, authorization_verified: false }, control: validControl },
    { name: "control authorization_verified=false", attack: validAttack, control: { ...validControl, authorization_verified: false } },
    { name: "attack 缺失 authorization_verified", attack: attackMissingAuth, control: validControl },
    { name: "control 缺失 authorization_verified", attack: validAttack, control: controlMissingAuth },
  ];
  for (const tc of cases) {
    const res = evaluateDeterministicOracle(spec, { attack: tc.attack, control: tc.control }, basePolicy());
    assert.equal(res.ok, false, `${tc.name} 必须 fail closed`);
    assert.equal(res.outcome, "inconclusive", `${tc.name} 不得标为 supports`);
    assert.ok(res.error_codes.includes("authorization_not_verified"), `${tc.name} 应返回 authorization_not_verified，实际: ${JSON.stringify(res.error_codes)}`);
    assert.equal(res.verified_attack_sha256, null);
    assert.equal(res.verified_control_sha256, null);
  }

  // 3) runManagedDeterministicVerification 面对未授权核验观测产出 inconclusive Fact，且绝不具备快车道资格
  const unauthRun = await runManagedDeterministicVerification({
    nodeId: "unauth-node-1",
    verifierJobId: VERIFIER_JOB_ID,
    rawSpec: spec,
    policy: basePolicy(),
    executor: {
      async execute(): Promise<DeterministicRunPair> {
        return {
          attack: { ...validAttack, authorization_verified: false },
          control: validControl,
        };
      },
    },
  });
  assert.equal(unauthRun.ok, false);
  assert.equal(unauthRun.evaluation.outcome, "inconclusive");
  assert.ok(unauthRun.fact);
  assert.equal(unauthRun.fact.deterministic_verification.authorization_verified, false);
  assert.equal(unauthRun.fact.deterministic_verification.passed, false);
  assert.equal(isQualifiedPlatformVerifierFact(unauthRun.fact, { originJobId: ORIGIN_JOB_ID }), false);

  // 4) 即使已持久化行中 passed=true 且 control_baseline_verified=true，只要 authorization_verified 为 false 或缺失，
  // isQualifiedPlatformVerifierFact 与 evaluateConfirmGate 均必须拒绝快车道
  const goodEval = evaluateDeterministicOracle(spec, { attack: validAttack, control: validControl }, basePolicy());
  assert.equal(goodEval.ok, true);
  const goodFact = buildPlatformVerifierFact({
    nodeId: "auth-gate-node-1",
    findingId: FINDING_ID,
    verifierJobId: VERIFIER_JOB_ID,
    spec,
    observations: { attack: validAttack, control: validControl },
    evaluation: goodEval,
  });

  const mediumFinding = {
    id: FINDING_ID,
    job_id: ORIGIN_JOB_ID,
    profile: "security.vulnerability",
    severity: "medium",
    raw_json: {
      impact: {
        observed_impact: "租户 A 会话可直接读取租户 B 订单 9001",
        severity_rationale: "基于本轮实测读取他租户订单 9001 定级为中危",
      },
      verification_state: { subject_revision: SUBJECT_REV },
    },
  };

  for (const mutatedDet of [
    { ...goodFact.deterministic_verification, authorization_verified: false },
    (() => {
      const { authorization_verified: _dropped, ...withoutAuth } = goodFact.deterministic_verification;
      return withoutAuth;
    })(),
  ]) {
    const mutatedFact = { ...goodFact, deterministic_verification: mutatedDet };
    assert.equal(
      isQualifiedPlatformVerifierFact(mutatedFact, { originJobId: ORIGIN_JOB_ID }),
      false,
      "authorization_verified 为 false 或缺失时 isQualifiedPlatformVerifierFact 必须返回 false",
    );
    const mutatedRow = toDeterministicEvidenceCanvasNodeRow(goodFact);
    ((mutatedRow.body_json as Record<string, unknown>).verification as Record<string, unknown>).deterministic_verification = mutatedDet;
    const snap = buildEvidenceSnapshot([mutatedRow], ORIGIN_JOB_ID);
    const decision = evaluateFindingFactGate(mediumFinding, snap, ORIGIN_JOB_ID);
    assert.equal(decision.strategy.ok, false, "authorization_verified 不成立时必须拒绝中危快车道");
    assert.ok(decision.strategy.required_missing.includes("independent_review"));
    assert.equal(decision.strategy.confirm_reason, null);
  }
});

test("信任边界负向测试：与 maker 同 job_id（即使 source_role=platform_verifier）或缺少 originJobId 时严禁授予快车道资格", () => {
  const spec = DeterministicPocSpec.parse({
    runtime_image_key: "deepsonar-audit",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080",
    replay_command: { argv: ["replay-http", "--attack"] },
    expected_oracle: {
      kind: "differential_response",
      attack_status_code: 200,
      control_status_code: 403,
      attack_must_contain: "TENANT_B_ORDER_9001",
    },
    control_baseline: {
      description: "无权会话对照返回 403",
      replay_command: { argv: ["replay-http", "--control"] },
    },
  });
  const obs: DeterministicRunPair = {
    attack: makeObservation({ label: "att-maker", exit_code: 0, status_code: 200, body: "TENANT_B_ORDER_9001" }),
    control: makeObservation({ label: "ctl-maker", exit_code: 0, status_code: 403, body: "forbidden" }),
  };
  const evaluation = evaluateDeterministicOracle(spec, obs, basePolicy());
  assert.equal(evaluation.ok, true);

  // 1) Maker 自证：source_job_id 与 job_id 均等于 ORIGIN_JOB_ID，即使 source_role/job_type 全部声称 platform_verifier 且 authorization_verified=true
  const selfAttestedFact = buildPlatformVerifierFact({
    nodeId: "self-attested-node-1",
    findingId: FINDING_ID,
    verifierJobId: ORIGIN_JOB_ID,
    spec,
    observations: obs,
    evaluation,
  });
  assert.equal(selfAttestedFact.source_role, PLATFORM_VERIFIER_SOURCE_ROLE);
  assert.equal(selfAttestedFact.job_type, PLATFORM_VERIFIER_SOURCE_ROLE);
  assert.equal(selfAttestedFact.deterministic_verification.authorization_verified, true);

  assert.equal(
    isQualifiedPlatformVerifierFact(selfAttestedFact, { originJobId: ORIGIN_JOB_ID }),
    false,
    "source_job_id === originJobId 时即使 source_role=platform_verifier 也必须拒绝",
  );
  assert.equal(
    isDeterministicMediumFastTrackEligible({
      findingProfile: "security.vulnerability",
      findingSeverity: "medium",
      facts: [selfAttestedFact],
      originJobId: ORIGIN_JOB_ID,
      findingId: FINDING_ID,
      subjectRevision: SUBJECT_REV,
    }),
    false,
  );

  // 即使绕过 buildEvidenceSnapshot 直接构造 ConfirmGateEvidence 喂给 evaluateConfirmGate，也必须拒绝快车道
  const directSelfConfirm = evaluateConfirmGate(
    {
      missing: [],
      conflicting_node_ids: [],
      review: [],
      test: [selfAttestedFact as unknown as Record<string, unknown>],
      facts: [selfAttestedFact],
    },
    {
      findingId: FINDING_ID,
      subjectRevision: SUBJECT_REV,
      originJobId: ORIGIN_JOB_ID,
      findingProfile: "security.vulnerability",
      findingSeverity: "medium",
      impact: { observed_impact: "租户 A 读取租户 B 订单 9001" },
    },
  );
  assert.equal(directSelfConfirm.ok, false, "与 maker 同 job_id 时 evaluateConfirmGate 必须拒绝确认");
  assert.equal(directSelfConfirm.strategy.confirm_reason, null);
  assert.ok(directSelfConfirm.strategy.required_missing.includes("independent_review"));

  // 2) 伪造 source_job_id 与 job_id 不一致（job_id 仍为 ORIGIN_JOB_ID 或反之）→ 必须拒绝
  const spoofedSourceFact = { ...selfAttestedFact, source_job_id: VERIFIER_JOB_ID, job_id: ORIGIN_JOB_ID };
  const spoofedJobFact = { ...selfAttestedFact, source_job_id: ORIGIN_JOB_ID, job_id: VERIFIER_JOB_ID };
  assert.equal(isQualifiedPlatformVerifierFact(spoofedSourceFact, { originJobId: ORIGIN_JOB_ID }), false);
  assert.equal(isQualifiedPlatformVerifierFact(spoofedJobFact, { originJobId: ORIGIN_JOB_ID }), false);

  // 3) 合法独立 Fact 在缺失 originJobId 时也必须 fail closed（不能在未知 maker 身份时放行快车道）
  const independentFact = buildPlatformVerifierFact({
    nodeId: "independent-node-1",
    findingId: FINDING_ID,
    verifierJobId: VERIFIER_JOB_ID,
    spec,
    observations: obs,
    evaluation,
  });
  assert.equal(isQualifiedPlatformVerifierFact(independentFact, { originJobId: ORIGIN_JOB_ID }), true);
  assert.equal(isQualifiedPlatformVerifierFact(independentFact), false);
  assert.equal(isQualifiedPlatformVerifierFact(independentFact, { originJobId: "" }), false);
  assert.equal(isQualifiedPlatformVerifierFact(independentFact, { originJobId: null }), false);
  assert.equal(
    isDeterministicMediumFastTrackEligible({
      findingProfile: "security.vulnerability",
      findingSeverity: "medium",
      facts: [independentFact],
      originJobId: null,
      findingId: FINDING_ID,
      subjectRevision: SUBJECT_REV,
    }),
    false,
  );
  const missingOriginConfirm = evaluateConfirmGate(
    buildEvidenceSnapshot([toDeterministicEvidenceCanvasNodeRow(independentFact)], null),
    {
      findingId: FINDING_ID,
      subjectRevision: SUBJECT_REV,
      originJobId: null,
      findingProfile: "security.vulnerability",
      findingSeverity: "medium",
      impact: { observed_impact: "租户 A 读取租户 B 订单 9001" },
    },
  );
  assert.equal(missingOriginConfirm.ok, false, "缺失 originJobId 时不得触发中危快车道");
  assert.ok(missingOriginConfirm.strategy.required_missing.includes("independent_review"));
});

test("信任边界负向测试：中低危快车道绝不豁免 observed_impact、subject_revision、control_baseline_verified、不可变历史证据与高危双证", () => {
  const spec = DeterministicPocSpec.parse({
    runtime_image_key: "deepsonar-audit",
    subject_revision: SUBJECT_REV,
    target_scope: "http://127.0.0.1:8080",
    replay_command: { argv: ["replay-http", "--attack"] },
    expected_oracle: {
      kind: "differential_response",
      attack_status_code: 200,
      control_status_code: 403,
      attack_must_contain: "TENANT_B_ORDER_9001",
    },
    control_baseline: {
      description: "无权会话对照返回 403",
      replay_command: { argv: ["replay-http", "--control"] },
    },
  });
  const obs: DeterministicRunPair = {
    attack: makeObservation({ label: "att-inv", exit_code: 0, status_code: 200, body: "TENANT_B_ORDER_9001" }),
    control: makeObservation({ label: "ctl-inv", exit_code: 0, status_code: 403, body: "forbidden" }),
  };
  const evaluation = evaluateDeterministicOracle(spec, obs, basePolicy());
  assert.equal(evaluation.ok, true);
  const baseFact = buildPlatformVerifierFact({
    nodeId: "invariant-node-1",
    findingId: FINDING_ID,
    verifierJobId: VERIFIER_JOB_ID,
    spec,
    observations: obs,
    evaluation,
  });
  const baseRow = toDeterministicEvidenceCanvasNodeRow(baseFact);
  const baseSnapshot = buildEvidenceSnapshot([baseRow], ORIGIN_JOB_ID);
  const validImpact = {
    observed_impact: "租户 A 会话实测读取租户 B 订单 9001 明细",
    potential_impact: "若遍历更多订单号可能泄露更多记录",
    severity_rationale: "基于本轮实测读取租户 B 订单 9001 明细定级",
  };

  // 低危在全部约束满足时支持快车道；高危与严重即使全部满足也强制要求独立 review+test 双证
  const lowOk = evaluateConfirmGate(baseSnapshot, {
    findingId: FINDING_ID,
    subjectRevision: SUBJECT_REV,
    originJobId: ORIGIN_JOB_ID,
    findingProfile: "security.vulnerability",
    findingSeverity: "low",
    impact: validImpact,
  });
  assert.equal(lowOk.ok, true);
  assert.equal(lowOk.strategy.confirm_reason, "deterministic_platform_verifier_fast_track_passed");

  for (const severe of ["high", "critical"] as const) {
    const blocked = evaluateConfirmGate(baseSnapshot, {
      findingId: FINDING_ID,
      subjectRevision: SUBJECT_REV,
      originJobId: ORIGIN_JOB_ID,
      findingProfile: "security.vulnerability",
      findingSeverity: severe,
      impact: validImpact,
    });
    assert.equal(blocked.ok, false, `${severe} 必须坚持独立 review + test 双证边界`);
    assert.ok(blocked.strategy.required_missing.includes("independent_review"));
  }

  // 1) 不豁免 subject_revision 一致性（修订号不匹配或缺失均 fail closed）
  const mismatchRev = evaluateConfirmGate(baseSnapshot, {
    findingId: FINDING_ID,
    subjectRevision: "app@rev-other-2027",
    originJobId: ORIGIN_JOB_ID,
    findingProfile: "security.vulnerability",
    findingSeverity: "medium",
    impact: validImpact,
  });
  assert.equal(mismatchRev.ok, false, "subject_revision 不一致时绝不得放行快车道");
  assert.equal(
    isDeterministicMediumFastTrackEligible({
      findingProfile: "security.vulnerability",
      findingSeverity: "medium",
      facts: baseSnapshot.test,
      originJobId: ORIGIN_JOB_ID,
      findingId: FINDING_ID,
      subjectRevision: null,
    }),
    false,
    "缺少冻结 subjectRevision 时绝不得放行快车道",
  );

  // 2) 不豁免 observed_impact 与 grounded severity_rationale
  const potentialOnly = evaluateConfirmGate(baseSnapshot, {
    findingId: FINDING_ID,
    subjectRevision: SUBJECT_REV,
    originJobId: ORIGIN_JOB_ID,
    findingProfile: "security.vulnerability",
    findingSeverity: "medium",
    impact: {
      potential_impact: "理论上可能进一步接管后台",
      severity_rationale: "理论上可能进一步接管后台",
    },
  });
  assert.equal(potentialOnly.ok, false);
  assert.ok(potentialOnly.strategy.required_missing.includes("observed_impact"));
  assert.ok(potentialOnly.strategy.required_missing.includes("severity_rationale_grounded"));

  // 3) 不豁免 control_baseline_verified 阴性对照
  const noControlRow = structuredClone(baseRow);
  (((noControlRow.body_json as Record<string, unknown>).verification as Record<string, unknown>).deterministic_verification as Record<string, unknown>).control_baseline_verified = false;
  const noControlDecision = evaluateConfirmGate(buildEvidenceSnapshot([noControlRow], ORIGIN_JOB_ID), {
    findingId: FINDING_ID,
    subjectRevision: SUBJECT_REV,
    originJobId: ORIGIN_JOB_ID,
    findingProfile: "security.vulnerability",
    findingSeverity: "medium",
    impact: validImpact,
  });
  assert.equal(noControlDecision.ok, false, "control_baseline_verified=false 时绝不得放行快车道");
  assert.ok(noControlDecision.strategy.required_missing.includes("independent_review"));

  // 4) 不豁免不可变历史证据完整性：篡改 observed_content_digests、删除观测摘要、或产物不可读均 fail closed
  const tamperedDigestRow = structuredClone(baseRow);
  const tamperedVerification = (tamperedDigestRow.body_json as Record<string, unknown>).verification as Record<string, unknown>;
  tamperedVerification.observed_content_digests = {
    [obs.attack.artifact_uri]: "0".repeat(64),
    [obs.control!.artifact_uri]: obs.control!.artifact_sha256,
  };
  const tamperedDecision = evaluateConfirmGate(buildEvidenceSnapshot([tamperedDigestRow], ORIGIN_JOB_ID), {
    findingId: FINDING_ID,
    subjectRevision: SUBJECT_REV,
    originJobId: ORIGIN_JOB_ID,
    findingProfile: "security.vulnerability",
    findingSeverity: "medium",
    impact: validImpact,
  });
  assert.equal(tamperedDecision.ok, false, "历史证据摘要被篡改时绝不得通过确认门");
  assert.equal(tamperedDecision.strategy.result, "insufficient");
  assert.ok(tamperedDecision.strategy.required_missing.includes("content_digest_mismatch"));

  const strippedDigestRow = structuredClone(baseRow);
  const strippedVerification = (strippedDigestRow.body_json as Record<string, unknown>).verification as Record<string, unknown>;
  strippedVerification.observed_content_digests = {};
  const strippedDecision = evaluateConfirmGate(buildEvidenceSnapshot([strippedDigestRow], ORIGIN_JOB_ID), {
    findingId: FINDING_ID,
    subjectRevision: SUBJECT_REV,
    originJobId: ORIGIN_JOB_ID,
    findingProfile: "security.vulnerability",
    findingSeverity: "medium",
    impact: validImpact,
  });
  assert.equal(strippedDecision.ok, false, "缺少平台实测观测摘要时绝不得放行快车道");
  assert.ok(strippedDecision.strategy.required_missing.includes("content_digest_unverified"));
  assert.ok(strippedDecision.strategy.required_missing.includes("independent_review"));

  const unreadableRow = structuredClone(baseRow);
  const unreadableVerification = (unreadableRow.body_json as Record<string, unknown>).verification as Record<string, unknown>;
  unreadableVerification.content_readable = false;
  unreadableVerification.content_unreadable_reason = "historical_artifact_revoked";
  const unreadableDecision = evaluateConfirmGate(buildEvidenceSnapshot([unreadableRow], ORIGIN_JOB_ID), {
    findingId: FINDING_ID,
    subjectRevision: SUBJECT_REV,
    originJobId: ORIGIN_JOB_ID,
    findingProfile: "security.vulnerability",
    findingSeverity: "medium",
    impact: validImpact,
  });
  assert.equal(unreadableDecision.ok, false, "历史证据不可读时绝不得放行快车道");
  assert.ok(unreadableDecision.strategy.required_missing.includes("runtime_artifact_unreadable"));
});

test("信任边界负向测试：effect=unknown / effect_pending / replay_policy=never 严禁调用托管执行器自动重放", async () => {
  let executeCalls = 0;
  const spyExecutor: ManagedDeterministicExecutor = {
    async execute(): Promise<DeterministicRunPair> {
      executeCalls += 1;
      throw new Error("forbidden replay must never reach executor.execute");
    },
  };

  for (const tc of [
    { label: "effect_state=unknown", patch: { effect_state: "unknown" as const }, expectedCode: "replay_forbidden_effect_unknown" },
    { label: "effect_state=effect_pending", patch: { effect_state: "effect_pending" as const }, expectedCode: "replay_forbidden_effect_unknown" },
    { label: "replay_policy=never", patch: { replay_policy: "never" as const }, expectedCode: "replay_policy_never" },
  ]) {
    const res = await runManagedDeterministicVerification({
      nodeId: `no-replay-${tc.label}`,
      verifierJobId: VERIFIER_JOB_ID,
      rawSpec: {
        runtime_image_key: "deepsonar-audit",
        subject_revision: SUBJECT_REV,
        target_scope: "http://127.0.0.1:8080",
        replay_command: { argv: ["replay-http", "--attack"] },
        expected_oracle: {
          kind: "differential_response",
          attack_must_contain: "SENSITIVE_CANARY_DATA_42",
        },
        control_baseline: {
          description: "benign control",
          replay_command: { argv: ["replay-http", "--benign"] },
        },
        ...tc.patch,
      },
      policy: basePolicy(),
      executor: spyExecutor,
    });
    assert.equal(res.ok, false, `${tc.label} 不得通过`);
    assert.equal(res.fact, null, `${tc.label} 不得生成复现 Fact`);
    assert.ok(res.evaluation.error_codes.includes(tc.expectedCode as never), `${tc.label} 应返回 ${tc.expectedCode}`);
  }
  assert.equal(executeCalls, 0, "effect=unknown / effect_pending / replay_policy=never 严禁触发任何托管执行器重放调用");
});
