import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { repoRootFromModuleUrl } from "../../file-size-gate.js";
import {
  PHASE_D_COUNTEREXAMPLE_MATRIX,
  PROPOSAL_COUNTEREXAMPLE_IDS,
  auditCounterexampleMatrix,
} from "./phase-d-counterexample-matrix.js";

test("提案 #1668 §10.1 全部 24 组反例逐条登记完整、与提案原文一致且无遗漏或重复", () => {
  const proposal = readFileSync(
    path.join(repoRootFromModuleUrl(), "docs/SHARED_ASSET_CLASSIFICATION_PROPOSAL.md"),
    "utf8",
  );
  const sectionStart = proposal.indexOf("### 10.1 工程反例");
  const sectionEnd = proposal.indexOf("### 10.2", sectionStart);
  assert.ok(sectionStart > 0 && sectionEnd > sectionStart, "提案文档必须包含 10.1 工程反例章节");
  const proposalIds = [...proposal.slice(sectionStart, sectionEnd).matchAll(/^\|\s*(\d{2}[a-z]?)\s*\|/gmu)].map(
    (match) => match[1]!,
  );
  assert.deepEqual(proposalIds, [...PROPOSAL_COUNTEREXAMPLE_IDS], "注册表编号必须与提案 10.1 表格严格一致");

  const audit = auditCounterexampleMatrix();
  assert.equal(audit.expectedTotal, 24);
  assert.equal(audit.total, 24);
  assert.equal(audit.allIdsAccountedFor, true);
  assert.deepEqual(audit.missingIds, []);
  assert.deepEqual(audit.duplicateIds, []);
  assert.deepEqual(audit.unknownIds, []);
  assert.ok(PROPOSAL_COUNTEREXAMPLE_IDS.includes("03a"));
  assert.ok(PROPOSAL_COUNTEREXAMPLE_IDS.includes("04a"));
  // 反例 20 必须声明 Docker 与 kind/Kubernetes 双运行时实证，不可用单运行时替代
  const entry20 = PHASE_D_COUNTEREXAMPLE_MATRIX.find((item) => item.id === "20");
  assert.ok(entry20);
  assert.ok(entry20.layers.includes("docker_real"));
  assert.ok(entry20.layers.includes("kind_k8s_real"));
  // 任何一条反例都必须指向具体证据文件
  for (const entry of PHASE_D_COUNTEREXAMPLE_MATRIX) {
    assert.ok(entry.evidenceFiles.length >= 1, `反例 ${entry.id} 缺少证据文件`);
  }
});
