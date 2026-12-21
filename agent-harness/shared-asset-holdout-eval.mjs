#!/usr/bin/env node
/**
 * 提案 #1668 §10.2 共享资产分类留出集评测脚手架（严禁伪通过）。
 *
 * 诚实硬红线：
 * 1. 本脚本内置样本明确标记为「仅合成夹具，非独立人工标注」；
 * 2. 强制校验校准集与留出集按 project / productFamily / content_sha256 严格隔离；
 * 3. 禁止空留出集或零分母指标输出通过；
 * 4. 在未接入独立人工标注数据前，release_gate_verdict 恒为 "blocked_missing_human_holdout"，
 *    deterministic_promotion_allowed 恒为 false，所有自动规则必须保持建议层（suggestion_only）。
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assetDomains, assetKinds, assetPlatforms } from "../packages/shared-types/dist/asset-classification.js";

export const SYNTHETIC_DISCLAIMER =
  "仅合成夹具，非独立人工标注；无独立人工标注前，所有自动分类规则必须保持「建议（suggestion）」层，严禁启用确定分类层或宣称通过阶段 D 质量门。";

/** 2026-12-16 提案评审阈值（docs/SHARED_ASSET_CLASSIFICATION_PROPOSAL.md §10.2）。 */
export const PROPOSAL_QUALITY_THRESHOLDS = Object.freeze({
  baselineDate: "2026-12-16",
  minDeterministicPrecision: 0.95,
  minClearSampleRecall: 0.80,
  minTop5RelevantHitRate: 0.90,
  maxRequiredMissingOrMisrouted: 0,
});

// 统一复用 @deepsonar/shared-types 导出的受控词表，绝不硬编码旧平台列表（含后续新增如 harmony）
const EVAL_FACET_VALUES = Object.freeze({
  domains: assetDomains,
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
      expected: { domains: null, kinds: ["api"], platforms: null },
    },
    {
      id: "cal-web-manifest",
      split: "calibration",
      project: "synth-cal-portal",
      productFamily: "family-cal-portal",
      bytes: Buffer.from(JSON.stringify({
        name: "Calibration Portal",
        start_url: "/app",
        display: "standalone",
      }), "utf8"),
      expected: { domains: ["web"], kinds: ["config"], platforms: null },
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
      expected: { domains: null, kinds: ["api"], platforms: null },
    },
    {
      id: "holdout-iot-wot-td",
      split: "holdout",
      project: "synth-holdout-gateway",
      productFamily: "family-holdout-sensor",
      bytes: Buffer.from(JSON.stringify({
        "@context": "https://www.w3.org/2022/wot/td/v1.1",
        title: "Holdout Temperature Sensor",
        properties: { celsius: { type: "number" } },
      }), "utf8"),
      expected: { domains: ["iot"], kinds: ["config"], platforms: null },
    },
    {
      id: "holdout-cloud-cfn",
      split: "holdout",
      project: "synth-holdout-infra",
      productFamily: "family-holdout-cloud",
      bytes: Buffer.from(JSON.stringify({
        AWSTemplateFormatVersion: "2010-09-09",
        Resources: { Bucket: { Type: "AWS::S3::Bucket" } },
      }), "utf8"),
      expected: { domains: ["cloud"], kinds: ["config"], platforms: null },
    },
    {
      id: "holdout-desktop-entry",
      split: "holdout",
      project: "synth-holdout-desktop",
      productFamily: "family-holdout-editor",
      bytes: Buffer.from("[Desktop Entry]\nType=Application\nName=Holdout Editor\nExec=/usr/bin/editor\n", "utf8"),
      expected: { domains: ["desktop"], kinds: ["config"], platforms: null },
    },
    {
      id: "holdout-android-manifest",
      split: "holdout",
      project: "synth-holdout-mobile",
      productFamily: "family-holdout-wallet",
      bytes: Buffer.from(
        '<?xml version="1.0" encoding="utf-8"?><manifest xmlns:android="http://schemas.android.com/apk/res/android" package="example.holdout"><application android:label="Wallet"/></manifest>',
        "utf8",
      ),
      expected: { domains: ["mobile"], kinds: ["config"], platforms: ["android"] },
    },
    {
      id: "holdout-disguised-binary",
      split: "holdout",
      project: "synth-holdout-negative",
      productFamily: "family-holdout-corrupt",
      bytes: Buffer.from([0x00, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03]),
      expected: { domains: [], kinds: [], platforms: [] },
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

  const deterministicLeaks = [];
  const suggestionRows = { domains: [], kinds: [], platforms: [] };
  const deterministicRows = { domains: [], kinds: [], platforms: [] };

  for (const sample of holdoutSamples) {
    const prediction = await predict(sample.bytes);
    if (
      !isHuman
      && (
        prediction.effective.domains.length > 0
        || prediction.effective.kinds.length > 0
        || prediction.effective.platforms.length > 0
      )
    ) {
      deterministicLeaks.push(sample.id);
    }
    for (const facet of ["domains", "kinds", "platforms"]) {
      suggestionRows[facet].push({
        expected: sample.expected[facet],
        predicted: prediction.suggestions[facet],
      });
      deterministicRows[facet].push({
        expected: sample.expected[facet],
        predicted: prediction.effective[facet],
      });
    }
  }

  let verdict = "blocked_missing_human_holdout";
  if (deterministicLeaks.length > 0) {
    verdict = "blocked_deterministic_leak_detected";
  } else if (isHuman) {
    verdict = "blocked_threshold_not_met";
  }

  return {
    schema: "deepsonar.shared-asset-holdout-eval/v1",
    dataset_kind: isHuman ? "independent_human_annotated" : "synthetic_fixture_only",
    synthetic_only: !isHuman,
    is_independent_human_annotation: isHuman,
    effective_rule_mode: "suggestion_only",
    deterministic_promotion_allowed: false,
    release_gate_verdict: verdict,
    disclaimer: SYNTHETIC_DISCLAIMER,
    frozen_dataset_sha256: split.frozenSha256,
    split_counts: {
      calibration: split.calibrationCount,
      holdout: split.holdoutCount,
    },
    deterministic_layer_leaks: deterministicLeaks,
    suggestion_scores: {
      domains: scoreFacetValues(suggestionRows.domains, EVAL_FACET_VALUES.domains),
      kinds: scoreFacetValues(suggestionRows.kinds, EVAL_FACET_VALUES.kinds),
      platforms: scoreFacetValues(suggestionRows.platforms, EVAL_FACET_VALUES.platforms),
    },
    deterministic_scores: {
      domains: scoreFacetValues(deterministicRows.domains, EVAL_FACET_VALUES.domains),
      kinds: scoreFacetValues(deterministicRows.kinds, EVAL_FACET_VALUES.kinds),
      platforms: scoreFacetValues(deterministicRows.platforms, EVAL_FACET_VALUES.platforms),
    },
    thresholds: PROPOSAL_QUALITY_THRESHOLDS,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const asJson = process.argv.includes("--json");
  // CLI 直接加载已编译的 Scheduler 识别器，确保与线上代码一致而非另写一套规则。
  const { inspectAsset } = await import("../apps/scheduler/dist/domains/shared-assets/recognition.js");
  const { effectiveSelection } = await import("../apps/scheduler/dist/domains/shared-assets/classification.js");
  const report = await evaluateSyntheticHoldout({
    samples: buildSyntheticHoldoutFixtures(),
    predict: async (bytes) => {
      const observed = await inspectAsset(bytes);
      const selected = effectiveSelection(observed, {});
      return {
        effective: { domains: selected.domains, kinds: selected.kinds, platforms: selected.platforms },
        suggestions: selected.suggestions,
      };
    },
    isIndependentHumanAnnotation: false,
  });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(`[shared-asset-holdout-eval] dataset_kind=${report.dataset_kind} verdict=${report.release_gate_verdict}`);
    console.log(`声明：${report.disclaimer}`);
    console.log(`frozen_dataset_sha256=${report.frozen_dataset_sha256} calibration=${report.split_counts.calibration} holdout=${report.split_counts.holdout}`);
    console.log(`deterministic_layer_leaks=${report.deterministic_layer_leaks.length} effective_rule_mode=${report.effective_rule_mode}`);
  }
}
