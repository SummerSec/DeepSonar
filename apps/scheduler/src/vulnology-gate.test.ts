import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { FactFirstGateResult, VerificationStrategyDecision } from "./verify-fact-gate.js";
import { VulnologyServeClient } from "./vulnology-client.js";
import {
  applyVulnologyGateToConfirm,
  evaluateVulnologyGate,
  extractVulnologyRequest,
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

test("vulnology gate: disabled by default and never touches strategy", async () => {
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
  assert.equal(audit.blocking, false);
  assert.equal(strategy.ok, true);
  assert.equal(evidence.vulnology, undefined);
});

test("vulnology gate: missing request blocks when enforce=true and skips in advisory mode", async () => {
  const advisory = await evaluateVulnologyGate({ id: "f-1" }, [], {
    enabled: true,
    enforce: false,
  });
  assert.equal(advisory.status, "skipped_no_request");
  assert.equal(advisory.blocking, false);

  const { gate, strategy } = makePassingGate();
  const evidence = { review: [], test: [] };
  const enforced = await applyVulnologyGateToConfirm(
    { id: "f-1" },
    evidence,
    gate,
    strategy,
    { enabled: true, enforce: true },
  );
  assert.equal(enforced.status, "skipped_no_request");
  assert.equal(enforced.blocking, true);
  assert.equal(strategy.ok, false);
  assert.equal(gate.ok, false);
  assert.ok(strategy.required_missing.includes("vulnology:Vulnology.request_missing"));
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
  assert.equal(audit.blocking, false);
  assert.equal(strategy.ok, true);
  assert.equal((evidence.vulnology as { rule?: string })?.rule, "CWE-362");
});

const SIBLING_VULNOLOGY_DIR = path.resolve(process.cwd(), "../../../DeepSonarVulnology");
const SIBLING_VULNOLOGY_BIN = path.join(SIBLING_VULNOLOGY_DIR, ".lake/build/bin/deepsonar-vulnology");
const SIBLING_VULNOLOGY_OLEAN = path.join(SIBLING_VULNOLOGY_DIR, ".lake/build/lib/lean");

test(
  "vulnology live serve: real Lean 4 kernel verifies CWE-125, CWE-416 and rejects CWE-362 safe overclaim",
  { skip: !existsSync(SIBLING_VULNOLOGY_BIN) },
  async () => {
    const client = new VulnologyServeClient({
      bin: SIBLING_VULNOLOGY_BIN,
      oleanDir: SIBLING_VULNOLOGY_OLEAN,
      baseDir: SIBLING_VULNOLOGY_DIR,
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
      assert.equal(liveAudit.blocking, false);
      assert.deepEqual(liveAudit.lifted_parents, ["CWE-77", "CWE-74"]);
      assert.equal(strategy.ok, true);
    } finally {
      client.dispose();
    }
  },
);
