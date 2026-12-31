#!/usr/bin/env node
/**
 * 共享资产分类留出集评测脚手架（#2015 单轨自动生效分类）。
 *
 * 诚实硬红线：
 * 1. 本脚本内置样本明确标记为「仅合成夹具，非独立人工标注」；
 * 2. 强制校验校准集与留出集按 project / productFamily / content_sha256 严格隔离；
 * 3. 禁止空留出集或零分母指标输出通过；
 * 4. 在未接入独立人工标注数据前，release_gate_verdict 恒为 "blocked_missing_human_holdout"。
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assetKinds, assetPlatforms } from "../packages/shared-types/dist/asset-classification.js";

export const SYNTHETIC_DISCLAIMER =
  "仅合成夹具，非独立人工标注；无独立人工标注前，不得宣称通过独立质量验收。";

/** 2026-12-31 单轨分类评测阈值。 */
export const PROPOSAL_QUALITY_THRESHOLDS = Object.freeze({
  baselineDate: "2026-12-31",
  minDeterministicPrecision: 0.95,
  minClearSampleRecall: 0.80,
  minTop5RelevantHitRate: 0.90,
  maxRequiredMissingOrMisrouted: 0,
});

const EVAL_FACET_VALUES = Object.freeze({
  kinds: assetKinds,
  platforms: assetPlatforms,
});

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

/** 强校验：样本 ID 唯一、留出集非空，且校准与留出按 project / productFamily / content_sha256 严格互斥。 */
export function assertIsolatedHoldoutSplit(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new Error("holdout_eval_empty_dataset: 样本集不能为空");
  }
  const ids = new Set();
  const calProjects = new Set();
  const calFamilies = new Set();
  const calDigests = new Set();
  let calibrationCount = 0;
  let holdoutCount = 0;

  const manifest = samples.map((sample) => {
    if (ids.has(sample.id)) {
      throw new Error(`holdout_eval_duplicate_id: 重复样本 ${sample.id}`);
    }
    ids.add(sample.id);
    const digest = sha256Hex(sample.bytes);
    if (sample.split === "calibration") {
      calibrationCount += 1;
      calProjects.add(sample.project);
      calFamilies.add(sample.productFamily);
      calDigests.add(digest);
    } else if (sample.split === "holdout") {
      holdoutCount += 1;
    } else {
      throw new Error(`holdout_eval_invalid_split: 非法分组 ${String(sample.split)}`);
    }
    return {
      id: sample.id,
      split: sample.split,
      project: sample.project,
      productFamily: sample.productFamily,
      content_sha256: digest,
      expected: sample.expected,
    };
  });

  if (holdoutCount === 0) {
    throw new Error("holdout_eval_zero_holdout_samples: 留出集样本为 0，禁止零分母伪通过");
  }

  for (const row of manifest) {
    if (row.split !== "holdout") continue;
    if (calProjects.has(row.project)) {
      throw new Error(`holdout_eval_group_leak: 留出样本 ${row.id} 与校准集共享 project=${row.project}`);
    }
    if (calFamilies.has(row.productFamily)) {
      throw new Error(`holdout_eval_group_leak: 留出样本 ${row.id} 与校准集共享 productFamily=${row.productFamily}`);
    }
    if (calDigests.has(row.content_sha256)) {
      throw new Error(`holdout_eval_group_leak: 留出样本 ${row.id} 与校准集共享相同内容摘要`);
    }
  }

  return {
    frozenSha256: sha256Hex(JSON.stringify(manifest)),
    calibrationCount,
    holdoutCount,
  };
}

function scoreFacetValues(rows, values) {
  return values.map((value) => {
    let knownSamples = 0;
    let positiveSamples = 0;
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let abstainOnPositive = 0;
    for (const row of rows) {
      if (row.expected === null) continue;
      knownSamples += 1;
      const expectedHas = row.expected.includes(value);
      const actualHas = row.predicted.includes(value);
      if (expectedHas) {
        positiveSamples += 1;
        if (actualHas) tp += 1;
        else {
          fn += 1;
          if (row.predicted.length === 0) abstainOnPositive += 1;
        }
      } else if (actualHas) {
        fp += 1;
      }
    }
    return {
      value,
      knownSamples,
      positiveSamples,
      tp,
      fp,
      fn,
      abstainOnPositive,
      precision: tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(4)) : null,
      recall: positiveSamples > 0 ? Number((tp / positiveSamples).toFixed(4)) : null,
      abstainRate: positiveSamples > 0 ? Number((abstainOnPositive / positiveSamples).toFixed(4)) : null,
    };
  });
}

export function buildSyntheticHoldoutFixtures() {
  return [
    {
      id: "cal-openapi-orders",
      split: "calibration",
      project: "synth-cal-commerce",
      productFamily: "family-cal-orders",
      bytes: Buffer.from(JSON.stringify({
        openapi: "3.1.0",
        info: { title: "Calibration Orders API", version: "1.0.0" },
        paths: { "/orders": { get: {} } },
      }), "utf8"),
      expected: { kinds: ["api"], platforms: null },
    },
    {
      id: "cal-markdown-guide",
      split: "calibration",
      project: "synth-cal-portal",
      productFamily: "family-cal-portal",
      bytes: Buffer.from("# Calibration Guide\n\nSome overview text.", "utf8"),
      expected: { kinds: ["document"], platforms: null },
    },
    {
      id: "holdout-openapi-payments",
      split: "holdout",
      project: "synth-holdout-payments",
      productFamily: "family-holdout-payments",
      bytes: Buffer.from(JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Holdout Payments API", version: "2.1.0" },
        paths: { "/payments": { post: {} } },
      }), "utf8"),
      expected: { kinds: ["api"], platforms: null },
    },
    {
      id: "holdout-elf-binary",
      split: "holdout",
      project: "synth-holdout-linux",
      productFamily: "family-holdout-elf",
      bytes: Buffer.from("\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00", "latin1"),
      expected: { kinds: ["package"], platforms: ["linux"] },
    },
    {
      id: "holdout-squashfs-firmware",
      split: "holdout",
      project: "synth-holdout-iot",
      productFamily: "family-holdout-fw",
      bytes: Buffer.from("hsqs\x00\x00\x00\x00", "latin1"),
      expected: { kinds: ["firmware"], platforms: ["linux"] },
    },
    {
      id: "holdout-source-js",
      split: "holdout",
      project: "synth-holdout-src",
      productFamily: "family-holdout-js",
      bytes: Buffer.from("export function compute(x) { return x + 1; }", "utf8"),
      expected: { kinds: ["source"], platforms: null },
    },
    {
      id: "holdout-disguised-binary",
      split: "holdout",
      project: "synth-holdout-negative",
      productFamily: "family-holdout-corrupt",
      bytes: Buffer.from([0x00, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03]),
      expected: { kinds: [], platforms: [] },
    },
  ];
}

export async function evaluateSyntheticHoldout({
  samples,
  predict,
  isIndependentHumanAnnotation = false,
}) {
  const isHuman = isIndependentHumanAnnotation === true;
  const split = assertIsolatedHoldoutSplit(samples);
  const holdoutSamples = samples.filter((sample) => sample.split === "holdout");

  const effectiveRows = { kinds: [], platforms: [] };
  for (const sample of holdoutSamples) {
    const prediction = await predict(sample.bytes);
    for (const facet of ["kinds", "platforms"]) {
      effectiveRows[facet].push({
        expected: sample.expected[facet],
        predicted: prediction.effective[facet],
      });
    }
  }

  return {
    schema: "deepsonar.shared-asset-holdout-eval/v2",
    dataset_kind: isHuman ? "independent_human_annotated" : "synthetic_fixture_only",
    synthetic_only: !isHuman,
    is_independent_human_annotation: isHuman,
    effective_rule_mode: "single_track_auto",
    release_gate_verdict: isHuman ? "blocked_threshold_not_met" : "blocked_missing_human_holdout",
    disclaimer: SYNTHETIC_DISCLAIMER,
    frozen_dataset_sha256: split.frozenSha256,
    split_counts: {
      calibration: split.calibrationCount,
      holdout: split.holdoutCount,
    },
    effective_scores: {
      kinds: scoreFacetValues(effectiveRows.kinds, EVAL_FACET_VALUES.kinds),
      platforms: scoreFacetValues(effectiveRows.platforms, EVAL_FACET_VALUES.platforms),
    },
    thresholds: PROPOSAL_QUALITY_THRESHOLDS,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const asJson = process.argv.includes("--json");
  const { inspectAsset } = await import("../apps/scheduler/dist/domains/shared-assets/recognition.js");
  const { effectiveSelection } = await import("../apps/scheduler/dist/domains/shared-assets/classification.js");
  const report = await evaluateSyntheticHoldout({
    samples: buildSyntheticHoldoutFixtures(),
    predict: async (bytes) => {
      const observed = await inspectAsset(bytes);
      const selected = effectiveSelection(observed, null);
      return { effective: { kinds: selected.kinds, platforms: selected.platforms } };
    },
    isIndependentHumanAnnotation: false,
  });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(`[shared-asset-holdout-eval] dataset_kind=${report.dataset_kind} verdict=${report.release_gate_verdict}`);
    console.log(`声明：${report.disclaimer}`);
    console.log(`frozen_dataset_sha256=${report.frozen_dataset_sha256} calibration=${report.split_counts.calibration} holdout=${report.split_counts.holdout}`);
    console.log(`effective_rule_mode=${report.effective_rule_mode}`);
  }
}
