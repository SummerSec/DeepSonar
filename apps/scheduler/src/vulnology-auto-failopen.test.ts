import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  parseManagedCasBlobUri,
  VulnologyEvidenceRequest,
  VulnologyOverrideBody,
  VulnologySourceBinding,
} from "@deepsonar/shared-types";
import { requiredScopeForRoute } from "./auth.js";
import { config } from "./config.js";
import { overrideFindingVulnologyGate } from "./domains/finding-verification/operator-verification.js";
import { renderMetrics } from "./metrics.js";
import type { FactFirstGateResult, VerificationStrategyDecision } from "./verify-fact-gate.js";
import { projectVerifyEvidenceForPrompt } from "./verify-evidence-projection.js";
import { resolveVulnologyBinary, VulnologyServeClient } from "./vulnology-client.js";
import {
  applyPrecomputedVulnologyAuditToConfirm,
  applyVulnologyGateToConfirm,
  buildHostAutoVulnologyCandidate,
  disposeSharedVulnologyClient,
  evaluateVulnologyGate,
  preEvaluateVulnologyOutsideTx,
  resolveVulnologyEnforceMode,
  shouldVulnologyStatusBlock,
} from "./vulnology-gate.js";
import {
  enqueuePostCommitVulnologyObservation,
  mergeObservationOverrideForSameRevision,
  withPrecomputedVulnologyScope,
  type PendingObservationTarget,
} from "./verify-vulnology-orchestration.js";
import {
  extractVulnologyReportSummary,
  renderVulnologyReportLines,
} from "./vulnology-report-projection.js";

function makePassingGate(): {
  gate: FactFirstGateResult;
  strategy: VerificationStrategyDecision;
} {
  const gate: FactFirstGateResult = {
    ok: true,
    result: "passed",
    missing: [],
    reasons: [],
    used_fact_ids: ["fact-1"],
  };
  const strategy: VerificationStrategyDecision = {
    strategy_id: "fact_first",
    strategy_version: 1,
    ok: true,
    result: "passed",
    required_missing: [],
    advisory_missing: [],
    reasons: [],
    used_fact_ids: ["fact-1"],
    confirm_reason: "fact_first_v1_passed",
    require_evidence_pair: false,
    gate,
  };
  return { gate, strategy };
}

test("#1809 host auto-request: defaults on, assembles finding.gate or complete CWE mechanism from independent Fact, never promotes maker text", async () => {
  assert.equal(config.vulnology.autoRequest, true);
  assert.ok(config.vulnology.maxPending >= 1);

  const findingId = "00000000-0000-4000-8000-000000001809";
  const sha = "a".repeat(64);

  // 1. Independent qualified Fact with no explicit vulnology -> auto-assembles finding.gate (host_auto_policy)
  {
    let seenRule: string | undefined;
    const { gate, strategy } = makePassingGate();
    const audit = await applyVulnologyGateToConfirm(
      { id: findingId, job_id: "job-maker", profile: "security.vulnerability", severity: "high", summary: "Impact confirmed" },
      {
        review: [
          {
            node_id: "fact-1",
            finding_id: findingId,
            source_job_id: "job-review",
            job_type: "review",
            job_status: "succeeded",
            outcome: "supports",
            subject_revision: "rev-1",
          },
        ],
        test: [],
      },
      gate,
      strategy,
      {
        enabled: true,
        enforce: true,
        autoRequest: true,
        subjectRevision: "rev-1",
        originJobId: "job-maker",
        client: {
          async verify(req) {
            seenRule = req.rule;
            return {
              verdict: "proved",
              rule: "finding.gate",
              reportable: true,
              lifted_parents: [],
              failed_gates: [],
              axioms: ["propext"],
              verified_sources: [],
              elapsed_ms: 0.8,
            };
          },
        },
      },
    );
    assert.equal(seenRule, "finding.gate");
    assert.equal(audit.request_source, "host_auto_policy");
    assert.equal(audit.status, "deduction_only");
    assert.equal(audit.formal_verified, false);
    assert.equal(audit.blocking, false);
    assert.equal(strategy.ok, true);
  }

  // 2. Independent qualified Fact with complete CWE-125 mechanism_evidence + frozen source -> host_auto_mechanism -> proved
  {
    let seenCwe: string | undefined;
    const { gate, strategy } = makePassingGate();
    const audit = await applyVulnologyGateToConfirm(
      { id: findingId, job_id: "job-maker", title: "CWE-125 OOB read", profile: "security.vulnerability" },
      {
        review: [
          {
            node_id: "fact-1",
            finding_id: findingId,
            source_job_id: "job-review",
            job_type: "review",
            job_status: "succeeded",
            outcome: "supports",
            subject_revision: "rev-1",
            body_json: {
              verification: {
                sources: [{ path: "src/buf.c", sha256: sha, start_byte: 0, end_byte: 32 }],
                mechanism_evidence: { in_scope: true, extent: 16, offset: 16, op: "read" },
              },
            },
          },
        ],
        test: [],
      },
      gate,
      strategy,
      {
        enabled: true,
        enforce: true,
        autoRequest: true,
        subjectRevision: "rev-1",
        originJobId: "job-maker",
        authoritativeFrozenDigests: [sha],
        client: {
          async verify(req) {
            seenCwe = req.cwe;
            return {
              verdict: "proved",
              rule: "CWE-125",
              reportable: true,
              lifted_parents: ["CWE-119"],
              failed_gates: [],
              axioms: ["propext"],
              verified_sources: [{ path: "src/buf.c", sha256: sha, start_byte: 0, end_byte: 32, byte_count: 32 }],
              elapsed_ms: 1.1,
            };
          },
        },
      },
    );
    assert.equal(seenCwe, "CWE-125");
    assert.equal(audit.request_source, "host_auto_mechanism");
    assert.equal(audit.status, "proved");
    assert.equal(audit.formal_verified, true);
    assert.equal(audit.blocking, false);
    assert.equal(strategy.ok, true);
  }

  // 3. Unsupported CWE or incomplete mechanism_evidence -> not_applicable (non-blocking under enforce=true)
  {
    const { gate, strategy } = makePassingGate();
    const audit = await applyVulnologyGateToConfirm(
      { id: findingId, job_id: "job-maker", title: "CWE-999 custom weakness" },
      {
        review: [
          {
            node_id: "fact-1",
            finding_id: findingId,
            source_job_id: "job-review",
            job_status: "succeeded",
            outcome: "supports",
            subject_revision: "rev-1",
            body_json: { verification: { mechanism_evidence: { in_scope: true } } },
          },
        ],
        test: [],
      },
      gate,
      strategy,
      { enabled: true, enforce: true, autoRequest: true, subjectRevision: "rev-1", originJobId: "job-maker" },
    );
    assert.equal(audit.status, "not_applicable");
    assert.equal(audit.formal_verified, false);
    assert.equal(audit.would_block, false);
    assert.equal(audit.blocking, false);
    assert.equal(strategy.ok, true);
  }
  {
    const incomplete = buildHostAutoVulnologyCandidate(
      { id: findingId, job_id: "job-maker", title: "CWE-125 incomplete fields" },
      [
        {
          node_id: "fact-1",
          finding_id: findingId,
          source_job_id: "job-review",
          job_status: "succeeded",
          outcome: "supports",
          subject_revision: "rev-1",
          body_json: { verification: { mechanism_evidence: { in_scope: true, extent: 16 } } },
        },
      ],
      { subjectRevision: "rev-1", originJobId: "job-maker" },
    );
    assert.equal(incomplete.candidate, null);
    assert.ok(incomplete.notApplicableReason && incomplete.notApplicableReason.includes("CWE-125"));
  }

  // 4. Maker-only Fact MUST NOT be auto-assembled into host_auto_*
  {
    const makerOnly = buildHostAutoVulnologyCandidate(
      { id: findingId, job_id: "job-maker", title: "CWE-125 maker only" },
      [
        {
          node_id: "fact-maker",
          finding_id: findingId,
          source_job_id: "job-maker",
          job_status: "succeeded",
          outcome: "supports",
          subject_revision: "rev-1",
          body_json: { verification: { mechanism_evidence: { in_scope: true, extent: 16, offset: 16, op: "read" } } },
        },
      ],
      { subjectRevision: "rev-1", originJobId: "job-maker" },
    );
    assert.equal(makerOnly.candidate, null);
  }
});

test("#1809 graded fail-open, profile whitelist, unavailable/backpressure isolation, and reject->fix->accept loop", async () => {
  const findingId = "00000000-0000-4000-8000-000000001810";
  const sha = "b".repeat(64);

  // 1. Profile whitelist: listed profile enforces, unlisted profile stays advisory with would_block=true
  assert.equal(resolveVulnologyEnforceMode("security.vulnerability", false, ["security.vulnerability"]), true);
  assert.equal(resolveVulnologyEnforceMode("general", false, ["security.vulnerability"]), false);
  assert.equal(resolveVulnologyEnforceMode("general", true, ["security.vulnerability"]), false);

  const anchoredRow = {
    node_id: "fact-1",
    finding_id: findingId,
    source_job_id: "job-review",
    job_status: "succeeded",
    outcome: "supports",
    subject_revision: "rev-1",
    vulnology: {
      cwe: "CWE-125",
      sources: [{ path: "src/buf.c", sha256: sha, start_byte: 0, end_byte: 16 }],
      evidence: { in_scope: true, extent: 16, offset: 4, op: "read" },
    },
  };
  const safeClient = {
    async verify() {
      return {
        verdict: "safe" as const,
        rule: "CWE-125",
        reportable: false,
        lifted_parents: [],
        failed_gates: [],
        axioms: ["propext"],
        verified_sources: [{ path: "src/buf.c", sha256: sha, start_byte: 0, end_byte: 16, byte_count: 16 }],
        elapsed_ms: 1.0,
      };
    },
  };

  // Whitelisted profile blocks anchored safe refutation
  {
    const { gate, strategy } = makePassingGate();
    const audit = await applyVulnologyGateToConfirm(
      { id: findingId, job_id: "job-maker", profile: "security.vulnerability" },
      { review: [anchoredRow], test: [] },
      gate,
      strategy,
      {
        enabled: true,
        enforce: false,
        enforceProfiles: ["security.vulnerability"],
        subjectRevision: "rev-1",
        originJobId: "job-maker",
        authoritativeFrozenDigests: [sha],
        client: safeClient,
      },
    );
    assert.equal(audit.mode, "enforce");
    assert.equal(audit.status, "safe");
    assert.equal(audit.would_block, true);
    assert.equal(audit.blocking, true);
    assert.equal(strategy.ok, false);
  }

  // Unlisted profile stays shadow (advisory) with would_block=true, blocking=false
  {
    const { gate, strategy } = makePassingGate();
    const audit = await applyVulnologyGateToConfirm(
      { id: findingId, job_id: "job-maker", profile: "general" },
      { review: [anchoredRow], test: [] },
      gate,
      strategy,
      {
        enabled: true,
        enforce: false,
        enforceProfiles: ["security.vulnerability"],
        subjectRevision: "rev-1",
        originJobId: "job-maker",
        authoritativeFrozenDigests: [sha],
        client: safeClient,
      },
    );
    assert.equal(audit.mode, "advisory");
    assert.equal(audit.status, "safe");
    assert.equal(audit.would_block, true);
    assert.equal(audit.blocking, false);
    assert.equal(strategy.ok, true);
  }

  // 2. Verifier crash/timeout/backpressure degrades to unavailable and NEVER blocks under enforce=true
  {
    const { gate, strategy } = makePassingGate();
    const audit = await applyVulnologyGateToConfirm(
      { id: findingId, job_id: "job-maker", profile: "security.vulnerability" },
      { review: [anchoredRow], test: [] },
      gate,
      strategy,
      {
        enabled: true,
        enforce: true,
        subjectRevision: "rev-1",
        originJobId: "job-maker",
        authoritativeFrozenDigests: [sha],
        client: {
          async verify() {
            throw new Error("vulnology serve 排队上限已满（pending=1/1）");
          },
        },
      },
    );
    assert.equal(audit.status, "unavailable");
    assert.equal(audit.would_block, false);
    assert.equal(audit.blocking, false);
    assert.equal(audit.formal_verified, false);
    assert.equal(strategy.ok, true);
  }

  // Direct VulnologyServeClient queue backpressure option sanity
  {
    const bpClient = new VulnologyServeClient({
      bin: process.execPath,
      timeoutMs: 250,
      maxPending: 1,
    });
    assert.equal(bpClient.pending, 0);
    bpClient.dispose();
  }

  // 3. Reject -> actionable correction_hint (with copyable JSON) -> corrected resubmission -> accepted proved
  {
    const first = makePassingGate();
    const rejAudit = await applyVulnologyGateToConfirm(
      { id: findingId, job_id: "job-maker", profile: "security.vulnerability" },
      { review: [anchoredRow], test: [] },
      first.gate,
      first.strategy,
      {
        enabled: true,
        enforce: true,
        subjectRevision: "rev-1",
        originJobId: "job-maker",
        authoritativeFrozenDigests: [sha],
        client: {
          async verify() {
            return {
              verdict: "rejected",
              rule: "CWE-125",
              reportable: false,
              lifted_parents: [],
              failed_gates: ["CWE-125.offset_lt_extent"],
              axioms: [],
              verified_sources: [{ path: "src/buf.c", sha256: sha, start_byte: 0, end_byte: 16, byte_count: 16 }],
              elapsed_ms: 1.0,
              error: "offset < extent",
            };
          },
        },
      },
    );
    assert.equal(rejAudit.status, "rejected");
    assert.equal(rejAudit.blocking, true);
    assert.equal(first.strategy.ok, false);
    assert.ok(rejAudit.correction_hint && rejAudit.correction_hint.includes("CWE-125.offset_lt_extent"));
    assert.ok(rejAudit.correction_hint && rejAudit.correction_hint.includes('"rule":"CWE-125"'));

    const fixedRow = {
      ...anchoredRow,
      vulnology: {
        ...anchoredRow.vulnology,
        evidence: { in_scope: true, extent: 16, offset: 20, op: "read" },
      },
    };
    const second = makePassingGate();
    const provedAudit = await applyVulnologyGateToConfirm(
      { id: findingId, job_id: "job-maker", profile: "security.vulnerability" },
      { review: [fixedRow], test: [] },
      second.gate,
      second.strategy,
      {
        enabled: true,
        enforce: true,
        subjectRevision: "rev-1",
        originJobId: "job-maker",
        authoritativeFrozenDigests: [sha],
        client: {
          async verify() {
            return {
              verdict: "proved",
              rule: "CWE-125",
              reportable: true,
              lifted_parents: ["CWE-119"],
              failed_gates: [],
              axioms: ["propext"],
              verified_sources: [{ path: "src/buf.c", sha256: sha, start_byte: 0, end_byte: 16, byte_count: 16 }],
              elapsed_ms: 0.9,
            };
          },
        },
      },
    );
    assert.equal(provedAudit.status, "proved");
    assert.equal(provedAudit.formal_verified, true);
    assert.equal(provedAudit.blocking, false);
    assert.equal(second.strategy.ok, true);
  }

  assert.equal(
    shouldVulnologyStatusBlock({
      status: "unavailable",
      failedGates: [],
      independentEvidenceBound: true,
      sourcesAnchored: true,
      artifactAnchored: true,
      mustHaveRequest: true,
    }),
    false,
  );
  assert.equal(
    shouldVulnologyStatusBlock({
      status: "not_applicable",
      failedGates: ["Vulnology.not_applicable"],
      independentEvidenceBound: true,
      sourcesAnchored: false,
      artifactAnchored: false,
      mustHaveRequest: true,
    }),
    false,
  );
});

test("#1809 audited admin review note (non-bypassing), report/prompt privacy, out-of-tx pre-evaluation, auth scope, and metrics", async () => {
  const findingId = "00000000-0000-4000-8000-000000001811";
  const sha = "c".repeat(64);

  assert.equal(requiredScopeForRoute("POST", "/findings/:id/vulnology/override"), "admin");
  assert.equal(VulnologyOverrideBody.safeParse({ reason: "   ", subject_revision: "rev-1" }).success, false);
  assert.equal(VulnologyOverrideBody.safeParse({ reason: "缺少修订版应拒绝" }).success, false);
  assert.equal(VulnologyOverrideBody.safeParse({ reason: "经人工静态复核确认成立", subject_revision: "rev-1" }).success, true);

  // Synthetic non-admin actor holding only ordinary findings:write MUST be rejected with 403
  const denied = await overrideFindingVulnologyGate(
    {
      actor: {
        type: "api_token",
        id: "synthetic-operator-token",
        name: "synthetic-operator",
        projectId: null,
        scopes: ["findings:read", "findings:write"],
      },
    } as never,
    findingId,
    { reason: "普通写权限不得写入复核备注或绕过门禁", subject_revision: "rev-1" },
  );
  assert.equal(denied.status, 403);
  assert.equal((denied.body as { error_code?: string }).error_code, "FORBIDDEN");

  const overrideRecord = {
    actor_id: "operator-alice",
    actor_type: "user",
    reason: "内部敏感备注：经管理员复核记录，但不解除自动形式化门禁",
    overridden_at: "2026-12-24T12:00:00.000Z",
    subject_revision: "rev-1",
    prior_status: "rejected",
  };
  const anchoredRow = {
    node_id: "fact-1",
    finding_id: findingId,
    source_job_id: "job-review",
    job_status: "succeeded",
    outcome: "supports",
    subject_revision: "rev-1",
    vulnology: {
      cwe: "CWE-125",
      sources: [{ path: "src/buf.c", sha256: sha, start_byte: 0, end_byte: 16 }],
      evidence: { in_scope: true, extent: 16, offset: 4, op: "read" },
    },
  };

  // Matching admin review note stays strictly auditable and NEVER bypasses enforce blocking or formal_verified
  {
    const { gate, strategy } = makePassingGate();
    const audit = await applyVulnologyGateToConfirm(
      {
        id: findingId,
        job_id: "job-maker",
        profile: "security.vulnerability",
        raw_json: { verification_state: { vulnology_override: overrideRecord } },
      },
      { review: [anchoredRow], test: [] },
      gate,
      strategy,
      {
        enabled: true,
        enforce: true,
        subjectRevision: "rev-1",
        originJobId: "job-maker",
        authoritativeFrozenDigests: [sha],
        client: {
          async verify() {
            return {
              verdict: "rejected",
              rule: "CWE-125",
              reportable: false,
              lifted_parents: [],
              failed_gates: ["CWE-125.offset_lt_extent"],
              axioms: [],
              verified_sources: [{ path: "src/buf.c", sha256: sha, start_byte: 0, end_byte: 16, byte_count: 16 }],
              elapsed_ms: 1.0,
            };
          },
        },
      },
    );
    assert.equal(audit.status, "rejected");
    assert.equal(audit.formal_verified, false);
    assert.equal(audit.would_block, true);
    assert.equal(audit.blocking, true);
    assert.deepEqual(audit.override, overrideRecord);
    assert.equal(strategy.ok, false);

    // Exported report projection MUST NOT disclose internal actor_id or free-text reason
    const reportSummary = extractVulnologyReportSummary({ vulnology: audit });
    assert.ok(reportSummary);
    assert.equal(reportSummary.would_block, true);
    assert.equal(reportSummary.blocking, true);
    assert.deepEqual(reportSummary.override, {
      recorded: true,
      overridden_at: overrideRecord.overridden_at,
      subject_revision: "rev-1",
      prior_status: "rejected",
    });
    assert.equal(JSON.stringify(reportSummary).includes("operator-alice"), false);
    assert.equal(JSON.stringify(reportSummary).includes("内部敏感备注"), false);
    const lines = renderVulnologyReportLines(reportSummary);
    const joinedLines = lines.join("\n");
    assert.ok(joinedLines.includes("Human review note: recorded"));
    assert.ok(joinedLines.includes("formal_verified remains false"));
    assert.ok(joinedLines.includes("does not bypass formal/integrity gates"));
    assert.equal(joinedLines.includes("operator-alice"), false);
    assert.equal(joinedLines.includes("内部敏感备注"), false);

    // Verify prompt projection also omits internal actor_id and free-text reason
    const promptProj = projectVerifyEvidenceForPrompt({
      review: [],
      test: [],
      facts: [],
      missing: [],
      conflicting_node_ids: [],
      qualified: true,
      vulnology: audit as unknown as Record<string, unknown>,
    });
    const pv = promptProj.vulnology as Record<string, unknown>;
    assert.equal(pv.would_block, true);
    assert.equal(pv.blocking, true);
    assert.deepEqual(pv.override, {
      recorded: true,
      overridden_at: overrideRecord.overridden_at,
      subject_revision: "rev-1",
      prior_status: "rejected",
    });
    assert.equal(JSON.stringify(promptProj).includes("operator-alice"), false);
    assert.equal(JSON.stringify(promptProj).includes("内部敏感备注"), false);
  }

  // Stale review note with mismatched or missing subject_revision MUST NOT attach
  {
    const { gate, strategy } = makePassingGate();
    const audit = await applyVulnologyGateToConfirm(
      {
        id: findingId,
        job_id: "job-maker",
        profile: "security.vulnerability",
        raw_json: { verification_state: { vulnology_override: { ...overrideRecord, subject_revision: "rev-old" } } },
      },
      { review: [anchoredRow], test: [] },
      gate,
      strategy,
      {
        enabled: true,
        enforce: true,
        subjectRevision: "rev-1",
        originJobId: "job-maker",
        authoritativeFrozenDigests: [sha],
        client: {
          async verify() {
            return {
              verdict: "rejected",
              rule: "CWE-125",
              reportable: false,
              lifted_parents: [],
              failed_gates: ["CWE-125.offset_lt_extent"],
              axioms: [],
              verified_sources: [{ path: "src/buf.c", sha256: sha, start_byte: 0, end_byte: 16, byte_count: 16 }],
              elapsed_ms: 1.0,
            };
          },
        },
      },
    );
    assert.equal(audit.override, null);
    assert.equal(audit.blocking, true);
    assert.equal(strategy.ok, false);
  }

  // Review note missing subject_revision MUST NOT match when expectedRevision is present
  {
    const { gate, strategy } = makePassingGate();
    const audit = await applyVulnologyGateToConfirm(
      {
        id: findingId,
        job_id: "job-maker",
        profile: "security.vulnerability",
        raw_json: {
          verification_state: {
            vulnology_override: { ...overrideRecord, subject_revision: null },
          },
        },
      },
      { review: [anchoredRow], test: [] },
      gate,
      strategy,
      {
        enabled: true,
        enforce: true,
        subjectRevision: "rev-1",
        originJobId: "job-maker",
        authoritativeFrozenDigests: [sha],
        client: {
          async verify() {
            return {
              verdict: "rejected",
              rule: "CWE-125",
              reportable: false,
              lifted_parents: [],
              failed_gates: ["CWE-125.offset_lt_extent"],
              axioms: [],
              verified_sources: [{ path: "src/buf.c", sha256: sha, start_byte: 0, end_byte: 16, byte_count: 16 }],
              elapsed_ms: 1.0,
            };
          },
        },
      },
    );
    assert.equal(audit.override, null);
    assert.equal(audit.blocking, true);
    assert.equal(strategy.ok, false);
  }

  // Post-commit observation scope: rollback NEVER flushes deferred targets; commit flushes once
  {
    const flushed: PendingObservationTarget[] = [];
    await assert.rejects(
      withPrecomputedVulnologyScope(
        null,
        async () => {
          assert.equal(
            enqueuePostCommitVulnologyObservation({
              findingId,
              evidenceSignature: "sig-1",
              subjectRevision: "rev-1",
            }),
            true,
          );
          throw new Error("simulated_tx_rollback");
        },
        (target) => flushed.push(target),
      ),
      /simulated_tx_rollback/,
    );
    assert.equal(flushed.length, 0);

    await withPrecomputedVulnologyScope(
      null,
      async () => {
        enqueuePostCommitVulnologyObservation({
          findingId,
          evidenceSignature: "sig-2",
          subjectRevision: "rev-2",
        });
        return "committed";
      },
      (target) => flushed.push(target),
    );
    assert.deepEqual(flushed, [
      { findingId, evidenceSignature: "sig-2", subjectRevision: "rev-2" },
    ]);
  }

  // Async writeback override merge: only same non-null revision attaches, and blocking is NEVER cleared
  {
    const baseAudit = {
      status: "rejected" as const,
      mode: "enforce" as const,
      deduction_proved: false,
      independent_evidence_bound: true,
      sources_anchored: true,
      artifact_anchored: true,
      formal_verified: false,
      enforced: true,
      would_block: true,
      blocking: true,
      override: null,
      request_source: "independent_fact" as const,
      source_fact_id: "fact-1",
      subject_revision: "rev-2",
      rule: "CWE-125",
      verdict: "rejected",
      reportable: false,
      claim_state: null,
      lifted_parents: [],
      failed_gates: ["CWE-125.offset_lt_extent"],
      axioms: [],
      verified_sources: [],
      elapsed_ms: 1,
      error: null,
      reason: null,
      correction_hint: null,
    };
    const crossRev = mergeObservationOverrideForSameRevision(baseAudit, overrideRecord, "rev-2");
    assert.equal(crossRev.override, null);
    assert.equal(crossRev.blocking, true);

    const sameRev = mergeObservationOverrideForSameRevision(
      { ...baseAudit, subject_revision: "rev-1" },
      overrideRecord,
      "rev-1",
    );
    assert.equal(sameRev.override?.actor_id, "operator-alice");
    assert.equal(sameRev.blocking, true);
  }

  // Out-of-tx pre-evaluation applies cleanly with zero IPC inside tx
  {
    let ipcCalls = 0;
    const mockDb = async () => [{ content_sha256: sha }];
    const preAudit = await preEvaluateVulnologyOutsideTx(mockDb, {
      projectId: "00000000-0000-4000-8000-000000000001",
      finding: { id: findingId, job_id: "00000000-0000-4000-8000-000000000002" },
      rows: [
        {
          ...anchoredRow,
          node_id: "00000000-0000-4000-8000-000000000003",
          source_job_id: "00000000-0000-4000-8000-000000000004",
        },
      ],
      subjectRevision: "rev-1",
      originJobId: "00000000-0000-4000-8000-000000000002",
      opts: {
        enabled: true,
        enforce: true,
        client: {
          async verify() {
            ipcCalls += 1;
            return {
              verdict: "proved",
              rule: "CWE-125",
              reportable: true,
              lifted_parents: ["CWE-119"],
              failed_gates: [],
              axioms: ["propext"],
              verified_sources: [{ path: "src/buf.c", sha256: sha, start_byte: 0, end_byte: 16, byte_count: 16 }],
              elapsed_ms: 1.0,
            };
          },
        },
      },
    });
    assert.equal(ipcCalls, 1);
    const { gate, strategy } = makePassingGate();
    const evidence: { vulnology?: Record<string, unknown> } = {};
    applyPrecomputedVulnologyAuditToConfirm(preAudit, evidence, gate, strategy);
    assert.equal(ipcCalls, 1);
    assert.equal(strategy.ok, true);
    assert.equal((evidence.vulnology as { status?: string })?.status, "proved");
  }

  const metricsText = await renderMetrics();
  assert.match(metricsText, /deepsonar_vulnology_would_block_total\{/);
  assert.match(metricsText, /deepsonar_vulnology_auto_request_total\{/);
});

test("vulnology cas_blob schema & config.vulnology.blobDir fallback", () => {
  const sha = "a".repeat(64);
  const shard = sha.slice(0, 2);
  const uuid1 = "aaaaaaaa-1111-4111-8111-111111111111";
  const uuid2 = "22222222-2222-4222-8222-222222222222";
  const sliceSha = "b".repeat(64);

  const validUris = [
    `shared-assets/sha256/${shard}/${sha}`,
    `workspace-snapshots/sha256/${shard}/${sha}`,
    `traffic-evidence/${uuid1}/${uuid2}/${shard}/${sha}`,
  ];
  for (const uri of validUris) {
    assert.equal(parseManagedCasBlobUri(uri), sha, `expected valid managed URI: ${uri}`);
    assert.equal(
      VulnologySourceBinding.safeParse({ kind: "cas_blob", blob_uri: uri, sha256: sha }).success,
      true,
    );
  }
  assert.equal(
    VulnologySourceBinding.safeParse({
      kind: "cas_blob",
      blob_uri: validUris[0],
      sha256: sha,
      start_byte: 0,
      end_byte: 10,
      slice_sha256: sliceSha,
    }).success,
    true,
  );
  // Existing workspace path and cas://sha256/<hex> remain accepted
  assert.equal(
    VulnologySourceBinding.safeParse({ path: "src/target.c", sha256: sha }).success,
    true,
  );
  assert.equal(
    VulnologySourceBinding.safeParse({ kind: "workspace", path: `cas://sha256/${sha}`, sha256: sha }).success,
    true,
  );

  // Invalid cas_blob URIs & combinations
  const badUris = [
    `shared-assets/sha256/bb/${sha}`,
    `shared-assets/sha256/${shard}/${sha}.${uuid1}`,
    `shared-assets/sha256/${shard}/${"A".repeat(64)}`,
    `../shared-assets/sha256/${shard}/${sha}`,
    `/shared-assets/sha256/${shard}/${sha}`,
    `shared-assets\\sha256\\${shard}\\${sha}`,
    `traffic-evidence/${uuid1.toUpperCase()}/${uuid2}/${shard}/${sha}`,
    `unknown-prefix/sha256/${shard}/${sha}`,
  ];
  for (const uri of badUris) {
    assert.equal(parseManagedCasBlobUri(uri), null, `expected rejected URI: ${uri}`);
    assert.equal(
      VulnologySourceBinding.safeParse({ kind: "cas_blob", blob_uri: uri, sha256: sha }).success,
      false,
    );
  }
  // Mismatched sha256 vs embedded digest
  assert.equal(
    VulnologySourceBinding.safeParse({
      kind: "cas_blob",
      blob_uri: validUris[0],
      sha256: sliceSha,
    }).success,
    false,
  );
  // Slice requires slice_sha256
  assert.equal(
    VulnologySourceBinding.safeParse({
      kind: "cas_blob",
      blob_uri: validUris[0],
      sha256: sha,
      start_byte: 0,
      end_byte: 4,
    }).success,
    false,
  );
  // Mixing path into cas_blob rejected by strict()
  assert.equal(
    VulnologyEvidenceRequest.safeParse({
      rule: "platform.oracle",
      sources: [{ kind: "cas_blob", blob_uri: validUris[0], path: "src/a.c", sha256: sha }],
      evidence: { authorization_verified: true },
    }).success,
    false,
  );

  if (!process.env.DEEPSONAR_VULNOLOGY_BLOB_DIR) {
    assert.equal(config.vulnology.blobDir, config.storage.blobDir);
  }
});

const RESOLVED_LIVE_VULNOLOGY = resolveVulnologyBinary(
  process.env.DEEPSONAR_VULNOLOGY_BIN ?? "",
  process.env.DEEPSONAR_VULNOLOGY_OLEAN_DIR ?? "",
);
const LIVE_VULNOLOGY_CANDIDATE = existsSync(RESOLVED_LIVE_VULNOLOGY.bin)
  ? RESOLVED_LIVE_VULNOLOGY
  : null;

test(
  "vulnology live serve --blob-dir: verifies platform.oracle + cas_blob, spoofed field, symlink and finding.gate",
  { skip: !LIVE_VULNOLOGY_CANDIDATE },
  async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "vulnology-cas-live-"));
    const blobDir = path.join(tmpRoot, "blobs");
    const outsideDir = path.join(tmpRoot, "outside");
    mkdirSync(outsideDir, { recursive: true });
    try {
      const attackBytes = Buffer.from('{"cmd":"poc-attack"}', "utf8");
      const controlBytes = Buffer.from('{"cmd":"poc-control"}', "utf8");
      const symBytes = Buffer.from('{"cmd":"sym-target"}', "utf8");
      const attackSha = createHash("sha256").update(attackBytes).digest("hex");
      const controlSha = createHash("sha256").update(controlBytes).digest("hex");
      const symSha = createHash("sha256").update(symBytes).digest("hex");

      const attackUri = `shared-assets/sha256/${attackSha.slice(0, 2)}/${attackSha}`;
      const controlUri = `shared-assets/sha256/${controlSha.slice(0, 2)}/${controlSha}`;
      const symUri = `shared-assets/sha256/${symSha.slice(0, 2)}/${symSha}`;

      for (const uri of [attackUri, controlUri, symUri]) {
        mkdirSync(path.dirname(path.join(blobDir, uri)), { recursive: true });
      }
      writeFileSync(path.join(blobDir, attackUri), attackBytes);
      writeFileSync(path.join(blobDir, controlUri), controlBytes);
      const outsideFile = path.join(outsideDir, "sym.json");
      writeFileSync(outsideFile, symBytes);
      symlinkSync(outsideFile, path.join(blobDir, symUri));

      const casSources = [
        { kind: "cas_blob" as const, blob_uri: attackUri, sha256: attackSha },
        { kind: "cas_blob" as const, blob_uri: controlUri, sha256: controlSha },
      ];
      const oracleEvidence = {
        authorization_verified: true,
        replay_policy_allowed: true,
        control_baseline_present: true,
        control_command_distinct: true,
        attack_sha256: attackSha,
        control_sha256: controlSha,
        oracle: {
          kind: "differential_response",
          expected_attack_status: 200,
          expected_control_status: 403,
          attack_status: 200,
          control_status: 403,
          marker_non_tautological: true,
          attack_contains_marker: true,
          control_contains_marker: false,
          require_distinct_digest: true,
        },
      };
      const baseOpts = {
        enabled: true,
        enforce: true,
        bin: LIVE_VULNOLOGY_CANDIDATE!.bin,
        oleanDir: LIVE_VULNOLOGY_CANDIDATE!.oleanDir,
        baseDir: process.cwd(),
        blobDir,
        subjectRevision: "rev-cas-1",
        originJobId: "job-maker-cas",
        timeoutMs: 15_000,
      };
      const makeFact = (id: string, request: Record<string, unknown>) => ({
        node_id: id,
        finding_id: "f-cas-oracle",
        source_job_id: `job-review-${id}`,
        job_status: "succeeded",
        outcome: "supports",
        subject_revision: "rev-cas-1",
        vulnology: request,
      });

      const proved = await evaluateVulnologyGate(
        { id: "f-cas-oracle", job_id: "job-maker-cas" },
        [makeFact("fact-ok", { rule: "platform.oracle", sources: casSources, evidence: oracleEvidence })],
        { ...baseOpts, qualifiedFactIds: ["fact-ok"], authoritativeFrozenDigests: [attackSha, controlSha] },
      );
      assert.equal(proved.status, "proved");
      assert.equal(proved.formal_verified, true);
      assert.equal(proved.verified_sources.length, 2);
      assert.ok(proved.verified_sources.every((s) => s.kind === "cas_blob"));

      const spoofed = await evaluateVulnologyGate(
        { id: "f-cas-oracle", job_id: "job-maker-cas" },
        [
          makeFact("fact-spoof", {
            rule: "platform.oracle",
            sources: casSources,
            evidence: { ...oracleEvidence, attack_artifact_anchored: true },
          }),
        ],
        { ...baseOpts, qualifiedFactIds: ["fact-spoof"], authoritativeFrozenDigests: [attackSha, controlSha] },
      );
      assert.equal(spoofed.status, "rejected");
      assert.equal(spoofed.formal_verified, false);

      const symRejected = await evaluateVulnologyGate(
        { id: "f-cas-oracle", job_id: "job-maker-cas" },
        [
          makeFact("fact-sym", {
            rule: "platform.oracle",
            sources: [
              { kind: "cas_blob", blob_uri: symUri, sha256: symSha },
              { kind: "cas_blob", blob_uri: controlUri, sha256: controlSha },
            ],
            evidence: { ...oracleEvidence, attack_sha256: symSha },
          }),
        ],
        { ...baseOpts, qualifiedFactIds: ["fact-sym"], authoritativeFrozenDigests: [symSha, controlSha] },
      );
      assert.equal(symRejected.status, "rejected");
      assert.ok(symRejected.failed_gates.includes("SourceBinding.verification_failed"));

      const combined = await evaluateVulnologyGate(
        { id: "f-cas-oracle", job_id: "job-maker-cas" },
        [
          makeFact("fact-combined", {
            rule: "finding.gate",
            sources: casSources,
            evidence: {
              claim: {
                g1: {
                  attacker_in_threat_model: true,
                  no_extra_high_privilege: true,
                  no_non_default_switch: true,
                  no_unproven_second_bug: true,
                  present_in_shipping_channel: true,
                },
                g2: { attacker_controlled_input: true, every_hop_reachable: true },
                g3: {
                  callee_check_ruled_out: true,
                  platform_mechanism_ruled_out: true,
                  caller_whitelist_ruled_out: true,
                  victim_secondary_check_ruled_out: true,
                  upstream_fix_ruled_out: true,
                },
                g4: {
                  concrete_victim: true,
                  default_config_hit: true,
                  real_observed_outcome: true,
                  weak_signal_only: false,
                  self_harm_only: false,
                },
                g5: {
                  revision_pinned: true,
                  source_binding_verified: true,
                  target_branch_verified: true,
                },
              },
              domain: "web",
              domain_gate: {
                valid_threat_role: true,
                impact_exceeds_existing_capability: true,
                not_self_harm: true,
                not_third_party_owned: true,
                scope: "in_scope",
                unlisted_justified: false,
                environment: "prod",
                has_observable_security_impact: true,
                not_excluded_category: true,
              },
              severity: "high",
              confidence: "high",
              report_policy: "ch_only",
              platform_oracle: oracleEvidence,
            },
          }),
        ],
        { ...baseOpts, qualifiedFactIds: ["fact-combined"], authoritativeFrozenDigests: [attackSha, controlSha] },
      );
      assert.equal(combined.status, "proved");
      assert.equal(combined.formal_verified, true);
    } finally {
      disposeSharedVulnologyClient();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  },
);
