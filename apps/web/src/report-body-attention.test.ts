import assert from "node:assert/strict";
import test from "node:test";
import {
  disposedFindingLabel,
  formatCurrentDispositionLabel,
  projectTaskReportBody,
} from "./report-body-attention";

const SAMPLE_REPORT = `# 安全评估报告

总览：本次共确认 3 条漏洞，另有 1 条已排除、1 条未证实、1 条未自动验证。

## 已确认问题

### web

#### [high] 仍待处理的 SQL 注入
- Finding ID：f-active-1
- 摘要：未处置，必须保留在主阅读区

#### [medium] 已被归档的历史 XSS
- Finding ID：f-archived-1
- 摘要：报告快照内为已确认，当前已归档

#### [low] 未知处置状态的漏洞
- Finding ID: f-unknown-1
- 摘要：处置状态缺失或未知，绝不视为已处置

### api

#### [high] 已确认误报的 SSRF
- Finding ID：f-fp-1
- 摘要：报告快照内为已确认，当前确认误报

## 已排除

### [medium] 已排除问题
- Finding ID：f-refuted-1

## 未证实

### [low] 证据不足问题
- Finding ID：f-inconclusive-1

## 待人工确认 / 验证限制

### [high] 需人工复核问题
- Finding ID：f-human-1

## 未自动验证（严重度策略）

### [info] 低危跳过项
- Finding ID：f-excluded-1

## 范围与覆盖

\`\`\`json
{
  "note": "代码块中的 ## 已排除 不得触发章节切分"
}
\`\`\`
`;

test("projectTaskReportBody folds only explicitly disposed findings and historical appendix sections", () => {
  const dispositions = new Map<string, string | null | undefined>([
    ["f-active-1", "open"],
    ["f-archived-1", "archived"],
    ["f-fp-1", "rejected_fp"],
    ["f-unknown-1", "some_unknown_future_state"],
  ]);

  const result = projectTaskReportBody(SAMPLE_REPORT, dispositions);
  assert.equal(result.hasFoldedContent, true);
  assert.equal(result.rawMarkdown, SAMPLE_REPORT);

  // 主阅读区保留未处置项、未知状态项、待人工确认与范围覆盖（含代码块内 ## ）
  assert.ok(result.primaryMarkdown.includes("f-active-1"));
  assert.ok(result.primaryMarkdown.includes("f-unknown-1"));
  assert.ok(result.primaryMarkdown.includes("## 待人工确认 / 验证限制"));
  assert.ok(result.primaryMarkdown.includes("代码块中的 ## 已排除 不得触发章节切分"));

  // 已归档与确认误报的条目从主阅读区移出，且空的 ### api 标题同步省略
  assert.equal(result.primaryMarkdown.includes("f-archived-1"), false);
  assert.equal(result.primaryMarkdown.includes("f-fp-1"), false);
  assert.equal(result.primaryMarkdown.includes("### api"), false);

  // 折叠桶精确记录两类条目，标签清晰
  assert.deepEqual(
    result.disposedFindings.map((item) => ({ id: item.findingId, disposition: item.disposition, label: disposedFindingLabel(item.disposition) })),
    [
      { id: "f-archived-1", disposition: "archived", label: "已归档" },
      { id: "f-fp-1", disposition: "rejected_fp", label: "确认误报" },
    ],
  );
  assert.deepEqual(
    result.historicalAppendix.map((sec) => sec.id),
    ["refuted", "inconclusive", "excluded"],
  );
});

test("projectTaskReportBody leaves confirmed findings untouched when disposition map is missing or empty", () => {
  const result = projectTaskReportBody(SAMPLE_REPORT);
  assert.equal(result.disposedFindings.length, 0);
  assert.ok(result.primaryMarkdown.includes("f-archived-1"));
  assert.ok(result.primaryMarkdown.includes("f-fp-1"));
  assert.equal(result.historicalAppendix.length, 3);
});

test("projectTaskReportBody keeps a concise hint when all confirmed findings are currently disposed", () => {
  const md = `# 报告

## 已确认问题

### web

#### [high] 全部已归档
- Finding ID：f-only-1
`;
  const result = projectTaskReportBody(md, new Map([["f-only-1", "archived"]]));
  assert.equal(result.disposedFindings.length, 1);
  assert.equal(result.disposedUniqueCount, 1);
  assert.ok(result.primaryMarkdown.includes("报告生成时的 1 条已确认漏洞当前均已人工处置"));
  assert.equal(result.primaryMarkdown.includes("f-only-1"), false);
});

test("projectTaskReportBody tracks opposite current dispositions in appendix and keeps unknown as null", () => {
  const result = projectTaskReportBody(
    SAMPLE_REPORT,
    new Map<string, string | null | undefined>([
      ["f-fp-1", "rejected_fp"],
      ["f-refuted-1", "open"],
    ]),
  );
  const refuted = result.historicalAppendix.find((sec) => sec.id === "refuted");
  const inconclusive = result.historicalAppendix.find((sec) => sec.id === "inconclusive");
  assert.deepEqual(refuted?.currentDispositions, [{ findingId: "f-refuted-1", disposition: "open" }]);
  assert.equal(formatCurrentDispositionLabel(refuted?.currentDispositions[0]?.disposition), "待处理");
  assert.deepEqual(inconclusive?.currentDispositions, [{ findingId: "f-inconclusive-1", disposition: null }]);
  assert.equal(formatCurrentDispositionLabel(inconclusive?.currentDispositions[0]?.disposition), "未知");
  assert.equal(result.rawMarkdown, SAMPLE_REPORT);
});

test("projectTaskReportBody preserves duplicate finding blocks with unique keys and deduplicated count", () => {
  const md = `# 报告

## 已确认问题

### web

#### [high] 首次出现
- Finding ID：f-dup-1

#### [high] 重复出现
- Finding ID：f-dup-1
`;
  const result = projectTaskReportBody(md, new Map([["f-dup-1", "rejected_fp"]]));
  assert.equal(result.disposedFindings.length, 2);
  assert.equal(result.disposedUniqueCount, 1);
  assert.deepEqual(result.disposedFindings.map((item) => item.blockKey), ["f-dup-1#1", "f-dup-1#2"]);
  assert.ok(result.primaryMarkdown.includes("1 个唯一漏洞（2 条记录）"));
  assert.equal(result.rawMarkdown, md);
});

test("projectTaskReportBody never folds prose containing disposed words without structured Finding ID match", () => {
  const md = `# 报告

## 已确认问题

### web

#### [high] 正文提到已归档与确认误报
- 摘要：该漏洞讨论中曾提及已归档和误报字样，但没有结构化 Finding ID。
`;
  const result = projectTaskReportBody(md, new Map([["f-other", "archived"]]));
  assert.equal(result.disposedFindings.length, 0);
  assert.equal(result.disposedUniqueCount, 0);
  assert.equal(result.hasFoldedContent, false);
  assert.equal(result.primaryMarkdown, md);
});
