import assert from "node:assert/strict";
import test from "node:test";
import { effectiveSelection } from "../apps/scheduler/src/domains/shared-assets/classification.js";
import { inspectAsset } from "../apps/scheduler/src/domains/shared-assets/recognition.js";
import { runDeliveryByteBenchmark } from "./shared-asset-delivery-benchmark.mjs";
import {
  SYNTHETIC_DISCLAIMER,
  assertIsolatedHoldoutSplit,
  buildSyntheticHoldoutFixtures,
  evaluateSyntheticHoldout,
} from "./shared-asset-holdout-eval.mjs";

test("传输字节对照基准：真实落盘统计 v0.8.9 全量预挂载与阶段 C 按需交付差异且不虚称生产比例", async () => {
  const report = await runDeliveryByteBenchmark();
  assert.equal(report.schema, "deepsonar.shared-asset-delivery-benchmark/v1");
  assert.equal(report.evidence_scope, "synthetic_local_fs_benchmark");
  assert.equal(report.production_saving_ratio_claimed, false);
  assert.match(report.disclaimer, /不承诺生产传输节省比例/);

  const ce10 = report.scenarios.find((s) => s.name === "counterexample_10_zero_initial_one_on_demand");
  assert.ok(ce10);
  assert.equal(ce10.v089Baseline.initialFilesDelivered, 5);
  assert.equal(ce10.v089Baseline.initialBytesCopied, ce10.candidateTotalBytes);
  assert.ok(ce10.v089Baseline.unusedCandidateBytesExposed > 0);
  // 阶段 C 反例 10：无必需输入初始传输严格为 0，仅补取 42 KiB 接口文件，重复请求增量严格为 0，staging 零残留
  assert.equal(ce10.phaseCOnDemand.volumeCreated, true);
  assert.equal(ce10.phaseCOnDemand.initialFilesDelivered, 0);
  assert.equal(ce10.phaseCOnDemand.initialBytesCopied, 0);
  assert.equal(ce10.phaseCOnDemand.onDemandFilesDelivered, 1);
  assert.equal(ce10.phaseCOnDemand.onDemandBytesCopied, 42 * 1024);
  assert.equal(ce10.phaseCOnDemand.duplicateRequestIncrementalBytes, 0);
  assert.equal(ce10.phaseCOnDemand.totalBytesCopied, 42 * 1024);
  assert.equal(ce10.phaseCOnDemand.unusedCandidateBytesExposed, 0);
  assert.equal(ce10.phaseCOnDemand.stagingResidualFiles, 0);
  assert.ok(ce10.totalBytesDelta > 7 * 1024 * 1024);

  const crossDomain = report.scenarios.find((s) => s.name === "cross_domain_required_plus_one_on_demand");
  assert.ok(crossDomain);
  assert.equal(crossDomain.phaseCOnDemand.requiredFilesMatched, 1);
  assert.equal(crossDomain.phaseCOnDemand.requiredFilesExpected, 1);
  assert.equal(crossDomain.phaseCOnDemand.initialBytesCopied, 128 * 1024);
  assert.equal(crossDomain.phaseCOnDemand.totalBytesCopied, (128 + 42) * 1024);
  assert.equal(crossDomain.phaseCOnDemand.stagingResidualFiles, 0);

  const isolated = report.scenarios.find((s) => s.name === "counterexample_16_isolated_zero_candidates");
  assert.ok(isolated);
  assert.equal(isolated.phaseCOnDemand.volumeCreated, false);
  assert.equal(isolated.phaseCOnDemand.totalBytesCopied, 0);
});

test("留出集评测脚手架：明确标注仅合成夹具、强制建议层且拒绝跨组泄漏与零留出伪通过", async () => {
  const fixtures = buildSyntheticHoldoutFixtures();
  const report = await evaluateSyntheticHoldout({
    samples: fixtures,
    predict: async (bytes: Buffer) => {
      const observed = await inspectAsset(bytes);
      const selected = effectiveSelection(observed, {});
      return {
        effective: { domains: selected.domains, kinds: selected.kinds, platforms: selected.platforms },
        suggestions: selected.suggestions,
      };
    },
    isIndependentHumanAnnotation: false,
  });

  // 诚实边界：未接入独立人工标注前恒定阻塞质量门，且所有自动规则保持建议层
  assert.equal(report.dataset_kind, "synthetic_fixture_only");
  assert.equal(report.synthetic_only, true);
  assert.equal(report.is_independent_human_annotation, false);
  assert.equal(report.effective_rule_mode, "suggestion_only");
  assert.equal(report.deterministic_promotion_allowed, false);
  assert.equal(report.release_gate_verdict, "blocked_missing_human_holdout");
  assert.equal(report.disclaimer, SYNTHETIC_DISCLAIMER);
  assert.deepEqual(report.deterministic_layer_leaks, []);
  assert.ok(report.split_counts.calibration >= 2);
  assert.ok(report.split_counts.holdout >= 5);

  // 反例 03 与 03a：伪装二进制零建议，OpenAPI 仅建议 api 且不猜领域，确定层全部为 0 TP / 0 FP
  const apiScore = report.suggestion_scores.kinds.find((s) => s.value === "api");
  assert.ok(apiScore);
  assert.equal(apiScore.tp, 1);
  assert.equal(apiScore.fp, 0);
  for (const score of report.deterministic_scores.domains) {
    assert.equal(score.tp, 0);
    assert.equal(score.fp, 0);
  }

  // 反例检验 1：空留出集必须报错，禁止零分母伪通过
  assert.throws(
    () => assertIsolatedHoldoutSplit(fixtures.filter((f) => f.split === "calibration")),
    /holdout_eval_zero_holdout_samples/,
  );

  // 反例检验 2：跨组共享 project / productFamily / 内容摘要必须报错
  const cal0 = fixtures.find((f) => f.split === "calibration")!;
  const hold0 = fixtures.find((f) => f.split === "holdout")!;
  assert.throws(
    () => assertIsolatedHoldoutSplit([cal0, { ...hold0, project: cal0.project }]),
    /holdout_eval_group_leak/,
  );
  assert.throws(
    () => assertIsolatedHoldoutSplit([cal0, { ...hold0, productFamily: cal0.productFamily }]),
    /holdout_eval_group_leak/,
  );
  assert.throws(
    () => assertIsolatedHoldoutSplit([cal0, { ...hold0, bytes: cal0.bytes }]),
    /holdout_eval_group_leak/,
  );

  // 反例检验 3：若未获人工标注的自动规则泄漏进 effective 确定层，必须检出并阻断
  const leaked = await evaluateSyntheticHoldout({
    samples: fixtures,
    predict: () => ({
      effective: { domains: ["web"], kinds: [], platforms: [] },
      suggestions: { domains: [], kinds: [], platforms: [] },
    }),
    isIndependentHumanAnnotation: false,
  });
  assert.equal(leaked.release_gate_verdict, "blocked_deterministic_leak_detected");
  assert.equal(leaked.deterministic_layer_leaks.length, report.split_counts.holdout);
});
