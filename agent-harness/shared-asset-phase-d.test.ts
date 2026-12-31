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

test("单轨留出集评测脚手架：明确标注仅合成夹具且拒绝跨组泄漏与零留出伪通过（#2015）", async () => {
  const fixtures = buildSyntheticHoldoutFixtures();
  const report = await evaluateSyntheticHoldout({
    samples: fixtures,
    predict: async (bytes: Buffer) => {
      const observed = await inspectAsset(bytes);
      const selected = effectiveSelection(observed!, null);
      return { effective: { kinds: selected.kinds, platforms: selected.platforms } };
    },
    isIndependentHumanAnnotation: false,
  });

  assert.equal(report.dataset_kind, "synthetic_fixture_only");
  assert.equal(report.synthetic_only, true);
  assert.equal(report.is_independent_human_annotation, false);
  assert.equal(report.effective_rule_mode, "single_track_auto");
  assert.equal(report.release_gate_verdict, "blocked_missing_human_holdout");
  assert.equal(report.disclaimer, SYNTHETIC_DISCLAIMER);
  assert.ok(report.split_counts.calibration >= 2);
  assert.ok(report.split_counts.holdout >= 5);

  const apiScore = report.effective_scores.kinds.find((s) => s.value === "api");
  assert.ok(apiScore);
  assert.equal(apiScore.tp, 1);
  assert.equal(apiScore.fp, 0);

  assert.throws(
    () => assertIsolatedHoldoutSplit(fixtures.filter((f) => f.split === "calibration")),
    /holdout_eval_zero_holdout_samples/,
  );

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
});
