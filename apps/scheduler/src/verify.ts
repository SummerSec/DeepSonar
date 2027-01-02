import { syncVerificationMetadata } from "./verify-metadata.js";
/**
 * Finding 多轮 Verify：自动派生、证据硬门、统一收口、Hub 回弹与再验。
 * As-built 语义见根目录 DESIGN.md（Verify / 收敛 / minVerifySeverity）。
 *
 * Core owns composition and supplies the transaction-aware convergence helpers.
 * The static imports make this dependency visible to the bounded-context map.
 */
import { ensureHumanBlocker, insertEdgeIfAbsent } from "./verify-human-blocker.js";
import { assessEscalation, escalationFields, observeEscalation, type EscalationDecision } from "./verify-escalation.js";
import { insertTerminalAudit } from "./domains/job-lifecycle/transition-audit.js";
import { sql } from "./db.js";
import { withoutHumanEvidence } from "./finding-evidence.js";
import { freezeJobRuntimeConfiguration } from "./job-runtime-freeze.js";
import { planCompletionBlockers } from "./domains/plan-protocol/decision.js";
import { evaluateAttemptAndEffectCloseBlockers, evaluateCoverageFrontierCloseBlockers } from "./domains/hub-orchestration/close-gate.js";
import { resolveVerifyFollowupMissingEvidence } from "./domains/hub-orchestration/waiting-evidence-batch.js";
import { invalidVerification } from "./control-input.js";
import {
  careSeverities,
  fixedPriorityForJob,
  isSeverityInVerifyScope as coreIsSeverityInVerifyScope,
  lockCanvasForConvergence,
  patchCanvasConvergence,
  recoverVerifyJobTerminal,
  resolveAgentSnapshotForJob,
  rulesForProject,
  SEVERITY_RANK,
} from "./core.js";
import { freezeVerifySharedAssetSnapshot, recordSnapshotSharedAssets, type SharedAssetSelection } from "./domains/shared-assets/index.js";
import { maybeDispatchFindingReport } from "./report.js";
import { freezeAgentSnapshotNetworkPolicy } from "./domains/role-runtime-snapshot/index.js";
import { inc } from "./metrics.js";
import {
  classifyFactFirstFollowup,
  factFirstAuditAfter,
  factFirstSettlementReason,
  gateFingerprint,
  resolveWaitEvidenceNoProgress,
  strategyActionableMissing,
  strategyAuditFields,
  type FactFirstGateResult,
  type FactFirstRecord,
  type VerificationStrategyDecision,
} from "./verify-fact-gate.js";
import {
  confirmIntegrityAuditFromFacts,
  factNodeSnapshotsFromEvidenceRows,
} from "./verify-evidence-chain.js";
export { attachVerificationEvidence } from "./verify-attach-evidence.js";
export { buildPlatformVerifierFact, evaluateDeterministicOracle, runManagedDeterministicVerification, validateDeterministicPocSpec } from "./deterministic-poc-verifier.js";
import { normalizeFindingImpact } from "./finding-impact.js";
import { evaluateConfirmGate } from "./verify-confirm-gate.js";
import { VERIFY_NO_PROGRESS_REASON, shouldStopForNoProgress } from "./verify-no-progress.js";
export { evaluateConfirmGate };
export type { ConfirmGateOptions, ConfirmGateResult } from "./verify-confirm-gate.js";
import {
  classifyVerifyTerminalReason, verificationFailureRetriesExhausted,
  isVerifyConvergedStatus,
  shouldCreateHumanBlocker,
  type VerifySettleTerminal,
} from "./verify-terminal.js";
import { hubVulnologySummary } from "./vulnology-gate.js";
import { applyVulnologyInVerifyTx, deferFindingReportInTx, precomputeVulnologyAuditOutsideTx, withPrecomputedVulnologyScope, type PrecomputedVulnologySnapshot } from "./verify-vulnology-orchestration.js";
import {
  evidenceSignature,
  verificationState,
  type EvidenceSnapshot,
  type VerificationEligibility,
} from "./verify-evidence-state.js";
export type { EvidenceSnapshot, VerificationEligibility };

export function isSeverityInVerifyScope(minSeverity: string, severity: unknown): boolean {
  return coreIsSeverityInVerifyScope(minSeverity, severity);
}

type Tx = typeof sql;
type SavepointTx = Tx & {
  savepoint<T>(callback: (tx: Tx) => T | Promise<T>): Promise<T>;
};

const ACTIVE_JOB = ["pending", "claimed", "provisioning", "running", "waiting_human"] as const;
const TERMINAL_JOB = ["succeeded", "failed", "timeout", "cancelled", "orphan"] as const;

export type ProposedVerdict = "confirmed" | "rework" | "needs_human" | "refuted";
export type RoundOutcome = "confirmed" | "rework" | "needs_human" | "refuted" | "inconclusive";

export function mapProposedVerdict(raw: string | undefined | null): ProposedVerdict {
  const v = String(raw ?? "").toLowerCase();
  if (v === "confirmed" || v === "rework" || v === "needs_human" || v === "refuted") return v;
  throw invalidVerification("verdict 只能是 confirmed、rework、needs_human 或 refuted", "verdict");
}

const VALID_OUTCOMES = new Set(["supports", "refutes", "inconclusive"]);

type EvidenceNodeRow = Record<string, unknown>;

export type VerifyArtifactRef = { uri: string; sha256?: string };

export function normalizeFindingArtifactRefs(finding: Record<string, unknown>): VerifyArtifactRef[] {
  const raw = finding.evidence_refs_json ?? finding.evidence_refs ?? finding.artifact_refs;
  if (!Array.isArray(raw)) return [];
  const refs: VerifyArtifactRef[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      refs.push({ uri: item.trim() });
      continue;
    }
    if (item && typeof item === "object") {
      const uri = String((item as { uri?: unknown }).uri ?? "").trim();
      if (!uri) continue;
      const sha256 = String((item as { sha256?: unknown }).sha256 ?? "").trim();
      refs.push(sha256 ? { uri, sha256 } : { uri });
    }
    if (refs.length >= 20) break;
  }
  return refs;
}

/** Blind-verify freeze: subject + location + artifact refs only; no maker conclusions. */
export function freezeVerifyFindingSubject(finding: Record<string, unknown>): {
  id: string;
  location: string | null;
  artifact_refs: VerifyArtifactRef[];
} {
  return {
    id: String(finding.id ?? ""),
    location: String(finding.location ?? "").trim() || null,
    artifact_refs: normalizeFindingArtifactRefs(finding),
  };
}

export function isMachineCheckableEvidence(row: Record<string, unknown>): boolean {
  const expected = typeof row.expected === "string" && row.expected.trim().length > 0;
  const actual = typeof row.actual === "string" && row.actual.trim().length > 0;
  return expected && actual;
}

export function hasMachineCheckableEvidence(evidence: Pick<EvidenceSnapshot, "review" | "test">): boolean {
  return [...evidence.review, ...evidence.test].some(isMachineCheckableEvidence);
}

export function factFirstRecordsFromSnapshot(evidence: Pick<EvidenceSnapshot, "review" | "test" | "facts">): FactFirstRecord[] {
  if (Array.isArray(evidence.facts) && evidence.facts.length > 0) return evidence.facts;
  return [...evidence.review, ...evidence.test].map((row) => factFirstRecordFromEvidenceRow(row));
}

export function factFirstRecordFromEvidenceRow(row: Record<string, unknown>): FactFirstRecord {
  return {
    ...row,
    node_id: String(row.node_id ?? row.id ?? ""),
    finding_id: (row.finding_id as string | null | undefined) ?? null,
    job_id: (row.job_id as string | null | undefined) ?? null,
    job_type: (row.job_type as string | null | undefined) ?? null,
    job_status: (row.job_status as string | null | undefined) ?? null,
    source_job_id: (row.source_job_id as string | null | undefined) ?? (row.job_id as string | null | undefined) ?? null,
    source_role: (row.source_role as string | null | undefined) ?? (row.job_type as string | null | undefined) ?? null,
    outcome: (row.outcome as string | null | undefined) ?? null,
    subject_revision: (row.subject_revision as string | null | undefined) ?? null,
    expected: (row.expected as string | null | undefined) ?? null,
    actual: (row.actual as string | null | undefined) ?? null,
    limitations: row.limitations,
    attempted_refutation: Array.isArray(row.attempted_refutation) ? row.attempted_refutation.map(String) : [],
  };
}

export function factFirstRecordsFromNodes(rows: readonly EvidenceNodeRow[]): FactFirstRecord[] {
  return rows.map((row) => {
    const body = (row.body_json ?? {}) as Record<string, unknown>;
    const verification = (body.verification ?? {}) as Record<string, unknown>;
    const { deterministic_verification: rawDet, ...safeVerification } = verification;
    const isPlatformVerifier = row.job_type === "platform_verifier" && verification.source_role === "platform_verifier";
    return {
      ...safeVerification, ...(isPlatformVerifier && rawDet !== undefined ? { deterministic_verification: rawDet } : {}),
      node_id: String(row.id ?? ""), finding_id: typeof verification.finding_id === "string" ? verification.finding_id : null,
      job_id: (row.job_id as string | null) ?? null, job_type: (row.job_type as string | null) ?? null,
      job_status: String(row.job_status ?? ""), source_job_id: (row.job_id as string | null) ?? null,
      source_role: isPlatformVerifier ? "platform_verifier" : ((row.job_type as string | null) ?? null),
      outcome: typeof verification.outcome === "string" ? verification.outcome : null,
      subject_revision: typeof verification.subject_revision === "string" ? verification.subject_revision : null,
      expected: typeof verification.expected === "string" ? verification.expected : null,
      actual: typeof verification.actual === "string" ? verification.actual : null,
      limitations: verification.limitations,
      attempted_refutation: Array.isArray(verification.attempted_refutation) ? verification.attempted_refutation.map(String) : [],
    };
  });
}

export function resolveFindingSubjectRevision(
  finding: Record<string, unknown>,
  facts: readonly FactFirstRecord[],
): string | null {
  const raw = (finding.raw_json ?? {}) as Record<string, unknown>;
  const state = (raw.verification_state ?? {}) as Record<string, unknown>;
  const frozen = typeof state.subject_revision === "string" ? state.subject_revision.trim() : "";
  if (frozen) return frozen;
  const revisions = [...new Set(facts.map((fact) => String(fact.subject_revision ?? "").trim()).filter(Boolean))];
  return revisions.length === 1 ? revisions[0] : null;
}

export { projectVerifyEvidenceForPrompt } from "./verify-evidence-projection.js";

/** Single source of truth for the review/test evidence hard gate. */
export function buildEvidenceSnapshot(
  rows: readonly EvidenceNodeRow[],
  originJobId: string | null,
): EvidenceSnapshot {
  const review: Array<Record<string, unknown>> = [];
  const test: Array<Record<string, unknown>> = [];
  const conflicting: string[] = [];
  for (const row of rows) {
    const body = (row.body_json ?? {}) as Record<string, unknown>;
    const verification = (body.verification ?? {}) as Record<string, unknown>;
    const kind = String(verification.evidence_kind ?? "");
    const outcome = String(verification.outcome ?? "");
    const jobId = (row.job_id as string | null) ?? null;
    if (!jobId || (originJobId && jobId === originJobId)) continue;
    if (!VALID_OUTCOMES.has(outcome)) continue;
    if (String(row.job_status ?? "") !== "succeeded") continue;
    const base = {
      node_id: row.id as string,
      finding_id: typeof verification.finding_id === "string" ? verification.finding_id : null,
      job_id: jobId,
      job_type: row.job_type as string | null,
      job_status: row.job_status as string,
      source_job_id: jobId,
      source_role: verification.source_role === "platform_verifier" && row.job_type === "platform_verifier" ? "platform_verifier" : (row.job_type as string | null),
      outcome,
      subject_revision: verification.subject_revision ?? null,
      steps: verification.steps ?? null,
      expected: verification.expected ?? null,
      actual: verification.actual ?? null,
      artifact_refs: verification.artifact_refs ?? null,
      runtime_digest: verification.runtime_digest ?? null,
      exit_code: typeof verification.exit_code === "number" ? verification.exit_code : null,
      limitations: verification.limitations ?? null,
      attempted_refutation: verification.attempted_refutation ?? [],
      environment: verification.environment ?? null,
      ...(verification.vulnology !== undefined ? { vulnology: verification.vulnology } : {}),
      ...(verification.deterministic_verification !== undefined && row.job_type === "platform_verifier" && verification.source_role === "platform_verifier" ? { deterministic_verification: verification.deterministic_verification } : {}),
      observed_content_digests: verification.observed_content_digests ?? null,
      content_readable: verification.content_readable !== false,
      content_unreadable_reason: verification.content_unreadable_reason ?? null,
      title: row.title as string,
      description: (body.description as string) ?? null,
    };
    if (kind === "review") {
      if (outcome === "inconclusive") continue;
      if (outcome === "refutes") conflicting.push(String(row.id));
      if (outcome === "supports" || outcome === "refutes") review.push(base);
    } else if (kind === "test") {
      const steps = Array.isArray(verification.steps) ? verification.steps : [];
      const hasRevision = typeof verification.subject_revision === "string" && verification.subject_revision.trim().length > 0;
      const hasActual =
        (typeof verification.actual === "string" && verification.actual.trim().length > 0) ||
        (Array.isArray(verification.artifact_refs) && verification.artifact_refs.length > 0);
      const hasSteps = steps.length > 0;
      const hasExpected = typeof verification.expected === "string" && verification.expected.trim().length > 0;
      if (!hasRevision || !hasSteps || !hasExpected || !hasActual) continue;
      if (outcome === "inconclusive") continue;
      if (outcome === "refutes") conflicting.push(String(row.id));
      if (outcome === "supports" || outcome === "refutes") test.push(base);
    }
  }
  const reviewJobs = new Set(review.map((row) => row.job_id as string));
  const testJobs = new Set(test.map((row) => row.job_id as string));
  const independent = review.length > 0 && test.length > 0 && [...reviewJobs].some((id) => !testJobs.has(id));
  const supportsTest = test.some((row) => row.outcome === "supports");
  const missing: string[] = [];
  if (review.length === 0) missing.push("independent_review");
  if (test.length === 0) missing.push("runtime_test");
  if (review.length > 0 && test.length > 0 && !independent) missing.push("independent_jobs");
  if (test.length > 0 && !supportsTest) missing.push("supporting_test");
  if (conflicting.length > 0) missing.push("unresolved_conflict");
  const qualified = missing.length === 0 && independent && supportsTest && conflicting.length === 0;
  const facts = factFirstRecordsFromNodes(rows);
  return {
    review,
    test,
    facts,
    missing,
    conflicting_node_ids: conflicting,
    qualified,
    reason: qualified ? undefined : "evidence_gate_failed:" + missing.join(","),
  };
}

/**
 * 收集绑定到 Finding 的合格 review/test 证据节点。
 * - 排除原始 Finding Job 与自证
 * - **仅计来源 Job status=succeeded**（失败/timeout 半成品不计）
 * - outcome 必须是 supports|refutes|inconclusive
 */
export async function collectEvidenceSnapshot(
  tx: Tx, findingId: string, originJobId: string | null, canvasId?: string | null,
): Promise<EvidenceSnapshot> {
  const rawCanvasId = canvasId !== undefined ? canvasId : originJobId ? (await tx`SELECT canvas_id FROM jobs WHERE id = ${originJobId}`)[0]?.canvas_id : null;
  const resolvedCanvasId = typeof rawCanvasId === "string" && rawCanvasId.trim() ? rawCanvasId.trim() : null;
  const nodes = await tx`
    SELECT n.id, n.job_id, n.body_json, n.title, j.type AS job_type, j.status AS job_status
    FROM canvas_nodes n
    JOIN jobs j ON j.id = n.job_id
    WHERE n.node_type = 'fact'
      AND n.body_json ? 'verification'
      AND n.body_json->'verification'->>'finding_id' = ${findingId}
      AND j.status = ANY(${["succeeded", "failed", "timeout", "orphan", "cancelled"] as unknown as string[]})
      ${resolvedCanvasId !== null ? tx`AND n.canvas_id = ${resolvedCanvasId}` : tx``}`;
  const snapshot = buildEvidenceSnapshot(nodes as unknown as EvidenceNodeRow[], originJobId);
  snapshot.facts = factFirstRecordsFromNodes(nodes as unknown as EvidenceNodeRow[]);
  return snapshot;
}

async function recordVerifyGateAudit(
  tx: Tx,
  opts: {
    jobId: string;
    projectId: string;
    findingId: string;
    gate: FactFirstGateResult;
    subjectRevision: string | null;
  },
): Promise<void> {
  await insertTerminalAudit(tx, {
    actorType: "system",
    actorId: "scheduler",
    action: "finding.verify_gate",
    projectId: opts.projectId,
    resourceType: "finding",
    resourceId: opts.findingId,
    after: {
      ...factFirstAuditAfter(opts.gate),
      subject_revision: opts.subjectRevision,
      gate_fingerprint: gateFingerprint(opts.gate),
    },
    result: opts.gate.ok ? "ok" : "denied",
    errorCode: opts.gate.ok ? null : opts.gate.result,
  }, { jobId: opts.jobId, trigger: "verify_gate" });
}

export function evaluateFindingFactGate(
  finding: Record<string, unknown>,
  evidence: EvidenceSnapshot,
  originJobId: string | null,
): { gate: FactFirstGateResult; subjectRevision: string | null; strategy: VerificationStrategyDecision } {
  const subjectRevision = resolveFindingSubjectRevision(finding, factFirstRecordsFromSnapshot(evidence));
  const raw = (finding.raw_json ?? {}) as Record<string, unknown>;
  const confirm = evaluateConfirmGate(evidence, {
    findingId: String(finding.id ?? ""),
    subjectRevision,
    originJobId,
    findingProfile: typeof finding.profile === "string" ? finding.profile : null,
    findingSeverity: typeof finding.severity === "string" ? finding.severity : null,
    impact: normalizeFindingImpact(raw.impact),
  });
  // Lifecycle decisions, persisted audit and wake fingerprints use the complete
  // decision. The inner Fact-first gate remains available under strategy.gate.
  const strategy = confirm.strategy;
  const gate: FactFirstGateResult = {
    ok: confirm.ok,
    result: strategy.result,
    missing: strategy.required_missing,
    reasons: strategy.reasons,
    used_fact_ids: strategy.used_fact_ids,
  };
  evidence.gate = gate;
  evidence.strategy = strategyAuditFields(strategy);
  evidence.confirmation_context = {
    finding_id: String(finding.id ?? ""),
    profile: finding.profile ?? null,
    subject_revision: subjectRevision,
    impact: normalizeFindingImpact(raw.impact) ?? null,
  };
  return { gate, subjectRevision, strategy };
}

async function dispatchOrDeferFindingReport(tx: Tx, findingId: string): Promise<void> {
  if (await deferFindingReportInTx(tx, findingId)) return;
  try {
    await (tx as SavepointTx).savepoint((reportTx) => maybeDispatchFindingReport(reportTx, findingId));
  } catch (error) {
    console.error(`[verify] finding ${findingId} report dispatch failed:`, error);
  }
}

async function confirmFindingFromFacts(
  tx: Tx,
  opts: {
    finding: Record<string, unknown>;
    evidence: EvidenceSnapshot;
    gate: FactFirstGateResult;
    strategy: VerificationStrategyDecision;
    reason: string;
    openRound?: Record<string, unknown> | null;
    nextAttempt: number;
  },
): Promise<void> {
  const findingId = opts.finding.id as string;
  const strategy = opts.strategy;
  const snapshot = { ...opts.evidence, gate: opts.gate, strategy: strategyAuditFields(strategy) };
  const requirements = {
    eligibility: "eligible",
    missing: strategy.required_missing,
    advisory_missing: strategy.advisory_missing,
    evidence_signature: evidenceSignature({
      review: opts.evidence.review,
      test: opts.evidence.test,
      missing: strategy.required_missing,
    }),
    gate: factFirstAuditAfter(opts.gate),
    ...strategyAuditFields(strategy),
    close_path: "fact_first",
    reason: opts.reason || strategy.confirm_reason || "fact_first_confirm",
  };
  if (opts.openRound) {
    await tx`
      UPDATE finding_verification_rounds SET
        status = 'confirmed', final_outcome = 'confirmed',
        proposed_verdict = 'confirmed',
        requirements_json = ${tx.json(requirements as never)},
        evidence_snapshot_json = ${tx.json(snapshot as never)},
        summary = ${opts.reason},
        error = NULL,
        finished_at = now()
      WHERE id = ${opts.openRound.id as string}`;
  } else {
    await tx`
      INSERT INTO finding_verification_rounds ${tx({
        finding_id: findingId,
        attempt: opts.nextAttempt,
        verify_job_id: null,
        status: "confirmed",
        proposed_verdict: "confirmed",
        final_outcome: "confirmed",
        requirements_json: requirements as never,
        evidence_snapshot_json: snapshot as never,
        summary: opts.reason,
      })}`;
  }
  const subjectRevision = resolveFindingSubjectRevision(opts.finding, factFirstRecordsFromSnapshot(opts.evidence));
  const confirmIntegrityAudit = confirmIntegrityAuditFromFacts(
    opts.gate.used_fact_ids,
    factNodeSnapshotsFromEvidenceRows([
      ...opts.evidence.review,
      ...opts.evidence.test,
      ...(opts.evidence.facts ?? []),
    ]),
  );
  const state = {
    ...verificationState("eligible", opts.evidence, strategy),
    gate: factFirstAuditAfter(opts.gate),
    used_fact_ids: opts.gate.used_fact_ids,
    close_path: "fact_first",
    subject_revision: subjectRevision,
    // content integrity ≠ Hub wake fingerprint (gateFingerprint / evidence_signature)
    confirm_trace: {
      content_integrity_digest: confirmIntegrityAudit.content_integrity_digest,
      used_fact_replay: confirmIntegrityAudit.used_fact_replay,
    },
  };
  await tx`
    UPDATE findings SET
      verify_status = 'confirmed',
      raw_json = raw_json || ${tx.json({ verification_state: state } as never)},
      updated_at = now()
    WHERE id = ${findingId}`;
  if (opts.finding.node_id) {
    await tx`
      UPDATE canvas_nodes SET status = 'confirmed', updated_at = now()
      WHERE id = ${opts.finding.node_id as string}`;
  }
  await dispatchOrDeferFindingReport(tx, findingId);
}

/** 创建下一轮 verify_finding（幂等：已有活跃 verify 则跳过）。 */
export async function createVerifyRound(
  tx: Tx,
  opts: {
    projectId: string;
    canvasId: string | null;
    finding: Record<string, unknown>;
    parentJobId: string;
    followupDepth: number;
    priorityBase: number;
    reason?: string;
    manualOverride?: boolean;
    precomputedVulnology?: PrecomputedVulnologySnapshot | null; scheduleObservationOnMiss?: boolean;
  },
): Promise<{ jobId: string; roundId: string; attempt: number } | null> {
  const findingId = opts.finding.id as string;
  if (!(await lockCanvasForConvergence(tx, opts.canvasId))) return null;
  const rules = await rulesForProject(tx as unknown as typeof sql, opts.projectId);

  const severity = String(opts.finding.severity ?? "").trim().toLowerCase();
  if (!opts.manualOverride && !isSeverityInVerifyScope(rules.minVerifySeverity, severity)) {
    await markFindingBelowMinVerifySeverity(tx, findingId, rules.minVerifySeverity);
    return null;
  }

  if (opts.followupDepth >= rules.maxFollowupDepth) {
    await settleFindingVerifyByReason(tx, findingId, "max_followup_depth");
    return null;
  }

  const [openRound] = await tx`
    SELECT * FROM finding_verification_rounds
    WHERE finding_id = ${findingId} AND status IN ('pending','running')
    ORDER BY attempt DESC LIMIT 1`;
  const [{ max_attempt }] = await tx<[{ max_attempt: number | null }]>`
    SELECT MAX(attempt) AS max_attempt FROM finding_verification_rounds WHERE finding_id = ${findingId}`;
  const nextAttempt = Number(openRound?.attempt ?? ((max_attempt ?? 0) + 1));
  if (rules.maxVerificationRounds > 0 && nextAttempt > rules.maxVerificationRounds) {
    await settleFindingVerifyByReason(tx, findingId, "max_verification_rounds");
    return null;
  }

  const active = await tx`
    SELECT id FROM jobs
    WHERE finding_id = ${findingId} AND type = 'verify_finding'
      AND status = ANY(${ACTIVE_JOB as unknown as string[]})
    LIMIT 1`;
  if (active.length > 0) return null;

  const evidence = await collectEvidenceSnapshot(tx, findingId, (opts.finding.job_id as string) ?? null, opts.canvasId);
  await syncVerificationMetadata(tx, opts.finding, opts.canvasId, evidence, opts.parentJobId);
  const signature = evidenceSignature(evidence);
  const existingRequirements = (openRound?.requirements_json ?? {}) as Record<string, unknown>;
  // Any open round without a runnable Job is scheduler-owned state that must
  // be reclassified from current evidence. This also repairs legacy rows with
  // a stale/missing eligibility marker instead of leaving them invisible.
  const existingRoundIsWaiting = Boolean(openRound) && !openRound?.verify_job_id;
  const originJobId = (opts.finding.job_id as string) ?? null;
  const { gate, subjectRevision, strategy } = evaluateFindingFactGate(opts.finding, evidence, originJobId);
  if (strategy.ok && !opts.manualOverride) {
    await applyVulnologyInVerifyTx(tx, {
      projectId: opts.projectId, finding: opts.finding, evidence, gate, strategy, subjectRevision, originJobId,
      precomputedVulnology: opts.precomputedVulnology, scheduleObservationOnMiss: opts.scheduleObservationOnMiss,
    });
  }
  await recordVerifyGateAudit(tx, {
    jobId: opts.parentJobId,
    projectId: opts.projectId,
    findingId,
    gate,
    subjectRevision,
  });
  if (strategy.ok && !opts.manualOverride) {
    await confirmFindingFromFacts(tx, {
      finding: opts.finding,
      evidence,
      gate,
      strategy,
      reason: opts.reason ?? strategy.confirm_reason ?? "fact_first_confirm",
      openRound: existingRoundIsWaiting ? (openRound as Record<string, unknown>) : null,
      nextAttempt,
    });
    return null;
  }

  // Matching-revision supports+refutes (or only refutes) cannot be repaired by
  // another Hub review/test round; waiting_evidence would freeze attempt=1 forever (#518).
  // #537: rejected → refuted, conflict → inconclusive; never needs_human.
  const factFirstAction = classifyFactFirstFollowup(gate);
  if (!opts.manualOverride && (factFirstAction === "refuted" || factFirstAction === "inconclusive")) {
    await settleFindingVerifyTerminal(tx, findingId, factFirstAction, factFirstSettlementReason(gate));
    return null;
  }

  // An in-scope Finding enters the Verify lifecycle, but a round with missing
  // independent evidence is represented explicitly and has no runnable Job.
  // This avoids a pending verify spinning through rework while Hub is waiting
  // for review/test evidence.
  if (!opts.manualOverride && !strategy.ok && (!openRound || existingRoundIsWaiting)) {
    const requirements = {
      ...existingRequirements,
      need_review: true,
      need_test: true,
      eligibility: "waiting_evidence" as VerificationEligibility,
      missing: strategyActionableMissing(strategy),
      required_missing: strategy.required_missing,
      advisory_missing: strategy.advisory_missing,
      evidence_signature: signature,
      hub_evidence_signature: existingRequirements.hub_evidence_signature ?? null,
      hub_gate_fingerprint: existingRequirements.hub_gate_fingerprint ?? null,
      gate: factFirstAuditAfter(gate),
      gate_fingerprint: gateFingerprint(gate),
      last_gate_result: gate.result,
      strategy_id: strategy.strategy_id,
      strategy_version: strategy.strategy_version,
    };
    if (openRound) {
      await tx`
        UPDATE finding_verification_rounds SET
          requirements_json = ${tx.json(requirements as never)},
          evidence_snapshot_json = ${tx.json(evidence as never)},
          status = 'pending', verify_job_id = NULL
        WHERE id = ${openRound.id as string}`;
    } else {
      await tx`
        INSERT INTO finding_verification_rounds ${tx({
          finding_id: findingId,
          attempt: nextAttempt,
          verify_job_id: null,
          status: "pending",
          requirements_json: requirements as never,
          evidence_snapshot_json: evidence as never,
        })}`;
    }
    await tx`
      UPDATE findings SET
        verify_status = 'pending',
        raw_json = raw_json || ${tx.json({
          verification_state: {
            ...verificationState("waiting_evidence", evidence, strategy),
            gate: factFirstAuditAfter(gate),
            subject_revision: subjectRevision,
          },
        } as never)},
        updated_at = now()
      WHERE id = ${findingId}`;
    if (opts.finding.node_id) {
      await tx`
        UPDATE canvas_nodes SET status = 'verifying', updated_at = now()
        WHERE id = ${opts.finding.node_id as string}`;
    }
    return null;
  }

  if (openRound && !existingRoundIsWaiting) return null;
  const { findings: [subject] } = await withoutHumanEvidence(tx, [{ ...opts.finding, project_id: opts.projectId }]);
  const frozenSubject = freezeVerifyFindingSubject(subject);
  let verifyCandidateAssets: readonly SharedAssetSelection[] = [];
  const baseVerifySnapshot = await resolveAgentSnapshotForJob(tx as unknown as typeof sql, opts.projectId, "verify_finding", [findingId], {
    sharedAssetIsolationMode: "independent_review",
    isolatedMakerJobIds: opts.finding.job_id ? [String(opts.finding.job_id)] : undefined,
    canvasId: opts.canvasId,
    persistFrozenCatalog: false,
    onFrozenCatalogResolved: (catalog) => {
      verifyCandidateAssets = catalog.assets;
    },
  });
  const resolvedVerifySnapshot = await freezeVerifySharedAssetSnapshot(
    tx as unknown as typeof sql,
    baseVerifySnapshot,
    { projectId: opts.projectId, findingId, subjectArtifactRefs: frozenSubject.artifact_refs, evidence, candidateAssets: verifyCandidateAssets },
  );
  const snapshot = await freezeAgentSnapshotNetworkPolicy(tx as unknown as typeof sql, opts.canvasId, resolvedVerifySnapshot);
  const { snapshotWithKnobs: runtimeSnapshot, knobs } = await freezeJobRuntimeConfiguration(
    // SAFETY: postgres.js transaction handles have the same tagged-template interface.
    tx as unknown as typeof sql, { projectId: opts.projectId, type: "verify_finding" }, snapshot);
  const priority = fixedPriorityForJob({ type: "verify_finding", purpose: "verify", severity });

  let verifyJob: { id: string };
  try {
    const [row] = await tx`
      INSERT INTO jobs ${tx({
        project_id: opts.projectId,
        canvas_id: opts.canvasId,
        agent_snapshot_json: runtimeSnapshot as never,
        parent_job_id: opts.parentJobId,
        finding_id: findingId,
        type: "verify_finding",
        priority,
        payload_json: {
          scheduling_purpose: "verify",
          verification_eligibility: "eligible",
          finding: frozenSubject,
          verification_attempt: nextAttempt,
          reason: opts.reason ?? "auto",
          ...(opts.manualOverride
            ? { manual_override: { source: "operator", reason: opts.reason ?? "manual_verify" } }
            : {}),
        } as never,
        timeout_sec: knobs.timeoutSec,
        followup_depth: opts.followupDepth,
      })}
      RETURNING id`;
    verifyJob = row as { id: string };
    await recordSnapshotSharedAssets(tx as unknown as typeof sql, verifyJob.id, runtimeSnapshot);
  } catch (e) {
    // 局部唯一索引：并发下另一活跃 verify 已存在
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("jobs_one_active_verify_per_finding")) return null;
    throw e;
  }

  let round: Record<string, unknown> | undefined;
  if (openRound && existingRoundIsWaiting) {
    const requirements = {
      ...existingRequirements,
      need_review: true,
      need_test: true,
      eligibility: "eligible" as VerificationEligibility,
      missing: opts.manualOverride ? evidence.missing : [],
      evidence_signature: signature,
      ...(opts.manualOverride ? { manual_override: true } : {}),
    };
    const [updated] = await tx`
      UPDATE finding_verification_rounds SET
        verify_job_id = ${verifyJob.id}, status = 'pending',
        requirements_json = ${tx.json(requirements as never)},
        evidence_snapshot_json = ${tx.json(evidence as never)}
      WHERE id = ${openRound.id as string}
      RETURNING id`;
    round = updated as Record<string, unknown>;
  } else {
    const [created] = await tx`
      INSERT INTO finding_verification_rounds ${tx({
        finding_id: findingId,
        attempt: nextAttempt,
        verify_job_id: verifyJob.id,
        status: "pending",
        requirements_json: {
          need_review: true,
          need_test: true,
          eligibility: "eligible",
          missing: opts.manualOverride ? evidence.missing : [],
          evidence_signature: signature,
          ...(opts.manualOverride ? { manual_override: true } : {}),
        } as never,
        evidence_snapshot_json: evidence as never,
      })}
      RETURNING id`;
    round = created as Record<string, unknown>;
  }

  await tx`
    UPDATE findings SET
      verify_status = 'verifying',
      raw_json = raw_json || ${tx.json({ verification_state: verificationState("eligible", evidence, strategy) } as never)},
      updated_at = now()
    WHERE id = ${findingId}`;

  // 画布：finding → verifies → verify job
  const [findingNode] = await tx`SELECT node_id FROM findings WHERE id = ${findingId}`;
  if (findingNode?.node_id && round?.id) {
    const [source] = await tx`
      SELECT id, canvas_id, x, y FROM canvas_nodes WHERE id = ${findingNode.node_id}`;
    if (source) {
      const existingNode = await tx`
        SELECT id FROM canvas_nodes WHERE job_id = ${verifyJob.id} AND node_type = 'job' LIMIT 1`;
      if (existingNode.length > 0) return { jobId: verifyJob.id, roundId: round.id as string, attempt: nextAttempt };
      const [verifyNode] = await tx`
        INSERT INTO canvas_nodes ${tx({
          canvas_id: source.canvas_id as string,
          job_id: verifyJob.id,
          node_type: "job",
          title: `验证#${nextAttempt}：${String(opts.finding.title).slice(0, 90)}`,
          body_json: {
            type: "verify_finding",
            finding_id: findingId,
            attempt: nextAttempt,
            round_id: round.id,
          } as never,
          x: (source.x as number) + 340,
          y: (source.y as number) + (nextAttempt - 1) * 40,
          status: "pending",
        })}
        RETURNING id`;
      await insertEdgeIfAbsent(
        tx,
        source.canvas_id as string,
        source.id as string,
        verifyNode.id as string,
        "verifies",
      );
      await tx`UPDATE canvas_nodes SET status = 'verifying', updated_at = now() WHERE id = ${source.id}`;
    }
  }

  return { jobId: verifyJob.id, roundId: round.id as string, attempt: nextAttempt };
}

export interface VerificationRoundNormalizationSummary {
  missingJobExamined: number;
  missingJobReclassified: number;
  staleJobExamined: number;
  staleJobRepaired: number;
}

/**
 * Repair open verification rounds left by older scheduler versions. A plain
 * pending row with a NULL verify_job_id and no eligibility marker used to be
 * invisible to the dispatcher forever. Re-read and lock each row before
 * reusing it so a restart cannot create a duplicate attempt. Terminal jobs
 * are recovered through the same close/rework path used by Reaper and the
 * dispatcher failure handler.
 */
export async function normalizePendingVerificationRounds(
  db: typeof sql = sql,
): Promise<VerificationRoundNormalizationSummary> {
  const missingJobRounds = await db`
    SELECT r.id, r.finding_id, r.status, r.verify_job_id,
           f.project_id, f.job_id AS origin_job_id, f.verify_status,
           j.canvas_id AS origin_canvas_id, j.followup_depth AS origin_followup_depth
    FROM finding_verification_rounds r
    JOIN findings f ON f.id = r.finding_id
    JOIN jobs j ON j.id = f.job_id
    WHERE r.status IN ('pending','running')
      AND r.verify_job_id IS NULL
    ORDER BY r.created_at ASC, r.id ASC`;
  let missingJobReclassified = 0;
  for (const candidate of missingJobRounds) {
    const precomputedVulnology = await precomputeVulnologyAuditOutsideTx(db, candidate.finding_id as string).catch((err) => { console.warn("[vulnology] 启动补算预评估跳过:", err instanceof Error ? err.message : String(err)); return null; });
    const outcome = await withPrecomputedVulnologyScope(precomputedVulnology, () => db.begin(async (txRaw) => {
      const tx = txRaw as unknown as Tx;
      if (!(await lockCanvasForConvergence(tx, (candidate.origin_canvas_id as string | null) ?? null))) return "gone" as const;
      const [round] = await tx`
        SELECT id, finding_id, status, verify_job_id, requirements_json
        FROM finding_verification_rounds
        WHERE id = ${candidate.id as string}
          AND status IN ('pending','running')
        FOR UPDATE`;
      if (!round || round.verify_job_id) return "gone" as const;
      const [finding] = await tx`
        SELECT f.*, j.canvas_id AS origin_canvas_id, j.followup_depth AS origin_followup_depth
        FROM findings f JOIN jobs j ON j.id = f.job_id
        WHERE f.id = ${round.finding_id as string}`;
      if (!finding) return "gone" as const;
      const canvasId = (finding.origin_canvas_id as string | null) ?? null;
      if (finding.verify_status === "confirmed" || finding.verify_status === "needs_human") {
        // The Finding status is already terminal. Close only this stale open
        // round; never rewrite the terminal Finding or any prior round.
        const terminalStatus = finding.verify_status === "confirmed" ? "confirmed" : "needs_human";
        await tx`
          UPDATE finding_verification_rounds SET
            status = ${terminalStatus}, final_outcome = ${terminalStatus},
            error = 'boot_stale_open_verification_round',
            finished_at = COALESCE(finished_at, now())
          WHERE id = ${round.id as string}`;
        return "closed" as const;
      }
      const created = await createVerifyRound(tx, {
        projectId: finding.project_id as string,
        canvasId,
        finding: finding as Record<string, unknown>,
        parentJobId: finding.job_id as string,
        followupDepth: Number(finding.origin_followup_depth ?? 0),
        priorityBase: 0,
        reason: "boot_reconcile",
        precomputedVulnology, scheduleObservationOnMiss: true,
      });
      return created ? "eligible" as const : "classified" as const;
    }));
    if (outcome !== "gone") missingJobReclassified += 1;
  }

  const staleJobs = await db`
    SELECT r.id AS round_id, r.finding_id, r.verify_job_id,
           j.canvas_id,
           j.status AS job_status, j.error AS job_error
    FROM finding_verification_rounds r
    JOIN jobs j ON j.id = r.verify_job_id
    WHERE r.status IN ('pending','running')
      AND j.status = ANY(${TERMINAL_JOB as unknown as string[]})
    ORDER BY r.created_at ASC, r.id ASC`;
  let staleJobRepaired = 0;
  for (const stale of staleJobs) {
    const status = String(stale.job_status) as (typeof TERMINAL_JOB)[number];
    if (status === "failed" || status === "timeout" || status === "orphan" || status === "cancelled") {
      await recoverVerifyJobTerminal(
        stale.verify_job_id as string,
        status,
        (stale.job_error as string | null) ?? "boot_stale_terminal_verify",
      );
      staleJobRepaired += 1;
      continue;
    }
    // A succeeded Verify without a closed round has no durable verdict to
    // replay. Hand it to a human rather than inventing an outcome or
    // scheduling another attempt on every restart.
    const repaired = await db.begin(async (txRaw) => {
      const tx = txRaw as unknown as Tx;
      if (!(await lockCanvasForConvergence(tx, (stale.canvas_id as string | null) ?? null))) return false;
      const [round] = await tx`
        SELECT id, finding_id FROM finding_verification_rounds
        WHERE id = ${stale.round_id as string}
          AND status IN ('pending','running')
        FOR UPDATE`;
      if (!round) return false;
      const [job] = await tx`
        SELECT j.status, j.canvas_id, f.verify_status
        FROM jobs j JOIN findings f ON f.id = ${round.finding_id as string}
        WHERE j.id = ${stale.verify_job_id as string}`;
      if (job?.status !== "succeeded") return false;
      if (isVerifyConvergedStatus(String(job.verify_status ?? ""))) {
        const terminalStatus = String(job.verify_status);
        await tx`
          UPDATE finding_verification_rounds SET
            status = ${terminalStatus}, final_outcome = ${terminalStatus},
            error = 'boot_stale_verify_success',
            finished_at = COALESCE(finished_at, now())
          WHERE id = ${round.id as string}`;
        return true;
      }
      await settleFindingVerifyByReason(
        tx,
        round.finding_id as string,
        "boot_stale_verify_success",
      );
      return true;
    });
    if (repaired) staleJobRepaired += 1;
  }

  return {
    missingJobExamined: missingJobRounds.length,
    missingJobReclassified,
    staleJobExamined: staleJobs.length,
    staleJobRepaired,
  };
}

/** Finding 创建后按最低关注级别进入 Verify；缺证据时先登记等待态。 */
export async function evaluateFollowup(
  tx: Tx,
  job: Record<string, unknown>,
  finding: Record<string, unknown>,
): Promise<void> {
  const rules = await rulesForProject(tx as unknown as typeof sql, job.project_id as string);
  const canvasId = (job.canvas_id as string) ?? null;
  const findingId = finding.id as string;
  if (!(await lockCanvasForConvergence(tx, canvasId))) return;

  if (!isSeverityInVerifyScope(rules.minVerifySeverity, finding.severity)) {
    await markFindingBelowMinVerifySeverity(tx, findingId, rules.minVerifySeverity);
    return;
  }

  if ((job.followup_depth as number) >= rules.maxFollowupDepth) {
    await settleFindingVerifyByReason(tx, findingId, "max_followup_depth");
    return;
  }

  const [{ count }] = await tx<[{ count: number }]>`
    SELECT COUNT(*)::int AS count FROM jobs WHERE parent_job_id = ${job.id as string}`;
  if (count >= rules.maxFollowupsPerJob) {
    console.warn(`[verify] job ${job.id} followup 超过上限 ${rules.maxFollowupsPerJob}`);
    await settleFindingVerifyByReason(tx, findingId, "max_followups_per_job");
    return;
  }

  await createVerifyRound(tx, {
    projectId: job.project_id as string,
    canvasId,
    finding,
    parentJobId: job.id as string,
    followupDepth: (job.followup_depth as number) + 1,
    priorityBase: (job.priority as number) ?? 0,
    reason: "finding_created",
    scheduleObservationOnMiss: true,
  });
}

/**
 * 护栏耗尽（maxHubRounds 等）：把画布上仍 pending/verifying 的 Finding 统一收口为 inconclusive，
 * 避免永久 pending 堵死 complete/report。预算类 reason 不造 human 节点。
 */
export async function settleCanvasFindingsAtGuardrail(
  tx: Tx,
  canvasId: string,
  reason: string,
): Promise<{ settled: number }> {
  if (!(await lockCanvasForConvergence(tx, canvasId))) return { settled: 0 };
  const [canvas] = await tx`SELECT project_id FROM canvases WHERE id = ${canvasId}`;
  const rules = canvas?.project_id
    ? await rulesForProject(tx as unknown as typeof sql, String(canvas.project_id))
    : null;
  const rows = await tx`
    SELECT f.id, f.node_id, f.verify_status, f.severity
    FROM findings f
    JOIN jobs j ON j.id = f.job_id
    WHERE j.canvas_id = ${canvasId}
      AND f.verify_status IN ('pending', 'verifying', 'false_positive')`;
  let settled = 0;
  for (const f of rows) {
    if (rules && !isSeverityInVerifyScope(rules.minVerifySeverity, f.severity)) {
      await markFindingBelowMinVerifySeverity(tx, f.id as string, rules.minVerifySeverity);
      continue;
    }
    await settleFindingVerifyByReason(tx, f.id as string, reason);
    settled += 1;
  }
  return { settled };
}

export interface CloseVerifyResult {
  outcome: RoundOutcome | "skipped";
  forceHub: boolean;
  hubTrigger?: Record<string, unknown>;
  sourceNodeIds?: string[];
}

/**
 * 统一 Verify 收口：finalizeJob / dispatcher catch / reaper / cancel 均走此入口。
 * 幂等：round 已终态则跳过。
 */
export async function closeVerifyRound(
  tx: Tx,
  jobId: string,
  opts: {
    jobStatus: "succeeded" | "failed" | "timeout" | "orphan" | "cancelled";
    proposedVerdict?: string | null; category?: string; singleDecision?: string;
    onEscalation?: (decision: EscalationDecision | null) => void;
    summary?: string | null;
    error?: string | null;
    precomputedVulnology?: PrecomputedVulnologySnapshot | null; scheduleObservationOnMiss?: boolean;
  },
): Promise<CloseVerifyResult> {
  const [job] = await tx`SELECT * FROM jobs WHERE id = ${jobId}`;
  if (!job || job.type !== "verify_finding" || !job.finding_id) {
    return { outcome: "skipped", forceHub: false };
  }

  if (!(await lockCanvasForConvergence(tx, (job.canvas_id as string | null) ?? null))) {
    return { outcome: "skipped", forceHub: false };
  }

  const findingId = job.finding_id as string;
  const [finding] = await tx`SELECT * FROM findings WHERE id = ${findingId}`;
  if (!finding) return { outcome: "skipped", forceHub: false };

  // 锁 finding + 当前 round
  await tx`SELECT id FROM findings WHERE id = ${findingId} FOR UPDATE`;
  let [round] = await tx`
    SELECT * FROM finding_verification_rounds
    WHERE verify_job_id = ${jobId}
    FOR UPDATE`;
  if (!round) {
    // 历史 verify 无 round 行：补一条只读历史
    const [{ max_attempt }] = await tx<[{ max_attempt: number | null }]>`
      SELECT MAX(attempt) AS max_attempt FROM finding_verification_rounds WHERE finding_id = ${findingId}`;
    const [created] = await tx`
      INSERT INTO finding_verification_rounds ${tx({
        finding_id: findingId,
        attempt: (max_attempt ?? 0) + 1,
        verify_job_id: jobId,
        status: "running",
      })}
      ON CONFLICT (verify_job_id) DO NOTHING
      RETURNING *`;
    round = created ?? (
      await tx`SELECT * FROM finding_verification_rounds WHERE verify_job_id = ${jobId}`
    )[0];
  }
  if (!round) return { outcome: "skipped", forceHub: false };
  if (["confirmed", "rework", "needs_human", "failed", "refuted", "inconclusive"].includes(round.status as string) && round.finished_at) {
    return { outcome: "skipped", forceHub: false };
  }

  const originJobId = (finding.job_id as string) ?? null;
  const evidence = await collectEvidenceSnapshot(tx, findingId, originJobId, (job.canvas_id as string | null) ?? null);
  await syncVerificationMetadata(tx, finding, (job.canvas_id as string | null) ?? null, evidence, jobId);
  const { gate, subjectRevision, strategy } = evaluateFindingFactGate(finding as Record<string, unknown>, evidence, originJobId);
  if (opts.jobStatus === "succeeded" && strategy.ok && String(opts.proposedVerdict ?? "").toLowerCase() === "confirmed") {
    await applyVulnologyInVerifyTx(tx, {
      projectId: String(job.project_id ?? ""), finding: finding as Record<string, unknown>, evidence, gate, strategy,
      subjectRevision, originJobId, precomputedVulnology: opts.precomputedVulnology, scheduleObservationOnMiss: opts.scheduleObservationOnMiss,
    });
  }
  await recordVerifyGateAudit(tx, {
    jobId,
    projectId: job.project_id as string,
    findingId,
    gate,
    subjectRevision,
  });
  const canvasId = (job.canvas_id as string) ?? null;
  const rules = await rulesForProject(tx as unknown as typeof sql, job.project_id as string);

  // 基础设施失败 / 取消（独立连续失败护栏）
  if (opts.jobStatus !== "succeeded") {
    const attempt = round.attempt as number;
    const atLimit = rules.maxVerificationRounds > 0 && attempt >= rules.maxVerificationRounds;
    const retriesExhausted = opts.jobStatus !== "cancelled" && await verificationFailureRetriesExhausted(tx, findingId, attempt, rules.maxAutoRetries);
    if (atLimit || retriesExhausted || opts.jobStatus === "cancelled") {
      const reason = retriesExhausted ? "verify_failed_retry_exhausted" : opts.error ?? `verify_${opts.jobStatus}`;
      const classified = classifyVerifyTerminalReason(reason);
      const decision = await assessEscalation(tx, { projectId: String(finding.project_id), findingId,
        roundId: String(round.id), reason, status: classified });
      const gap = decision?.outcome === "policy_gap" ? decision.category : null;
      const outcome = gap ? "inconclusive" : classified;
      await finishRound(tx, round.id as string, {
        status: "failed",
        proposed: null,
        final: outcome,
        escalation: decision,
        evidence,
        summary: opts.summary ?? null,
        error: gap && gap !== "policy_gap" ? "policy_gap:" + gap : reason,
      });
      await settleFindingVerifyTerminal(tx, findingId, outcome, reason, { skipRoundClose: true });
      (opts.onEscalation ?? observeEscalation)(decision);
      return { outcome, forceHub: false };
    }
    await finishRound(tx, round.id as string, {
      status: "failed",
      proposed: null,
      final: "rework",
      evidence,
      decisionMissing: evidence.missing,
      summary: opts.summary ?? null,
      error: opts.error ?? `verify_${opts.jobStatus}`,
    });
    await setFindingStatus(tx, findingId, "pending", finding.node_id as string | null, "open");
    const hubTrigger = {
      kind: "verify_failed",
      finding_id: findingId,
      attempt: round.attempt,
      job_status: opts.jobStatus,
      missing_evidence: evidence.missing,
      summary: opts.error ?? opts.summary ?? `Verify job ${opts.jobStatus}`,
    };
    if (canvasId) {
      await clearAutoStopped(tx, canvasId);
    }
    return {
      outcome: "rework",
      forceHub: true,
      hubTrigger,
      sourceNodeIds: finding.node_id ? [finding.node_id as string] : [],
    };
  }

  // 成功路径：提案 + 硬门
  const proposed = mapProposedVerdict(opts.proposedVerdict);
  let final: RoundOutcome = proposed;
  let missing = evidence.missing;
  let gateFailed = false;

  let confirmStrategy = strategy;
  if (proposed === "confirmed") {
    if (!strategy.ok) {
      final = "rework";
      gateFailed = true;
      missing = strategyActionableMissing(strategy);
    } else {
      missing = strategy.required_missing;
    }
  } else if (proposed === "refuted") {
    const factFirstAction = classifyFactFirstFollowup(gate);
    if (factFirstAction === "refuted") {
      final = "refuted";
    } else if (factFirstAction === "inconclusive") {
      final = "inconclusive";
    } else {
      final = "rework";
      gateFailed = true;
      missing = gate.missing.length > 0 ? gate.missing : ["evidence_incomplete"];
    }
  } else if (proposed === "needs_human") {
    final = opts.category === "risk_acceptance" && opts.singleDecision?.trim() ? "needs_human" : "inconclusive";
  } else {
    final = "rework";
  }

  // 轮次上限：rework 且已达上限 → inconclusive（预算耗尽，不是人）
  if (final === "rework" && rules.maxVerificationRounds > 0 && (round.attempt as number) >= rules.maxVerificationRounds) {
    final = "inconclusive";
  }

  // #1133：maxNoProgressRounds=0 关闭补证无进展刹车；正值仍按独立阈值 2 判断相同决策缺项。
  const noProgress = final === "rework" && rules.maxNoProgressRounds > 0 && await shouldStopForNoProgress(tx, findingId, round.id as string, missing);
  if (noProgress) final = "needs_human";
  const decision = final === "needs_human" ? await assessEscalation(tx, {
    projectId: String(finding.project_id), findingId, roundId: String(round.id),
    reason: noProgress ? VERIFY_NO_PROGRESS_REASON : "verify_needs_human", status: final,
  }) : null;
  const gap = decision?.outcome === "policy_gap" ? decision.category : null;
  if (gap) final = "inconclusive";

  const roundStatus =
    final === "confirmed" ? "confirmed"
    : final === "needs_human" ? "needs_human"
    : final === "refuted" ? "refuted"
    : final === "inconclusive" ? "inconclusive"
    : "rework";
  await finishRound(tx, round.id as string, {
    status: roundStatus,
    escalation: decision,
    proposed,
    final,
    evidence,
    decisionMissing: missing,
    summary: opts.summary ?? null,
    error: gap ? "policy_gap:" + gap : gateFailed ? gate.reasons.join(";") || evidence.reason || "fact_first_gate_failed" : (
      noProgress ? VERIFY_NO_PROGRESS_REASON : (final === "inconclusive" ? "max_verification_rounds" : null)
    ),
  });

  if (final === "confirmed") {
    await tx`
      UPDATE findings SET
        raw_json = raw_json || ${tx.json({
          verification_state: {
            ...verificationState("eligible", evidence, confirmStrategy),
            gate: factFirstAuditAfter(gate),
            used_fact_ids: gate.used_fact_ids,
            close_path: "verify_finding_proposal",
            subject_revision: subjectRevision,
          },
        } as never)},
        updated_at = now()
      WHERE id = ${findingId}`;
    await setFindingStatus(tx, findingId, "confirmed", finding.node_id as string | null, "confirmed");
    // A report is a read-only derivative. Dispatch failures must never roll
    // back the technical confirmation or block the Verify state machine.
    await dispatchOrDeferFindingReport(tx, findingId);
    return {
      outcome: "confirmed",
      forceHub: true,
      hubTrigger: {
        kind: "confirmed_finding",
        finding_id: findingId,
        attempt: round.attempt,
        ...(evidence.vulnology ? { vulnology: hubVulnologySummary(evidence.vulnology) } : {}),
      },
      sourceNodeIds: finding.node_id ? [finding.node_id as string] : [],
    };
  }

  if (final === "needs_human" || final === "refuted" || final === "inconclusive") {
    const settleReason = gap ? "policy_gap:" + gap :
      final === "needs_human"
        ? (noProgress ? VERIFY_NO_PROGRESS_REASON : (proposed === "needs_human" ? "verify_needs_human" : "verification_limit"))
        : final === "refuted"
          ? factFirstSettlementReason(gate)
          : (final === "inconclusive" && proposed === "rework" ? "max_verification_rounds" : factFirstSettlementReason(gate));
    await settleFindingVerifyTerminal(tx, findingId, final, settleReason, {
      skipRoundClose: true,
      extraBody: { summary: opts.summary ?? "自动验证无法闭环", missing_evidence: missing,
        ...(proposed === "needs_human" && final === "needs_human" ? { category: opts.category, single_decision: opts.singleDecision } : {}) },
    });
    (opts.onEscalation ?? observeEscalation)(decision);
    return { outcome: final, forceHub: false };
  }

  // rework → pending + force Hub
  await setFindingStatus(tx, findingId, "pending", finding.node_id as string | null, "open");
  if (canvasId) await clearAutoStopped(tx, canvasId);
  const vulnSummary = hubVulnologySummary(evidence.vulnology);
  return {
    outcome: "rework",
    forceHub: true,
    hubTrigger: {
      kind: "verify_rework",
      finding_id: findingId,
      attempt: round.attempt,
      proposed_verdict: proposed,
      missing_evidence: missing,
      conflicting_evidence_node_ids: evidence.conflicting_node_ids,
      gate_failed: gateFailed,
      ...(vulnSummary ? { vulnology: vulnSummary } : {}),
      summary:
        opts.summary ??
        (typeof vulnSummary?.reason === "string" ? vulnSummary.reason : null) ??
        (gateFailed ? "提议 confirmed 但证据硬门未通过" : "需要补充证据"),
    },
    sourceNodeIds: finding.node_id ? [finding.node_id as string] : [],
  };
}

/**
 * 补证 Job 全部终态后：有新增合格证据则再验，否则回弹 Hub。
 *
 * 并发安全：必须先 `SELECT findings ... FOR UPDATE` 串行化「最后一个完成者」判定，
 * 否则 review/test 同时 finalize 时双方都看到对方仍 active，都会 return，导致无人创建下一轮 Verify。
 */
export async function maybeReverifyAfterFollowup(
  tx: Tx,
  job: Record<string, unknown>,
  opts: { precomputedVulnology?: PrecomputedVulnologySnapshot | null; scheduleObservationOnMiss?: boolean } = {},
): Promise<void> {
  const payload = (job.payload_json ?? {}) as Record<string, unknown>;
  const vf = payload.verification_followup as
    | { finding_id?: string; round_id?: string; required_evidence?: string[] }
    | undefined;
  if (!vf?.finding_id) return;

  const findingId = vf.finding_id;
  const canvasId = job.canvas_id as string | null;
  if (!canvasId) return;
  const selfJobId = String(job.id ?? "");

  if (!(await lockCanvasForConvergence(tx, canvasId))) return;

  // 串行化同一 Finding 的补证收口（关键：拿锁后再看 active）
  const [finding] = await tx`
    SELECT * FROM findings WHERE id = ${findingId} FOR UPDATE`;
  if (!finding) return;
  if (isVerifyConvergedStatus(String(finding.verify_status ?? ""))) return;

  // 同画布、同 finding 的其它活跃补证 job 是否都结束（排除本 Job）
  const activeFollowups = await tx`
    SELECT 1 FROM jobs
    WHERE canvas_id = ${canvasId}
      AND id <> ${selfJobId}
      AND status = ANY(${ACTIVE_JOB as unknown as string[]})
      AND payload_json->'verification_followup'->>'finding_id' = ${findingId}
    LIMIT 1`;
  if (activeFollowups.length > 0) return;

  // 已有活跃 verify → 不重复
  const activeVerify = await tx`
    SELECT 1 FROM jobs
    WHERE finding_id = ${findingId} AND type = 'verify_finding'
      AND status = ANY(${ACTIVE_JOB as unknown as string[]})
    LIMIT 1`;
  if (activeVerify.length > 0) return;

  const originJobId = (finding.job_id as string) ?? null;
  const evidence = await collectEvidenceSnapshot(tx, findingId, originJobId, (job.canvas_id as string | null) ?? null);
  await syncVerificationMetadata(tx, finding, (job.canvas_id as string | null) ?? null, evidence, selfJobId);
  const { gate, subjectRevision, strategy } = evaluateFindingFactGate(finding as Record<string, unknown>, evidence, originJobId);
  if (strategy.ok) {
    await applyVulnologyInVerifyTx(tx, {
      projectId: String(job.project_id ?? ""), finding: finding as Record<string, unknown>, evidence, gate, strategy,
      subjectRevision, originJobId, precomputedVulnology: opts.precomputedVulnology, scheduleObservationOnMiss: opts.scheduleObservationOnMiss,
    });
  }
  await recordVerifyGateAudit(tx, {
    jobId: selfJobId,
    projectId: job.project_id as string,
    findingId,
    gate,
    subjectRevision,
  });
  if (strategy.ok) {
    const [openRound] = await tx`
      SELECT * FROM finding_verification_rounds
      WHERE finding_id = ${findingId} AND status IN ('pending','running')
      ORDER BY attempt DESC LIMIT 1`;
    const [{ max_attempt }] = await tx<[{ max_attempt: number | null }]>`
      SELECT MAX(attempt) AS max_attempt FROM finding_verification_rounds WHERE finding_id = ${findingId}`;
    await confirmFindingFromFacts(tx, {
      finding: finding as Record<string, unknown>,
      evidence,
      gate,
      strategy,
      reason: "followup_fact_first_confirm",
      openRound: openRound && !openRound.verify_job_id ? (openRound as Record<string, unknown>) : null,
      nextAttempt: Number(openRound?.attempt ?? ((max_attempt ?? 0) + 1)),
    });
    return;
  }

  const followupAction = classifyFactFirstFollowup(gate);
  if (followupAction === "refuted" || followupAction === "inconclusive") {
    await settleFindingVerifyTerminal(tx, findingId, followupAction, factFirstSettlementReason(gate));
    return;
  }

  // 对比上一轮证据快照哈希：无增量则回弹 Hub 说明无新证据
  const [prev] = await tx`
    SELECT id, attempt, requirements_json, evidence_snapshot_json FROM finding_verification_rounds
    WHERE finding_id = ${findingId}
    ORDER BY attempt DESC LIMIT 1`;
  const prevSnap = JSON.stringify(
    ((prev?.evidence_snapshot_json as EvidenceSnapshot | undefined)?.review ?? []).map((r) => r.node_id).sort(),
  ) +
    JSON.stringify(
      ((prev?.evidence_snapshot_json as EvidenceSnapshot | undefined)?.test ?? []).map((t) => t.node_id).sort(),
    );
  const curSnap =
    JSON.stringify(evidence.review.map((r) => r.node_id).sort()) +
    JSON.stringify(evidence.test.map((t) => t.node_id).sort());
  const prevReq = (prev?.requirements_json as Record<string, unknown> | undefined) ?? {};
  const gateFp = gateFingerprint(gate);
  const evidenceGrew = prevSnap !== curSnap;
  const prevGateFp = String(prevReq.gate_fingerprint ?? "");
  const previousNoNew = Number(prevReq.no_new_evidence_count ?? 0);
  const previousNoProgress = Number(prevReq.no_progress_count ?? 0);
  const hubConsumedSameFingerprint =
    String(prevReq.hub_gate_fingerprint ?? "").trim().length > 0 &&
    String(prevReq.hub_gate_fingerprint) === gateFp;

  const rules = await rulesForProject(tx as unknown as typeof sql, job.project_id as string);
  const attempt = Number(prev?.attempt ?? 0);
  const noProgress = resolveWaitEvidenceNoProgress({
    prevGateFingerprint: prevGateFp,
    gateFingerprint: gateFp,
    prevNoProgressCount: previousNoProgress,
    prevNoNewEvidenceCount: previousNoNew,
    missingLength: evidence.missing.length,
    maxNoProgressRounds: rules.maxNoProgressRounds,
    hubConsumedSameFingerprint,
    result: gate.result,
  });

  // 门禁结论没变：证据条目增长不算进展（#519）。保留 no_new_evidence_count
  // 读取以兼容旧 round；上限取 max(no_progress, no_new_evidence)。
  if (prev && !noProgress.progressed) {
    const noNewCount = evidenceGrew ? previousNoNew : previousNoNew + 1;
    await tx`
      UPDATE finding_verification_rounds
      SET requirements_json = requirements_json || ${tx.json({
        no_new_evidence_count: noNewCount,
        no_progress_count: noProgress.noProgressCount,
        gate_fingerprint: gateFp,
        last_gate_result: gate.result,
        evidence_growth: evidenceGrew,
      } as never)}
      WHERE id = ${prev.id as string}`;
    if (noProgress.settle) {
      const added = Math.max(0, evidence.review.length + evidence.test.length
        - (((prev.evidence_snapshot_json as EvidenceSnapshot | undefined)?.review ?? []).length
          + ((prev.evidence_snapshot_json as EvidenceSnapshot | undefined)?.test ?? []).length));
      console.info(
        `[verify] finding=${findingId} 无进展 ${noProgress.noProgressCount} 轮（result=${gate.result}，证据 +${added} 条），转 inconclusive`,
      );
      inc("deepsonar_finding_no_progress_total", { result: gate.result });
      await settleFindingVerifyByReason(tx, findingId, noProgress.reason ?? `no_progress:${gate.result}`, {
        gateFingerprint: gateFp,
        evidenceGrowth: evidenceGrew,
      });
      return;
    }
    if (rules.maxVerificationRounds > 0 && attempt >= rules.maxVerificationRounds) {
      await settleFindingVerifyByReason(tx, findingId, "max_verification_rounds_no_new_evidence", {
        gateFingerprint: gateFp,
        evidenceGrowth: evidenceGrew,
      });
      return;
    }
    return;
  }

  if (prev) {
    await tx`
      UPDATE finding_verification_rounds
      SET requirements_json = requirements_json || ${tx.json({
        gate_fingerprint: gateFp,
        last_gate_result: gate.result,
        evidence_growth: evidenceGrew,
        no_progress_count: 0,
      } as never)}
      WHERE id = ${prev.id as string}`;
  }

  const created = await createVerifyRound(tx, {
    projectId: job.project_id as string,
    canvasId,
    finding,
    parentJobId: (finding.job_id as string) ?? (job.id as string),
    followupDepth: ((job.followup_depth as number) ?? 0) + 1,
    priorityBase: (job.priority as number) ?? 0,
    reason: "followup_evidence_ready",
  });
  // createVerifyRound 在达上限时已 mark needs_human
  void created;
}

/** Hub 派发的补证 intent：冻结 verification_followup 绑定。 */
export function buildVerificationFollowupPayload(
  trigger: Record<string, unknown> | undefined,
  intentFrom: string[] | undefined,
  role: string,
): Record<string, unknown> | null {
  if (!trigger) return null;
  const kind = String(trigger.kind ?? "");
  if (kind !== "verify_rework" && kind !== "verify_failed" && kind !== "hub_finding") return null;
  if (kind === "hub_finding" && role !== "review" && role !== "test") return null;
  const findingId = trigger.finding_id as string | undefined;
  if (!findingId) return null;
  const missing = resolveVerifyFollowupMissingEvidence(trigger, findingId);
  return {
    finding_id: findingId,
    // 每个补证 Job 只承担一种证据职责；服务端接收证据时再次校验 role ↔ evidence_kind。
    required_evidence: [role],
    missing_evidence: missing,
    trigger_kind: kind,
    from: intentFrom ?? [],
  };
}

export interface FindingStatusProblem {
  finding_id: string;
  title: string;
  severity: string;
  verify_status: string;
  /** 为何阻塞 complete/report */
  issue: string;
  in_care_scope: boolean;
}

/**
 * 关注级别元数据（minVerifySeverity 及以上 severity 列表）。
 * 该范围同时用于自动 Verify 和收敛门；info 是现有配置中的全量严格模式。
 */
export async function careSeverityMeta(
  tx: Tx,
  projectId: string,
): Promise<{ careSeverities: string[]; minVerifySeverity: string }> {
  const rules = await rulesForProject(tx as unknown as typeof sql, projectId);
  return {
    careSeverities: careSeverities(rules.minVerifySeverity).map((s) => s.toLowerCase()),
    minVerifySeverity: rules.minVerifySeverity,
  };
}

/**
 * Hub complete / Report 统一收敛门（TODO §0.3 / §4.2 / §5）：
 * 阈值范围内每条 Finding 的 verify_status ∈ {confirmed, needs_human, refuted, inconclusive}；
 * confirmed / refuted / inconclusive 须有匹配 final_outcome 的 verification round；无未关闭 round。
 * 低于 minVerifySeverity 的 Finding 保持 pending 并由策略标记，不阻塞门。
 */
export async function canvasFindingsConverged(
  tx: Tx,
  canvasId: string,
  opts?: { projectId?: string },
): Promise<{ ok: boolean; blockers: string[]; problems: FindingStatusProblem[] }> {
  const projectId = opts?.projectId ?? (await tx`SELECT project_id FROM canvases WHERE id = ${canvasId}`)[0]?.project_id;
  const rules = projectId
    ? await rulesForProject(tx as unknown as typeof sql, String(projectId))
    : null;
  const minVerifySeverity = rules?.minVerifySeverity ?? "medium";

  const findings = await tx`
    SELECT f.id, f.verify_status, f.title, f.severity
    FROM findings f
    JOIN jobs j ON j.id = f.job_id
    WHERE j.canvas_id = ${canvasId}`;

  const blockers: string[] = [];
  const problems: FindingStatusProblem[] = [];

  for (const f of findings) {
    const st = f.verify_status as string;
    const sev = String(f.severity ?? "").toLowerCase();

    if (!isSeverityInVerifyScope(minVerifySeverity, sev)) continue;

    if (!isVerifyConvergedStatus(st)) {
      blockers.push(`finding:${f.id}:${st}`);
      problems.push({
        finding_id: f.id as string,
        title: String(f.title ?? ""),
        severity: sev,
        verify_status: st,
        issue: `Finding 未收敛（须 confirmed / needs_human / refuted / inconclusive，当前 ${st}）`,
        in_care_scope: true,
      });
      continue;
    }
    if (st === "confirmed" || st === "refuted" || st === "inconclusive") {
      const [round] = await tx`
        SELECT id FROM finding_verification_rounds
        WHERE finding_id = ${f.id as string} AND final_outcome = ${st}
        LIMIT 1`;
      if (!round) {
        blockers.push(`finding:${f.id}:${st}_without_round`);
        problems.push({
          finding_id: f.id as string,
          title: String(f.title ?? ""),
          severity: sev,
          verify_status: st,
          issue: `${st} 缺少可追溯 verification round`,
          in_care_scope: true,
        });
      }
    }
    // needs_human：须有绑定 finding_id 的 human 节点可审计（TODO §4.2）
    if (st === "needs_human") {
      const hasHuman = await tx`
        SELECT 1 FROM canvas_nodes
        WHERE canvas_id = ${canvasId} AND node_type = 'human'
          AND body_json->>'finding_id' = ${f.id as string}
        LIMIT 1`;
      if (hasHuman.length === 0) {
        blockers.push(`finding:${f.id}:needs_human_without_blocker`);
        problems.push({
          finding_id: f.id as string,
          title: String(f.title ?? ""),
          severity: sev,
          verify_status: st,
          issue: "needs_human 缺少 human/blocker 节点（无可审计阻塞原因）",
          in_care_scope: true,
        });
      }
    }
  }

  const careSeveritiesForRounds = careSeverities(minVerifySeverity);
  const openRounds = await tx`
    SELECT r.id, r.finding_id, f.title, f.severity, f.verify_status FROM finding_verification_rounds r
    JOIN findings f ON f.id = r.finding_id
    JOIN jobs j ON j.id = f.job_id
    WHERE j.canvas_id = ${canvasId}
      AND r.status IN ('pending','running')
      AND (
        f.severity IS NULL
        OR NOT (lower(f.severity) = ANY(${SEVERITY_RANK as readonly string[]}))
        OR lower(f.severity) = ANY(${careSeveritiesForRounds})
      )
    LIMIT 5`;
  for (const r of openRounds) {
    blockers.push(`open_round:${r.id}`);
    if (!problems.some((problem) => problem.finding_id === r.finding_id)) {
      problems.push({
        finding_id: r.finding_id as string,
        title: String(r.title ?? ""),
        severity: String(r.severity ?? "").toLowerCase(),
        verify_status: String(r.verify_status ?? ""),
        issue: "Finding 仍有未关闭的 verification round",
        in_care_scope: true,
      });
    }
  }

  return { ok: blockers.length === 0 && problems.length === 0, blockers, problems };
}

export async function hasActiveWorkJobs(
  tx: Tx,
  canvasId: string,
  excludeJobId?: string | null,
): Promise<boolean> {
  if (excludeJobId) {
    const rows = await tx`
      SELECT 1 FROM jobs
      WHERE canvas_id = ${canvasId}
        AND id <> ${excludeJobId}
        AND type NOT IN ('report')
        AND status = ANY(${ACTIVE_JOB as unknown as string[]})
      LIMIT 1`;
    return rows.length > 0;
  }
  const rows = await tx`
    SELECT 1 FROM jobs
    WHERE canvas_id = ${canvasId}
      AND type NOT IN ('report')
      AND status = ANY(${ACTIVE_JOB as unknown as string[]})
    LIMIT 1`;
  return rows.length > 0;
}

/** 至少成功执行过一次非 Hub/Verify/Report 的普通角色 Job（TODO §4.2 空图护栏）。 */
export async function hasSucceededRoleWork(tx: Tx, canvasId: string): Promise<boolean> {
  const rows = await tx`
    SELECT 1 FROM jobs
    WHERE canvas_id = ${canvasId}
      AND type NOT IN ('hub_reason', 'verify_finding', 'report')
      AND status = 'succeeded'
    LIMIT 1`;
  return rows.length > 0;
}

/** 统一分析完成门：Finding/round 收敛 + 无活跃工作/Attempt/未结算效果 + 至少一次普通角色成功 Job。 */
export async function evaluateAnalysisCompleteGate(
  tx: Tx,
  canvasId: string,
  opts?: { excludeJobId?: string | null },
): Promise<{
  ok: boolean;
  blockers: string[];
  problems: FindingStatusProblem[];
  coverage_frontier?: {
    untested: number;
    in_progress: number;
    tested: number;
    blocked: number;
    ruled_out: number;
    total: number;
  };
}> {
  const conv = await canvasFindingsConverged(tx, canvasId);
  const blockers = [...conv.blockers, ...await planCompletionBlockers(tx as unknown as typeof sql,canvasId)];
  const problems = [...conv.problems];
  if (await hasActiveWorkJobs(tx, canvasId, opts?.excludeJobId)) {
    blockers.push("active_work");
    problems.push({ finding_id: "", title: "", severity: "", verify_status: "", issue: "仍有活跃工作 Job（角色/Hub/Verify）", in_care_scope: false });
  }
  const attemptEffects = await evaluateAttemptAndEffectCloseBlockers(tx as unknown as typeof sql, canvasId, opts?.excludeJobId);
  blockers.push(...attemptEffects.blockers);
  problems.push(...attemptEffects.problems);
  const coverage = await evaluateCoverageFrontierCloseBlockers(tx as unknown as typeof sql, canvasId);
  blockers.push(...coverage.blockers);
  problems.push(...coverage.problems);
  if (!(await hasSucceededRoleWork(tx, canvasId))) {
    blockers.push("no_role_work");
    problems.push({ finding_id: "", title: "", severity: "", verify_status: "", issue: "尚未执行任何普通角色 Job（空图不可 complete/Report）", in_care_scope: false });
  }
  return { ok: blockers.length === 0, blockers, problems, ...(coverage.coverage_frontier ? { coverage_frontier: coverage.coverage_frontier } : {}) };
}

// ---------- internals ----------

async function finishRound(
  tx: Tx,
  roundId: string,
  opts: {
    status: string;
    proposed: ProposedVerdict | null;
    final: RoundOutcome;
    evidence: EvidenceSnapshot;
    decisionMissing?: string[];
    escalation?: EscalationDecision | null;

    summary: string | null;
    error: string | null;
  },
) {
  const snapshot = opts.decisionMissing ? { ...opts.evidence, decision_missing: opts.decisionMissing } : opts.evidence; // #1133
  await tx`
    UPDATE finding_verification_rounds SET
      status = ${opts.status},
      proposed_verdict = ${opts.proposed},
      final_outcome = ${opts.final},
      requirements_json = requirements_json || ${tx.json(escalationFields(opts.escalation))},
      evidence_snapshot_json = ${tx.json(snapshot as never)},
      summary = ${opts.summary},
      error = ${opts.error},
      finished_at = now()
    WHERE id = ${roundId}`;
}

async function setFindingStatus(
  tx: Tx,
  findingId: string,
  verifyStatus: string,
  nodeId: string | null,
  nodeStatus?: string,
) {
  await tx`UPDATE findings SET verify_status = ${verifyStatus}, updated_at = now() WHERE id = ${findingId}`;
  if (nodeId) {
    await tx`
      UPDATE canvas_nodes SET status = ${nodeStatus ?? verifyStatus}, updated_at = now()
      WHERE id = ${nodeId}`;
  }
}

export async function settleFindingVerifyTerminal(
  tx: Tx,
  findingId: string,
  status: VerifySettleTerminal,
  reason: string,
  options: {
    requireWaitingHumanHub?: boolean;
    gateFingerprint?: string;
    evidenceGrowth?: boolean;
    skipRoundClose?: boolean;
    extraBody?: Record<string, unknown>;
  } = {},
): Promise<boolean> {
  const [origin] = await tx`
    SELECT f.id, f.project_id, f.node_id, f.verify_status,
           origin.project_id AS origin_project_id, origin.canvas_id AS origin_canvas_id
    FROM findings f
    JOIN jobs origin ON origin.id = f.job_id AND origin.project_id = f.project_id
    WHERE f.id = ${findingId}`;
  if (!origin || origin.verify_status === "confirmed") return false;
  const canvasId = (origin.origin_canvas_id as string | null) ?? null;
  const [finding] = await tx`
    SELECT f.id, f.node_id, f.verify_status, f.project_id,
           origin.project_id AS origin_project_id, origin.canvas_id AS origin_canvas_id
    FROM findings f
    JOIN jobs origin ON origin.id = f.job_id AND origin.project_id = f.project_id
    WHERE f.id = ${findingId}
    FOR UPDATE`;
  if (
    !finding ||
    finding.verify_status === "confirmed" ||
    finding.project_id !== finding.origin_project_id ||
    finding.origin_canvas_id !== canvasId
  ) return false;
  if (options.requireWaitingHumanHub) {
    const [waitingHub] = await tx`
      SELECT id
      FROM jobs
      WHERE canvas_id = ${canvasId as string}
        AND status = 'waiting_human'
        AND type = 'hub_reason'
      LIMIT 1`;
    if (!waitingHub) return false;
  }
  // A round with a Job already carries its decision in the terminal UPDATE.
  const decision = !options.skipRoundClose && !options.requireWaitingHumanHub && status !== "refuted"
    ? await assessEscalation(tx, { projectId: String(finding.project_id), findingId, reason, status }) : null;
  if (decision?.outcome === "policy_gap") {
    status = "inconclusive";
    reason = "policy_gap:" + decision.category;
  }
  // 等待证据的轮次没有可收口 Job；终态接管 Finding 时显式关闭它，
  // 避免收敛门继续被该轮次阻塞。
  if (!options.skipRoundClose) {
    await tx`
      UPDATE finding_verification_rounds SET
        status = ${status}, final_outcome = ${status},
        requirements_json = requirements_json || ${tx.json(escalationFields(decision))},
        error = ${reason}, finished_at = COALESCE(finished_at, now())
      WHERE finding_id = ${findingId} AND status IN ('pending','running')`;
  }
  await setFindingStatus(tx, findingId, status, finding.node_id as string | null);
  if (canvasId && shouldCreateHumanBlocker(status)) {
    await ensureHumanBlocker(tx, canvasId, findingId, finding.node_id as string | null, {
      reason,
      summary: reason,
      ...(options.gateFingerprint ? { gate_fingerprint: options.gateFingerprint } : {}),
      ...(options.evidenceGrowth !== undefined ? { evidence_growth: options.evidenceGrowth } : {}),
      ...(options.extraBody ?? {}),
    });
  }
  observeEscalation(decision);
  return true;
}

export async function settleFindingVerifyByReason(
  tx: Tx,
  findingId: string,
  reason: string,
  options: {
    requireWaitingHumanHub?: boolean; skipRoundClose?: boolean;
    gateFingerprint?: string;
    evidenceGrowth?: boolean;
    extraBody?: Record<string, unknown>;
  } = {},
): Promise<boolean> {
  return settleFindingVerifyTerminal(
    tx,
    findingId,
    classifyVerifyTerminalReason(reason),
    reason,
    options,
  );
}

export async function markFindingNeedsHuman(
  tx: Tx,
  findingId: string,
  reason: string,
  options: {
    requireWaitingHumanHub?: boolean;
    gateFingerprint?: string;
    evidenceGrowth?: boolean;
  } = {},
): Promise<boolean> {
  return settleFindingVerifyTerminal(tx, findingId, "needs_human", reason, options);
}

/**
 * 标记低于自动 Verify 阈值的 Finding。schema/shared-types 没有
 * skipped/ignored 状态，因此保留合法 pending；该策略标记供图和报告
 * 解释，收敛门按同一阈值跳过它。
 */
async function markFindingBelowMinVerifySeverity(
  tx: Tx,
  findingId: string,
  minVerifySeverity: string,
) {
  const [finding] = await tx`
    SELECT id, node_id, verify_status
    FROM findings
    WHERE id = ${findingId}
    FOR UPDATE`;
  if (!finding || isVerifyConvergedStatus(String(finding.verify_status ?? ""))) return;

  await tx`
    UPDATE finding_verification_rounds
    SET status = 'failed', final_outcome = NULL,
        error = 'below_min_verify_severity', finished_at = COALESCE(finished_at, now())
    WHERE finding_id = ${findingId} AND status IN ('pending', 'running')`;
  await tx`
    UPDATE findings SET
      verify_status = 'pending',
      raw_json = raw_json || ${tx.json({
        verification_state: {
          eligibility: "below_min_verify_severity",
          min_verify_severity: minVerifySeverity,
          updated_at: new Date().toISOString(),
        },
      } as never)},
      updated_at = now()
    WHERE id = ${findingId}`;
  if (finding.node_id) {
    await tx`
      UPDATE canvas_nodes SET status = 'open', updated_at = now()
      WHERE id = ${finding.node_id as string}`;
  }
}

async function clearAutoStopped(tx: Tx, canvasId: string) {
  await patchCanvasConvergence(tx as unknown as typeof sql, canvasId, {
    auto_stopped: false,
    paused_reason: undefined,
    paused_at: undefined,
  });
}

