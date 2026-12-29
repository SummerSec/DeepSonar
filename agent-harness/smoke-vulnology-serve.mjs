#!/usr/bin/env node
/**
 * DeepSonar-Vulnology 生产镜像常驻 `serve` 客户端离线冒烟（#1581）。
 * 直接驱动已编译的 Scheduler 真实客户端（VulnologyServeClient / evaluateVulnologyGate），
 * 使用预制离线正反例 fixture 连续走同一常驻子进程，验证：
 *   1. 默认自动探测命中容器内置 `/usr/local/bin/deepsonar-vulnology` 与 `/usr/local/lib/lean`；
 *   2. 独立 Fact + 真实源码 SHA-256 + 匹配冻结 artifact_refs 的 CWE-125 正例返回 proved 且 formal_verified=true；
 *   3. 无源码锚定的独立 Fact CWE-125 返回 deduction_only 且 formal_verified=false（不冒充源码证据确认）；
 *   4. 同一常驻进程上发送 CWE-362 反例返回 rejected 与精确 failed_gates。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EmitFactPayload } from "../packages/shared-types/dist/index.js";
import { resolveVulnologyBinary } from "../apps/scheduler/dist/vulnology-client.js";
import {
  disposeSharedVulnologyClient,
  evaluateVulnologyGate,
} from "../apps/scheduler/dist/vulnology-gate.js";

const ANCHOR_REL_PATH = "agent-harness/smoke-vulnology-serve.mjs";
const ANCHOR_SHA256 = createHash("sha256").update(readFileSync(ANCHOR_REL_PATH)).digest("hex");

const FINDING_PROVED = {
  id: "smoke-cwe-125",
  job_id: "smoke-origin-1",
};

const FACT_PROVED_ANCHORED = {
  node_id: "smoke-fact-1",
  finding_id: "smoke-cwe-125",
  source_job_id: "smoke-review-1",
  job_status: "succeeded",
  outcome: "supports",
  subject_revision: "smoke-rev-1",
  artifact_refs: [{ uri: `file://${ANCHOR_REL_PATH}`, sha256: ANCHOR_SHA256 }],
  vulnology: {
    cwe: "CWE-125",
    sources: [{ path: ANCHOR_REL_PATH, sha256: ANCHOR_SHA256 }],
    evidence: { in_scope: true, extent: 16, offset: 16, op: "read" },
  },
};

const FACT_UNANCHORED = {
  node_id: "smoke-fact-2",
  finding_id: "smoke-cwe-125",
  source_job_id: "smoke-review-2",
  job_status: "succeeded",
  outcome: "supports",
  subject_revision: "smoke-rev-1",
  vulnology: {
    cwe: "CWE-125",
    evidence: { in_scope: true, extent: 16, offset: 16, op: "read" },
  },
};

const FINDING_REJECTED = {
  id: "smoke-cwe-362",
  job_id: "smoke-origin-2",
};

const FACT_REJECTED = {
  node_id: "smoke-fact-3",
  finding_id: "smoke-cwe-362",
  source_job_id: "smoke-review-3",
  job_status: "succeeded",
  outcome: "supports",
  subject_revision: "smoke-rev-2",
  vulnology: {
    cwe: "CWE-362",
    expect: "safe",
    evidence: {
      in_scope: true,
      shared_resource: true,
      requires_exclusive_window: true,
      events: [],
    },
  },
};

async function main() {
  const resolved = resolveVulnologyBinary("", "");
  assert.equal(resolved.bin, "/usr/local/bin/deepsonar-vulnology", `unexpected bin: ${resolved.bin}`);
  assert.equal(resolved.oleanDir, "/usr/local/lib/lean", `unexpected oleanDir: ${resolved.oleanDir}`);

  try {
    const proved = await evaluateVulnologyGate(FINDING_PROVED, [FACT_PROVED_ANCHORED], {
      enabled: true,
      enforce: false,
      baseDir: process.cwd(),
      subjectRevision: "smoke-rev-1",
      originJobId: "smoke-origin-1",
      qualifiedFactIds: ["smoke-fact-1"],
      authoritativeFrozenDigests: [ANCHOR_SHA256],
      timeoutMs: 15_000,
    });
    assert.notEqual(proved.status, "unavailable", `serve client unavailable: ${proved.error}`);
    assert.equal(proved.status, "proved", `expected proved, got ${JSON.stringify(proved)}`);
    assert.equal(proved.verdict, "proved");
    assert.equal(proved.deduction_proved, true);
    assert.equal(proved.independent_evidence_bound, true);
    assert.equal(proved.sources_anchored, true);
    assert.equal(proved.artifact_anchored, true);
    assert.equal(proved.formal_verified, true);

    const unanchored = await evaluateVulnologyGate(FINDING_PROVED, [FACT_UNANCHORED], {
      enabled: true,
      enforce: false,
      baseDir: process.cwd(),
      subjectRevision: "smoke-rev-1",
      originJobId: "smoke-origin-1",
      qualifiedFactIds: ["smoke-fact-2"],
      timeoutMs: 15_000,
    });
    assert.equal(unanchored.status, "deduction_only", `expected deduction_only, got ${JSON.stringify(unanchored)}`);
    assert.equal(unanchored.deduction_proved, true);
    assert.equal(unanchored.independent_evidence_bound, true);
    assert.equal(unanchored.sources_anchored, false);
    assert.equal(unanchored.artifact_anchored, false);
    assert.equal(unanchored.formal_verified, false);

    // Submitter-declared artifact_refs matching sources MUST NOT pass when authoritative manifest disagrees
    const mismatch = await evaluateVulnologyGate(FINDING_PROVED, [FACT_PROVED_ANCHORED], {
      enabled: true,
      enforce: true,
      baseDir: process.cwd(),
      subjectRevision: "smoke-rev-1",
      originJobId: "smoke-origin-1",
      qualifiedFactIds: ["smoke-fact-1"],
      authoritativeFrozenDigests: ["0".repeat(64)],
      timeoutMs: 15_000,
    });
    assert.equal(mismatch.status, "rejected", `expected rejected on authoritative mismatch, got ${JSON.stringify(mismatch)}`);
    assert.equal(mismatch.formal_verified, false);
    assert.ok(mismatch.failed_gates.includes("Vulnology.unfrozen_source_digest"));

    const rejected = await evaluateVulnologyGate(FINDING_REJECTED, [FACT_REJECTED], {
      enabled: true,
      enforce: false,
      baseDir: process.cwd(),
      subjectRevision: "smoke-rev-2",
      originJobId: "smoke-origin-2",
      qualifiedFactIds: ["smoke-fact-3"],
      timeoutMs: 15_000,
    });
    assert.notEqual(rejected.status, "unavailable", `serve client unavailable on 3rd call: ${rejected.error}`);
    assert.equal(rejected.status, "rejected", `expected rejected, got ${JSON.stringify(rejected)}`);
    assert.equal(rejected.verdict, "rejected");
    assert.equal(rejected.formal_verified, false);
    assert.ok(
      rejected.failed_gates.includes("Witness.cannot_prove_safety_from_single_trace"),
      `missing expected failed gate: ${JSON.stringify(rejected.failed_gates)}`,
    );

    const tmpBlobDir = mkdtempSync(path.join(os.tmpdir(), "vulnology-smoke-blob-"));
    try {
      const attackBytes = Buffer.from('{"cmd":"poc-attack"}', "utf8");
      const controlBytes = Buffer.from('{"cmd":"poc-control"}', "utf8");
      const attackSha = createHash("sha256").update(attackBytes).digest("hex");
      const controlSha = createHash("sha256").update(controlBytes).digest("hex");
      const attackUri = `shared-assets/sha256/${attackSha.slice(0, 2)}/${attackSha}`;
      const controlUri = `shared-assets/sha256/${controlSha.slice(0, 2)}/${controlSha}`;
      mkdirSync(path.join(tmpBlobDir, "shared-assets/sha256", attackSha.slice(0, 2)), { recursive: true });
      mkdirSync(path.join(tmpBlobDir, "shared-assets/sha256", controlSha.slice(0, 2)), { recursive: true });
      writeFileSync(path.join(tmpBlobDir, attackUri), attackBytes);
      writeFileSync(path.join(tmpBlobDir, controlUri), controlBytes);

      const casSources = [
        { kind: "cas_blob", blob_uri: attackUri, sha256: attackSha },
        { kind: "cas_blob", blob_uri: controlUri, sha256: controlSha },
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

      const oracleProved = await evaluateVulnologyGate(
        { id: "smoke-oracle", job_id: "smoke-origin-oracle" },
        [
          {
            node_id: "smoke-fact-oracle-1",
            finding_id: "smoke-oracle",
            source_job_id: "smoke-review-oracle-1",
            job_status: "succeeded",
            outcome: "supports",
            subject_revision: "smoke-rev-oracle",
            vulnology: {
              rule: "platform.oracle",
              sources: casSources,
              evidence: oracleEvidence,
            },
          },
        ],
        {
          enabled: true,
          enforce: true,
          baseDir: process.cwd(),
          blobDir: tmpBlobDir,
          subjectRevision: "smoke-rev-oracle",
          originJobId: "smoke-origin-oracle",
          qualifiedFactIds: ["smoke-fact-oracle-1"],
          authoritativeFrozenDigests: [attackSha, controlSha],
          timeoutMs: 15_000,
        },
      );
      assert.equal(oracleProved.status, "proved", `expected oracle proved, got ${JSON.stringify(oracleProved)}`);
      assert.equal(oracleProved.formal_verified, true);
      assert.equal(oracleProved.verified_sources.length, 2);
      assert.ok(oracleProved.verified_sources.every((s) => s.kind === "cas_blob"));

      const oracleSpoofed = await evaluateVulnologyGate(
        { id: "smoke-oracle", job_id: "smoke-origin-oracle" },
        [
          {
            node_id: "smoke-fact-oracle-2",
            finding_id: "smoke-oracle",
            source_job_id: "smoke-review-oracle-2",
            job_status: "succeeded",
            outcome: "supports",
            subject_revision: "smoke-rev-oracle",
            vulnology: {
              rule: "platform.oracle",
              sources: casSources,
              evidence: { ...oracleEvidence, attack_artifact_anchored: true },
            },
          },
        ],
        {
          enabled: true,
          enforce: true,
          baseDir: process.cwd(),
          blobDir: tmpBlobDir,
          subjectRevision: "smoke-rev-oracle",
          originJobId: "smoke-origin-oracle",
          qualifiedFactIds: ["smoke-fact-oracle-2"],
          authoritativeFrozenDigests: [attackSha, controlSha],
          timeoutMs: 15_000,
        },
      );
      assert.equal(oracleSpoofed.status, "rejected", `expected oracle spoofed rejected, got ${JSON.stringify(oracleSpoofed)}`);
      assert.equal(oracleSpoofed.formal_verified, false);

      // Single authoritative channel (#1979):
      // ordinary review/test Facts without explicit verification.vulnology skip cleanly instead of fabricating all-false finding.gate;
      // explicit EmitFactPayload-validated verification.vulnology reaches deduction_only / proved.
      const autoSkipped = await evaluateVulnologyGate(
        {
          id: "smoke-auto-gate",
          job_id: "smoke-origin-auto",
          profile: "security.vulnerability",
          severity: "high",
          summary: "Confirmed impact via independent review and test",
        },
        [
          {
            node_id: "smoke-fact-auto-1",
            finding_id: "smoke-auto-gate",
            source_job_id: "smoke-review-auto-1",
            job_type: "review",
            job_status: "succeeded",
            outcome: "supports",
            subject_revision: "smoke-rev-auto",
          },
          {
            node_id: "smoke-fact-auto-2",
            finding_id: "smoke-auto-gate",
            source_job_id: "smoke-test-auto-1",
            job_type: "test",
            job_status: "succeeded",
            outcome: "supports",
            subject_revision: "smoke-rev-auto",
          },
        ],
        {
          enabled: true,
          autoRequest: true,
          enforce: false,
          baseDir: process.cwd(),
          subjectRevision: "smoke-rev-auto",
          originJobId: "smoke-origin-auto",
          qualifiedFactIds: ["smoke-fact-auto-1", "smoke-fact-auto-2"],
          timeoutMs: 15_000,
        },
      );
      assert.equal(autoSkipped.request_source, "none");
      assert.equal(
        autoSkipped.status,
        "skipped_no_request",
        `expected ordinary Facts without verification.vulnology to return skipped_no_request, got ${JSON.stringify(autoSkipped)}`,
      );
      assert.equal(autoSkipped.formal_verified, false);

      const smokeFullClaim = {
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
      };
      const smokeWebGate = {
        valid_threat_role: true,
        impact_exceeds_existing_capability: true,
        not_self_harm: true,
        not_third_party_owned: true,
        scope: "in_scope",
        unlisted_justified: false,
        environment: "prod",
        has_observable_security_impact: true,
        not_excluded_category: true,
      };
      const smokeFindingUuid = "00000000-0000-4000-8000-000000001979";
      const validEmitFact = EmitFactPayload.parse({
        title: "Independent finding.gate verification",
        description: "Verified all finding.gate premises against frozen source snapshot.",
        verification: {
          finding_id: smokeFindingUuid,
          evidence_kind: "review",
          outcome: "supports",
          subject_revision: "smoke-rev-auto",
          attempted_refutation: ["checked upstream auth middleware and confirmed bypass remains reachable"],
          vulnology: {
            rule: "finding.gate",
            sources: [{ path: ANCHOR_REL_PATH, sha256: ANCHOR_SHA256 }],
            evidence: {
              claim: smokeFullClaim,
              domain: "web",
              domain_gate: smokeWebGate,
              severity: "high",
              confidence: "high",
              report_policy: "program_table",
            },
          },
        },
      });
      const attestedFact = {
        node_id: "smoke-fact-auto-3",
        finding_id: smokeFindingUuid,
        source_job_id: "smoke-review-auto-2",
        job_type: "review",
        job_status: "succeeded",
        outcome: "supports",
        subject_revision: "smoke-rev-auto",
        body_json: validEmitFact,
      };

      const autoUnanchored = await evaluateVulnologyGate(
        {
          id: smokeFindingUuid,
          job_id: "smoke-origin-auto",
          profile: "security.vulnerability",
          severity: "high",
          summary: "Confirmed impact via independent review and test",
        },
        [attestedFact],
        {
          enabled: true,
          autoRequest: true,
          enforce: false,
          baseDir: process.cwd(),
          subjectRevision: "smoke-rev-auto",
          originJobId: "smoke-origin-auto",
          qualifiedFactIds: ["smoke-fact-auto-3"],
          timeoutMs: 15_000,
        },
      );
      assert.equal(autoUnanchored.request_source, "independent_fact");
      assert.equal(autoUnanchored.rule, "finding.gate");
      assert.equal(
        autoUnanchored.status,
        "deduction_only",
        `expected attested unanchored finding.gate deduction_only, got ${JSON.stringify(autoUnanchored)}`,
      );
      assert.equal(autoUnanchored.deduction_proved, true);
      assert.equal(autoUnanchored.formal_verified, false);

      const autoAnchored = await evaluateVulnologyGate(
        {
          id: smokeFindingUuid,
          job_id: "smoke-origin-auto",
          profile: "security.vulnerability",
          severity: "high",
          summary: "Confirmed impact via independent review and test",
        },
        [attestedFact],
        {
          enabled: true,
          autoRequest: true,
          enforce: false,
          baseDir: process.cwd(),
          subjectRevision: "smoke-rev-auto",
          originJobId: "smoke-origin-auto",
          qualifiedFactIds: ["smoke-fact-auto-3"],
          authoritativeFrozenDigests: [ANCHOR_SHA256],
          timeoutMs: 15_000,
        },
      );
      assert.equal(autoAnchored.request_source, "independent_fact");
      assert.equal(autoAnchored.rule, "finding.gate");
      assert.equal(
        autoAnchored.status,
        "proved",
        `expected attested anchored finding.gate proved, got ${JSON.stringify(autoAnchored)}`,
      );
      assert.equal(autoAnchored.formal_verified, true);

      console.log(
        JSON.stringify({
          smoke: "vulnology-serve",
          arch: process.arch,
          platform: process.platform,
          lean_sysroot: process.env.LEAN_SYSROOT ?? "",
          resolved,
          proved: {
            status: proved.status,
            rule: proved.rule,
            formal_verified: proved.formal_verified,
            sources_anchored: proved.sources_anchored,
            artifact_anchored: proved.artifact_anchored,
            elapsed_ms: proved.elapsed_ms,
          },
          deduction_only: {
            status: unanchored.status,
            rule: unanchored.rule,
            formal_verified: unanchored.formal_verified,
            elapsed_ms: unanchored.elapsed_ms,
          },
          rejected: {
            status: rejected.status,
            rule: rejected.rule,
            failed_gates: rejected.failed_gates,
            elapsed_ms: rejected.elapsed_ms,
          },
          finding_gate_contract: {
            unattested_status: autoSkipped.status,
            unanchored_status: autoUnanchored.status,
            anchored_status: autoAnchored.status,
            elapsed_ms: autoAnchored.elapsed_ms,
          },
          platform_oracle_cas: {
            status: oracleProved.status,
            rule: oracleProved.rule,
            formal_verified: oracleProved.formal_verified,
            verified_source_count: oracleProved.verified_sources.length,
            spoofed_status: oracleSpoofed.status,
            elapsed_ms: oracleProved.elapsed_ms,
          },
        }),
      );
    } finally {
      disposeSharedVulnologyClient();
      rmSync(tmpBlobDir, { recursive: true, force: true });
    }
  } finally {
    disposeSharedVulnologyClient();
  }
}

await main();
