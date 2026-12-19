import type { EvidenceSnapshot } from "./verify.js";
import { factFirstAuditAfter } from "./verify-fact-gate.js";

const PROMPT_MAX_SOURCES = 16;
const PROMPT_MAX_EVIDENCE_KEYS = 32;
const PROMPT_MAX_KEY_CHARS = 64;
const PROMPT_MAX_FAILED_GATES = 16;
const PROMPT_MAX_TEXT_CHARS = 500;
const PROMPT_MAX_CONTROL_STEPS = 8;
const PROMPT_MAX_CONTROL_REFS = 8;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedText(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

function projectSourceRef(item: unknown): Record<string, unknown> | null {
  const rec = asRecord(item);
  if (!rec) return null;
  const path = boundedText(rec.path, 240);
  const sha256 = typeof rec.sha256 === "string" && /^[0-9a-f]{64}$/iu.test(rec.sha256)
    ? rec.sha256.toLowerCase()
    : null;
  if (!path || !sha256) return null;
  return {
    path,
    sha256,
    ...(typeof rec.start_byte === "number" && Number.isInteger(rec.start_byte) && rec.start_byte >= 0
      ? { start_byte: rec.start_byte }
      : {}),
    ...(typeof rec.end_byte === "number" && Number.isInteger(rec.end_byte) && rec.end_byte >= 0
      ? { end_byte: rec.end_byte }
      : {}),
    ...(typeof rec.byte_count === "number" && Number.isInteger(rec.byte_count) && rec.byte_count >= 0
      ? { byte_count: rec.byte_count }
      : {}),
  };
}

/**
 * 将单条 Fact 提交的 vulnology 块收缩为受限只读元数据摘要。
 * 绝不向 Verify 模型 Prompt 暴露提交者原始 `evidence` 值，防止大对象膨胀与提示词注入。
 */
export function projectSubmittedVulnologyForPrompt(raw: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const rule = boundedText(rec.rule, 200);
  const cwe = boundedText(rec.cwe, 64);
  if (!rule && !cwe) return undefined;
  const expect = rec.expect === "vulnerable" || rec.expect === "safe" ? rec.expect : null;
  const rawSources = Array.isArray(rec.sources) ? rec.sources : [];
  const sources = rawSources
    .map(projectSourceRef)
    .filter((item): item is Record<string, unknown> => item !== null)
    .slice(0, PROMPT_MAX_SOURCES);
  const evidenceRec = asRecord(rec.evidence);
  const rawKeys = evidenceRec ? Object.keys(evidenceRec) : [];
  const evidenceKeys = rawKeys
    .filter((key) => key.trim().length > 0)
    .map((key) => (key.length > PROMPT_MAX_KEY_CHARS ? `${key.slice(0, PROMPT_MAX_KEY_CHARS)}…` : key))
    .slice(0, PROMPT_MAX_EVIDENCE_KEYS);
  return {
    ...(rule ? { rule } : {}),
    ...(cwe ? { cwe } : {}),
    ...(expect ? { expect } : {}),
    source_count: rawSources.length,
    sources,
    evidence_key_count: rawKeys.length,
    evidence_keys: evidenceKeys,
  };
}

/** 仅向 Verify 模型 Prompt 投影受内核计算的 vulnology 审计白名单字段。 */
export function projectVulnologyAuditForPrompt(raw: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const status = boundedText(rec.status, 64);
  if (!status || status === "disabled") return undefined;
  const verifiedSources = Array.isArray(rec.verified_sources)
    ? rec.verified_sources
        .map(projectSourceRef)
        .filter((item): item is Record<string, unknown> => item !== null)
        .slice(0, PROMPT_MAX_SOURCES)
    : [];
  const failedGates = Array.isArray(rec.failed_gates)
    ? rec.failed_gates
        .map((entry) => boundedText(entry, 160))
        .filter((entry): entry is string => entry !== null)
        .slice(0, PROMPT_MAX_FAILED_GATES)
    : [];
  const optBool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
  return {
    status,
    mode: rec.mode === "enforce" ? "enforce" : "advisory",
    deduction_proved: optBool(rec.deduction_proved),
    independent_evidence_bound: optBool(rec.independent_evidence_bound),
    sources_anchored: optBool(rec.sources_anchored),
    artifact_anchored: optBool(rec.artifact_anchored),
    formal_verified: rec.formal_verified === true,
    blocking: rec.blocking === true,
    rule: boundedText(rec.rule, 200),
    verdict: boundedText(rec.verdict, 64),
    request_source: boundedText(rec.request_source, 64),
    source_fact_id: boundedText(rec.source_fact_id, 128),
    subject_revision: boundedText(rec.subject_revision, 200),
    failed_gates: failedGates,
    verified_sources: verifiedSources,
    reason: boundedText(rec.reason, PROMPT_MAX_TEXT_CHARS),
    correction_hint: boundedText(rec.correction_hint, PROMPT_MAX_TEXT_CHARS),
  };
}

/**
 * 将单条 Fact 提交的 control_check 收缩为受限只读摘要。
 * - 观察模式提示，绝不伪装成宿主执行认证（execution_assurance 恒为 not_attested）；
 * - 绝不读取 proof_path（该字段属于 VulnProofClaim）。
 */
export function projectSubmittedControlCheckForPrompt(raw: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const subjectRevision = boundedText(rec.subject_revision, 200);
  const outcome =
    rec.outcome === "supports" || rec.outcome === "refutes" || rec.outcome === "inconclusive"
      ? rec.outcome
      : null;
  if (!subjectRevision && !outcome) return undefined;
  const steps = Array.isArray(rec.steps)
    ? rec.steps
        .map((step) => boundedText(step, PROMPT_MAX_TEXT_CHARS))
        .filter((step): step is string => step !== null)
        .slice(0, PROMPT_MAX_CONTROL_STEPS)
    : [];
  const artifactRefs = Array.isArray(rec.artifact_refs)
    ? rec.artifact_refs
        .map((item) => {
          const ref = asRecord(item);
          if (!ref) return null;
          const uri = boundedText(ref.uri, 300);
          if (!uri) return null;
          const rawSha = typeof ref.sha256 === "string" ? ref.sha256.trim().replace(/^sha256:/iu, "").toLowerCase() : "";
          const sha256 = /^[0-9a-f]{64}$/u.test(rawSha) ? rawSha : null;
          return sha256 ? { uri, sha256 } : { uri };
        })
        .filter((item): item is { uri: string; sha256?: string } => item !== null)
        .slice(0, PROMPT_MAX_CONTROL_REFS)
    : [];
  return {
    mode: "observation",
    execution_assurance: "not_attested",
    ...(subjectRevision ? { subject_revision: subjectRevision } : {}),
    ...(outcome ? { outcome } : {}),
    steps,
    ...(boundedText(rec.expected, PROMPT_MAX_TEXT_CHARS) ? { expected: boundedText(rec.expected, PROMPT_MAX_TEXT_CHARS) } : {}),
    ...(boundedText(rec.actual, PROMPT_MAX_TEXT_CHARS) ? { actual: boundedText(rec.actual, PROMPT_MAX_TEXT_CHARS) } : {}),
    ...(typeof rec.exit_code === "number" && Number.isInteger(rec.exit_code) ? { exit_code: rec.exit_code } : {}),
    ...(typeof rec.expected_exit_code === "number" && Number.isInteger(rec.expected_exit_code)
      ? { expected_exit_code: rec.expected_exit_code }
      : {}),
    ...(boundedText(rec.runtime_digest, 128) ? { runtime_digest: boundedText(rec.runtime_digest, 128) } : {}),
    artifact_ref_count: Array.isArray(rec.artifact_refs) ? rec.artifact_refs.length : 0,
    artifact_refs: artifactRefs,
    note: "观察模式可选对照声明（未获宿主执行认证，不阻断既有确认硬门）",
  };
}

/** Bounded Fact-only model view; retain authoritative status and composed gate. */
export function projectVerifyEvidenceForPrompt(evidence: EvidenceSnapshot): Record<string, unknown> {
  const slim = (row: Record<string, unknown>) => {
    const submittedVulnology = projectSubmittedVulnologyForPrompt(row.vulnology);
    const submittedControlCheck = projectSubmittedControlCheckForPrompt(row.control_check);
    return {
      node_id: row.node_id,
      job_id: row.job_id,
      job_type: row.job_type,
      job_status: row.job_status,
      finding_id: row.finding_id,
      source_job_id: row.source_job_id,
      source_role: row.source_role,
      outcome: row.outcome,
      subject_revision: row.subject_revision,
      steps: row.steps,
      expected: row.expected,
      actual: row.actual,
      artifact_refs: row.artifact_refs,
      runtime_digest: row.runtime_digest,
      exit_code: row.exit_code,
      limitations: row.limitations,
      attempted_refutation: row.attempted_refutation,
      environment: row.environment,
      ...(submittedVulnology ? { vulnology: submittedVulnology } : {}),
      ...(submittedControlCheck ? { control_check: submittedControlCheck } : {}),
    };
  };
  const auditProjection = projectVulnologyAuditForPrompt(evidence.vulnology);
  return {
    qualified: evidence.gate?.ok ?? evidence.qualified,
    missing: evidence.gate?.missing ?? evidence.missing,
    conflicting_node_ids: evidence.conflicting_node_ids,
    gate: evidence.gate ? factFirstAuditAfter(evidence.gate) : undefined,
    strategy: evidence.strategy,
    confirmation_context: evidence.confirmation_context,
    ...(auditProjection ? { vulnology: auditProjection } : {}),
    facts: evidence.facts.map((fact) => slim(fact)),
    review: evidence.review.map(slim),
    test: evidence.test.map(slim),
  };
}
