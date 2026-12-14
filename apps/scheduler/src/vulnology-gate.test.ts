import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  ControlToolInputSchemasJson,
  EmitFactDirectPayload,
  EmitFactPayload,
  EmitFindingDirectPayload,
  EmitFindingPayload,
  EventEnvelope,
  FactPayload,
  FindingPayload,
} from "@deepsonar/shared-types";
import { config } from "./config.js";
import { findingProposalToArtifact, findingSourceDigest } from "./domains/artifacts/model.js";
import { controlSchemaRejection } from "./domains/platform-api/repair.js";
import { normalizeFindingProposal, resolveFindingProtocol } from "./finding-protocol.js";
import { renderMetrics } from "./metrics.js";
import { finalizeFindingReportMarkdown, type FindingReportInput } from "./report.js";
import { buildEvidenceSnapshot } from "./verify.js";
import { attachVerificationEvidence } from "./verify-attach-evidence.js";
import type { FactFirstGateResult, VerificationStrategyDecision } from "./verify-fact-gate.js";
import {
  attachVulnologyToFindingMarkdown,
  extractVulnologyReportSummary,
  renderVulnologyReportLines,
} from "./vulnology-report-projection.js";
import { projectVerifyEvidenceForPrompt } from "./verify-evidence-projection.js";
import { buildVerifyJobPrompt } from "./verify-prompt.js";
import { resolveVulnologyBinary, VulnologyServeClient } from "./vulnology-client.js";
import {
  applyVulnologyGateToConfirm,
  evaluateVulnologyGate,
  extractVulnologyRequest,
  formatVulnologyCorrectionHint,
  hubVulnologySummary,
  profileRequiresVulnology,
} from "./vulnology-gate.js";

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

test("vulnology gate: trial advisory mode enabled by default; explicit enabled=false bypasses", async () => {
  assert.equal(config.vulnology.enabled, true);
  assert.equal(config.vulnology.enforce, false);
  assert.equal(config.vulnology.requireRequest, false);

  const { gate, strategy } = makePassingGate();
  const evidence: {
    review: Array<Record<string, unknown>>;
    test: Array<Record<string, unknown>>;
    vulnology?: Record<string, unknown>;
  } = { review: [], test: [] };
  const audit = await applyVulnologyGateToConfirm(
    { id: "f-1" },
    evidence,
    gate,
    strategy,
    { enabled: false, enforce: true },
  );
  assert.equal(audit.status, "disabled");
  assert.equal(audit.formal_verified, false);
  assert.equal(audit.blocking, false);
  assert.equal(strategy.ok, true);
  assert.equal(evidence.vulnology, undefined);
});

test("vulnology gate: missing request records non-blocking status and hint by default; blocks when enforce+requireRequest", async () => {
  const defaultSkip = await evaluateVulnologyGate({ id: "f-1" }, []);
  assert.equal(defaultSkip.status, "skipped_no_request");
  assert.equal(defaultSkip.mode, "advisory");
  assert.equal(defaultSkip.formal_verified, false);
  assert.equal(defaultSkip.blocking, false);
  assert.ok(defaultSkip.correction_hint && defaultSkip.correction_hint.includes("body_json.vulnology"));

  const { gate, strategy } = makePassingGate();
  const evidence = { review: [], test: [] };
  const enforced = await applyVulnologyGateToConfirm(
    { id: "f-1" },
    evidence,
    gate,
    strategy,
    { enabled: true, enforce: true, requireRequest: true },
  );
  assert.equal(enforced.status, "skipped_no_request");
  assert.equal(enforced.blocking, true);
  assert.equal(strategy.ok, false);
  assert.equal(gate.ok, false);
  assert.ok(strategy.required_missing.includes("vulnology:Vulnology.request_missing"));
});

test("vulnology client: resolves explicit bin or auto-discovers fallback", () => {
  const explicit = resolveVulnologyBinary("/custom/bin/deepsonar-vulnology", "/custom/lib");
  assert.equal(explicit.bin, "/custom/bin/deepsonar-vulnology");
  assert.equal(explicit.oleanDir, "/custom/lib");
  const auto = resolveVulnologyBinary("", "");
  assert.ok(auto.bin.length > 0);
});

test("vulnology gate: rejected verdict propagates exact failed_gates when enforce=true", async () => {
  const { gate, strategy } = makePassingGate();
  const evidence = {
    review: [
      {
        node_id: "fact-1",
        body_json: {
          vulnology: {
            rule: "finding.gate",
            evidence: { dummy: true },
          },
        },
      },
    ],
    test: [],
  };
  const audit = await applyVulnologyGateToConfirm(
    { id: "f-2" },
    evidence,
    gate,
    strategy,
    {
      enabled: true,
      enforce: true,
      client: {
        async verify() {
          return {
            verdict: "rejected",
            rule: "finding.gate",
            reportable: false,
            claim_state: "insufficient_evidence",
            lifted_parents: [],
            failed_gates: ["Chrome.GateC.MiraclePtr_PROTECTED"],
            axioms: [],
            verified_sources: [],
            elapsed_ms: 1.2,
            error: "Lean 4 内核拒绝证明项",
          };
        },
      },
    },
  );
  assert.equal(audit.status, "rejected");
  assert.equal(audit.blocking, true);
  assert.equal(strategy.ok, false);
  assert.ok(strategy.required_missing.includes("vulnology:Chrome.GateC.MiraclePtr_PROTECTED"));
  assert.ok(audit.correction_hint && audit.correction_hint.includes("Chrome.GateC.MiraclePtr_PROTECTED"));
  assert.ok(strategy.reasons.some((r) => r.startsWith("vulnology_hint:")));
});

test("vulnology gate: profile governance requires request only for listed profiles", async () => {
  assert.equal(profileRequiresVulnology("security.vulnerability", false, ["security.vulnerability"]), true);
  assert.equal(profileRequiresVulnology("general", false, ["security.vulnerability"]), false);

  const sec = await evaluateVulnologyGate({ id: "f-sec", profile: "security.vulnerability" }, [], {
    enabled: true,
    enforce: true,
    requireRequest: false,
    requireForProfiles: ["security.vulnerability"],
  });
  assert.equal(sec.status, "skipped_no_request");
  assert.equal(sec.blocking, true);
  assert.ok(sec.correction_hint && sec.correction_hint.includes("body_json.vulnology"));

  const ctf = await evaluateVulnologyGate({ id: "f-ctf", profile: "general" }, [], {
    enabled: true,
    enforce: true,
    requireRequest: false,
    requireForProfiles: ["security.vulnerability"],
  });
  assert.equal(ctf.status, "skipped_no_request");
  assert.equal(ctf.blocking, false);
});

test("vulnology projection & prompt: surface kernel decision and correction_hint to Verify agent", () => {
  const hint = formatVulnologyCorrectionHint(
    "rejected",
    ["Witness.cannot_prove_safety_from_single_trace"],
    "CWE-362",
    "单条未触发轨迹不能证明安全",
  );
  assert.ok(hint && hint.includes('expect="safe"'));

  const projected = projectVerifyEvidenceForPrompt({
    review: [],
    test: [],
    facts: [],
    missing: [],
    conflicting_node_ids: [],
    qualified: false,
    vulnology: {
      status: "rejected",
      blocking: true,
      rule: "CWE-362",
      failed_gates: ["Witness.cannot_prove_safety_from_single_trace"],
      correction_hint: hint,
    },
  });
  assert.equal((projected.vulnology as { rule?: string })?.rule, "CWE-362");

  const prompt = buildVerifyJobPrompt({
    attempt: 1,
    subject: { id: "f-1" },
    evidenceJson: JSON.stringify(projected),
    taskGoal: "verify",
  });
  assert.ok(prompt.includes("vulnology"));
  assert.ok(prompt.includes("correction_hint"));
});

test("vulnology gate: advisory mode attaches audit without blocking rejected verdict", async () => {
  const { gate, strategy } = makePassingGate();
  const evidence: {
    review: Array<Record<string, unknown>>;
    test: Array<Record<string, unknown>>;
    vulnology?: Record<string, unknown>;
  } = {
    review: [],
    test: [],
  };
  const finding = {
    id: "f-3",
    raw_json: {
      vulnology: {
        cwe: "CWE-362",
        expect: "safe",
        evidence: { in_scope: true, shared_resource: true, requires_exclusive_window: true, events: [] },
      },
    },
  };
  assert.ok(extractVulnologyRequest(finding, []));
  const audit = await applyVulnologyGateToConfirm(finding, evidence, gate, strategy, {
    enabled: true,
    enforce: false,
    client: {
      async verify() {
        return {
          verdict: "rejected",
          rule: "CWE-362",
          reportable: false,
          lifted_parents: [],
          failed_gates: ["Witness.cannot_prove_safety_from_single_trace"],
          axioms: [],
          verified_sources: [],
          elapsed_ms: 0.1,
          error: "CWE-362 为执行轨迹见证模式：单条未触发轨迹不能证明安全",
        };
      },
    },
  });
  assert.equal(audit.status, "rejected");
  assert.equal(audit.mode, "advisory");
  assert.equal(audit.formal_verified, false);
  assert.equal(audit.blocking, false);
  assert.equal(strategy.ok, true);
  assert.ok(audit.reason && audit.reason.includes("CWE-362"));
  assert.ok(strategy.advisory_missing.includes("vulnology:Witness.cannot_prove_safety_from_single_trace"));
  assert.ok(strategy.reasons.some((r) => r.startsWith("vulnology_advisory:")));
  assert.ok(strategy.reasons.some((r) => r.startsWith("vulnology_hint:")));
  assert.equal((evidence.vulnology as { rule?: string })?.rule, "CWE-362");
  assert.equal((evidence.vulnology as { formal_verified?: boolean })?.formal_verified, false);
  const hubView = hubVulnologySummary(evidence.vulnology);
  assert.equal(hubView?.formal_verified, false);
  assert.ok(typeof hubView?.reason === "string" && hubView.reason.includes("CWE-362"));
  assert.ok(typeof hubView?.correction_hint === "string" && hubView.correction_hint.includes('expect="safe"'));
});

test("vulnology gate metrics: records advisory/enforce verification counts, latency histogram, and platform unavailable counter", async () => {
  await evaluateVulnologyGate({ id: "f-m1" }, [], { enabled: true, enforce: false });
  await evaluateVulnologyGate(
    {
      id: "f-m2",
      raw_json: { vulnology: { rule: "CWE-125", evidence: { in_scope: true } } },
    },
    [],
    {
      enabled: true,
      enforce: false,
      client: {
        async verify() {
          throw new Error("spawn ENOENT");
        },
      },
    },
  );
  await evaluateVulnologyGate(
    {
      id: "f-m3",
      raw_json: { vulnology: { rule: "CWE-125", evidence: { in_scope: true } } },
    },
    [],
    {
      enabled: true,
      enforce: false,
      client: {
        async verify() {
          return {
            verdict: "proved",
            rule: "CWE-125",
            reportable: true,
            lifted_parents: ["CWE-119"],
            failed_gates: [],
            axioms: ["propext"],
            verified_sources: [
              { path: "src/buf.c", sha256: "a".repeat(64), start_byte: 10, end_byte: 42, byte_count: 32 },
            ],
            elapsed_ms: 4.5,
          };
        },
      },
    },
  );
  const text = await renderMetrics();
  assert.match(text, /deepsonar_vulnology_verifications_total\{mode="advisory",status="skipped_no_request",blocking="false"\}/);
  assert.match(text, /deepsonar_vulnology_verifications_total\{mode="advisory",status="unavailable",blocking="false"\}/);
  assert.match(text, /deepsonar_vulnology_verifications_total\{mode="advisory",status="proved",blocking="false"\}/);
  assert.match(text, /deepsonar_vulnology_platform_unavailable_total [1-9]/);
  assert.match(text, /deepsonar_vulnology_duration_seconds_count\{status="proved"\}/);
});

test("vulnology report projection: extracts audit and attaches read-only section without mutating verify_status", () => {
  const summary = extractVulnologyReportSummary({
    vulnology: {
      status: "proved",
      mode: "advisory",
      formal_verified: true,
      blocking: false,
      rule: "CWE-125",
      verdict: "proved",
      lifted_parents: ["CWE-119"],
      failed_gates: [],
      axioms: ["propext"],
      verified_sources: [
        { path: "src/buf.c", sha256: "b".repeat(64), start_byte: 0, end_byte: 24, byte_count: 24 },
      ],
      elapsed_ms: 5.2,
      reason: null,
      correction_hint: null,
    },
  });
  assert.ok(summary);
  assert.equal(summary.status, "proved");
  assert.deepEqual(summary.lifted_parents, ["CWE-119"]);
  assert.equal(extractVulnologyReportSummary({ vulnology: { status: "disabled" } }), null);

  const lines = renderVulnologyReportLines(summary);
  assert.ok(lines.some((line) => line.includes("CWE-125")));
  assert.ok(lines.some((line) => line.includes("propext")));
  assert.ok(lines.some((line) => line.includes("条件可靠性")));

  const input: FindingReportInput = {
    scope: "finding",
    report_version: 1,
    frozen_at: "2026-12-13T00:00:00.000Z",
    input_budget_chars: 20_000,
    input_truncated: false,
    project: { id: "p-1", name: "demo" },
    task: { canvas_id: "c-1", title: "audit", effective_finding_protocol: null },
    finding: {
      id: "f-125",
      fingerprint: "fp-125",
      title: "Out-of-bounds read in parser",
      severity: "high",
      profile: "security.vulnerability",
      category: "memory",
      tags: [],
      evidence_refs: [],
      scoring: null,
      location: "src/buf.c:10",
      summary: "Confirmed OOB read.",
      verify_status: "confirmed",
      source_job_id: "j-1",
      details: {},
      formal_verification: summary,
    },
    verification_rounds: [{ attempt: 1, status: "succeeded", proposed_verdict: "confirmed", final_outcome: "confirmed", summary: "verified", error: null, created_at: "2026-12-13T00:00:00.000Z", finished_at: "2026-12-13T00:00:01.000Z" }],
    evidence: { review: [], test: [], missing: [], omitted: { review: 0, test: 0, rounds: 0 } },
    limitations: [],
  };
  const finalized = finalizeFindingReportMarkdown(input, "# Out-of-bounds read in parser\n\nFinding `f-125` confirmed.");
  assert.match(finalized.markdown, /## Formal verification \(DeepSonar-Vulnology \/ Lean 4\)/);
  assert.match(finalized.markdown, /src\/buf\.c/);
  assert.equal(attachVulnologyToFindingMarkdown(finalized.markdown, summary), finalized.markdown);
  assert.equal(input.finding.verify_status, "confirmed");
});

test("vulnology control API contract: reject -> RepairFeedback -> correct -> accept across emit_fact and emit_finding", () => {
  const findingId = "00000000-0000-4000-8000-000000000125";
  const eventId = "00000000-0000-4000-8000-000000000126";
  const sha = "a".repeat(64);
  const validVulnology = {
    cwe: "CWE-125",
    expect: "vulnerable" as const,
    sources: [{ path: "src/buf.c", sha256: sha, start_byte: 10, end_byte: 42 }],
    evidence: { in_scope: true, extent: 16, offset: 16, op: "read" },
  };

  // JSON Schema for agent discovery exposes vulnology on both emit_fact.verification and emit_finding
  const factProps = (ControlToolInputSchemasJson.emit_fact as { properties?: Record<string, any> }).properties;
  const findingProps = (ControlToolInputSchemasJson.emit_finding as { properties?: Record<string, any> }).properties;
  assert.ok(factProps?.verification?.properties?.vulnology);
  assert.ok(findingProps?.vulnology);

  // 1. Reject malformed vulnology inputs with model_correctable RepairFeedback
  const invalidFactCases: Array<{ name: string; vulnology: unknown; expectedPath: string }> = [
    { name: "missing rule and cwe", vulnology: { evidence: { in_scope: true } }, expectedPath: "verification.vulnology.rule" },
    { name: "empty evidence object", vulnology: { cwe: "CWE-125", evidence: {} }, expectedPath: "verification.vulnology.evidence" },
    { name: "unknown top-level key", vulnology: { ...validVulnology, forged: true }, expectedPath: "verification.vulnology" },
    { name: "path traversal source", vulnology: { ...validVulnology, sources: [{ path: "../etc/passwd", sha256: sha }] }, expectedPath: "verification.vulnology.sources.0.path" },
    { name: "bad sha256", vulnology: { ...validVulnology, sources: [{ path: "src/buf.c", sha256: "not-hex" }] }, expectedPath: "verification.vulnology.sources.0.sha256" },
    { name: "reversed byte range", vulnology: { ...validVulnology, sources: [{ path: "src/buf.c", sha256: sha, start_byte: 50, end_byte: 10 }] }, expectedPath: "verification.vulnology.sources.0.end_byte" },
  ];
  for (const tc of invalidFactCases) {
    const invalidFact = {
      title: "独立复核缓冲区越界读",
      description: "通过静态边界与运行时日志确认存在越界读取偏移 16。",
      verification: {
        finding_id: findingId,
        evidence_kind: "review",
        outcome: "supports",
        subject_revision: "app@deadbeef",
        vulnology: tc.vulnology,
      },
    };
    const parsed = EmitFactPayload.safeParse(invalidFact);
    assert.equal(parsed.success, false, `emit_fact must reject: ${tc.name}`);
    const rejection = controlSchemaRejection({
      operation: "emit_fact",
      code: "invalid_payload",
      issues: parsed.error.issues,
      rawInput: invalidFact,
      idempotencyKey: eventId,
    });
    assert.equal(rejection.accepted, false);
    assert.equal(rejection.repair.category, "model_correctable");
    assert.equal(rejection.repair.path, tc.expectedPath, `unexpected repair path for ${tc.name}`);
  }

  // 2. Corrected emit_fact passes all strict schemas and EventEnvelope
  const correctedFact = {
    title: "独立复核缓冲区越界读",
    description: "通过静态边界与运行时日志确认存在越界读取偏移 16。",
    verification: {
      finding_id: findingId,
      evidence_kind: "review" as const,
      outcome: "supports" as const,
      subject_revision: "app@deadbeef",
      vulnology: validVulnology,
    },
  };
  for (const schema of [EmitFactPayload, EmitFactDirectPayload, FactPayload]) {
    assert.equal(schema.safeParse(correctedFact).success, true);
  }
  assert.equal(EventEnvelope.safeParse({ v: 1, event_id: eventId, type: "fact", payload: correctedFact }).success, true);

  // 3. Reject malformed emit_finding.vulnology -> RepairFeedback -> correct -> accept
  const invalidFinding = {
    title: "解析器缓冲区越界读取漏洞",
    severity: "medium",
    location: "src/buf.c:10",
    summary: "在解析输入报文时未校验偏移量与缓冲区长度边界，导致越界读取相邻内存字节。",
    vulnology: { evidence: { in_scope: true } },
  };
  const parsedFinding = EmitFindingPayload.safeParse(invalidFinding);
  assert.equal(parsedFinding.success, false);
  const findingRejection = controlSchemaRejection({
    operation: "emit_finding",
    code: "invalid_payload",
    issues: parsedFinding.error.issues,
    rawInput: invalidFinding,
    idempotencyKey: eventId,
  });
  assert.equal(findingRejection.accepted, false);
  assert.equal(findingRejection.repair.category, "model_correctable");
  assert.equal(findingRejection.repair.path, "vulnology.rule");

  const correctedFinding = { ...invalidFinding, vulnology: validVulnology };
  for (const schema of [EmitFindingPayload, EmitFindingDirectPayload, FindingPayload]) {
    assert.equal(schema.safeParse(correctedFinding).success, true);
  }
  assert.equal(EventEnvelope.safeParse({ v: 1, event_id: eventId, type: "finding", payload: correctedFinding }).success, true);
});

test("vulnology persistence pipeline: attachVerificationEvidence and Finding artifact flow into extractVulnologyRequest and gate", async () => {
  const findingId = "00000000-0000-4000-8000-000000000225";
  const sha = "c".repeat(64);
  const vulnology = {
    cwe: "CWE-125",
    sources: [{ path: "src/buf.c", sha256: sha, start_byte: 10, end_byte: 42 }],
    evidence: { in_scope: true, extent: 16, offset: 16, op: "read" },
  };

  // A. Fact verification persistence -> buildEvidenceSnapshot -> projectVerifyEvidenceForPrompt -> applyVulnologyGateToConfirm
  const writes: Array<Record<string, unknown>> = [];
  const tx: any = (parts: any, ...values: any[]) => {
    if (!Array.isArray(parts)) return parts;
    const query = parts.join("?");
    if (query.includes("SELECT id, node_id, project_id")) {
      return Promise.resolve([{ id: findingId, node_id: "finding-node", project_id: "project", job_id: "origin", raw_json: {} }]);
    }
    if (query.includes("SELECT raw_json FROM findings")) {
      return Promise.resolve([{ raw_json: {} }]);
    }
    if (query.includes("FROM jobs")) return Promise.resolve([{ id: "origin", project_id: "project" }]);
    if (query.includes("SELECT canvas_id")) return Promise.resolve([{ canvas_id: "canvas" }]);
    if (query.includes("SELECT id, canvas_id, job_id")) return Promise.resolve([{ id: "fact-1", canvas_id: "canvas", job_id: "review-job" }]);
    if (query.includes("UPDATE canvas_nodes")) {
      writes.push(values[0] as Record<string, unknown>);
      return Promise.resolve([{ id: "fact-1" }]);
    }
    return Promise.resolve([]);
  };
  tx.json = (value: unknown) => value;

  await attachVerificationEvidence(tx, { id: "review-job", type: "review", project_id: "project" }, "fact-1", "canvas", {
    finding_id: findingId,
    evidence_kind: "review",
    outcome: "supports",
    subject_revision: "app@rev1",
    attempted_refutation: ["negative control"],
    vulnology,
  });
  assert.deepEqual((writes[0]?.verification as Record<string, unknown>)?.vulnology, vulnology);

  const snapshot = buildEvidenceSnapshot(
    [
      {
        id: "fact-1",
        job_id: "review-job",
        job_type: "review",
        job_status: "succeeded",
        title: "review fact",
        body_json: { description: "verified oob read", verification: writes[0]!.verification },
      },
    ],
    "origin",
  );
  assert.deepEqual(snapshot.review[0]?.vulnology, vulnology);
  const projected = projectVerifyEvidenceForPrompt(snapshot);
  assert.deepEqual((projected.review as Array<Record<string, unknown>>)[0]?.vulnology, vulnology);

  const { gate, strategy } = makePassingGate();
  let capturedReq: Record<string, unknown> | null = null;
  const audit = await applyVulnologyGateToConfirm({ id: findingId }, snapshot, gate, strategy, {
    enabled: true,
    enforce: true,
    client: {
      async verify(req) {
        capturedReq = req as unknown as Record<string, unknown>;
        return {
          verdict: "proved",
          rule: "CWE-125",
          reportable: true,
          lifted_parents: ["CWE-119"],
          failed_gates: [],
          axioms: ["propext"],
          verified_sources: [{ path: "src/buf.c", sha256: sha, start_byte: 10, end_byte: 42, byte_count: 32 }],
          elapsed_ms: 2.1,
        };
      },
    },
  });
  assert.deepEqual(capturedReq, vulnology);
  assert.equal(audit.status, "proved");
  assert.equal(audit.formal_verified, true);
  assert.equal(strategy.ok, true);

  // B. Finding normalization + artifact + sourceDigest + raw_json extraction
  const protocol = resolveFindingProtocol();
  const normalizedA = normalizeFindingProposal(
    {
      title: "解析器缓冲区越界读取漏洞",
      severity: "medium",
      location: "src/buf.c:10",
      summary: "在解析输入报文时未校验偏移量与缓冲区长度边界，导致越界读取相邻内存字节。",
      vulnology,
    },
    protocol,
  );
  const normalizedB = normalizeFindingProposal(
    {
      title: "解析器缓冲区越界读取漏洞",
      severity: "medium",
      location: "src/buf.c:10",
      summary: "在解析输入报文时未校验偏移量与缓冲区长度边界，导致越界读取相邻内存字节。",
      vulnology: { ...vulnology, evidence: { in_scope: true, extent: 32, offset: 32, op: "read" } },
    },
    protocol,
  );
  assert.notEqual(findingSourceDigest(normalizedA), findingSourceDigest(normalizedB));
  const artifact = findingProposalToArtifact(normalizedA);
  assert.deepEqual((artifact.extensions[normalizedA.profile] as Record<string, unknown>).vulnology, vulnology);
  assert.deepEqual(extractVulnologyRequest({ id: findingId, raw_json: { vulnology: normalizedA.vulnology } }, []), vulnology);
});

const ENV_BIN = (process.env.DEEPSONAR_VULNOLOGY_BIN ?? "").trim();
const SIBLING_VULNOLOGY_DIR = path.resolve(process.cwd(), "../../../DeepSonarVulnology");
const LIVE_BIN = ENV_BIN || path.join(SIBLING_VULNOLOGY_DIR, ".lake/build/bin/deepsonar-vulnology");
const LIVE_OLEAN =
  (process.env.DEEPSONAR_VULNOLOGY_OLEAN_DIR ?? "").trim() ||
  path.join(SIBLING_VULNOLOGY_DIR, ".lake/build/lib/lean");
const LIVE_BASE =
  (process.env.DEEPSONAR_VULNOLOGY_BASE_DIR ?? "").trim() ||
  (existsSync(SIBLING_VULNOLOGY_DIR) ? SIBLING_VULNOLOGY_DIR : process.cwd());

test(
  "vulnology live serve: real Lean 4 kernel verifies CWE-125, CWE-416 and rejects CWE-362 safe overclaim",
  { skip: !existsSync(LIVE_BIN) },
  async () => {
    const client = new VulnologyServeClient({
      bin: LIVE_BIN,
      oleanDir: LIVE_OLEAN,
      baseDir: LIVE_BASE,
      timeoutMs: 10_000,
    });
    try {
      const oob = await client.verify({
        cwe: "CWE-125",
        evidence: { in_scope: true, extent: 16, offset: 16, op: "read" },
      });
      assert.equal(oob.verdict, "proved");
      assert.deepEqual(oob.lifted_parents, ["CWE-119"]);
      assert.deepEqual(oob.axioms, ["propext"]);

      const uaf = await client.verify({
        cwe: "CWE-416",
        evidence: { in_scope: true, events: ["alloc", "free", "use"] },
      });
      assert.equal(uaf.verdict, "proved");
      assert.deepEqual(uaf.lifted_parents, ["CWE-404"]);

      const overclaim = await client.verify({
        cwe: "CWE-362",
        expect: "safe",
        evidence: { in_scope: true, shared_resource: true, requires_exclusive_window: true, events: [] },
      });
      assert.equal(overclaim.verdict, "rejected");
      assert.ok(overclaim.failed_gates.includes("Witness.cannot_prove_safety_from_single_trace"));

      // 通过 applyVulnologyGateToConfirm 端到端走通真实 Lean 4 内核
      const { gate, strategy } = makePassingGate();
      const evidence: {
        review: Array<Record<string, unknown>>;
        test: Array<Record<string, unknown>>;
        vulnology?: Record<string, unknown>;
      } = {
        review: [
          {
            node_id: "fact-1",
            body_json: {
              vulnology: {
                cwe: "CWE-78",
                evidence: {
                  in_scope: true,
                  attacker_controlled: true,
                  is_os_shell_command: true,
                  reaches_command_sink: true,
                  breaks_command_structure: true,
                  neutralization_missing_or_bypassed: true,
                },
              },
            },
          },
        ],
        test: [],
      };
      const liveAudit = await applyVulnologyGateToConfirm({ id: "f-live" }, evidence, gate, strategy, {
        enabled: true,
        enforce: true,
        client,
      });
      assert.equal(liveAudit.status, "proved");
      assert.equal(liveAudit.formal_verified, true);
      assert.equal(liveAudit.mode, "enforce");
      assert.equal(liveAudit.blocking, false);
      assert.deepEqual(liveAudit.lifted_parents, ["CWE-77", "CWE-74"]);
      assert.equal(strategy.ok, true);
    } finally {
      client.dispose();
    }
  },
);
