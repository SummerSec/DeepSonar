/**
 * 100% 域无关托管确定性复现验证器与防伪造预言机评估引擎（P4）。
 *
 * 设计边界（严守 AGENTS.md 第 4、5、6 条）：
 * 1. 可信内核持有复现规范校验、受控执行与客观预言机判定；绝不信任 Maker 自述；
 * 2. 100% 域无关：统一承载 Web HTTP 差分、C/C++ ASan/UBSan 崩溃 Seed、移动 Intent/logcat 回执、
 *    二进制仿真/崩溃信号等任意领域的复现规范；
 * 3. 防伪造 fail closed：
 *    - 恒真弱断言（如 `.*`、`.`、空子串、恒真退出码、退出码 0、触发与对照重叠）一律拒绝；
 *    - 缺少独立阴性对照组（control_baseline）或对照组与触发组命令/观测字节相同一律拒绝；
 *    - 退出码/SHA-256 摘要不匹配、缺少实测摘要、超范围镜像或目标越权一律 fail closed；
 *    - `effect_state` 为 `effect_pending` / `unknown` 或 `replay_policy = "never"` 严禁自动托管重放；
 * 4. 结果投影为平台独立结构化 Fact（`source_role = "platform_verifier"`），严格区分于 Maker 自述，
 *    并兼容接入 `evaluateConfirmGate`（高危保持独立核验边界，中危可确定性复现洞支持快车道收口，不写死全局 L3 门槛）。
 */
import { createHash } from "node:crypto";
import type { ProvisionInput, SandboxLimits, SandboxRunner, TrafficAuditProvisionConfig } from "@deepsonar/runtime-sandbox";
import {
  DeterministicPocSpec,
  DeterministicRunObservation,
  PLATFORM_VERIFIER_SOURCE_ROLE,
  type DeterministicExpectedOracle,
  type DeterministicPocSpec as DeterministicPocSpecType,
  type DeterministicRunObservation as DeterministicRunObservationType,
} from "@deepsonar/shared-types";
import {
  contentIntegrityDigest,
  evaluateDeclaredDigest,
  type FactNodeSnapshot,
} from "./verify-evidence-chain.js";
import type { FactFirstRecord } from "./verify-fact-gate.js";
import { textField } from "./verify-fact-gate.js";

export const DETERMINISTIC_POC_VERIFIER_VERSION = 1 as const;
export const DETERMINISTIC_VERIFIER_EVIDENCE_KIND = "test" as const;

export type DeterministicVerifierErrorCode =
  | "spec_invalid"
  | "replay_forbidden_effect_unknown"
  | "replay_policy_never"
  | "runtime_image_out_of_scope"
  | "target_scope_out_of_bounds"
  | "subject_revision_mismatch"
  | "control_baseline_missing"
  | "control_command_identical"
  | "tautological_oracle"
  | "oracle_regex_unsafe"
  | "observation_invalid"
  | "authorization_not_verified"
  | "digest_missing_or_mismatch"
  | "control_observation_missing"
  | "control_artifact_identical"
  | "attack_oracle_not_matched"
  | "control_baseline_triggered"
  | "executor_unavailable";

export interface DeterministicVerifierPolicyContext {
  findingId: string;
  subjectRevision: string;
  /** 本任务冻结允许使用的镜像 key 白名单；若提供且非空，规范必须命中其中之一。 */
  allowedRuntimeImageKeys?: readonly string[] | null;
  /** 本任务冻结允许的目标范围前缀/标识；若提供且非空，target_scope 必须显式落入范围。 */
  allowedTargetScopes?: readonly string[] | null;
  /** 平台一次性签发并登记的 OAST 关联令牌白名单（仅 oast_receipt 预言机生效）。 */
  managedOastTokens?: ReadonlySet<string> | readonly string[] | null;
}

export interface DeterministicSpecValidationResult {
  ok: boolean;
  spec: DeterministicPocSpecType | null;
  error_codes: DeterministicVerifierErrorCode[];
  reasons: string[];
}

export interface DeterministicRunPair {
  attack: DeterministicRunObservationType;
  control: DeterministicRunObservationType | null;
}

export interface DeterministicOracleEvaluation {
  ok: boolean;
  outcome: "supports" | "refutes" | "inconclusive";
  oracle_kind: DeterministicExpectedOracle["kind"] | null;
  verified_attack_sha256: string | null;
  verified_control_sha256: string | null;
  differential_digest: string | null;
  error_codes: DeterministicVerifierErrorCode[];
  reasons: string[];
  expected_summary: string;
  actual_summary: string;
  attempted_refutation: string[];
}

/** 托管确定性执行上下文：由调度器从冻结 Job 快照提取并透传，严禁由 PoC 规范自报扩权。 */
export interface ManagedDeterministicExecutionContext {
  /** 正在运行的 verify_finding Job ID（用于沙箱归属与标签，非随机生成的 verifierJobId）。 */
  verifyJobId?: string;
  attemptId?: string;
  runtimeImageRef: string;
  runtimeImageKey: string;
  allowEgress: boolean;
  sandboxLimits?: SandboxLimits;
  provisionTimeoutSec?: number;
  expectedContract?: string;
  expectedToolsManifestSha256?: string;
  requireRuntimeManual?: boolean;
  expectedRuntimeManual?: ProvisionInput["expectedRuntimeManual"];
  trafficAudit?: TrafficAuditProvisionConfig;
  prepareTrafficAudit?: () => Promise<TrafficAuditProvisionConfig | undefined>;
  signal?: AbortSignal;
  beforeProvision?: () => Promise<boolean> | boolean;
  onProvisionDiagnostic?: ProvisionInput["onFailure"];
  onProvisionFailed?: (error: unknown) => Promise<void> | void;
  onProvisioned?: (handle: Awaited<ReturnType<SandboxRunner["provision"]>>) => Promise<void> | void;
  onDestroyed?: (handle: Awaited<ReturnType<SandboxRunner["provision"]>>) => Promise<void> | void;
  authorizationVerified: boolean;
}

/** 受控托管执行器抽象（由可信内核沙箱或行为测试注入）。 */
export interface ManagedDeterministicExecutor {
  execute(input: {
    spec: DeterministicPocSpecType;
    findingId: string;
    verifierJobId: string;
    context?: ManagedDeterministicExecutionContext;
  }): Promise<DeterministicRunPair>;
}

/** 投影为 Canvas Fact / Verify 管线可消费的平台独立验证记录。 */
export interface PlatformVerifierFactProjection {
  node_id: string;
  finding_id: string;
  job_id: string;
  job_type: typeof PLATFORM_VERIFIER_SOURCE_ROLE;
  job_status: "succeeded";
  source_job_id: string;
  source_role: typeof PLATFORM_VERIFIER_SOURCE_ROLE;
  evidence_kind: typeof DETERMINISTIC_VERIFIER_EVIDENCE_KIND;
  outcome: "supports" | "refutes" | "inconclusive";
  subject_revision: string;
  environment: string;
  runtime_digest: string;
  exit_code: number;
  steps: string[];
  expected: string;
  actual: string;
  artifact_refs: Array<{ uri: string; sha256: string }>;
  observed_content_digests: Record<string, string>;
  content_readable: true;
  attempted_refutation: string[];
  limitations: string[];
  deterministic_verification: {
    v: typeof DETERMINISTIC_POC_VERIFIER_VERSION;
    verifier: typeof PLATFORM_VERIFIER_SOURCE_ROLE;
    oracle_kind: DeterministicExpectedOracle["kind"];
    runtime_image_key: string;
    spec_sha256: string;
    attack_exit_code: number;
    control_exit_code: number | null;
    attack_sha256: string;
    control_sha256: string | null;
    differential_digest: string | null;
    control_baseline_verified: boolean;
    /** 显式记录触发组与对照组均已通过冻结目标授权核验（false 或缺失一律 fail closed）。 */
    authorization_verified: boolean;
    passed: boolean;
    error_codes: DeterministicVerifierErrorCode[];
  };
}

/** 严禁作为恒真/泛匹配预言机的弱模式。 */
const TAUTOLOGICAL_PATTERN_TOKENS = new Set([
  ".",
  ".*",
  ".+",
  ".*?",
  ".+?",
  "^.*$",
  "^.+$",
  "^$",
  "\\s*",
  "\\S*",
  "[\\s\\S]*",
  "[\\s\\S]+",
  "(?:.|\\n)*",
  "ok",
  "true",
  "success",
  "200",
  "http",
  "error",
  "0",
]);

/** 拒绝嵌套量词等潜在 ReDoS 恶意正则。 */
const UNSAFE_REGEX_RE = /\([^)]*[+*][^)]*\)[+*]|\{[0-9]{4,}\}/u;

/** 判断字面/正则模式是否属于恒真弱断言（防伪造预言机）。 */
export function isTautologicalOraclePattern(pattern: string, matchMode: "literal" | "regex" = "literal"): boolean {
  const trimmed = pattern.trim();
  if (trimmed.length < 4) return true;
  const lowered = trimmed.toLowerCase();
  if (TAUTOLOGICAL_PATTERN_TOKENS.has(lowered)) return true;
  if (matchMode === "regex") {
    // 若正则直接匹配空串或极短无意义测试串，则判定恒真弱断言。
    try {
      const re = new RegExp(trimmed, "iu");
      if (re.test("") || re.test(" ") || re.test("ok") || re.test("benign-control-baseline-0000")) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function canonicalCommandKey(argv: readonly string[], workdir?: string): string {
  return JSON.stringify({
    argv: argv.map((arg) => arg.trim()),
    workdir: workdir?.trim() ?? "",
  });
}

function normalizeScopeToken(value: string): string {
  return value.trim().toLowerCase().replace(/\/+$/u, "");
}

function isTargetScopeAuthorized(scope: string, allowedScopes: readonly string[]): boolean {
  const candidate = normalizeScopeToken(scope);
  if (!candidate) return false;
  for (const rawAllowed of allowedScopes) {
    const allowed = normalizeScopeToken(rawAllowed);
    if (!allowed) continue;
    if (candidate === allowed) return true;
    if (candidate.startsWith(`${allowed}/`) || candidate.startsWith(`${allowed}:`) || candidate.startsWith(`${allowed}?`)) {
      return true;
    }
  }
  return false;
}

function normalizedSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/^sha256:/iu, "").toLowerCase();
  return /^[a-f0-9]{64}$/u.test(cleaned) ? cleaned : null;
}

export function deterministicPocSpecDigest(spec: DeterministicPocSpecType): string {
  return createHash("sha256").update(JSON.stringify(spec)).digest("hex");
}

/**
 * 托管复现前的防伪造与边界预检（fail closed）：
 * - 拒绝 `effect_pending` / `unknown` / `replay_policy=never`（AGENTS.md 第 5 条）；
 * - 拒绝越出冻结镜像白名单或目标授权范围；
 * - 拒绝缺失阴性对照组或对照组命令与触发组完全相同；
 * - 拒绝恒真弱预言机（如 `exit 0`、触发与对照预期无差异、`.*` 或匹配正常对照基线的模式）。
 */
export function validateDeterministicPocSpec(
  rawSpec: unknown,
  policy: DeterministicVerifierPolicyContext,
): DeterministicSpecValidationResult {
  const parsed = DeterministicPocSpec.safeParse(rawSpec);
  if (!parsed.success) {
    return {
      ok: false,
      spec: null,
      error_codes: ["spec_invalid"],
      reasons: ["deterministic_poc 不符合域无关托管复现契约，已按 fail closed 拒绝"],
    };
  }
  const spec = parsed.data;
  const error_codes: DeterministicVerifierErrorCode[] = [];
  const reasons: string[] = [];

  if (spec.effect_state === "effect_pending" || spec.effect_state === "unknown") {
    error_codes.push("replay_forbidden_effect_unknown");
    reasons.push(`effect_state=${spec.effect_state} 严禁自动托管重放（AGENTS.md 未知外部效果边界）`);
  }
  if (spec.replay_policy === "never") {
    error_codes.push("replay_policy_never");
    reasons.push("replay_policy=never 禁止托管自动重放");
  }

  const expectedRevision = textField(policy.subjectRevision);
  if (expectedRevision && textField(spec.subject_revision) !== expectedRevision) {
    error_codes.push("subject_revision_mismatch");
    reasons.push(`复现规范 subject_revision=${spec.subject_revision} 与冻结目标 ${expectedRevision} 不一致`);
  }

  if (policy.allowedRuntimeImageKeys && policy.allowedRuntimeImageKeys.length > 0) {
    const allowedImages = new Set(policy.allowedRuntimeImageKeys.map((k) => k.trim()).filter(Boolean));
    if (!allowedImages.has(spec.runtime_image_key)) {
      error_codes.push("runtime_image_out_of_scope");
      reasons.push(`runtime_image_key=${spec.runtime_image_key} 超出当前任务冻结授权镜像白名单`);
    }
  }

  if (policy.allowedTargetScopes && policy.allowedTargetScopes.length > 0) {
    if (!spec.target_scope || !isTargetScopeAuthorized(spec.target_scope, policy.allowedTargetScopes)) {
      error_codes.push("target_scope_out_of_bounds");
      reasons.push("复现规范缺少 target_scope 或超出当前任务冻结授权目标范围");
    }
  }

  // 防恒真强制要求独立阴性对照组
  if (!spec.control_baseline) {
    error_codes.push("control_baseline_missing");
    reasons.push("缺少阴性对照组 control_baseline，无法区分真实漏洞触发与恒真脚本成功");
  } else if (
    canonicalCommandKey(spec.replay_command.argv, spec.replay_command.workdir) ===
    canonicalCommandKey(spec.control_baseline.replay_command.argv, spec.control_baseline.replay_command.workdir)
  ) {
    error_codes.push("control_command_identical");
    reasons.push("触发命令与对照组命令完全一致，未构成独立阴性对照");
  }

  // 逐类预言机防恒真检查
  const oracle = spec.expected_oracle;
  if (oracle.kind === "exit_code_crash") {
    if (oracle.expected_exit_codes.includes(0)) {
      error_codes.push("tautological_oracle");
      reasons.push("exit_code_crash 预言机不得把退出码 0 当成漏洞崩溃证明");
    }
    if (oracle.expected_exit_codes.includes(oracle.control_expected_exit_code)) {
      error_codes.push("tautological_oracle");
      reasons.push("exit_code_crash 触发退出码与对照组预期退出码重叠，无法区分触发与正常基线");
    }
    if (oracle.crash_signature_pattern && isTautologicalOraclePattern(oracle.crash_signature_pattern, "literal")) {
      error_codes.push("tautological_oracle");
      reasons.push("crash_signature_pattern 过短或属于恒真弱断言");
    }
  } else if (oracle.kind === "differential_response") {
    if (isTautologicalOraclePattern(oracle.attack_must_contain, "literal")) {
      error_codes.push("tautological_oracle");
      reasons.push("differential_response.attack_must_contain 属于恒真弱断言或过短");
    }
    if (
      oracle.attack_status_code !== undefined &&
      oracle.control_status_code !== undefined &&
      oracle.attack_status_code === oracle.control_status_code &&
      !oracle.require_distinct_body_digest
    ) {
      error_codes.push("tautological_oracle");
      reasons.push("differential_response 状态码无差分且关闭响应体摘要差分，无法防恒真");
    }
  } else if (oracle.kind === "oast_receipt") {
    if (!oracle.require_zero_control_receipts) {
      error_codes.push("tautological_oracle");
      reasons.push("oast_receipt 必须要求阴性对照组 0 回执（require_zero_control_receipts=true）");
    }
    const token = oracle.correlation_token.trim();
    if (/^(?:test|demo|example|0+|1+|a+|placeholder|token12345678)$/iu.test(token)) {
      error_codes.push("tautological_oracle");
      reasons.push("oast_receipt.correlation_token 为弱占位符，必须使用平台签发的不可预测关联令牌");
    }
    if (policy.managedOastTokens) {
      const allowedTokens =
        policy.managedOastTokens instanceof Set
          ? policy.managedOastTokens
          : new Set(policy.managedOastTokens);
      if (allowedTokens.size > 0 && !allowedTokens.has(token)) {
        error_codes.push("target_scope_out_of_bounds");
        reasons.push("oast_receipt.correlation_token 不属于平台托管签发的回执令牌集合");
      }
    }
  } else if (oracle.kind === "log_pattern") {
    if (!oracle.must_not_match_control) {
      error_codes.push("tautological_oracle");
      reasons.push("log_pattern 必须要求阴性对照组不得命中同一模式（must_not_match_control=true）");
    }
    if (oracle.match_mode === "regex" && UNSAFE_REGEX_RE.test(oracle.pattern)) {
      error_codes.push("oracle_regex_unsafe");
      reasons.push("log_pattern 正则存在嵌套量词或超大量词，已拒绝");
    } else if (isTautologicalOraclePattern(oracle.pattern, oracle.match_mode)) {
      error_codes.push("tautological_oracle");
      reasons.push("log_pattern 模式过短、无效或属于恒真弱断言");
    }
  }

  const uniqueCodes = [...new Set(error_codes)];
  return {
    ok: uniqueCodes.length === 0,
    spec: uniqueCodes.length === 0 ? spec : null,
    error_codes: uniqueCodes,
    reasons,
  };
}

function selectLogStream(obs: DeterministicRunObservationType, stream: "stdout" | "stderr" | "combined" | "logcat" | "trace_file"): string {
  if (stream === "stdout") return obs.stdout;
  if (stream === "stderr") return obs.stderr;
  if (stream === "logcat") return obs.logcat ?? "";
  if (stream === "trace_file") return obs.trace_output ?? "";
  return [obs.stdout, obs.stderr, obs.logcat ?? "", obs.trace_output ?? ""].filter(Boolean).join("\n");
}

function matchesPattern(text: string, pattern: string, mode: "literal" | "regex"): boolean {
  if (mode === "literal") return text.includes(pattern);
  try {
    return new RegExp(pattern, "iu").test(text);
  } catch {
    return false;
  }
}

function verifyObservationIntegrity(obs: DeterministicRunObservationType, label: string): {
  ok: boolean;
  sha256: string | null;
  reason?: string;
} {
  const declared = normalizedSha256(obs.artifact_sha256);
  const observed = normalizedSha256(obs.observed_sha256);
  if (!declared || !observed) {
    return { ok: false, sha256: null, reason: `${label} 缺少平台实测 SHA-256 存证摘要` };
  }
  if (evaluateDeclaredDigest(declared, observed) !== "match") {
    return { ok: false, sha256: null, reason: `${label} 声明摘要与平台实测字节 SHA-256 不一致` };
  }
  return { ok: true, sha256: observed };
}

function isMissingAuthorizationIssueOnly(
  rawValue: unknown,
  issues: ReadonlyArray<{ path: PropertyKey[] }>,
): boolean {
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) return false;
  return issues.length > 0 && issues.every((issue) => issue.path.length === 1 && issue.path[0] === "authorization_verified");
}

/**
 * 客观预言机评估器：仅消费平台可信内核采集到的真实退出码、日志流、OAST 回执与实测 SHA-256。
 */
export function evaluateDeterministicOracle(
  rawSpec: unknown,
  rawObservations: { attack: unknown; control?: unknown },
  policy: DeterministicVerifierPolicyContext,
): DeterministicOracleEvaluation {
  const validated = validateDeterministicPocSpec(rawSpec, policy);
  if (!validated.ok || !validated.spec) {
    return {
      ok: false,
      outcome: "inconclusive",
      oracle_kind: null,
      verified_attack_sha256: null,
      verified_control_sha256: null,
      differential_digest: null,
      error_codes: validated.error_codes,
      reasons: validated.reasons,
      expected_summary: "规范必须通过托管复现边界与防伪造预检",
      actual_summary: `预检拒绝：${validated.error_codes.join(",")}`,
      attempted_refutation: [],
    };
  }
  const spec = validated.spec;
  const parsedAttack = DeterministicRunObservation.safeParse(rawObservations.attack);
  if (!parsedAttack.success) {
    const authOnly = isMissingAuthorizationIssueOnly(rawObservations.attack, parsedAttack.error.issues);
    return {
      ok: false,
      outcome: "inconclusive",
      oracle_kind: spec.expected_oracle.kind,
      verified_attack_sha256: null,
      verified_control_sha256: null,
      differential_digest: null,
      error_codes: [authOnly ? "authorization_not_verified" : "observation_invalid"],
      reasons: [
        authOnly
          ? "触发组执行观测缺少显式 authorization_verified=true 冻结目标授权核验证明，已 fail closed"
          : "触发组执行观测对象不合法，已 fail closed",
      ],
      expected_summary: authOnly
        ? "触发组与对照组均须通过冻结目标授权核验（authorization_verified=true）"
        : `oracle=${spec.expected_oracle.kind}`,
      actual_summary: authOnly ? "attack authorization_verified missing" : "attack observation invalid",
      attempted_refutation: [],
    };
  }
  const parsedControl = DeterministicRunObservation.safeParse(rawObservations.control);
  if (!parsedControl.success) {
    const authOnly = isMissingAuthorizationIssueOnly(rawObservations.control, parsedControl.error.issues);
    return {
      ok: false,
      outcome: "inconclusive",
      oracle_kind: spec.expected_oracle.kind,
      verified_attack_sha256: null,
      verified_control_sha256: null,
      differential_digest: null,
      error_codes: [authOnly ? "authorization_not_verified" : "control_observation_missing"],
      reasons: [
        authOnly
          ? "阴性对照组执行观测缺少显式 authorization_verified=true 冻结目标授权核验证明，已 fail closed"
          : "缺少阴性对照组执行观测，无法排除恒真假阳性",
      ],
      expected_summary: authOnly
        ? "触发组与对照组均须通过冻结目标授权核验（authorization_verified=true）"
        : `oracle=${spec.expected_oracle.kind} 且存在阴性对照`,
      actual_summary: authOnly ? "control authorization_verified missing" : "control observation missing or invalid",
      attempted_refutation: [],
    };
  }

  const attack = parsedAttack.data;
  const control = parsedControl.data;
  if (attack.authorization_verified !== true || control.authorization_verified !== true) {
    const authReasons: string[] = [];
    if (attack.authorization_verified !== true) {
      authReasons.push("触发组未通过冻结目标授权核验（authorization_verified !== true）");
    }
    if (control.authorization_verified !== true) {
      authReasons.push("阴性对照组未通过冻结目标授权核验（authorization_verified !== true）");
    }
    return {
      ok: false,
      outcome: "inconclusive",
      oracle_kind: spec.expected_oracle.kind,
      verified_attack_sha256: null,
      verified_control_sha256: null,
      differential_digest: null,
      error_codes: ["authorization_not_verified"],
      reasons: authReasons,
      expected_summary: "触发组与对照组均须通过冻结目标授权核验（authorization_verified=true）",
      actual_summary: `attack_auth=${String(attack.authorization_verified)}, control_auth=${String(control.authorization_verified)}`,
      attempted_refutation: [],
    };
  }
  const attackIntegrity = verifyObservationIntegrity(attack, "触发组");
  const controlIntegrity = verifyObservationIntegrity(control, "阴性对照组");
  if (!attackIntegrity.ok || !controlIntegrity.ok || !attackIntegrity.sha256 || !controlIntegrity.sha256) {
    return {
      ok: false,
      outcome: "inconclusive",
      oracle_kind: spec.expected_oracle.kind,
      verified_attack_sha256: attackIntegrity.sha256,
      verified_control_sha256: controlIntegrity.sha256,
      differential_digest: null,
      error_codes: ["digest_missing_or_mismatch"],
      reasons: [attackIntegrity.reason, controlIntegrity.reason].filter((x): x is string => Boolean(x)),
      expected_summary: "触发组与对照组留存字节 SHA-256 必须与平台实测一致",
      actual_summary: "artifact sha256 missing or mismatch",
      attempted_refutation: [],
    };
  }

  const oracle = spec.expected_oracle;
  const error_codes: DeterministicVerifierErrorCode[] = [];
  const reasons: string[] = [];
  let expected_summary = "";
  let actual_summary = "";

  if (oracle.kind === "exit_code_crash") {
    expected_summary = `触发组退出码∈[${oracle.expected_exit_codes.join(",")}]${oracle.crash_signature_pattern ? ` 且命中崩溃签名 "${oracle.crash_signature_pattern}"` : ""}；对照组退出码=${oracle.control_expected_exit_code}`;
    actual_summary = `attack_exit=${attack.exit_code}, control_exit=${control.exit_code}`;
    const attackCodeHit = oracle.expected_exit_codes.includes(attack.exit_code);
    const attackCombined = selectLogStream(attack, "combined");
    const controlCombined = selectLogStream(control, "combined");
    const sigHit = oracle.crash_signature_pattern
      ? attackCombined.includes(oracle.crash_signature_pattern)
      : true;
    const controlCodeClean = control.exit_code === oracle.control_expected_exit_code;
    const controlSigLeaked = oracle.crash_signature_pattern
      ? controlCombined.includes(oracle.crash_signature_pattern)
      : false;

    if (!attackCodeHit || !sigHit) {
      error_codes.push("attack_oracle_not_matched");
      reasons.push(
        !attackCodeHit
          ? `触发组退出码 ${attack.exit_code} 未命中预期崩溃退出码 [${oracle.expected_exit_codes.join(",")}]`
          : `触发组输出未命中崩溃特征签名 "${oracle.crash_signature_pattern}"`,
      );
    }
    if (!controlCodeClean || controlSigLeaked) {
      error_codes.push("control_baseline_triggered");
      reasons.push(
        !controlCodeClean
          ? `阴性对照组退出码为 ${control.exit_code}（期望 ${oracle.control_expected_exit_code}），无法排除环境本身异常`
          : `阴性对照组同样命中崩溃签名 "${oracle.crash_signature_pattern}"`,
      );
    }
  } else if (oracle.kind === "differential_response") {
    const controlForbidden = oracle.control_must_not_contain ?? oracle.attack_must_contain;
    expected_summary = `触发组包含 "${oracle.attack_must_contain}"${oracle.attack_status_code !== undefined ? ` (status=${oracle.attack_status_code})` : ""}；对照组不包含 "${controlForbidden}"${oracle.control_status_code !== undefined ? ` (status=${oracle.control_status_code})` : ""}`;
    actual_summary = `attack_status=${attack.status_code ?? "n/a"}, control_status=${control.status_code ?? "n/a"}, digest_diff=${attackIntegrity.sha256 !== controlIntegrity.sha256}`;

    const attackBody = selectLogStream(attack, "combined");
    const controlBody = selectLogStream(control, "combined");
    const attackStatusOk = oracle.attack_status_code === undefined || attack.status_code === oracle.attack_status_code;
    const controlStatusOk = oracle.control_status_code === undefined || control.status_code === oracle.control_status_code;
    const attackContains = attackBody.includes(oracle.attack_must_contain);
    const controlContains = controlBody.includes(controlForbidden);

    if (oracle.require_distinct_body_digest && attackIntegrity.sha256 === controlIntegrity.sha256) {
      error_codes.push("control_artifact_identical");
      reasons.push("触发组与阴性对照组的留存字节 SHA-256 完全相同，无客观响应差分");
    }
    if (!attackStatusOk || !attackContains) {
      error_codes.push("attack_oracle_not_matched");
      reasons.push(
        !attackStatusOk
          ? `触发组状态码 ${attack.status_code ?? "缺失"} 不等于预期 ${oracle.attack_status_code}`
          : `触发组输出未包含目标差分标记 "${oracle.attack_must_contain}"`,
      );
    }
    if (!controlStatusOk || controlContains) {
      error_codes.push("control_baseline_triggered");
      reasons.push(
        !controlStatusOk
          ? `对照组状态码 ${control.status_code ?? "缺失"} 不等于预期 ${oracle.control_status_code}`
          : `对照组同样包含标记 "${controlForbidden}"，未形成有效隔离差分`,
      );
    }
  } else if (oracle.kind === "oast_receipt") {
    const matchReceipts = (obs: DeterministicRunObservationType) =>
      (obs.oast_receipts ?? []).filter(
        (receipt) => receipt.channel === oracle.channel && receipt.token === oracle.correlation_token,
      );
    const attackReceipts = matchReceipts(attack);
    const controlReceipts = matchReceipts(control);
    expected_summary = `channel=${oracle.channel} 命中关联令牌回执>=${oracle.min_receipts}，阴性对照组回执=0`;
    actual_summary = `attack_receipts=${attackReceipts.length}, control_receipts=${controlReceipts.length}`;

    if (attackReceipts.length < oracle.min_receipts) {
      error_codes.push("attack_oracle_not_matched");
      reasons.push(`触发组带外回执数 ${attackReceipts.length} 低于最小要求 ${oracle.min_receipts}`);
    }
    if (oracle.require_zero_control_receipts && controlReceipts.length > 0) {
      error_codes.push("control_baseline_triggered");
      reasons.push(`阴性对照组产生了 ${controlReceipts.length} 条带外回执，无法归因于攻击载荷`);
    }
  } else if (oracle.kind === "log_pattern") {
    const attackLog = selectLogStream(attack, oracle.stream);
    const controlLog = selectLogStream(control, oracle.stream);
    const attackMatched = matchesPattern(attackLog, oracle.pattern, oracle.match_mode);
    const controlMatched = matchesPattern(controlLog, oracle.pattern, oracle.match_mode);
    expected_summary = `stream=${oracle.stream} 触发组命中 (${oracle.match_mode}) "${oracle.pattern}"；对照组不命中`;
    actual_summary = `attack_matched=${attackMatched}, control_matched=${controlMatched}, attack_exit=${attack.exit_code}, control_exit=${control.exit_code}`;

    if (attackIntegrity.sha256 === controlIntegrity.sha256) {
      error_codes.push("control_artifact_identical");
      reasons.push("触发组与对照组留存日志摘要完全一致");
    }
    if (!attackMatched) {
      error_codes.push("attack_oracle_not_matched");
      reasons.push(`触发组 ${oracle.stream} 未命中预期模式 "${oracle.pattern}"`);
    }
    if (oracle.must_not_match_control && controlMatched) {
      error_codes.push("control_baseline_triggered");
      reasons.push(`阴性对照组 ${oracle.stream} 同样命中模式 "${oracle.pattern}"`);
    }
  }

  const differential_digest = contentIntegrityDigest(
    JSON.stringify({
      oracle_kind: oracle.kind,
      attack_sha256: attackIntegrity.sha256,
      control_sha256: controlIntegrity.sha256,
      attack_exit: attack.exit_code,
      control_exit: control.exit_code,
    }),
  ).slice(0, 32);

  const uniqueCodes = [...new Set(error_codes)];
  const passed = uniqueCodes.length === 0;
  // 若对照组正常而触发组未命中，明确给出 refutes；若对照组本身异常或完整性/边界问题则记 inconclusive（防止误把环境噪声标成 refuted）。
  const outcome: "supports" | "refutes" | "inconclusive" = passed
    ? "supports"
    : uniqueCodes.length === 1 && uniqueCodes[0] === "attack_oracle_not_matched"
      ? "refutes"
      : "inconclusive";

  const attempted_refutation = passed
    ? [
        `平台托管阴性对照（${spec.control_baseline!.description}）在镜像 ${spec.runtime_image_key} 上复测通过，未触发 ${oracle.kind} 预言机（control_exit=${control.exit_code}, diff=${differential_digest}）。`,
      ]
    : [];

  return {
    ok: passed,
    outcome,
    oracle_kind: oracle.kind,
    verified_attack_sha256: attackIntegrity.sha256,
    verified_control_sha256: controlIntegrity.sha256,
    differential_digest,
    error_codes: uniqueCodes,
    reasons,
    expected_summary,
    actual_summary,
    attempted_refutation,
  };
}

/**
 * 将托管确定性复现结果投影为平台独立结构化 Fact（`source_role = "platform_verifier"`）。
 * 严禁包含 Maker 文本自述；只包含平台采集到的退出码、对照差分与 SHA-256 存证。
 */
export function buildPlatformVerifierFact(input: {
  nodeId: string;
  findingId: string;
  verifierJobId: string;
  spec: DeterministicPocSpecType;
  observations: DeterministicRunPair;
  evaluation: DeterministicOracleEvaluation;
}): PlatformVerifierFactProjection {
  const { nodeId, findingId, verifierJobId, spec, observations, evaluation } = input;
  const attack = observations.attack;
  const control = observations.control;
  const artifact_refs: Array<{ uri: string; sha256: string }> = [
    { uri: attack.artifact_uri, sha256: attack.artifact_sha256 },
    ...(control ? [{ uri: control.artifact_uri, sha256: control.artifact_sha256 }] : []),
  ];
  const observed_content_digests: Record<string, string> = {
    ...(evaluation.verified_attack_sha256 ? { [attack.artifact_uri]: evaluation.verified_attack_sha256 } : {}),
    ...(control && evaluation.verified_control_sha256 ? { [control.artifact_uri]: evaluation.verified_control_sha256 } : {}),
  };

  return {
    node_id: nodeId,
    finding_id: findingId,
    job_id: verifierJobId,
    job_type: PLATFORM_VERIFIER_SOURCE_ROLE,
    job_status: "succeeded",
    source_job_id: verifierJobId,
    source_role: PLATFORM_VERIFIER_SOURCE_ROLE,
    evidence_kind: DETERMINISTIC_VERIFIER_EVIDENCE_KIND,
    outcome: evaluation.outcome,
    subject_revision: spec.subject_revision,
    environment: `managed:${spec.runtime_image_key}`,
    runtime_digest: attack.runtime_digest,
    exit_code: attack.exit_code,
    steps: [
      `managed_attack: ${spec.replay_command.argv.join(" ")}`,
      ...(spec.control_baseline
        ? [`managed_control: ${spec.control_baseline.replay_command.argv.join(" ")}`]
        : []),
    ],
    expected: evaluation.expected_summary,
    actual: evaluation.actual_summary,
    artifact_refs,
    observed_content_digests,
    content_readable: true,
    attempted_refutation: evaluation.attempted_refutation,
    limitations: evaluation.ok ? [] : evaluation.reasons,
    deterministic_verification: {
      v: DETERMINISTIC_POC_VERIFIER_VERSION,
      verifier: PLATFORM_VERIFIER_SOURCE_ROLE,
      oracle_kind: spec.expected_oracle.kind,
      runtime_image_key: spec.runtime_image_key,
      spec_sha256: deterministicPocSpecDigest(spec),
      attack_exit_code: attack.exit_code,
      control_exit_code: control?.exit_code ?? null,
      attack_sha256: attack.artifact_sha256,
      control_sha256: control?.artifact_sha256 ?? null,
      differential_digest: evaluation.differential_digest,
      control_baseline_verified: evaluation.ok,
      authorization_verified: evaluation.ok && attack.authorization_verified === true && control?.authorization_verified === true,
      passed: evaluation.ok,
      error_codes: evaluation.error_codes,
    },
  };
}

/**
 * 托管端到端执行与投影入口：先预检规范 → 仅在安全允许时执行 → 评估客观预言机 → 投影独立 Fact。
 */
export async function runManagedDeterministicVerification(input: {
  nodeId: string;
  verifierJobId: string;
  rawSpec: unknown;
  policy: DeterministicVerifierPolicyContext;
  executor?: ManagedDeterministicExecutor | null;
  context?: ManagedDeterministicExecutionContext;
}): Promise<{
  ok: boolean;
  evaluation: DeterministicOracleEvaluation;
  fact: PlatformVerifierFactProjection | null;
}> {
  const validated = validateDeterministicPocSpec(input.rawSpec, input.policy);
  if (!validated.ok || !validated.spec) {
    return {
      ok: false,
      evaluation: evaluateDeterministicOracle(input.rawSpec, { attack: null, control: null }, input.policy),
      fact: null,
    };
  }
  if (!input.executor) {
    return {
      ok: false,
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
  const observations = await input.executor.execute({
    spec: validated.spec,
    findingId: input.policy.findingId,
    verifierJobId: input.verifierJobId,
    ...(input.context ? { context: input.context } : {}),
  });
  const evaluation = evaluateDeterministicOracle(validated.spec, observations, input.policy);
  const fact = buildPlatformVerifierFact({
    nodeId: input.nodeId,
    findingId: input.policy.findingId,
    verifierJobId: input.verifierJobId,
    spec: validated.spec,
    observations,
    evaluation,
  });
  return { ok: evaluation.ok, evaluation, fact };
}

/**
 * 将平台独立验证结果包装为 `canvas_nodes` 行形状，供 `buildEvidenceSnapshot` 与 `verify` 流水线直接消费。
 * 强制 `source_role = "platform_verifier"`、`job_type = "platform_verifier"`，绝不混入 Maker 文本自述。
 */
export function toDeterministicEvidenceCanvasNodeRow(
  fact: PlatformVerifierFactProjection,
): Record<string, unknown> {
  return {
    id: fact.node_id,
    job_id: fact.job_id,
    job_type: PLATFORM_VERIFIER_SOURCE_ROLE,
    job_status: fact.job_status,
    title: `platform_verifier:${fact.deterministic_verification.oracle_kind}`,
    body_json: {
      verification: {
        finding_id: fact.finding_id,
        evidence_kind: fact.evidence_kind,
        outcome: fact.outcome,
        subject_revision: fact.subject_revision,
        environment: fact.environment,
        runtime_digest: fact.runtime_digest,
        exit_code: fact.exit_code,
        steps: fact.steps,
        expected: fact.expected,
        actual: fact.actual,
        artifact_refs: fact.artifact_refs,
        observed_content_digests: fact.observed_content_digests,
        content_readable: fact.content_readable,
        attempted_refutation: fact.attempted_refutation,
        limitations: fact.limitations,
        source_job_id: fact.source_job_id,
        source_role: PLATFORM_VERIFIER_SOURCE_ROLE,
        deterministic_verification: fact.deterministic_verification,
      },
    },
  };
}

/**
 * 仅允许系统内核将平台托管确定性复现结果写入现有 `canvas_nodes`（node_type='fact'）与 `canvas_edges`（tested_by），
 * 不新增平行表、不改写 `database/schema.sql`。
 */
export async function persistPlatformVerifierFact(
  tx: {
    (strings: TemplateStringsArray, ...values: unknown[]): Promise<Array<Record<string, unknown>>>;
    (value: Record<string, unknown>): unknown;
    json(value: unknown): unknown;
  },
  input: {
    canvasId: string;
    findingNodeId: string | null;
    fact: PlatformVerifierFactProjection;
  },
): Promise<{ nodeId: string }> {
  const row = toDeterministicEvidenceCanvasNodeRow(input.fact);
  const body = (row.body_json ?? {}) as Record<string, unknown>;
  const [inserted] = await tx`
    INSERT INTO canvas_nodes ${tx({
      canvas_id: input.canvasId,
      job_id: input.fact.job_id,
      node_type: "fact",
      title: String(row.title ?? "platform_verifier"),
      body_json: body as never,
      status: "open",
      verification_status: "unverified",
    } as never)}
    RETURNING id`;
  const nodeId = String(inserted?.id ?? input.fact.node_id);
  if (input.findingNodeId) {
    const existing = await tx`
      SELECT 1 FROM canvas_edges
      WHERE canvas_id = ${input.canvasId}
        AND from_node_id = ${input.findingNodeId}
        AND to_node_id = ${nodeId}
        AND edge_type = 'tested_by'
      LIMIT 1`;
    if (existing.length === 0) {
      await tx`
        INSERT INTO canvas_edges ${tx({
          canvas_id: input.canvasId,
          from_node_id: input.findingNodeId,
          to_node_id: nodeId,
          edge_type: "tested_by",
        } as never)}`;
    }
  }
  return { nodeId };
}

/**
 * 判断某条 Fact / 证据行是否属于平台托管确定性复现器产出的合格强证据（`source_role === "platform_verifier"`）。
 * 信任边界（缺失或为 false 一律 fail closed）：
 * 1. `authorization_verified === true` 且 `control_baseline_verified === true` 且 `passed === true`；
 * 2. 必须显式提供非空 `originJobId`，且 `source_job_id`（及若存在的 `job_id`）严格不等于 `originJobId`；
 * 3. 历史证据摘要不可变完整性成立（`content_readable !== false`、`artifact_refs` 覆盖触发组与对照组并经 `observed_content_digests` 核验一致）。
 */
export function isQualifiedPlatformVerifierFact(
  row: Record<string, unknown> | FactFirstRecord | FactNodeSnapshot,
  opts?: { originJobId?: string | null },
): boolean {
  const rec = row as Record<string, unknown>;
  if (textField(rec.source_role) !== PLATFORM_VERIFIER_SOURCE_ROLE) return false;
  const jobType = textField(rec.job_type);
  if (jobType && jobType !== PLATFORM_VERIFIER_SOURCE_ROLE) return false;
  if (textField(rec.job_status) !== "succeeded") return false;
  if (textField(rec.outcome) !== "supports") return false;
  const sourceJobId = textField(rec.source_job_id);
  const jobId = textField(rec.job_id);
  const originJobId = textField(opts?.originJobId);
  if (!sourceJobId || !originJobId) return false;
  if (jobId && jobId !== sourceJobId) return false;
  if (sourceJobId === originJobId || jobId === originJobId) return false;
  if (rec.content_readable === false) return false;
  if (!textField(rec.subject_revision) || !textField(rec.expected) || !textField(rec.actual)) return false;
  const det = rec.deterministic_verification;
  if (!det || typeof det !== "object" || Array.isArray(det)) return false;
  const d = det as Record<string, unknown>;
  if (d.verifier !== PLATFORM_VERIFIER_SOURCE_ROLE) return false;
  if (d.passed !== true || d.control_baseline_verified !== true || d.authorization_verified !== true) return false;
  const attackSha = normalizedSha256(d.attack_sha256);
  const controlSha = normalizedSha256(d.control_sha256);
  if (!attackSha || !controlSha) return false;
  const oracleKind = textField(d.oracle_kind);
  if (oracleKind === "differential_response" || oracleKind === "log_pattern") {
    if (attackSha === controlSha) return false;
  } else if (oracleKind === "exit_code_crash") {
    if (
      typeof d.attack_exit_code !== "number"
      || typeof d.control_exit_code !== "number"
      || d.attack_exit_code === 0
      || d.attack_exit_code === d.control_exit_code
    ) {
      return false;
    }
  } else if (oracleKind === "oast_receipt") {
    if (!textField(d.differential_digest)) return false;
  } else {
    return false;
  }
  const refs = Array.isArray(rec.artifact_refs) ? rec.artifact_refs : [];
  const observedRaw = rec.observed_content_digests;
  if (!observedRaw || typeof observedRaw !== "object" || Array.isArray(observedRaw)) return false;
  const observed = observedRaw as Record<string, unknown>;
  let verifiedAttackRef = false;
  let verifiedControlRef = false;
  let validRefCount = 0;
  for (const item of refs) {
    if (!item || typeof item !== "object") return false;
    const r = item as Record<string, unknown>;
    const uri = textField(r.uri);
    const declaredSha = normalizedSha256(r.sha256);
    if (!uri || !declaredSha) return false;
    const observedSha = normalizedSha256(observed[uri]);
    if (!observedSha || evaluateDeclaredDigest(declaredSha, observedSha) !== "match") return false;
    validRefCount += 1;
    if (declaredSha === attackSha) verifiedAttackRef = true;
    if (declaredSha === controlSha) verifiedControlRef = true;
  }
  return validRefCount > 0 && verifiedAttackRef && verifiedControlRef;
}

/**
 * 中危可确定性复现洞快车道判定：
 * - 高危 / 严重（`high` / `critical`）及未知严重度一律保持完整独立 `review + test` 核验边界，绝不走快车道；
 * - 中危 / 低危（`medium` / `low`）必须提供非空 `originJobId` 与冻结 `subjectRevision`，且具备平台托管确定性复现器（`platform_verifier`）
 *   产出的通过、已授权核验（`authorization_verified === true`）、独立于 Maker Job（`source_job_id !== originJobId`）、带阴性对照与实测 SHA-256 的独立 Fact，
 *   才可跳过额外 LLM `independent_review` 轮次直接进入统一确认硬门（绝不豁免修订号、不可变历史证据摘要、observed_impact 与阴性对照硬门，绝不全局写死 L3 门槛）。
 */
export function isDeterministicMediumFastTrackEligible(input: {
  findingProfile?: string | null;
  findingSeverity?: string | null;
  facts: ReadonlyArray<Record<string, unknown> | FactFirstRecord>;
  originJobId?: string | null;
  findingId?: string | null;
  subjectRevision?: string | null;
}): boolean {
  const sev = textField(input.findingSeverity).toLowerCase();
  if (sev !== "medium" && sev !== "low") return false;
  const origin = textField(input.originJobId);
  const findingId = textField(input.findingId);
  const revision = textField(input.subjectRevision);
  if (!origin || !revision) return false;
  return input.facts.some((fact) => {
    const rec = fact as Record<string, unknown>;
    if (!isQualifiedPlatformVerifierFact(rec, { originJobId: origin })) return false;
    const factFinding = textField(rec.finding_id);
    if (findingId && factFinding !== findingId) return false;
    const factRev = textField(rec.subject_revision);
    if (!factRev || factRev !== revision) return false;
    return true;
  });
}
