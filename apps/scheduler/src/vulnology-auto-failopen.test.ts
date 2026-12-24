import assert from "node:assert/strict";
import test from "node:test";
import { VulnologyOverrideBody } from "@deepsonar/shared-types";
import { requiredScopeForRoute } from "./auth.js";
import { config } from "./config.js";
import { renderMetrics } from "./metrics.js";
import type { FactFirstGateResult, VerificationStrategyDecision } from "./verify-fact-gate.js";
import { projectVerifyEvidenceForPrompt } from "./verify-evidence-projection.js";
import { VulnologyServeClient } from "./vulnology-client.js";
import {
  applyPrecomputedVulnologyAuditToConfirm,
  applyVulnologyGateToConfirm,
  buildHostAutoVulnologyCandidate,
  preEvaluateVulnologyOutsideTx,
  resolveVulnologyEnforceMode,
  shouldVulnologyStatusBlock,
} from "./vulnology-gate.js";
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

test("#1809 human override, out-of-tx pre-evaluation, report/prompt projection, auth scope, and metrics", async () => {
  const findingId = "00000000-0000-4000-8000-000000001811";
  const sha = "c".repeat(64);

  assert.equal(requiredScopeForRoute("POST", "/findings/:id/vulnology/override"), "findings:write");
  assert.equal(VulnologyOverrideBody.safeParse({ reason: "   " }).success, false);
  assert.equal(VulnologyOverrideBody.safeParse({ reason: "经人工静态复核确认成立", subject_revision: "rev-1" }).success, true);

  const overrideRecord = {
    actor_id: "operator-alice",
    actor_type: "user",
    reason: "经人工复核确认真实可达，解除形式化硬门阻塞",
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

  // Matching override clears blocking while strictly keeping formal_verified=false and would_block=true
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
    assert.equal(audit.blocking, false);
    assert.deepEqual(audit.override, overrideRecord);
    assert.equal(strategy.ok, true);

    const reportSummary = extractVulnologyReportSummary({ vulnology: audit });
    assert.ok(reportSummary);
    assert.equal(reportSummary.would_block, true);
    assert.equal(reportSummary.override?.actor_id, "operator-alice");
    const lines = renderVulnologyReportLines(reportSummary);
    assert.ok(lines.some((line) => line.includes("Human override") && line.includes("formal_verified remains false")));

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
    assert.equal((pv.override as { actor_id?: string })?.actor_id, "operator-alice");
  }

  // Stale override with mismatched subject_revision MUST NOT bypass enforce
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
