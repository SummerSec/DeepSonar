#!/usr/bin/env node
/**
 * DeepSonar-Vulnology 生产镜像常驻 `serve` 客户端离线冒烟（#1581）。
 * 直接驱动已编译的 Scheduler 真实客户端（VulnologyServeClient / evaluateVulnologyGate），
 * 使用预制离线正反例 fixture 连续走同一常驻子进程，验证：
 *   1. 默认自动探测命中容器内置 `/usr/local/bin/deepsonar-vulnology` 与 `/usr/local/lib/lean`；
 *   2. CWE-125 正例返回 proved 且 formal_verified=true（不被判为 unavailable）；
 *   3. 同一常驻进程上二次发送 CWE-362 反例返回 rejected 与精确 failed_gates。
 */
import assert from "node:assert/strict";
import { resolveVulnologyBinary } from "../apps/scheduler/dist/vulnology-client.js";
import {
  disposeSharedVulnologyClient,
  evaluateVulnologyGate,
} from "../apps/scheduler/dist/vulnology-gate.js";

const FIXTURE_PROVED = {
  id: "smoke-cwe-125",
  raw_json: {
    vulnology: {
      cwe: "CWE-125",
      evidence: { in_scope: true, extent: 16, offset: 16, op: "read" },
    },
  },
};

const FIXTURE_REJECTED = {
  id: "smoke-cwe-362",
  raw_json: {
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
  },
};

async function main() {
  const resolved = resolveVulnologyBinary("", "");
  assert.equal(resolved.bin, "/usr/local/bin/deepsonar-vulnology", `unexpected bin: ${resolved.bin}`);
  assert.equal(resolved.oleanDir, "/usr/local/lib/lean", `unexpected oleanDir: ${resolved.oleanDir}`);

  try {
    const proved = await evaluateVulnologyGate(FIXTURE_PROVED, [], {
      enabled: true,
      enforce: false,
      timeoutMs: 15_000,
    });
    assert.notEqual(proved.status, "unavailable", `serve client unavailable: ${proved.error}`);
    assert.equal(proved.status, "proved", `expected proved, got ${JSON.stringify(proved)}`);
    assert.equal(proved.verdict, "proved");
    assert.equal(proved.formal_verified, true);

    const rejected = await evaluateVulnologyGate(FIXTURE_REJECTED, [], {
      enabled: true,
      enforce: false,
      timeoutMs: 15_000,
    });
    assert.notEqual(rejected.status, "unavailable", `serve client unavailable on 2nd call: ${rejected.error}`);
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
          elapsed_ms: proved.elapsed_ms,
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
