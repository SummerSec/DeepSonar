import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { repoRootFromModuleUrl } from "../../file-size-gate.js";
import {
  PHASE_D_COUNTEREXAMPLE_MATRIX,
  PROPOSAL_COUNTEREXAMPLE_IDS,
  auditCounterexampleMatrix,
} from "./phase-d-counterexample-matrix.js";

test("提案 #1668 §10.1 全部 24 组反例逐条登记完整、证据路径真实存在且如实区分挂载夹具与控制面合流", () => {
  const root = repoRootFromModuleUrl();
  const proposal = readFileSync(
    path.join(root, "docs/SHARED_ASSET_CLASSIFICATION_PROPOSAL.md"),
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

  // 反例 13 / 20 在 #1734 与阶段 C 控制面尚未合入主线前，必须保持待合流状态而非宣称完整控制面实证
  const entry13 = PHASE_D_COUNTEREXAMPLE_MATRIX.find((item) => item.id === "13");
  const entry20 = PHASE_D_COUNTEREXAMPLE_MATRIX.find((item) => item.id === "20");
  assert.ok(entry13 && entry20);
  assert.equal(entry13.status, "runtime_mount_probe_pending_phase_c");
  assert.equal(entry20.status, "runtime_mount_probe_pending_phase_c");
  assert.ok(entry20.layers.includes("docker_mount_probe"));
  assert.ok(entry20.layers.includes("kind_k8s_mount_probe"));

  // 所有本地仓库路径必须真实存在，禁止悬空证据引用
  for (const entry of PHASE_D_COUNTEREXAMPLE_MATRIX) {
    assert.ok(entry.evidenceFiles.length >= 1, `反例 ${entry.id} 缺少证据文件`);
    for (const ref of entry.evidenceFiles) {
      if (ref.startsWith("PR #")) continue;
      assert.equal(
        existsSync(path.join(root, ref)),
        true,
        `反例 ${entry.id} 引用的证据文件不存在：${ref}`,
      );
    }
  }
});
