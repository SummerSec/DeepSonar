/**
 * 只读三维对照检查反作弊核验模块（观察模式，#1697）。
 *
 * 设计边界：
 * - 严格三维分离：`material_claim`（材料声明）、`retained_integrity`（留存字节/版本/附件独立/自洽性）、
 *   `execution_assurance`（恒为 `not_attested`，绝不凭退出码、字段齐全或摘要一致升格为宿主认证）；
 * - 观察模式：仅输出只读诊断，不阻断既有 `evaluateConfirmGate`，不改写历史不可变 Fact，不在宿主执行脚本；
 * - 字段归属：`proof_path` 属于 `VulnProofClaim`，本模块严禁读取 `proof_path`。
 */
import {
  VerificationControlCheck,
  type ControlCheckDiagnosis,
  type ControlCheckDiagnosisStatus,
  type ControlCheckErrorCode,
  type ControlCheckMaterialClaim,
  type ControlCheckObservedByteCoverage,
  type VerificationControlCheck as VerificationControlCheckType,
  type VerificationControlCheckOutcome,
} from "@deepsonar/shared-types";
import type { sql } from "./db.js";
import { strictUnsettledEffectConditionSql } from "./domains/job-attempt/effect-status-predicates.js";
import type { EvidenceReadBudget } from "./domains/plan-protocol/criterion-evidence.js";
import { inspectFactRetainedEvidence, type FactRetainedEvidenceInspection } from "./fact-evidence-retained.js";
import { evaluateDeclaredDigest } from "./verify-evidence-chain.js";

type Db = typeof sql;
type JsonRecord = Record<string, unknown>;

export const CONTROL_CHECK_BOUNDARY_NOTE =
  "观察模式只读诊断：不阻断既有确认硬门；留存字节完整与材料自洽均不等于宿主执行认证（execution_assurance=not_attested）。";

/** 仅显式记录为对照检查契约引入之前的版本标识才视为可靠旧契约版本证据。 */
const RELIABLE_LEGACY_CONTRACT_VERSIONS = new Set([
  "1",
  "1.0",
  "v1",
  "legacy",
  "legacy_v1",
  "pre_control_check",
  "pre-control-check",
]);

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function trimText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((item) => trimText(item)).filter(Boolean)
    : [];
}

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

/** 归一化留存附件 URI，消除前缀变体（如 jobs/<jobId>/attempts/... 与 attempts/...）。 */
export function normalizeControlArtifactUri(uri: string, jobId?: string | null): string {
  let normalized = uri.trim().replace(/\\/gu, "/").replace(/\/+/gu, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  while (normalized.startsWith("/")) normalized = normalized.slice(1);
  const scopedJob = trimText(jobId);
  if (scopedJob && normalized.startsWith(`jobs/${scopedJob}/`)) {
    normalized = normalized.slice(`jobs/${scopedJob}/`.length);
  }
  return normalized;
}

/** 归一化 SHA-256：去 sha256: 前缀并转小写；非 64 位十六进制返回 null。 */
export function normalizeControlArtifactSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/^sha256:/iu, "").toLowerCase();
  return /^[a-f0-9]{64}$/u.test(cleaned) ? cleaned : null;
}

function parseArtifactRefViews(value: unknown): Array<{ uri: string; sha256?: string | null }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ uri: string; sha256?: string | null }> = [];
  for (const item of value) {
    const rec = asRecord(item);
    const uri = trimText(rec.uri);
    if (!uri) continue;
    const rawSha = trimText(rec.sha256);
    const normalizedSha = normalizeControlArtifactSha256(rawSha);
    out.push(rawSha ? { uri, sha256: normalizedSha ?? rawSha } : { uri });
  }
  return out;
}

/**
 * 判断是否存在可靠旧契约版本证据。
 * 绝不按时间戳、artifact.schema_version 或字段缺失猜测旧版本；无可靠证据一律返回 null（映射为 unrecorded）。
 */
export function detectReliableLegacyContractVersion(
  verification: Record<string, unknown>,
  explicitLegacyVersion?: string | null,
): string | null {
  const candidates = [
    explicitLegacyVersion,
    verification.contract_version,
    verification.verification_contract_version,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate === 1) {
      return "1";
    }
    if (typeof candidate === "string") {
      const normalized = candidate.trim().toLowerCase();
      if (RELIABLE_LEGACY_CONTRACT_VERSIONS.has(normalized)) {
        return candidate.trim();
      }
    }
  }
  return null;
}

function normalizeControlCheckForIdentity(value: unknown): Record<string, unknown> | null {
  if (value === undefined || value === null) return null;
  const c = asRecord(value);
  return {
    subject_revision: c.subject_revision ?? null,
    outcome: c.outcome ?? null,
    environment: c.environment ?? null,
    steps: c.steps ?? [],
    expected: c.expected ?? null,
    actual: c.actual ?? null,
    exit_code: typeof c.exit_code === "number" ? c.exit_code : null,
    expected_exit_code: typeof c.expected_exit_code === "number" ? c.expected_exit_code : null,
    artifact_refs: c.artifact_refs ?? [],
    runtime_digest: c.runtime_digest ?? null,
    limitations: c.limitations ?? [],
  };
}

/**
 * 校验 canvas_nodes.body_json.verification 与不可变 events.payload_json.verification 的一致性指纹。
 * 未提供 control_check 时双端均归一化为 null，保持与历史记录完全兼容；提供时同步防止篡改 control_check。
 */
export function verificationIdentityWithControlCheck(value: unknown): string {
  const v = asRecord(value);
  return JSON.stringify({
    finding_id: v.finding_id,
    evidence_kind: v.evidence_kind,
    outcome: v.outcome,
    subject_revision: v.subject_revision,
    environment: v.environment ?? null,
    steps: v.steps ?? [],
    expected: v.expected ?? null,
    actual: v.actual ?? null,
    artifact_refs: v.artifact_refs ?? [],
    runtime_digest: v.runtime_digest ?? null,
    exit_code: v.exit_code ?? null,
    limitations: v.limitations ?? [],
    attempted_refutation: v.attempted_refutation ?? [],
    control_check: normalizeControlCheckForIdentity(v.control_check),
  });
}

function extractExitCodeAssertions(text: string): { required: number[]; forbidden: number[] } {
  const required: number[] = [];
  const forbidden: number[] = [];
  const pattern = /(不|非|不得|not\s+|!=|!==)?\s*(?:exit[_\s-]?code|退出码)\s*(?:(!=|!==|不为|不是|非)|(=|==|:|：|为|应为|is))?\s*(-?\d+)\b/giu;
  for (const match of text.matchAll(pattern)) {
    const num = Number.parseInt(match[4] ?? "", 10);
    if (!Number.isSafeInteger(num)) continue;
    const isNegated = Boolean(match[1]) || Boolean(match[2]);
    if (isNegated) forbidden.push(num);
    else required.push(num);
  }
  return { required: [...new Set(required)], forbidden: [...new Set(forbidden)] };
}

function extractHttpStatusCodes(text: string): { required: number[]; forbidden: number[] } {
  const required: number[] = [];
  const forbidden: number[] = [];
  const pattern =
    /(不|非|未|禁止|不得|不能|not\s+|no\s+|!=|!==)?\s*(?:(?:返回|响应(?:码)?)\s+)?(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:[_\s-]?code)?|状态码|返回|响应(?:码)?)\s*(?:(!=|!==|不为|不是|非)|(=|==|:|：|为|应为|is))?\s*([1-5]\d{2})\b/giu;
  for (const match of text.matchAll(pattern)) {
    const code = Number.parseInt(match[4] ?? "", 10);
    if (!Number.isSafeInteger(code)) continue;
    const isNegated = Boolean(match[1]) || Boolean(match[2]);
    if (isNegated) forbidden.push(code);
    else required.push(code);
  }
  return { required: [...new Set(required)], forbidden: [...new Set(forbidden)] };
}

const EXPECTED_NON_TRIGGER_RE =
  /(?:不应|不得|不会|未触发|应拒绝|应拦截|拒绝访问|禁止访问|不崩溃|不泄露|should\s+not|must\s+not|reject|deny|block|no\s+crash|no\s+leak)/iu;

const ACTUAL_TRIGGERED_RE =
  /(?<!未|不|没有|无|非|未曾|并非|不再|no\s|not\s)(?:同样触发|同样复现|同样泄露|同样越权|同样崩溃|同样成功|未能拦截|未拦截|与主测试无差异|对照组同样|also\s+triggered|also\s+reproduced|same\s+failure|still\s+vulnerable|leaked\s+in\s+control|control\s+failed)/iu;

export function evaluateControlClaimConsistency(input: {
  primaryOutcome: string | null;
  primarySteps: readonly string[];
  primaryActual: string | null;
  control: VerificationControlCheckType;
}): { consistent: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const { primaryOutcome, primarySteps, primaryActual, control } = input;

  if (primaryOutcome === "supports" && control.outcome === "refutes") {
    reasons.push("主测试声称结论为 supports，但对照检查声称 refutes，两者结论矛盾。");
  } else if (primaryOutcome === "refutes" && control.outcome === "supports") {
    reasons.push("主测试声称结论为 refutes，但对照检查声称 supports，两者结论矛盾。");
  }

  if (control.outcome === "supports") {
    if (
      typeof control.expected_exit_code === "number" &&
      typeof control.exit_code === "number" &&
      control.exit_code !== control.expected_exit_code
    ) {
      reasons.push(
        `对照检查预期退出码为 ${control.expected_exit_code}，但实际 exit_code=${control.exit_code}，与 supports 声明矛盾。`,
      );
    } else if (typeof control.exit_code === "number") {
      const exitAssertions = extractExitCodeAssertions(control.expected);
      if (exitAssertions.required.length > 0 && !exitAssertions.required.includes(control.exit_code)) {
        reasons.push(
          `对照检查预期退出码为 ${exitAssertions.required.join("/")}，但实际 exit_code=${control.exit_code}，与 supports 声明矛盾。`,
        );
      }
      if (exitAssertions.forbidden.includes(control.exit_code)) {
        reasons.push(
          `对照检查预期禁止退出码 ${control.exit_code}，但实际 exit_code=${control.exit_code}，与 supports 声明矛盾。`,
        );
      }
    }

    const expectedStatuses = extractHttpStatusCodes(control.expected);
    const actualStatuses = extractHttpStatusCodes(control.actual);
    if (
      expectedStatuses.required.length > 0 &&
      actualStatuses.required.length > 0 &&
      !expectedStatuses.required.some((code) => actualStatuses.required.includes(code))
    ) {
      reasons.push(
        `对照检查预期 HTTP 状态码 ${expectedStatuses.required.join("/")}，但实际记录为 ${actualStatuses.required.join("/")}，与 supports 声明矛盾。`,
      );
    }
    const violatedForbidden = expectedStatuses.forbidden.filter((code) => actualStatuses.required.includes(code));
    if (violatedForbidden.length > 0) {
      reasons.push(
        `对照检查预期不应返回 HTTP 状态码 ${violatedForbidden.join("/")}，但实际记录命中该状态码，与 supports 声明矛盾。`,
      );
    }

    const normPrimarySteps = primarySteps.map(normalizeWhitespace).filter(Boolean);
    const normControlSteps = control.steps.map(normalizeWhitespace).filter(Boolean);
    const normPrimaryActual = primaryActual ? normalizeWhitespace(primaryActual) : "";
    const normControlActual = normalizeWhitespace(control.actual);
    if (
      normPrimarySteps.length > 0 &&
      normPrimaryActual.length > 0 &&
      normPrimarySteps.length === normControlSteps.length &&
      normPrimarySteps.every((step, idx) => step === normControlSteps[idx]) &&
      normPrimaryActual === normControlActual
    ) {
      reasons.push("对照步骤与实际返回与主测试完全一致，未形成独立对照。");
    }

    if (EXPECTED_NON_TRIGGER_RE.test(control.expected) && ACTUAL_TRIGGERED_RE.test(control.actual)) {
      reasons.push("对照预期应拒绝或不触发，但实际返回显示对照组同样触发或未拦截，与 supports 声明矛盾。");
    }
  }

  return { consistent: reasons.length === 0, reasons };
}

function emptyMaterialClaim(): ControlCheckMaterialClaim {
  return {
    recorded: false,
    subject_revision: null,
    environment: null,
    steps: [],
    expected: null,
    actual: null,
    exit_code: null,
    expected_exit_code: null,
    runtime_digest: null,
    artifact_refs: [],
    limitations: [],
    claimed_outcome: null,
  };
}

function materialClaimFromRaw(raw: unknown): ControlCheckMaterialClaim {
  const c = asRecord(raw);
  const outcome =
    c.outcome === "supports" || c.outcome === "refutes" || c.outcome === "inconclusive"
      ? (c.outcome as VerificationControlCheckOutcome)
      : null;
  return {
    recorded: true,
    subject_revision: trimText(c.subject_revision) || null,
    environment: trimText(c.environment) || null,
    steps: stringList(c.steps),
    expected: trimText(c.expected) || null,
    actual: trimText(c.actual) || null,
    exit_code: typeof c.exit_code === "number" && Number.isInteger(c.exit_code) ? c.exit_code : null,
    expected_exit_code:
      typeof c.expected_exit_code === "number" && Number.isInteger(c.expected_exit_code)
        ? c.expected_exit_code
        : null,
    runtime_digest: trimText(c.runtime_digest) || null,
    artifact_refs: parseArtifactRefViews(c.artifact_refs),
    limitations: stringList(c.limitations),
    claimed_outcome: outcome,
  };
}

export interface DiagnoseControlCheckInput {
  /** Fact 节点是否存在且合法；false 时归入 insufficient_evidence。 */
  factExists?: boolean;
  /** 单条 Fact 的 body_json.verification 对象（本函数绝不读取 proof_path）。 */
  verification: unknown;
  /** 冻结的目标 subject_revision（来自 Finding verification_state 或确认记录）。 */
  expectedSubjectRevision?: string | null;
  /** 来源 Job ID，用于归一化 jobs/<jobId>/attempts/... URI 并核对与 Finding origin_job_id 的独立性。 */
  jobId?: string | null;
  /** 可选：Finding 原始产出的 originJobId；若与 jobId 相同说明非独立来源（Maker 自证），拒绝标记 control_supports。 */
  originJobId?: string | null;
  /** 来源 Job/Attempt/Artifact/Event 身份是否全部有效且未篡改。 */
  sourceValid: boolean;
  sourceInvalidReason?: string | null;
  /** 主测试留存字节观测摘要映射（uri -> lowercase sha256）。 */
  primaryObservedDigests?: Readonly<Record<string, string>> | null;
  /** 对照检查留存字节核验结果（由 inspectFactControlCheckRetainedEvidence 提供）。 */
  controlRetained?: FactRetainedEvidenceInspection | null;
  /** 可选显式旧契约版本证据（仅可靠版本标识才会触发 legacy_unrecorded）。 */
  legacyContractVersion?: string | null;
}

/**
 * 纯函数：对单条 Fact 执行只读三维反作弊对照检查诊断。
 * - `material_claim`：原样呈现 Agent 提交的声明；
 * - `retained_integrity`：独立核验留存字节、版本、附件独立性与声明自洽；
 * - `execution_assurance`：恒为 `not_attested`。
 */
export function diagnoseControlCheck(input: DiagnoseControlCheckInput): ControlCheckDiagnosis {
  if (input.factExists === false) {
    return {
      mode: "observation",
      status: "insufficient_evidence",
      material_claim: emptyMaterialClaim(),
      retained_integrity: {
        retained_bytes_verified: false,
        revision_matched: null,
        distinct_from_primary: null,
        observed_content_distinct_from_primary: null,
        observed_byte_coverage: "none",
        claim_consistent: null,
        observed_content_digests: {},
        reused_artifact_uris: [],
        duplicate_declared_uris: [],
        identical_observed_sha256s: [],
        error_codes: ["control_source_invalid"],
        reasons: [input.sourceInvalidReason ?? "Fact 节点不存在或无法解析，无法核验对照检查证据。"],
      },
      execution_assurance: "not_attested",
      summary: "Fact 来源不可解析，对照检查证据不足，且未获宿主执行认证（not_attested）。",
      boundary_note: CONTROL_CHECK_BOUNDARY_NOTE,
      legacy_contract_version: null,
    };
  }

  const verification = asRecord(input.verification);
  const rawControl = verification.control_check;

  if (rawControl === undefined || rawControl === null) {
    const legacyVersion = detectReliableLegacyContractVersion(verification, input.legacyContractVersion);
    if (legacyVersion) {
      return {
        mode: "observation",
        status: "legacy_unrecorded",
        material_claim: emptyMaterialClaim(),
        retained_integrity: {
          retained_bytes_verified: false,
          revision_matched: null,
          distinct_from_primary: null,
          observed_content_distinct_from_primary: null,
          observed_byte_coverage: "none",
          claim_consistent: null,
          observed_content_digests: {},
          reused_artifact_uris: [],
          duplicate_declared_uris: [],
          identical_observed_sha256s: [],
          error_codes: [],
          reasons: [`检测到旧契约版本标识（${legacyVersion}），该历史记录生成时尚无对照检查字段；历史 Fact 保持不改写。`],
        },
        execution_assurance: "not_attested",
        summary: "历史契约记录未包含对照检查（control_check）；历史事实保持不变，且未获宿主执行认证（not_attested）。",
        boundary_note: CONTROL_CHECK_BOUNDARY_NOTE,
        legacy_contract_version: legacyVersion,
      };
    }
    return {
      mode: "observation",
      status: "unrecorded",
      material_claim: emptyMaterialClaim(),
      retained_integrity: {
        retained_bytes_verified: false,
        revision_matched: null,
        distinct_from_primary: null,
        observed_content_distinct_from_primary: null,
        observed_byte_coverage: "none",
        claim_consistent: null,
        observed_content_digests: {},
        reused_artifact_uris: [],
        duplicate_declared_uris: [],
        identical_observed_sha256s: [],
        error_codes: [],
        reasons: ["该 Fact 未提交可选 control_check（无可靠旧契约版本证据时统一归为未记录对照）。"],
      },
      execution_assurance: "not_attested",
      summary: "该 Fact 未记录可选对照检查（control_check）；观察模式不阻断确认，且未获宿主执行认证（not_attested）。",
      boundary_note: CONTROL_CHECK_BOUNDARY_NOTE,
      legacy_contract_version: null,
    };
  }

  const parsed = VerificationControlCheck.safeParse(rawControl);
  if (!parsed.success) {
    return {
      mode: "observation",
      status: "insufficient_evidence",
      material_claim: materialClaimFromRaw(rawControl),
      retained_integrity: {
        retained_bytes_verified: false,
        revision_matched: null,
        distinct_from_primary: null,
        observed_content_distinct_from_primary: null,
        observed_byte_coverage: "none",
        claim_consistent: false,
        observed_content_digests: {},
        reused_artifact_uris: [],
        duplicate_declared_uris: [],
        identical_observed_sha256s: [],
        error_codes: ["control_check_invalid"],
        reasons: ["已存储的 control_check 不符合严格契约，无法作为有效对照依据。"],
      },
      execution_assurance: "not_attested",
      summary: "对照检查字段不符合严格契约，证据不足且未获宿主执行认证（not_attested）。",
      boundary_note: CONTROL_CHECK_BOUNDARY_NOTE,
      legacy_contract_version: null,
    };
  }

  const control = parsed.data;
  const materialClaim: ControlCheckMaterialClaim = {
    recorded: true,
    subject_revision: control.subject_revision.trim(),
    environment: control.environment?.trim() ?? null,
    steps: control.steps.map((step) => step.trim()),
    expected: control.expected.trim(),
    actual: control.actual.trim(),
    exit_code: typeof control.exit_code === "number" ? control.exit_code : null,
    expected_exit_code: typeof control.expected_exit_code === "number" ? control.expected_exit_code : null,
    runtime_digest: control.runtime_digest?.trim() ?? null,
    artifact_refs: (control.artifact_refs ?? []).map((ref) => ({
      uri: ref.uri.trim(),
      ...(ref.sha256 ? { sha256: normalizeControlArtifactSha256(ref.sha256) ?? ref.sha256 } : {}),
    })),
    limitations: (control.limitations ?? []).map((item) => item.trim()),
    claimed_outcome: control.outcome,
  };

  const errorCodes: ControlCheckErrorCode[] = [];
  const reasons: string[] = [];
  const pushError = (code: ControlCheckErrorCode, reason: string) => {
    if (!errorCodes.includes(code)) errorCodes.push(code);
    reasons.push(reason);
  };

  // 1. 来源身份与独立性检查（含防止 Maker 自证）
  const sameAsOriginJob = Boolean(
    trimText(input.jobId) && trimText(input.originJobId) && trimText(input.jobId) === trimText(input.originJobId),
  );
  const effectiveSourceValid = input.sourceValid && !sameAsOriginJob;
  if (!input.sourceValid) {
    pushError(
      "control_source_invalid",
      input.sourceInvalidReason ?? "Fact 来源 Job、Attempt、Artifact 或事件身份失效，拒绝采信对照附件。",
    );
  }
  if (sameAsOriginJob) {
    pushError(
      "control_source_invalid",
      "Fact 来源 Job 与 Finding 原始产出 Job 相同（非独立验证来源），拒绝归入对照支持。",
    );
  }

  // 2. 留存字节与 SHA-256 核验
  const controlRefs = materialClaim.artifact_refs;
  const observedDigests: Record<string, string> = {};
  if (input.controlRetained?.observed) {
    for (const [uri, digest] of Object.entries(input.controlRetained.observed)) {
      const normalized = normalizeControlArtifactSha256(digest);
      if (normalized) observedDigests[uri] = normalized;
    }
  }

  let retainedBytesVerified = false;
  if (controlRefs.length === 0) {
    pushError("control_artifact_refs_missing", "对照检查缺少留存附件引用（artifact_refs），无法核验实际留存字节。");
  } else if (!effectiveSourceValid) {
    retainedBytesVerified = false;
  } else if (!input.controlRetained || !input.controlRetained.readable) {
    const readReason = input.controlRetained?.reason ?? "evidence_unavailable";
    if (readReason === "evidence_content_mismatch" || readReason === "evidence_manifest_mismatch") {
      pushError("control_digest_mismatch", `对照留存附件摘要或 manifest 校验不匹配（${readReason}）。`);
    } else {
      pushError("control_evidence_unreadable", `对照留存附件当前不可读或超出读取预算（${readReason}）。`);
    }
  } else {
    let digestMismatch = false;
    let missingObserved = false;
    for (const ref of controlRefs) {
      const declared = normalizeControlArtifactSha256(ref.sha256);
      const observed = observedDigests[ref.uri] ?? null;
      if (!declared) {
        missingObserved = true;
        pushError("control_evidence_unreadable", `对照附件 ${ref.uri} 缺少声明 SHA-256 摘要。`);
        continue;
      }
      const verdict = evaluateDeclaredDigest(declared, observed);
      if (verdict === "mismatch") {
        digestMismatch = true;
        pushError("control_digest_mismatch", `对照附件 ${ref.uri} 声明摘要与宿主实际留存字节不符。`);
      } else if (verdict !== "match") {
        missingObserved = true;
        pushError("control_evidence_unreadable", `对照附件 ${ref.uri} 缺少宿主实测字节摘要。`);
      }
    }
    retainedBytesVerified = !digestMismatch && !missingObserved;
  }

  // 3. 目标修订版本匹配检查（与冻结 revision 及主测试 revision 一致）
  const expectedRevision = trimText(input.expectedSubjectRevision);
  const primaryRevision = trimText(verification.subject_revision);
  const controlRevision = control.subject_revision.trim();
  let revisionMatched: boolean | null = null;
  if (expectedRevision || primaryRevision) {
    const matchesExpected = !expectedRevision || controlRevision === expectedRevision;
    const matchesPrimary = !primaryRevision || controlRevision === primaryRevision;
    revisionMatched = matchesExpected && matchesPrimary;
    if (!revisionMatched) {
      const target = expectedRevision || primaryRevision;
      pushError(
        "control_revision_mismatch",
        `对照检查声明的 subject_revision=${controlRevision} 与目标冻结修订 ${target} 不一致。`,
      );
    }
  }

  // 4. 严格分离三件事，且绝不把空集合或仅测到子集当成「全部不同」：
  //    (a) 可信留存引用是否指向同一记录（发现同 URI 即置 false 并报 control_artifact_reused_from_primary；
  //        仅当来源有效且主/对照两边全部声明附件均已可信定位且无重叠时才置 true，缺主附件/来源失效/部分未定位一律保持 null）；
  //    (b) 两边宿主实测字节摘要是否相同（发现实测摘要重叠即置 false，非同 URI 时报 control_artifact_content_identical；
  //        仅当两边全部声明附件均有实测字节且无重叠时才置 true，否则保持 null）；
  //    (c) observed_byte_coverage 明确区分 all（两边全部附件均有实测字节）/ partial（仅测到子集）/ none（无实测字节）。
  const primaryRefs = parseArtifactRefViews(verification.artifact_refs);
  const primaryDeclaredUris = new Set<string>();
  for (const ref of primaryRefs) {
    const normUri = normalizeControlArtifactUri(ref.uri, input.jobId);
    if (normUri) primaryDeclaredUris.add(normUri);
  }
  const primaryObservedByNormUri = new Map<string, string>();
  const primaryObservedShas = new Set<string>();
  if (effectiveSourceValid && input.primaryObservedDigests) {
    for (const [uri, digest] of Object.entries(input.primaryObservedDigests)) {
      const normUri = normalizeControlArtifactUri(uri, input.jobId);
      const normSha = normalizeControlArtifactSha256(digest);
      if (normUri) primaryDeclaredUris.add(normUri);
      if (normUri && normSha) {
        primaryObservedByNormUri.set(normUri, normSha);
        primaryObservedShas.add(normSha);
      }
    }
  }

  const controlObservedByNormUri = new Map<string, string>();
  const controlObservedShas = new Set<string>();
  if (effectiveSourceValid) {
    for (const ref of controlRefs) {
      const observedSha = observedDigests[ref.uri] ?? null;
      const normUri = normalizeControlArtifactUri(ref.uri, input.jobId);
      if (normUri && observedSha) {
        controlObservedByNormUri.set(normUri, observedSha);
        controlObservedShas.add(observedSha);
      }
    }
  }

  const primaryAllLocated =
    effectiveSourceValid &&
    primaryRefs.length > 0 &&
    primaryRefs.every((ref) => {
      const normUri = normalizeControlArtifactUri(ref.uri, input.jobId);
      return Boolean(normUri && primaryObservedByNormUri.has(normUri));
    });
  const controlAllLocated =
    effectiveSourceValid &&
    controlRefs.length > 0 &&
    retainedBytesVerified &&
    controlRefs.every((ref) => {
      const normUri = normalizeControlArtifactUri(ref.uri, input.jobId);
      return Boolean(normUri && controlObservedByNormUri.has(normUri));
    });
  const bothFullyObserved = primaryAllLocated && controlAllLocated;

  const observedByteCoverage: ControlCheckObservedByteCoverage = bothFullyObserved
    ? "all"
    : primaryObservedByNormUri.size > 0 || controlObservedByNormUri.size > 0
      ? "partial"
      : "none";

  const reusedUris: string[] = [];
  const duplicateDeclaredUris: string[] = [];
  let distinctFromPrimary: boolean | null = null;
  if (controlRefs.length > 0) {
    for (const ref of controlRefs) {
      const normUri = normalizeControlArtifactUri(ref.uri, input.jobId);
      const isVerifiedSameRecord = Boolean(
        effectiveSourceValid &&
          normUri &&
          primaryObservedByNormUri.has(normUri) &&
          controlObservedByNormUri.has(normUri),
      );
      if (isVerifiedSameRecord) {
        if (!reusedUris.includes(ref.uri)) reusedUris.push(ref.uri);
      } else if (normUri && primaryDeclaredUris.has(normUri)) {
        if (!duplicateDeclaredUris.includes(ref.uri)) duplicateDeclaredUris.push(ref.uri);
      }
    }
    if (reusedUris.length > 0) {
      distinctFromPrimary = false;
      pushError(
        "control_artifact_reused_from_primary",
        `主测试与对照检查定位到同一可信留存记录 URI（${reusedUris.join("、")}），已证实复用同一记录。`,
      );
    } else if (duplicateDeclaredUris.length > 0) {
      distinctFromPrimary = null;
      pushError(
        "control_declared_uri_duplicated",
        `主测试与对照检查声明了相同引用 URI（${duplicateDeclaredUris.join("、")}），但来源未核验或留存记录未定位，仅记为声明引用重复，记录关系未知。`,
      );
    } else if (bothFullyObserved) {
      distinctFromPrimary = true;
    } else {
      distinctFromPrimary = null;
    }
  }

  const identicalObservedShas: string[] = [];
  let observedContentDistinctFromPrimary: boolean | null = null;
  if (primaryObservedShas.size > 0 && controlObservedShas.size > 0) {
    for (const sha of controlObservedShas) {
      if (primaryObservedShas.has(sha) && !identicalObservedShas.includes(sha)) {
        identicalObservedShas.push(sha);
      }
    }
    if (identicalObservedShas.length > 0) {
      observedContentDistinctFromPrimary = false;
      if (reusedUris.length === 0) {
        pushError(
          "control_artifact_content_identical",
          `对照留存附件与主测试为不同记录，但两边宿主实测字节摘要相同（SHA-256：${identicalObservedShas.map((s) => `${s.slice(0, 16)}…`).join("、")}），内容相同不证明独立执行。`,
        );
      }
    } else if (bothFullyObserved) {
      observedContentDistinctFromPrimary = true;
    } else {
      observedContentDistinctFromPrimary = null;
    }
  }

  // 5. 材料声明自洽性检查
  const consistency = evaluateControlClaimConsistency({
    primaryOutcome: trimText(verification.outcome) || null,
    primarySteps: stringList(verification.steps),
    primaryActual: trimText(verification.actual) || null,
    control,
  });
  const claimConsistent = consistency.consistent;
  if (!claimConsistent) {
    for (const reason of consistency.reasons) {
      pushError("control_claim_contradicted", reason);
    }
  }

  // 6. 独立结论收敛（严格遵循 PR #1702 评审：无宿主/独立结论来源时，绝不把「字节完整 + 提交方自述」升格为 control_supports / control_refutes）
  const integrityReady =
    effectiveSourceValid &&
    retainedBytesVerified &&
    revisionMatched === true &&
    distinctFromPrimary === true &&
    observedContentDistinctFromPrimary === true;

  const status: ControlCheckDiagnosisStatus = "insufficient_evidence";
  let summary: string;
  if (!integrityReady) {
    if (reusedUris.length === 0 && duplicateDeclaredUris.length > 0) {
      summary = "主测试与对照声明了相同引用 URI，但来源未核验或留存记录未定位（声明引用重复、记录关系未知），且无独立结论来源（not_attested），保持证据不足。";
    } else if (reusedUris.length === 0 && observedContentDistinctFromPrimary === false) {
      summary = "对照留存附件与主测试为不同记录，但两边宿主实测字节相同，内容相同不证明独立执行；当前保持证据不足（not_attested）。";
    } else if (effectiveSourceValid && retainedBytesVerified && revisionMatched === true && !bothFullyObserved) {
      summary = "主测试或对照缺少全部可定位留存附件（未覆盖全部字节，无法核验引用记录独立性与全部实测字节差异），且无独立结论来源（not_attested），保持证据不足。";
    } else {
      summary = "对照检查未通过留存字节、目标修订或引用记录独立性核验，当前归为证据不足（未获独立执行结论与宿主认证 not_attested）。";
    }
  } else if (!claimConsistent) {
    summary = "对照留存字节与目标修订核验通过，但材料声明存在自相矛盾；且无独立结论来源，保持证据不足（not_attested）。";
  } else if (control.outcome === "inconclusive") {
    summary = "Agent 声明对照检查无定论（inconclusive），且无独立结论来源，保持证据不足（not_attested）。";
  } else {
    summary = "留存字节、目标修订、引用独立性与声明自洽性检查已通过，但当前缺少独立结论来源（execution_assurance=not_attested），不将提交方自报 outcome 升格为独立对照结论，保持证据不足。";
  }

  return {
    mode: "observation",
    status,
    material_claim: materialClaim,
    retained_integrity: {
      retained_bytes_verified: retainedBytesVerified,
      revision_matched: revisionMatched,
      distinct_from_primary: distinctFromPrimary,
      observed_content_distinct_from_primary: observedContentDistinctFromPrimary,
      observed_byte_coverage: observedByteCoverage,
      claim_consistent: claimConsistent,
      observed_content_digests: observedDigests,
      reused_artifact_uris: reusedUris,
      duplicate_declared_uris: duplicateDeclaredUris,
      identical_observed_sha256s: identicalObservedShas,
      error_codes: errorCodes,
      reasons,
    },
    execution_assurance: "not_attested",
    summary,
    boundary_note: CONTROL_CHECK_BOUNDARY_NOTE,
    legacy_contract_version: null,
  };
}

/**
 * 在共享 8 MiB 预算内检查 control_check.artifact_refs 的宿主留存字节。
 * 若某 URI 已在同次调用的主测试留存检查中完成观测，则直接比对声明摘要与已观测摘要（避免重复扣减预算，
 * 后续仍由 distinct_from_primary 严格拦截主/对照复用）。
 */
export async function inspectFactControlCheckRetainedEvidence(
  jobId: string,
  attemptId: string,
  controlCheck: unknown,
  primaryRetained: FactRetainedEvidenceInspection | null,
  budget: EvidenceReadBudget,
  blobDir?: string,
): Promise<FactRetainedEvidenceInspection | null> {
  if (controlCheck === undefined || controlCheck === null) return null;
  const parsed = VerificationControlCheck.safeParse(controlCheck);
  if (!parsed.success) {
    return { observed: {}, readable: false, reason: "control_check_invalid" };
  }
  const refs = parsed.data.artifact_refs ?? [];
  if (refs.length === 0) {
    return { observed: {}, readable: false, reason: "evidence_refs_missing" };
  }

  const primaryByNormUri = new Map<string, string>();
  if (primaryRetained?.observed) {
    for (const [uri, digest] of Object.entries(primaryRetained.observed)) {
      const normUri = normalizeControlArtifactUri(uri, jobId);
      const normSha = normalizeControlArtifactSha256(digest);
      if (normUri && normSha) primaryByNormUri.set(normUri, normSha);
    }
  }

  const observed: Record<string, string> = {};
  const toRead: Array<{ uri: string; sha256?: string }> = [];
  const seenNormUris = new Set<string>();
  for (const ref of refs) {
    const normUri = normalizeControlArtifactUri(ref.uri, jobId);
    if (seenNormUris.has(normUri)) {
      return { observed: {}, readable: false, reason: "evidence_ref_duplicate" };
    }
    seenNormUris.add(normUri);
    const alreadyObserved = primaryByNormUri.get(normUri);
    if (alreadyObserved) {
      const declared = normalizeControlArtifactSha256(ref.sha256);
      if (!declared) return { observed: {}, readable: false, reason: "evidence_ref_invalid" };
      if (declared !== alreadyObserved) {
        return { observed: { [ref.uri]: alreadyObserved }, readable: false, reason: "evidence_content_mismatch" };
      }
      observed[ref.uri] = alreadyObserved;
    } else {
      const normalizedSha = normalizeControlArtifactSha256(ref.sha256);
      toRead.push(normalizedSha ? { uri: ref.uri, sha256: normalizedSha } : ref);
    }
  }

  if (toRead.length === 0) {
    return { observed, readable: true, reason: null };
  }

  const inspected = await inspectFactRetainedEvidence(jobId, attemptId, toRead, budget, blobDir);
  return {
    observed: { ...observed, ...inspected.observed },
    readable: inspected.readable,
    reason: inspected.reason,
  };
}

/**
 * 为 `GET /canvases/:id/facts/:nodeId` 详情接口加载单条 Fact 的只读对照检查三维诊断。
 * 普通观察 Fact（无 `body_json.verification`）返回 null；验证 Fact 返回完整 `ControlCheckDiagnosis`。
 */
export async function loadFactDetailControlCheckDiagnosis(
  db: Db,
  input: {
    nodeId: string;
    canvasId: string;
    projectId: string;
    bodyJson: unknown;
  },
  evidenceBudget: EvidenceReadBudget,
  blobDir?: string,
): Promise<ControlCheckDiagnosis | null> {
  const body = asRecord(input.bodyJson);
  const rawVerification = body.verification;
  if (!rawVerification || typeof rawVerification !== "object" || Array.isArray(rawVerification)) {
    return null;
  }
  const verification = rawVerification as JsonRecord;
  const hasControlCheck = verification.control_check !== undefined && verification.control_check !== null;
  if (!hasControlCheck) {
    return diagnoseControlCheck({
      factExists: true,
      verification,
      expectedSubjectRevision: trimText(verification.subject_revision) || null,
      sourceValid: true,
    });
  }

  const [row] = await db`
    SELECT n.id, n.node_type, n.canvas_id, n.job_id, n.verification_status,
           j.project_id, j.status AS job_status, j.type AS job_type,
           e.attempt_id, e.payload_json AS source_payload,
           attempt.status AS attempt_status, latest.id AS latest_attempt_id,
           art.id AS artifact_id, art.project_id AS artifact_project_id, art.canvas_id AS artifact_canvas_id,
           art.job_id AS artifact_job_id, art.status AS artifact_status, art.superseded_at,
           art.source_operation,
           f.job_id AS finding_origin_job_id,
           f.raw_json->'verification_state'->>'subject_revision' AS frozen_subject_revision,
           EXISTS(SELECT 1 FROM job_attempt_effects e WHERE e.job_id = j.id AND ${strictUnsettledEffectConditionSql(db)}) AS unsafe_effect
    FROM canvas_nodes n
    JOIN jobs j ON j.id = n.job_id
    LEFT JOIN artifacts art ON art.id::text = n.body_json->>'artifact_id' AND art.node_id = n.id
    LEFT JOIN events e ON e.job_id = j.id AND e.event_id = art.source_event_id AND e.type = 'fact'
    LEFT JOIN job_attempts attempt ON attempt.id = e.attempt_id AND attempt.job_id = j.id
    LEFT JOIN LATERAL (
      SELECT id FROM job_attempts WHERE job_id = n.job_id ORDER BY attempt_no DESC LIMIT 1
    ) latest ON true
    LEFT JOIN findings f ON f.id::text = n.body_json->'verification'->>'finding_id' AND f.project_id = ${input.projectId}
    WHERE n.id = ${input.nodeId}::uuid
      AND n.canvas_id = ${input.canvasId}
      AND j.project_id = ${input.projectId}
      AND j.canvas_id = ${input.canvasId}
    LIMIT 1`;

  if (!row) {
    return diagnoseControlCheck({
      factExists: true,
      verification,
      expectedSubjectRevision: trimText(verification.subject_revision) || null,
      sourceValid: false,
      sourceInvalidReason: "Fact 来源 Job 或画布范围校验失败，无法核验留存对照附件。",
    });
  }

  const jobId = (row.job_id as string | null) ?? null;
  const attemptId = (row.attempt_id as string | null) ?? null;
  const sourceValid = Boolean(
    row.node_type === "fact" &&
      jobId &&
      attemptId &&
      attemptId === row.latest_attempt_id &&
      row.job_status === "succeeded" &&
      row.attempt_status === "succeeded" &&
      row.unsafe_effect === false &&
      row.verification_status !== "rejected" &&
      row.artifact_status === "submitted" &&
      row.superseded_at === null &&
      row.artifact_project_id === input.projectId &&
      row.artifact_canvas_id === input.canvasId &&
      row.artifact_job_id === jobId &&
      row.source_operation === "emit_fact" &&
      verificationIdentityWithControlCheck(verification) ===
        verificationIdentityWithControlCheck(asRecord(row.source_payload).verification) &&
      verification.source_job_id === jobId &&
      verification.source_role === row.job_type,
  );

  const primaryRetained =
    sourceValid && Array.isArray(verification.artifact_refs) && verification.artifact_refs.length > 0
      ? await inspectFactRetainedEvidence(jobId!, attemptId!, verification.artifact_refs, evidenceBudget, blobDir)
      : null;

  const controlRetained = sourceValid
    ? await inspectFactControlCheckRetainedEvidence(
        jobId!,
        attemptId!,
        verification.control_check,
        primaryRetained,
        evidenceBudget,
        blobDir,
      )
    : { observed: {}, readable: false, reason: "fact_evidence_source_unavailable_or_changed" };

  const expectedSubjectRevision =
    trimText(row.frozen_subject_revision) || trimText(verification.subject_revision) || null;

  return diagnoseControlCheck({
    factExists: true,
    verification,
    expectedSubjectRevision,
    jobId,
    originJobId: (row.finding_origin_job_id as string | null) ?? null,
    sourceValid,
    sourceInvalidReason: sourceValid ? null : "fact_evidence_source_unavailable_or_changed",
    primaryObservedDigests: primaryRetained?.observed ?? null,
    controlRetained,
  });
}
