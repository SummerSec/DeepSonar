import type { EvidenceSnapshot } from "./verify.js";
import { asJsonRecordOrNull } from "./json-record.js";
import { factFirstAuditAfter } from "./verify-fact-gate.js";

const PROMPT_MAX_SOURCES = 16;
const PROMPT_MAX_EVIDENCE_KEYS = 32;
const PROMPT_MAX_KEY_CHARS = 64;
const PROMPT_MAX_FAILED_GATES = 16;
const PROMPT_MAX_TEXT_CHARS = 500;

function boundedText(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

function projectSourceRef(item: unknown): Record<string, unknown> | null {
  const rec = asJsonRecordOrNull(item);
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
  const rec = asJsonRecordOrNull(raw);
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
  const evidenceRec = asJsonRecordOrNull(rec.evidence);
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
  const rec = asJsonRecordOrNull(raw);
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
  const rawOverride = asJsonRecordOrNull(rec.override);
  const override =
    rawOverride &&
    typeof rawOverride.overridden_at === "string" &&
    (rawOverride.recorded === true ||
      (typeof rawOverride.actor_id === "string" && typeof rawOverride.reason === "string"))
      ? {
          recorded: true,
          overridden_at: boundedText(rawOverride.overridden_at, 64),
          subject_revision: boundedText(rawOverride.subject_revision, 200),
          prior_status: boundedText(rawOverride.prior_status, 64),
        }
      : null;
  return {
    status,
    mode: rec.mode === "enforce" ? "enforce" : "advisory",
    deduction_proved: optBool(rec.deduction_proved),
    independent_evidence_bound: optBool(rec.independent_evidence_bound),
    sources_anchored: optBool(rec.sources_anchored),
    artifact_anchored: optBool(rec.artifact_anchored),
    formal_verified: rec.formal_verified === true,
    blocking: rec.blocking === true,
    would_block: rec.would_block === true,
    rule: boundedText(rec.rule, 200),
    verdict: boundedText(rec.verdict, 64),
    request_source: boundedText(rec.request_source, 64),
    source_fact_id: boundedText(rec.source_fact_id, 128),
    subject_revision: boundedText(rec.subject_revision, 200),
    failed_gates: failedGates,
    verified_sources: verifiedSources,
    reason: boundedText(rec.reason, PROMPT_MAX_TEXT_CHARS),
    correction_hint: boundedText(rec.correction_hint, PROMPT_MAX_TEXT_CHARS),
    ...(override ? { override } : {}),
  };
}

/** 仅向 Verify 模型 Prompt 投影平台确定性复现器（platform_verifier）产出的客观白名单字段，绝不透传 Maker 自述。 */
export function projectDeterministicVerificationForPrompt(raw: unknown): Record<string, unknown> | undefined {
  const rec = asJsonRecordOrNull(raw);
  if (!rec || rec.verifier !== "platform_verifier") return undefined;
  return {
    v: typeof rec.v === "number" ? rec.v : 1,
    verifier: "platform_verifier",
    oracle_kind: boundedText(rec.oracle_kind, 64),
    runtime_image_key: boundedText(rec.runtime_image_key, 120),
    spec_sha256: boundedText(rec.spec_sha256, 64),
    attack_exit_code: typeof rec.attack_exit_code === "number" ? rec.attack_exit_code : null,
    control_exit_code: typeof rec.control_exit_code === "number" ? rec.control_exit_code : null,
    attack_sha256: boundedText(rec.attack_sha256, 64),
    control_sha256: boundedText(rec.control_sha256, 64),
    differential_digest: boundedText(rec.differential_digest, 64),
    control_baseline_verified: rec.control_baseline_verified === true,
    authorization_verified: rec.authorization_verified === true,
    passed: rec.passed === true,
    error_codes: Array.isArray(rec.error_codes)
      ? rec.error_codes.map((c) => boundedText(c, 64)).filter((c): c is string => c !== null).slice(0, 16)
      : [],
  };
}

/** Bounded Fact-only model view; retain authoritative status and composed gate. */
export function projectVerifyEvidenceForPrompt(evidence: EvidenceSnapshot): Record<string, unknown> {
  const slim = (row: Record<string, unknown>) => {
    const submittedVulnology = projectSubmittedVulnologyForPrompt(row.vulnology);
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
      ...(row.source_role === "platform_verifier" && row.deterministic_verification && typeof row.deterministic_verification === "object" && !Array.isArray(row.deterministic_verification)
        ? { deterministic_verification: projectDeterministicVerificationForPrompt(row.deterministic_verification) }
        : {}),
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
