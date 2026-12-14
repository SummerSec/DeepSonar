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
import { readFileSync } from "node:fs";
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
      }),
    );
  } finally {
    disposeSharedVulnologyClient();
  }
}

await main();
