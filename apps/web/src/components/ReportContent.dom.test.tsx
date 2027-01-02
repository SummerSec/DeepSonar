import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { api } from "../api";
import { ReportContent, ReportDownloads } from "./ReportContent";
import { finalizeTaskReportMarkdown, type ReportInput } from "../../../scheduler/src/report.js";
import { projectTaskOutcomeReport } from "../../../scheduler/src/task-outcome-report.js";
import { projectPlanGaps } from "../../../scheduler/src/domains/plan-protocol/gap-projection.js";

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

test("#2097 任务报告原位展开两类数据，完整原文与下载字节不变", async (t) => {
  const task = { canvas_id: "c", project_id: "p", title: "技术证据保留在正文", goal: "核对结果", kind: "standard", effective_finding_protocol: null } as const;
  const input: ReportInput = {
    task,
    task_outcome: projectTaskOutcomeReport({
      projectId: task.project_id, canvasId: task.canvas_id, canvasExists: true, canvasContract: null, findings: [], availableEvidenceRefs: [],
    }),
    plan_gaps: { v: 1, scope: "canvas_plan_audits", entries: [projectPlanGaps("job-2097-```-<img>", {})], truncated: false, limit: 32 },
    statistics: { findings_total: 0, confirmed_count: 0, needs_human_count: 0, refuted_count: 0, inconclusive_count: 0, excluded_count: 0, confirmed_by_severity: {} },
    findings: [], confirmed_findings: [], needs_human_findings: [], refuted_findings: [], inconclusive_findings: [], excluded_findings: [],
    seed_findings: [], scope_and_coverage: {}, evidence: [],
  };
  const { markdown } = finalizeTaskReportMarkdown(input, "");
  const tail = "首段风险仍在。\n\n### 计划审计详情\n\n正文同名标题\n\n```json\n未闭合";
  const auditOnly = finalizeTaskReportMarkdown({ ...input, task_outcome: undefined }, tail).markdown;
  const { rootEl, cleanup } = setupDom();
  const root = createRoot(rootEl);
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/citations")) return Response.json({ recorded: true, items: [] });
    reads.push(url);
    return new Response(url.includes("/audit/") ? auditOnly : markdown, { headers: { "Content-Type": "text/markdown" } });
  });
  const createURL = t.mock.method(URL, "createObjectURL");
  const click = t.mock.method(window.HTMLAnchorElement.prototype, "click", () => {});
  try {
    await act(async () => {
      root.render(<><ReportContent reportId="r2097" reportKind="task_report" /><ReportDownloads reportId="r2097" /></>);
    });
    assert.equal(findButton(rootEl, "聚焦正文")?.getAttribute("aria-pressed"), "true");
    assert.match(rootEl.textContent!, /目标评审[\s\S]*下一步[\s\S]*技术证据保留在正文[\s\S]*目标与缺口/);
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

    await act(async () => root.render(<ReportContent reportId="audit" reportKind="task_report" scrollContainer={null} />));
    const body = rootEl.querySelector(".markdown-view-body")!;
    assert.equal(body.querySelectorAll(".attn-bucket-toggle").length, 1);
    assert.doesNotMatch(body.textContent!, /canvas_plan_audits|\bconfirmed\b/);
    assert.match(body.textContent!, /结论[\s\S]*下一步[\s\S]*计划审计详情[\s\S]*首段风险仍在[\s\S]*正文同名标题[\s\S]*未闭合/);
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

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
  api.reportOpenUI = async () => "root = ReportDocument({ title: \"快照交互报告\", sections: [] })";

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
    assert.ok(rootEl.textContent?.includes("交互式报告保持完整快照视图；按当前人工处置折叠仅作用于 Markdown 正文视图。"));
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
