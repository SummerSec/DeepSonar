import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { assetCategoryNames, assetFacets, assetKinds, assetPlatforms } from "@deepsonar/shared-types";
import { effectiveSelection } from "./classification.js";
import { classificationSamples, type Sample } from "./classification-quality.fixture.js";
import { inspectAsset } from "./recognition.js";

const categories = { kinds: assetKinds, platforms: assetPlatforms };
const sha256 = (input: Buffer | string) => createHash("sha256").update(input).digest("hex");

function checkSplit(rows: Sample[]) {
  const keys = rows.map(({ bytes, ...row }) => ({ ...row, sha256: sha256(bytes) }));
  assert.equal(new Set(keys.map((row) => row.id)).size, rows.length, "样本名称重复");
  for (const field of ["project", "family", "sha256"] as const) {
    const seen = new Set(keys.filter((row) => row.split === "校准").map((row) => row[field]));
    for (const row of keys) {
      if (row.split === "留出") assert.ok(!seen.has(row[field]), `分组重叠 ${field} ${row.id}`);
    }
  }
}

test("模拟资料按项目、产品家族和原件摘要隔离，不能跨组复用", async () => {
  const rows = await classificationSamples();
  checkSplit(rows);
  const calibration = rows.find((row) => row.split === "校准")!;
  const held = rows.find((row) => row.split === "留出")!;
  for (const key of ["project", "family", "bytes"] as const) {
    assert.throws(() => checkSplit([calibration, { ...held, [key]: calibration[key] }]), /分组重叠/);
  }
});

test("校准组验证单轨自动生效结果，强特征直接产出 kinds 与 platforms", async () => {
  const rows = await classificationSamples();
  const seen = new Set<string>();
  for (const sample of rows.filter((row) => row.split === "校准")) {
    const observed = await inspectAsset(sample.bytes);
    assert.ok(observed, sample.id);
    const effective = effectiveSelection(observed, null);
    assert.equal(effective.source, "auto");
    for (const key of assetFacets) {
      const expected: readonly string[] = sample.labels[key] ?? [];
      for (const value of effective[key]) {
        assert.ok(expected.includes(value), sample.id);
        seen.add(value);
      }
    }
  }
  for (const value of ["api", "document", "source", "dataset", "log"]) assert.ok(seen.has(value), value);
});

type Decision = { expected: readonly string[] | null; actual: readonly string[] };

function score(cases: Decision[], value: string) {
  let known = 0, tp = 0, fp = 0, fn = 0, abstain = 0;
  for (const { expected, actual } of cases) {
    if (expected === null) continue;
    known++;
    if (expected.includes(value)) {
      if (actual.includes(value)) tp++;
      else fn++;
      if (!actual.length) abstain++;
    } else if (actual.includes(value)) fp++;
  }
  return { known, tp, fp, fn, abstain };
}

test("单轨留出集验证自动识别精确度与人工覆盖优先（#2015）", async (t) => {
  const samples = await classificationSamples();
  checkSplit(samples);
  const held = samples.filter((row) => row.split === "留出");
  const results = [];
  const conflicts: string[] = [];
  for (const sample of held) {
    const observed = await inspectAsset(sample.bytes);
    assert.ok(observed, sample.id);
    const autoEffective = effectiveSelection(observed, null);
    assert.equal(autoEffective.source, "auto");
    if (observed.evidence === "conflict") {
      conflicts.push(sample.id);
      assert.deepEqual(autoEffective.kinds, [], sample.id);
      assert.deepEqual(autoEffective.platforms, [], sample.id);
    }
    const overridden = effectiveSelection(observed, {
      ...(sample.labels.kinds !== null ? { kinds: [...sample.labels.kinds] } : {}),
      ...(sample.labels.platforms !== null ? { platforms: [...sample.labels.platforms] } : {}),
    });
    for (const key of assetFacets) {
      const expected = sample.labels[key];
      assert.deepEqual(overridden[key], expected === null ? autoEffective[key] : [...expected].sort(), sample.id);
    }
    results.push({ sample, effective: autoEffective });
  }

  assert.deepEqual(conflicts.sort(), ["移动目录冲突", "说明和接口冲突"].sort());
  for (const facet of assetFacets) {
    for (const value of categories[facet]) {
      const { tp, fp } = score(
        results.map((r) => ({ expected: r.sample.labels[facet], actual: r.effective[facet] })),
        value,
      );
      assert.equal(fp, 0, `${assetCategoryNames[value]} 不得出现误报`);
      if (tp > 0) t.diagnostic(`${facet}:${value} tp=${tp} fp=${fp}`);
    }
  }
});
