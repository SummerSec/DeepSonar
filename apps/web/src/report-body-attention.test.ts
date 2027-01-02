import assert from "node:assert/strict";
import test from "node:test";
import { projectPlanGaps, withPlanGapReport, type PlanGapReport } from "../../scheduler/src/domains/plan-protocol/gap-projection.js";
import { goalReportMarkdown } from "../../scheduler/src/report-outcome-projection.js";
import { contractedReport, emptyAuditReport, reportMetadata } from "../test/report-projection.fixture.js";
import { nativeTaskReport } from "./report-projection-data";
import { projectTaskOutcomeReport } from "../../scheduler/src/task-outcome-report.js";
import {
  disposedFindingLabel,
  formatCurrentDispositionLabel,
  projectTaskReportBody,
} from "./report-body-attention";

const outcome = projectTaskOutcomeReport({
  projectId: "project", canvasId: "canvas", canvasExists: true, canvasContract: null, findings: [], availableEvidenceRefs: [],
});
const plan: PlanGapReport = {
  v: 1, scope: "canvas_plan_audits", truncated: true, limit: 1,
  entries: [projectPlanGaps("job-2097", { plan_protocol: {
    v: 1, source: "submit_plan", raw: null, trimmed: null, trim_reasons: [], result: null,
    termination_reason: "原文保留 submit_plan 和 ```", updated_at: "2026-12-30T12:00:00Z",
  } })],
};
const review = goalReportMarkdown(outcome, [], { risk: "技术证据必须可读" });
const conclusion = "## 结论\n\n保留结论与下一步。";
const nativeReport = reportMetadata({ task_outcome: outcome });
const noReview = reportMetadata({});

for (const canvas of [true, false]) {
  test(`#2097 非空计划和${canvas ? "画布契约" : "仅来源契约"}：可选可信区不妨碍折叠`, () => {
    const { markdown, report, review, plan } = contractedReport(canvas);
    const digest = review.source_contracts[0].task_contract_sha256;
    assert.equal(review.mode, "contracted");
    assert.match(digest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(review.task_contract_sha256, canvas ? digest : null);
    assert.equal(review.current_canvas_contract_sha256, canvas ? digest : null);
    assert.equal(review.findings[0].task_contract_sha256, digest);
    assert.equal(review.task_results?.[0].task_contract_sha256, digest);
    assert.ok((canvas ? review.criteria : review.source_contracts[0].criteria)?.length);
    const audit = plan.entries[0].audit;
    assert.ok(audit?.completion && audit.tasks.length && audit.criteria.length);
    assert.match(audit.source_sha256, /^[a-f0-9]{64}$/);
    assert.match(audit.plan_sha256!, /^[a-f0-9]{64}$/);
    const result = projectTaskReportBody(markdown, undefined, report);
    assert.deepEqual(result.details.map(d => d.id), ["review", "audit"]);
    assert.deepEqual(result.details.map(d => d.json), [review, plan].map(data => JSON.stringify(data, null, 2)));
    assert.match(result.primaryMarkdown, /风险仍待核对[\s\S]*已声明数值[\s\S]*去重后的交付项目[\s\S]*本轮读取的项目知识[\s\S]*计划审计详情[\s\S]*引用的共享资产[\s\S]*交付清单.txt/);
    assert.doesNotMatch(result.primaryMarkdown, /canvas_plan_audits|goal_assessment/);
    assert.equal(result.rawMarkdown, markdown);
  });
}

test("#2097 契约摘要不能省略前缀，计划摘要不能带前缀", () => {
  const { markdown, report, review, plan } = contractedReport();
  const raw = review.task_contract_sha256!.slice("sha256:".length);
  const invalid = { ...report.summary_json.task_outcome, task_contract_sha256: raw };
  assert.equal(nativeTaskReport.safeParse({ ...report, summary_json: { ...report.summary_json, task_outcome: invalid } }).success, false);
  for (const patch of [
    { task_contract_sha256: raw }, { current_canvas_contract_sha256: raw },
    { source_contracts: [{ ...review.source_contracts[0], task_contract_sha256: raw }] },
    { findings: [{ ...review.findings[0], task_contract_sha256: raw }] },
    { task_results: [{ ...review.task_results![0], task_contract_sha256: raw }] },
  ]) {
    const text = markdown.replace(JSON.stringify(review, null, 2), JSON.stringify({ ...review, ...patch }, null, 2));
    assert.equal(projectTaskReportBody(text, undefined, report).primaryMarkdown, text);
  }
  for (const key of ["source_sha256", "plan_sha256"]) {
    const text = markdown.replace(`"${key}": "`, `"${key}": "sha256:`);
    assert.notEqual(text, markdown);
    const result = projectTaskReportBody(text, undefined, report);
    assert.deepEqual(result.details.map(d => d.id), ["review"]);
    assert.ok(result.primaryMarkdown.includes(plan.scope));
  }
});

test("#2097 无评审、无附注的空审计只改展示文案，不生成折叠项", () => {
  const { markdown, report } = emptyAuditReport();
  assert.match(markdown, /confirmed[\s\S]*unknown——done\/complete/);
  const result = projectTaskReportBody(markdown, undefined, report);
  assert.equal(result.hasFoldedContent, false);
  assert.match(result.primaryMarkdown, /SARIF 仅包含已确认的漏洞[\s\S]*没有可用的计划审计记录/);
  assert.doesNotMatch(result.primaryMarkdown, /confirmed|unknown|done\/complete/);
  assert.equal(result.rawMarkdown, markdown);
  assert.equal(projectTaskReportBody(markdown).primaryMarkdown, markdown);
});

for (const [name, audit, expected] of [
  ["目标评审", undefined, [outcome]],
  ["评审和审计", plan, [outcome, plan]],
] as const) {
  test(`#2097 ${name}：只收起完整的系统 JSON，保留风险、截断提示和技术证据`, () => {
    const markdown = withPlanGapReport({ trusted: review }, audit);
    const result = projectTaskReportBody(markdown, undefined, nativeReport);
    assert.equal(result.hasFoldedContent, true);
    assert.equal(result.rawMarkdown, markdown);
    assert.match(result.primaryMarkdown, /下一步/);
    assert.doesNotMatch(result.primaryMarkdown, /canvas_plan_audits|goal_assessment|satisfied|confirmed|eligible/);
    if (audit) {
      assert.match(result.primaryMarkdown, /覆盖不完整/);
      assert.match(result.primaryMarkdown, /来源：直接提交的计划/);
      assert.match(result.primaryMarkdown, /原文保留 submit_plan/);
      assert.doesNotMatch(result.primaryMarkdown, /unknown|done\/complete/);
    }
    assert.match(result.primaryMarkdown, /技术证据必须可读/);
    assert.deepEqual(result.details.map((item) => item.json), expected.map((data) => JSON.stringify(data, null, 2)));
  });
}

test("#2097 已核实的空计划只保留中文说明，不生成空详情", () => {
  const markdown = withPlanGapReport({ trusted: review }, { ...plan, entries: [] });
  const result = projectTaskReportBody(markdown, undefined, nativeReport);
  assert.deepEqual(result.details.map(detail => detail.id), ["review"]);
  assert.match(result.primaryMarkdown, /没有可用的计划审计记录/);
  assert.doesNotMatch(result.primaryMarkdown, /unknown|done\/complete/);
  assert.equal(result.rawMarkdown, markdown);
  assert.equal(projectTaskReportBody(markdown).primaryMarkdown, markdown);
});

test("#2097 普通报告、正文同名标题、围栏内示例和残缺数据不折叠", () => {
  const generated = withPlanGapReport({ trusted: conclusion }, plan);
  const sameTitle = generated.slice(generated.indexOf("### 详细审计数据"));
  for (const markdown of [
    conclusion, `${conclusion}\n\n${sameTitle}`, `${conclusion}\n\n${review}`,
    `~~~~\n${generated}\n~~~~`, generated.replace("canvas_plan_audits", "other"),
    generated.replace(sameTitle, `~~~~\n\n${sameTitle}\n~~~~`),
    generated.slice(0, -1), generated.replace('"v": 1', '"v":'),
  ]) {
    const result = projectTaskReportBody(markdown);
    assert.equal(result.hasFoldedContent, false);
    assert.equal(result.primaryMarkdown, markdown);
  }
  const tail = `${sameTitle}\n\n${generated}\n\n结尾风险`;
  const body = `${generated}\n\n${tail}`;
  assert.equal(projectTaskReportBody(body, undefined, noReview).primaryMarkdown, body);
});

test("#2097 没有来源、历史导入及未绑定的报告，即使全文相同也保留数据", () => {
  const markdown = withPlanGapReport({ trusted: review }, plan);
  for (const report of [undefined, noReview, { ...nativeReport, report_job_id: null },
    { ...nativeReport, input_uri: "archive:sha256:history", summary_json: { ...nativeReport.summary_json, import_origin: {} } },
    { ...nativeReport, summary_json: { ...nativeReport.summary_json, asset_citations_recorded: false } },
  ]) {
    const result = projectTaskReportBody(markdown, undefined, report);
    assert.equal(result.details.length, 0);
    assert.equal(result.primaryMarkdown, markdown);
  }
});

test("#2097 审计条目、必填字段、枚举或围栏不完整时保留原文", () => {
  const markdown = withPlanGapReport({ trusted: review }, plan);
  const entry = plan.entries[0];
  for (const data of [
    { ...plan, entries: [{}] }, { ...plan, entries: [{ ...entry, job_id: "" }] },
    { ...plan, entries: [{ ...entry, availability: "other" }] }, { ...plan, entries: [{ ...entry, audit: {} }] },
    { ...plan, truncated: undefined }, { ...plan, limit: undefined },
  ]) {
    const text = markdown.replace(JSON.stringify(plan, null, 2), JSON.stringify(data, null, 2));
    const result = projectTaskReportBody(text, undefined, nativeReport);
    assert.equal(result.details.length, 1);
    assert.ok(result.primaryMarkdown.includes(JSON.stringify(data, null, 2)));
  }
  for (const data of [{ ...outcome, goal_assessment: "done" }, { ...outcome, mode: "invalid-mode" },
    { ...outcome, submission_eligibility: "yes" }, { ...outcome, findings: [{}] }, { ...outcome, truncated: undefined },
    { ...outcome, criteria: [{ id: "c", assessment: "done" }] }, { ...outcome, contract_basis: undefined },
  ]) {
    const text = review.replace(JSON.stringify(outcome, null, 2), JSON.stringify(data, null, 2));
    assert.equal(projectTaskReportBody(text, undefined, nativeReport).primaryMarkdown, text);
  }
  for (const text of [markdown.slice(0, -1), markdown + "json", markdown.replace('"v": 1', '"v":')]) {
    assert.match(projectTaskReportBody(text, undefined, nativeReport).primaryMarkdown, /canvas_plan_audits/);
  }
});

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
