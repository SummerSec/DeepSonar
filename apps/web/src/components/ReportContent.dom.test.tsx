import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { api } from "../api";
import { ReportContent, ReportDownloads } from "./ReportContent";
import { finalizeTaskReportMarkdown, type ReportInput } from "../../../scheduler/src/report.js";
import { projectTaskOutcomeReport } from "../../../scheduler/src/task-outcome-report.js";
import { projectPlanGaps, withPlanGapReport } from "../../../scheduler/src/domains/plan-protocol/gap-projection.js";
import { contractedReport, emptyAuditReport, reportMetadata as metadata } from "../../test/report-projection.fixture.js";
import { extractMarkdownHeadings } from "./interactions/ScrollSpyToc";

function setupDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1/" });
  const prev = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return {
    rootEl: dom.window.document.getElementById("root")!,
    cleanup: () => {
      Object.assign(globalThis, prev);
      dom.window.close();
    },
  };
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes(text));
}

function reportInput(): ReportInput {
  const task = { canvas_id: "c", project_id: "p", title: "技术证据保留在正文", goal: "核对结果", kind: "standard", effective_finding_protocol: null } as const;
  return {
    task,
    task_outcome: projectTaskOutcomeReport({
      projectId: task.project_id, canvasId: task.canvas_id, canvasExists: true, canvasContract: null, findings: [], availableEvidenceRefs: [],
    }),
    plan_gaps: { v: 1, scope: "canvas_plan_audits", entries: [projectPlanGaps("job-2097-```-<img>", {})], truncated: false, limit: 32 },
    statistics: { findings_total: 0, confirmed_count: 0, needs_human_count: 0, refuted_count: 0, inconclusive_count: 0, excluded_count: 0, confirmed_by_severity: {} },
    findings: [], confirmed_findings: [], needs_human_findings: [], refuted_findings: [], inconclusive_findings: [], excluded_findings: [],
    seed_findings: [], scope_and_coverage: {}, evidence: [],
  };
}

const interactiveReport = 'root = ReportDocument("快照交互报告", "本次报告", "high", "需要核对记录。", [metrics])\nmetrics = MetricGrid([{label: "待核对记录", value: "1", tone: "neutral"}])';

function captureClipboard(t: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let copied = "";
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied = text; } } });
  t.after(() => {
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  });
  return () => copied;
}

test("#2097 带契约和计划的任务报告原位展开两类数据，完整原文与下载字节不变", async (t) => {
  const { input, markdown, report } = contractedReport();
  const copied = captureClipboard(t);
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/citations")) return Response.json({ recorded: true, items: [] });
    reads.push(url);
    return new Response(markdown, { headers: { "Content-Type": "text/markdown" } });
  });
  const createURL = t.mock.method(URL, "createObjectURL");
  const click = t.mock.method(window.HTMLAnchorElement.prototype, "click", () => {});
  try {
    await act(async () => {
      root.render(<><ReportContent reportId="r2097" reportKind="task_report" taskReport={report} /><ReportDownloads reportId="r2097" /></>);
    });
    assert.equal(findButton(rootEl, "聚焦正文")?.getAttribute("aria-pressed"), "true");
    const view = rootEl.querySelector<HTMLElement>(".markdown-view")!;
    await act(async () => view.querySelector<HTMLButtonElement>('[aria-label="复制 Markdown 原文"]')!.click());
    assert.equal(copied(), markdown);
    await act(async () => findButton(view, "原文")!.click());
    assert.ok(view.querySelector("pre")?.textContent === markdown);
    await act(async () => findButton(view, "渲染")!.click());
    assert.match(rootEl.textContent!, /目标评审[\s\S]*下一步[\s\S]*技术证据保留在正文[\s\S]*风险仍待核对[\s\S]*已声明数值[\s\S]*本轮读取的项目知识[\s\S]*目标与缺口[\s\S]*交付清单.txt/);
    assert.doesNotMatch(rootEl.textContent!, /goal_assessment|canvas_plan_audits|\b(?:satisfied|confirmed|eligible)\b/);
    for (const [label, data] of [["评审状态", input.task_outcome], ["计划审计", input.plan_gaps]] as const) {
      const button = findButton(rootEl, label);
      assert.ok(button);
      const json = JSON.stringify(data, null, 2);
      button.focus();
      for (const open of [true, false, true, false]) {
        assert.equal(button.getAttribute("aria-expanded"), String(!open));
        await act(async () => button.click());
        assert.equal(document.activeElement, button);
        assert.equal(button.getAttribute("aria-expanded"), String(open));
        assert.equal([...rootEl.querySelectorAll("pre")].some((el) => el.textContent === json), open);
        if (open && label === "评审状态") assert.match(rootEl.textContent!, /判据是否满足以有效评审为准/);
        assert.equal(rootEl.querySelector("img"), null);
      }
    }
    await act(async () => findButton(rootEl, "下载 Markdown")!.click());
    assert.deepEqual(reads, ["/api/reports/r2097/markdown", "/api/reports/r2097/markdown"]);
    assert.equal(click.mock.callCount(), 1);
    const [blob] = createURL.mock.calls[0].arguments;
    assert.ok(blob instanceof Blob);
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), new TextEncoder().encode(markdown));
    await act(async () => findButton(rootEl, "完整原文")!.click());
    assert.equal(findButton(rootEl, "评审状态"), undefined);
    assert.match(rootEl.textContent!, /goal_assessment[\s\S]*canvas_plan_audits/);
    await act(async () => findButton(rootEl.querySelector<HTMLElement>(".markdown-view")!, "原文")!.click());
    assert.equal(rootEl.querySelector("pre")?.textContent, markdown);
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

test("#2097 无评审和附注时空审计显示中文，原文仍保留冻结内容", async (t) => {
  const { markdown, report } = emptyAuditReport();
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  t.mock.method(api, "reportCitations", async () => ({ recorded: true, items: [] }));
  t.mock.method(api, "reportMarkdown", async () => markdown);
  try {
    await act(async () => root.render(<ReportContent reportId={report.id} reportKind="task_report" taskReport={report} />));
    assert.equal(rootEl.querySelectorAll(".attn-bucket-toggle, .rpt-body-attn-bar").length, 0);
    assert.match(rootEl.textContent!, /风险仍待核对[\s\S]*没有可用的计划审计记录/);
    assert.doesNotMatch(rootEl.textContent!, /confirmed|unknown|done\/complete/);
    await act(async () => findButton(rootEl, "原文")!.click());
    assert.equal(rootEl.querySelector("pre")?.textContent, markdown);
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

test("#2097 交互报告切换聚焦时原文和复制直接读取冻结正文，摘要包含两种详情", async (t) => {
  const { report: taskReport, markdown } = contractedReport();
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  t.mock.method(api, "reportCitations", async () => ({ recorded: true, items: [] }));
  t.mock.method(api, "reportMarkdown", async () => markdown);
  const copied = captureClipboard(t);
  try {
    await act(async () => root.render(<ReportContent reportId="other" reportKind="task_report" taskReport={taskReport} />));
    assert.ok(!rootEl.querySelector(".attn-bucket-toggle"));
    assert.match(rootEl.textContent!, /goal_assessment[\s\S]*canvas_plan_audits/);
    t.mock.method(api, "reportOpenUI", async () => interactiveReport);
    await act(async () => root.render(<ReportContent reportId="r2097" reportKind="task_report" taskReport={taskReport} hasOpenUI />));
    assert.match(rootEl.textContent!, /聚焦正文默认收起：评审状态详情 · 计划审计详情/);
    await act(async () => findButton(rootEl, "切换到 Markdown 聚焦视图")!.click());
    const view = rootEl.querySelector<HTMLElement>(".markdown-view")!;
    assert.equal(view.querySelectorAll(".attn-bucket-toggle").length, 2);
    await act(async () => view.querySelector<HTMLButtonElement>('[aria-label="复制 Markdown 原文"]')!.click());
    await act(async () => findButton(view, "原文")!.click());
    assert.deepEqual([copied() === markdown, view.querySelector("pre")?.textContent === markdown], [true, true], "聚焦时复制和源码都必须是冻结原文");
    await act(async () => findButton(view, "渲染")!.click());
    assert.match(rootEl.querySelector(".rpt-body-attn-summary")!.textContent!, /默认已收起：评审状态详情 · 计划审计详情/);
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

for (const failure of ["读取失败", "格式错误"]) {
  test(`#2097 交互报告${failure}时仍使用同一个聚焦视图`, async (t) => {
    const input = reportInput();
    const { markdown } = finalizeTaskReportMarkdown(input, "");
    const { rootEl, cleanup } = setupDom();
    const root = createRoot(rootEl);
    t.mock.method(api, "reportCitations", async () => ({ recorded: true, items: [] }));
    t.mock.method(api, "reportMarkdown", async () => markdown);
    t.mock.method(api, "reportOpenUI", async () => {
      if (failure === "读取失败") throw new Error("读取失败");
      return "无效格式";
    });
    try {
      await act(async () => root.render(<ReportContent reportId="r2097" reportKind="task_report" taskReport={metadata(input)} hasOpenUI />));
      assert.ok(rootEl.querySelector('[role="alert"]'));
      assert.equal(rootEl.querySelectorAll(".attn-bucket-toggle").length, 2);
      assert.doesNotMatch(rootEl.textContent!, /交互式报告显示完整快照|canvas_plan_audits|goal_assessment/);
      await act(async () => findButton(rootEl, "完整原文")!.click());
      assert.match(rootEl.textContent!, /goal_assessment[\s\S]*canvas_plan_audits/);
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });
}

test("#2097 无计划的模型正文即使复刻完整审计节也不能折叠或改写", async (t) => {
  const input = reportInput();
  const tail = withPlanGapReport({ trusted: "首段风险仍在。", untrusted: "正文末尾\n\n~~~json\n未闭合" }, input.plan_gaps);
  delete input.task_outcome;
  delete input.plan_gaps;
  const { markdown } = finalizeTaskReportMarkdown(input, tail);
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  t.mock.method(api, "reportCitations", async () => ({ recorded: true, items: [] }));
  t.mock.method(api, "reportMarkdown", async () => markdown);
  try {
    await act(async () => root.render(<ReportContent reportId="r2097" reportKind="task_report" taskReport={metadata(input)} />));
    assert.ok(!rootEl.querySelector(".attn-bucket-toggle"), "模型自述不能生成系统折叠控件");
    assert.match(rootEl.textContent!, /结论[\s\S]*下一步[\s\S]*首段风险仍在[\s\S]*canvas_plan_audits[\s\S]*正文末尾[\s\S]*未闭合/);
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

for (const fence of ["````", "~~~", "```", "未闭合"]) {
  test(`#2097 确定性报告前置围栏 ${fence}：目录、展示与折叠一致，刷新处置状态保留展开和焦点`, async (t) => {
    const input = reportInput();
    input.task_outcome = undefined;
    const sample = fence === "未闭合" ? "~~~~\n### 示例标题" : `${fence}txt\n${fence === "```" ? "~~~" : "```"}\n${fence}尾随文字\n### 示例标题\n${fence}${fence[0]}`;
    const finding = {
      id: "active", title: "保留风险", profile: "web", severity: "high", summary: `原文\n${sample}`, verify_status: "confirmed",
      category: null, tags: [], evidence_refs: [], scoring: null, location: null, final_verification_round: null,
      review_evidence: [], test_evidence: [], limitations: [], verification_policy: null,
    };
    input.confirmed_findings = input.findings = [{ ...finding, id: "old", title: "稍后归档", summary: "保留证据" }, finding];
    input.statistics.confirmed_count = input.statistics.findings_total = 2;
    const { markdown } = finalizeTaskReportMarkdown(input, "");
    const { rootEl, cleanup } = setupDom();
    const root = createRoot(rootEl);
    t.mock.method(api, "reportCitations", async () => ({ recorded: true, items: [] }));
    t.mock.method(api, "reportMarkdown", async () => markdown);
    const render = (status: string) => act(async () => root.render(<ReportContent reportId="r2097" reportKind="task_report" taskReport={metadata(input)}
      scrollContainer={null} findingDispositions={new Map([["old", status]])} />));
    try {
      await render("open");
      const body = rootEl.querySelector(".markdown-view-body")!;
      const button = body.querySelector<HTMLButtonElement>(".attn-bucket-toggle");
      assert.match(body.textContent!, /保留风险/);
      if (fence === "未闭合") {
        assert.ok(!button);
        assert.match(body.textContent!, /canvas_plan_audits/);
      } else {
        assert.ok(button, "详情不能与按钮同时消失");
        assert.doesNotMatch(body.textContent!, /\bconfirmed\b/);
        assert.match(body.textContent!, /SARIF 仅包含已确认的漏洞/);
        assert.ok(!extractMarkdownHeadings(markdown).some(({ text }) => text === "示例标题"));
        assert.ok(![...body.querySelectorAll("[id]")].some((el) => el.textContent === "示例标题"));
        button.focus();
        await act(async () => button.click());
        const pre = body.querySelector<HTMLPreElement>(".attn-bucket-body pre")!;
        assert.equal(pre.textContent, JSON.stringify(input.plan_gaps, null, 2));
        pre.scrollTop = 80;
        await render("archived");
        assert.ok(document.activeElement === button, "刷新时丢失焦点");
        assert.equal(button.getAttribute("aria-expanded"), "true");
        assert.ok(body.querySelector(".attn-bucket-body pre") === pre);
        assert.equal(pre.scrollTop, 80);
      }
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });
}

const SAMPLE_MD = `# 任务总报告

## 已确认问题

### web

#### [high] 待修复 SQLi
- Finding ID：f-open
- 摘要：仍需关注

#### [low] 已确认误报 XSS
- Finding ID：f-fp
- 摘要：快照中已确认，当前已标误报

#### [medium] 缺失状态项
- Finding ID：f-missing
- 摘要：缺失处置状态不得被折叠

## 已排除

### [medium] 自动排除项
- Finding ID：f-refuted

## 待人工确认 / 验证限制

### [high] 需人工确认项
- Finding ID：f-human
`;

test("ReportContent folds disposed findings and historical appendix by default, separates snapshot time, expands on demand, and clears content on 403", async () => {
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  const origCitations = api.reportCitations;
  const origMarkdown = api.reportMarkdown;
  const dispositions = new Map<string, string | null | undefined>([
    ["f-open", "open"],
    ["f-fp", "rejected_fp"],
  ]);

  let deny = false;
  api.reportCitations = async () => {
    if (deny) {
      throw Object.assign(new Error("Forbidden"), { status: 403 });
    }
    return { recorded: true, items: [] } as Awaited<ReturnType<typeof api.reportCitations>>;
  };
  api.reportMarkdown = async () => {
    if (deny) {
      throw Object.assign(new Error("Forbidden"), { status: 403 });
    }
    return SAMPLE_MD;
  };

  try {
    await act(async () => {
      root.render(React.createElement(ReportContent, {
        reportId: "rpt-1",
        reportKind: "task_report",
        snapshotAt: "2026-12-20T10:00:00Z",
        findingDispositions: dispositions,
      }));
    });
    // 等待 async effect 完成
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });

    // 主区保留未处置项、缺失处置状态项与待人工确认
    assert.ok(rootEl.textContent?.includes("f-open"));
    assert.ok(rootEl.textContent?.includes("f-missing"));
    assert.ok(rootEl.textContent?.includes("待人工确认 / 验证限制"));
    // 明确区分历史快照与当前人工处置状态
    assert.ok(rootEl.textContent?.includes("冻结的历史快照"));
    assert.ok(rootEl.textContent?.includes("当前人工处置状态按最新记录折叠"));
    // 默认收起当前已人工处置与历史附注
    assert.equal(rootEl.textContent?.includes("f-fp"), false);
    assert.equal(rootEl.textContent?.includes("f-refuted"), false);

    // 展开已处置桶
    await act(async () => { findButton(rootEl, "当前已人工处置")?.click(); });
    assert.ok(rootEl.textContent?.includes("f-fp"));
    assert.ok(rootEl.textContent?.includes("确认误报"));
    assert.ok(rootEl.textContent?.includes("快照内仍为已确认"));

    // 展开历史附注桶
    await act(async () => { findButton(rootEl, "报告历史附注")?.click(); });
    assert.ok(rootEl.textContent?.includes("f-refuted"));
    assert.ok(rootEl.textContent?.includes("自动化验证已排除 · 报告历史快照"));

    // 切换完整原文：原始正文全部显示且折叠桶卸载
    await act(async () => { findButton(rootEl, "完整原文")?.click(); });
    assert.ok(rootEl.textContent?.includes("f-fp"));
    assert.ok(rootEl.textContent?.includes("f-refuted"));
    assert.equal(findButton(rootEl, "当前已人工处置"), undefined);

    // 模拟 403 权限撤销：切换 reportId 触发重取后旧正文与引用全部清空
    deny = true;
    await act(async () => {
      root.render(React.createElement(ReportContent, {
        reportId: "rpt-2",
        reportKind: "task_report",
        snapshotAt: "2026-12-20T10:00:00Z",
        findingDispositions: dispositions,
      }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    assert.equal(rootEl.textContent?.includes("f-open"), false);
    assert.equal(rootEl.textContent?.includes("f-fp"), false);
    assert.ok(rootEl.querySelector("[role='alert']"));
  } finally {
    api.reportCitations = origCitations;
    api.reportMarkdown = origMarkdown;
    await act(async () => { root.unmount(); });
    cleanup();
  }
});

test("ReportContent shows opposite historical vs current states, deduplicates repeated Finding ID counts, and explains OpenUI interactive scope", async () => {
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  const origCitations = api.reportCitations;
  const origMarkdown = api.reportMarkdown;
  const origOpenUI = api.reportOpenUI;
  const origConsoleError = console.error;
  const consoleErrors: string[] = [];
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args.map(String).join(" "));
  };

  const md = `# 复核报告

## 已确认问题

### web

#### [high] 重复误报项第一次
- Finding ID：f-dup

#### [high] 重复误报项第二次
- Finding ID：f-dup

#### [medium] 文本里提到已归档但无 ID
- 摘要：正文提到已归档与确认误报字样，不得据此推断人工状态

## 已排除

### [high] 快照排除但当前待处理
- Finding ID：f-reopened

## 未证实

### [medium] 快照未证实且当前未知
- Finding ID：f-unknown-now
`;
  const dispositions = new Map<string, string | null | undefined>([
    ["f-dup", "rejected_fp"],
    ["f-reopened", "open"],
  ]);

  api.reportCitations = async () => ({ recorded: true, items: [] } as Awaited<ReturnType<typeof api.reportCitations>>);
  api.reportMarkdown = async () => md;
  api.reportOpenUI = async () => interactiveReport;

  try {
    await act(async () => {
      root.render(React.createElement(ReportContent, {
        reportId: "rpt-openui-1",
        hasOpenUI: true,
        reportKind: "task_report",
        snapshotAt: "2026-12-20T10:00:00Z",
        findingDispositions: dispositions,
      }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });

    // 默认处于 interactive 视图时明确说明范围边界并提供切换按钮
    assert.match(rootEl.textContent!, /交互式报告显示完整快照。聚焦正文默认收起：当前已人工处置 1 个唯一漏洞/);
    const switchBtn = findButton(rootEl, "切换到 Markdown 聚焦视图");
    assert.ok(switchBtn);

    // 切换到 Markdown 聚焦视图
    await act(async () => { switchBtn.click(); });
    assert.ok(rootEl.textContent?.includes("文本里提到已归档但无 ID"));
    assert.ok(rootEl.textContent?.includes("默认已收起：当前已人工处置 1 个唯一漏洞（2 条记录）"));
    assert.equal(rootEl.textContent?.includes("重复误报项第一次"), false);

    // 展开已人工处置桶：保留全部两条原块，无 duplicate key 告警
    await act(async () => { findButton(rootEl, "当前已人工处置")?.click(); });
    assert.ok(rootEl.textContent?.includes("重复误报项第一次"));
    assert.ok(rootEl.textContent?.includes("重复误报项第二次"));
    assert.equal(consoleErrors.some((msg) => msg.includes("same key")), false);

    // 展开历史附注桶：相反状态与未知状态均真实可见
    await act(async () => { findButton(rootEl, "报告历史附注")?.click(); });
    assert.ok(rootEl.textContent?.includes("当前人工状态单独展示，未知项保持未知，不视为已处理"));
    assert.ok(rootEl.textContent?.includes("f-reopened · 当前人工处置：待处理"));
    assert.ok(rootEl.textContent?.includes("f-unknown-now · 当前人工处置：未知"));
  } finally {
    console.error = origConsoleError;
    api.reportCitations = origCitations;
    api.reportMarkdown = origMarkdown;
    api.reportOpenUI = origOpenUI;
    await act(async () => { root.unmount(); });
    cleanup();
  }
});
