import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  assetCategoryNames, assetDomains, assetFacets, assetKinds, assetPlatforms,
} from "@deepsonar/shared-types";
import { effectiveSelection } from "./classification.js";
import { classificationSamples, type Sample } from "./classification-quality.fixture.js";
import { inspectAsset } from "./recognition.js";

const categories = { domains: assetDomains, kinds: assetKinds, platforms: assetPlatforms };
// 明确区分已有自动识别规则的平台与仅支持人工标签、暂无自动识别规则的平台（不得虚构自动识别结果）。
const manualOnlyPlatforms = new Set<string>(["harmony"]);
const sha256 = (input: Buffer | string) => createHash("sha256").update(input).digest("hex");
const fingerprint = "e228986a755f5849fdc9a42f0d6d2c2314fd697cb9824d8269cdd457801d0309";

function checkSplit(rows: Sample[]) {
  const keys = rows.map(({ bytes, ...row }) => ({ ...row, sha256: sha256(bytes) }));
  assert.equal(new Set(keys.map((row) => row.id)).size, rows.length, "样本名称重复");
  for (const field of ["project", "family", "sha256"] as const) {
    const seen = new Set(keys.filter((row) => row.split === "校准").map((row) => row[field]));
    for (const row of keys) {
      if (row.split === "留出") assert.ok(!seen.has(row[field]), `分组重叠 ${field} ${row.id}`);
    }
  }
  assert.equal(sha256(JSON.stringify(keys)), fingerprint, "样本、标注或分组变动，须重新冻结评测基线");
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

test("校准组在读取留出结果前验证覆盖范围，未标注的领域不能靠资料类型推断", async () => {
  const rows = await classificationSamples();
  const seen = new Set<string>();
  for (const sample of rows.filter((row) => row.split === "校准")) {
    const observed = await inspectAsset(sample.bytes);
    assert.ok(observed, sample.id);
    const { suggestions } = effectiveSelection(observed, {});
    for (const key of assetFacets) {
      const expected: readonly string[] = sample.labels[key] ?? [];
      for (const value of suggestions[key]) {
        assert.ok(expected.includes(value), sample.id);
        seen.add(value);
      }
    }
  }
  for (const value of ["web", "iot", "desktop", "api", "document", "source", "config"]) assert.ok(seen.has(value), value);
});

type Decision = { expected: readonly string[] | null; actual: readonly string[] };

// 每份有正例的文件只计一次。只猜中一项、额外多猜一项都不算整份匹配。
function scoreFiles(cases: Decision[]) {
  let positives = 0, exact = 0, multi = 0, multiExact = 0;
  for (const { expected, actual } of cases) {
    if (!expected?.length) continue;
    positives++;
    const match = actual.length === expected.length && expected.every((v) => actual.includes(v));
    if (match) exact++;
    if (expected.length > 1) {
      multi++;
      if (match) multiExact++;
    }
  }
  return { positives, exact, multi, multiExact };
}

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

const rate = (count: number, total: number) => total ? `${(100 * count / total).toFixed(1)}%` : "—";

test("多领域逐项计分，未知不计分，明确不适用计误报，错分和未给建议分别统计", () => {
  assert.deepEqual(score([
    { expected: ["mobile", "web"], actual: ["web"] },
    { expected: null, actual: ["web"] },
    { expected: [], actual: ["web"] },
    { expected: ["web"], actual: ["mobile"] },
    { expected: ["web"], actual: [] },
  ], "web"), { known: 4, tp: 1, fp: 1, fn: 2, abstain: 1 });
  assert.equal(rate(0, 0), "—");
  assert.equal(rate(0, 4), "0.0%");
});

test("按文件计分忽略顺序，部分命中、多选和空建议均不算整份匹配", () => {
  assert.deepEqual(scoreFiles([
    { expected: ["web", "mobile"], actual: ["mobile", "web"] },
    { expected: ["web", "mobile"], actual: ["mobile"] },
    { expected: ["web"], actual: ["mobile", "web"] },
    { expected: ["web"], actual: [] },
    { expected: ["web"], actual: ["web"] },
    { expected: null, actual: ["web"] },
    { expected: [], actual: [] },
  ]), { positives: 5, exact: 2, multi: 2, multiExact: 1 });
});

test("补充正例单独验证跨领域声明，更正一个领域后保留另一个领域的建议", async () => {
  // 固定留出组的多领域标注依赖模拟产品背景。另测文件自己声明适用范围，不回填留出组。
  for (const platforms of [["web", "android"], ["ios", "web"], ["ios", "android", "web"]]) {
    const expo = { name: "图书馆", slug: "library", platforms };
    const observed = await inspectAsset(Buffer.from(JSON.stringify({ expo })));
    assert.ok(observed);
    const initial = effectiveSelection(observed, {});
    assert.deepEqual(initial.domains, []);
    assert.deepEqual(initial.suggestions.domains, ["web", "mobile"]);
    const accepted = effectiveSelection(observed, { domains: { add: ["mobile"], remove: [] } });
    assert.deepEqual(accepted.domains, ["mobile"]);
    assert.deepEqual(accepted.suggestions, { ...initial.suggestions, domains: ["web"] });
    const excluded = effectiveSelection(observed, { domains: { add: [], remove: ["web"] } });
    assert.deepEqual(excluded.domains, []);
    assert.deepEqual(excluded.suggestions, { ...initial.suggestions, domains: ["mobile"] });
    assert.deepEqual(effectiveSelection(observed, {}), initial);
  }
});

function changes<T extends string>(expected: T[] | null, suggested: T[]) {
  return expected === null ? undefined : { add: [...expected], remove: suggested.filter((v) => !expected.includes(v)) };
}

test("模拟留出集分别评测建议和确定值，模拟更正不回填自动得分", async (t) => {
  const samples = await classificationSamples();
  checkSplit(samples);
  const held = samples.filter((row) => row.split === "留出");
  const results = [];
  const conflicts: string[] = [];
  for (const sample of held) {
    const observed = await inspectAsset(sample.bytes);
    assert.ok(observed, sample.id);
    const { suggestions, ...confirmed } = effectiveSelection(observed, {});
    const { domains, kinds, platforms } = sample.labels;
    assert.deepEqual(confirmed, { domains: [], kinds: [], platforms: [] }, sample.id);
    if (observed.evidence === "conflict") {
      conflicts.push(sample.id);
      assert.deepEqual(suggestions, confirmed, sample.id);
    }
    // 用已知标签演练用户补充或排除，未知维度保持原样。不能把校正后的结果算作识别命中。
    const corrected = effectiveSelection(observed, {
      domains: changes(domains, suggestions.domains),
      kinds: changes(kinds, suggestions.kinds),
      platforms: changes(platforms, suggestions.platforms),
    });
    for (const key of assetFacets) {
      const labels = sample.labels[key];
      assert.deepEqual(corrected[key], labels === null ? [] : [...labels].sort(), sample.id);
      assert.deepEqual(corrected.suggestions[key], labels === null ? suggestions[key] : [], sample.id);
    }
    results.push({ sample, suggestions, confirmed });
  }

  assert.deepEqual(conflicts.sort(), ["移动目录冲突", "说明和接口冲突"].sort());
  t.diagnostic(`模拟留出 ${held.length} 份，指纹 ${fingerprint}。不能替代独立人工标注。`);
  t.diagnostic("输出 | 分组 | 维度 | 分类 | 已知 | 正例 | 命中 | 误报 | 漏报 | 拒判 | 精确率 | 召回率 | 拒判率 | 模拟补改率");
  for (const output of ["suggestions", "confirmed"] as const) {
    const groups = output === "suggestions" ? ["全部", "结构", "归属", "边界"] : ["全部"];
    for (const group of groups) {
      const subset = results.filter(({ sample }) => group === "全部" || sample.group === group);
      for (const facet of assetFacets) {
        const cases = subset.map((r) => ({ expected: r.sample.labels[facet], actual: r[output][facet] }));
        if (group === "全部") {
          const { positives, exact, multi, multiExact } = scoreFiles(cases);
          const title = output === "suggestions" ? "建议" : "确定";
          const dimension = { domains: "领域", kinds: "资料类型", platforms: "平台" }[facet];
          const multiple = multi ? `${multiExact}/${multi}` : "无样本";
          t.diagnostic(`${title} · ${dimension} · 正例文件完全匹配 ${exact}/${positives} 份，其中多值文件 ${multiple}`);
        }
        for (const value of categories[facet]) {
          const { known, tp, fp, fn, abstain } = score(cases, value);
          const positives = tp + fn;
          if (group === "全部") assert.ok(positives && known > positives, assetCategoryNames[value]);
          if (output === "suggestions" && group === "全部" && facet === "platforms" && manualOnlyPlatforms.has(value)) {
            assert.equal(tp, 0, `${assetCategoryNames[value]} 暂无自动识别规则，不得虚构自动命中`);
            assert.equal(fp, 0, `${assetCategoryNames[value]} 暂无自动识别规则，不得产生误报`);
            assert.equal(abstain, positives, `${assetCategoryNames[value]} 暂无自动识别规则，应保守拒判留给人工标注`);
          }
          if (group !== "全部" && !positives && !fp) continue;
          t.diagnostic([output === "suggestions" ? "建议" : "确定", group, facet, assetCategoryNames[value],
            known, positives, tp, fp, fn, abstain, rate(tp, tp + fp), rate(tp, positives),
            rate(abstain, positives), rate(fp + fn, known)].join(" | "));
        }
      }
    }
  }
});
