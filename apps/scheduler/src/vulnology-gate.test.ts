import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { config } from "./config.js";
import type { FactFirstGateResult, VerificationStrategyDecision } from "./verify-fact-gate.js";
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
