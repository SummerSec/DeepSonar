import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { actionCardTone, priorityChipTone, TaskActionCard } from "./TaskActionCard.js";
import {
  cognitionChipTone,
  decisionChipTone,
  deliveryChipTone,
  executionChipTone,
  TaskWorkbenchHeader,
} from "./TaskWorkbenchHeader.js";

test("task canvas decision overview passes report version and last-updated inputs", () => {
  const page = readFileSync(path.resolve(import.meta.dirname, "../pages/TaskCanvasPage.tsx"), "utf8");
  assert.match(page, /projectTaskOutcomeSummary\(\{/);
  assert.match(page, /version: taskReport\.version/);
  assert.match(page, /status: taskReport\.status/);
  assert.match(page, /generated_at: taskReport\.summary_json\?\.generated_at/);
  assert.match(page, /updated_at: taskReport\.updated_at/);
  assert.match(page, /created_at: taskReport\.created_at/);
  assert.match(page, /canvasUpdatedAt: meta\?\.created_at/);
});

test("overview pane height is constrained by h-full, not flex-1, so overflow-hidden wrappers still scroll", () => {
  const page = readFileSync(path.resolve(import.meta.dirname, "../pages/TaskCanvasPage.tsx"), "utf8");
  const overview = readFileSync(path.resolve(import.meta.dirname, "./TaskOverview.tsx"), "utf8");
  const layers = readFileSync(path.resolve(import.meta.dirname, "../task-workbench-layers.ts"), "utf8");
  const report = readFileSync(path.resolve(import.meta.dirname, "../ReportPanel.tsx"), "utf8");

  const paneFn = layers.slice(layers.indexOf("export function taskWorkbenchListPaneClass"));
  assert.match(paneFn, /return "theme-drawer relative z-10 min-h-0 flex-1"/);
  assert.doesNotMatch(paneFn.slice(0, paneFn.indexOf("}")), /\bflex-col\b/);

  const overviewMount = page.slice(page.indexOf('{tab === "overview" &&'), page.indexOf('{tab === "report" &&'));
  assert.match(overviewMount, /\$\{taskWorkbenchListPaneClass\(\)\} min-h-0 overflow-hidden/);
  assert.doesNotMatch(overviewMount, /overflow-y-auto/);

  assert.match(
    overview,
    /className="task-overview flex h-full min-h-0 min-w-0 flex-col gap-5 overflow-x-hidden overflow-y-auto overscroll-contain p-4 sm:p-6"/,
  );
  assert.doesNotMatch(overview, /flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto/);

  assert.match(
    report,
    /className="h-full min-h-0 min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain p-5"/,
  );
});

test("overview leads with actionable work and labels projected phases honestly", () => {
  const overview = readFileSync(path.resolve(import.meta.dirname, "./TaskOverview.tsx"), "utf8");
  const actionHeading = overview.indexOf('title={actions.length > 0 ? `当前需要处理');
  const stats = overview.indexOf('aria-label="验证结果统计"');
  const findings = overview.indexOf('title="得到了什么"');

  assert.ok(actionHeading >= 0 && actionHeading < stats && stats < findings);
  assert.match(overview, /title="任务阶段" description="阶段状态汇总，不代表逐条运行事件。"/);
  assert.match(overview, /max-w-\[1360px\]/);
  assert.match(overview, /succeeded: "成功"/);
  assert.match(overview, /TRACE_STATUS_LABEL\[status\.toLowerCase\(\)\] \?\? status/);
  assert.doesNotMatch(overview, /title="执行轨迹"|nextSteps/);
  // 语义表面与浅色模式兼容：不得硬编码深色透明白底和低对比 text-acc-300
  assert.doesNotMatch(overview, /bg-white\/\[\.025\]|bg-white\/\[\.03\]|ring-white\/\[\.05\]|text-acc-300/);
  // 待验证计数 > 0 但 uncovered_scope 为空时，必须回退文案而不是渲染空 <ul>
  assert.match(overview, /outcome\.uncovered_scope\.length === 0 && outcome\.pending_verification_count > 0/);
  // 统计卡支持点击钻取对应视图
  assert.match(overview, /onOpenStat\?: \(kind: OverviewStatKind\) => void/);
  // 窄屏宽度变化时复测目标截断
  assert.match(overview, /new ResizeObserver\(measure\)/);
});

test("长任务目标默认折叠为 1 行预览，并留有展开入口", () => {
  const overview = readFileSync(path.resolve(import.meta.dirname, "./TaskOverview.tsx"), "utf8");

  // 未展开时固定 1 行预览（对本来就一行的短目标是无副作用的 no-op）
  assert.match(overview, /goalExpanded \? "" : " line-clamp-1"/);

  // 是否被截断用实测判定，不用字数阀值：窄屏一行能装的字数远少，阈值会把已截断的
  // 目标当成“短目标”而不给入口。
  assert.match(overview, /const goalRef = useRef<HTMLHeadingElement>\(null\)/);
  assert.match(overview, /setGoalTruncated\(node\.scrollHeight > node\.clientHeight \+ 1\)/);
  assert.doesNotMatch(overview, /GOAL_PREVIEW_CHARS|goalIsLong/);

  // 展开态必须停止复测，否则 scrollHeight 等于 clientHeight，“收起”入口会在展开后消失
  assert.match(overview, /if \(goalExpanded\) return;/);

  // 被截断才给入口，且带 aria-expanded 与双向文案
  assert.match(overview, /\{goalTruncated && \(/);
  assert.match(overview, /aria-expanded=\{goalExpanded\}/);
  assert.match(overview, /"收起任务目标"/);
  assert.match(overview, /展开完整目标（/);
  assert.match(overview, /\$\{outcome\.objective\.length\} 字/);

  // 目标常是多行 markdown，保留换行才能按行阅读
  assert.match(overview, /whitespace-pre-line/);
});

test("target_json.intent 嵌套对象在顶部范围条中可读展示，不泄漏原始 JSON", async () => {
  const { taskIntentContentFromTarget, taskScopeEntriesFromTarget } = await import("../task-intent");
  assert.equal(
    taskIntentContentFromTarget({ intent: { title: "T", content: "核查鉴权边界" } }),
    "核查鉴权边界",
  );
  assert.deepEqual(
    taskScopeEntriesFromTarget({ intent: { title: "T", content: "核查鉴权边界" } }),
    [["内容", "核查鉴权边界"]],
  );
  assert.deepEqual(
    taskScopeEntriesFromTarget({ intent: { title: "只填了标题" } }),
    [["内容", "只填了标题"]],
  );
  assert.deepEqual(
    taskScopeEntriesFromTarget({ content: "顶层正文", intent: { content: "旧值" } }),
    [["内容", "顶层正文"]],
  );
  assert.deepEqual(
    taskScopeEntriesFromTarget({ repo: "org/app", convergence: { hub_paused: false } }),
    [["repo", "org/app"]],
  );
  assert.deepEqual(
    taskScopeEntriesFromTarget({ goal: "只写了 goal" }),
    [["内容", "只写了 goal"]],
  );
  assert.deepEqual(
    taskScopeEntriesFromTarget({
      target_environment: { software: "openharmony", version: "16.0" },
      task_contract: { mode: "strict" },
      network_policy: { allow_egress: false },
      empty_meta: {},
      repo: "org/app",
    }),
    [["目标环境", "openharmony 16.0"], ["repo", "org/app"]],
  );
});

test("TaskWorkbenchHeader 与 TaskActionCard 按状态与优先级区分语义色调，且 Finding 协议降权", () => {
  assert.equal(executionChipTone("running"), "running");
  assert.equal(executionChipTone("paused"), "warn");
  assert.equal(executionChipTone("failed"), "danger");
  assert.equal(executionChipTone("completed"), "success");
  assert.equal(executionChipTone("idle"), "neutral");

  assert.equal(cognitionChipTone("needs_human"), "warn");
  assert.equal(cognitionChipTone("conflict"), "danger");
  assert.equal(cognitionChipTone("supported"), "success");
  assert.equal(cognitionChipTone("unknown"), "neutral");

  assert.equal(deliveryChipTone("delivered"), "success");
  assert.equal(deliveryChipTone("stale"), "warn");
  assert.equal(deliveryChipTone("draft"), "running");
  assert.equal(deliveryChipTone("none"), "neutral");

  assert.equal(decisionChipTone("自驱中", true), "running");
  assert.equal(decisionChipTone("Hub 已暂停", true), "warn");
  assert.equal(decisionChipTone("自驱中", false), "neutral");

  const headerHtml = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(TaskWorkbenchHeader, {
        projectId: "proj-1",
        title: "定向验证任务",
        outcome: {
          objective: "目标",
          lifecycle: "running",
          lifecycle_reason: "进行中",
          confirmed_count: 2,
          pending_verification_count: 0,
          needs_human_count: 1,
          needs_human_fact_count: 1,
          conflict_count: 0,
          covered_scope: [],
          uncovered_scope: [],
          current_report_version: null,
          current_report_status: null,
          report_stale: false,
          last_updated_at: "2026-12-14T10:00:00Z",
        },
        statusLines: {
          execution: { status: "running", label: "进行中" },
          cognition: { status: "needs_human", label: "待人工" },
          delivery: { status: "none", label: "未生成" },
        },
        findingProtocol: {
          profile_id: "security.vulnerability",
          display_name: "安全漏洞 · CVSS 3.1",
          allowed_profiles: ["security.vulnerability"],
          source: "global",
        } as never,
        decisionLabel: "自驱中",
        startExecValue: "1 小时前",
        lifecycleActive: true,
        executionElapsed: "1 小时",
        endValue: "进行中",
        onOpenStat: () => {},
        onOpenReport: () => {},
      }),
    ),
  );
  assert.match(headerHtml, /data-tone="running"[^>]*>.*执行.*进行中/);
  assert.match(headerHtml, /data-tone="warn"[^>]*>.*认知.*待人工/);
  assert.match(headerHtml, /ds-protocol-chip/);
  assert.match(headerHtml, /<button[^>]*data-tone="success"[^>]*>.*已确认.*2/);
  assert.match(headerHtml, /<button[^>]*data-tone="warn"[^>]*>.*待人工.*1/);

  const collapsedHeaderHtml = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(TaskWorkbenchHeader, {
        projectId: "proj-1",
        title: "定向验证任务",
        outcome: {
          objective: "目标",
          lifecycle: "running",
          lifecycle_reason: "进行中",
          confirmed_count: 2,
          pending_verification_count: 0,
          needs_human_count: 1,
          needs_human_fact_count: 1,
          conflict_count: 0,
          covered_scope: [],
          uncovered_scope: [],
          current_report_version: null,
          current_report_status: null,
          report_stale: false,
          last_updated_at: "2026-12-14T10:00:00Z",
        },
        statusLines: {
          execution: { status: "running", label: "进行中" },
          cognition: { status: "needs_human", label: "待人工" },
          delivery: { status: "none", label: "未生成" },
        },
        findingProtocol: {
          profile_id: "security.vulnerability",
          display_name: "安全漏洞 · CVSS 3.1",
          allowed_profiles: ["security.vulnerability"],
          source: "global",
        } as never,
        decisionLabel: "自驱中",
        startExecValue: "1 小时前",
        lifecycleActive: true,
        executionElapsed: "1 小时",
        endValue: "进行中",
        collapsed: true,
        onToggleCollapsed: () => {},
        onOpenStat: () => {},
        onOpenReport: () => {},
      }),
    ),
  );
  assert.match(collapsedHeaderHtml, /is-collapsed/);
  assert.match(collapsedHeaderHtml, /aria-expanded="false"/);
  assert.match(collapsedHeaderHtml, /展开/);
  assert.match(collapsedHeaderHtml, /待人工.*1/);
  assert.doesNotMatch(collapsedHeaderHtml, /Finding 协议/);

  assert.equal(actionCardTone("human_decision"), "warn");
  assert.equal(actionCardTone("platform_blocker"), "danger");
  assert.equal(priorityChipTone("critical"), "danger");
  assert.equal(priorityChipTone("high"), "warn");

  const cardHtml = renderToStaticMarkup(
    createElement(TaskActionCard, {
      action: {
        id: "act-1",
        kind: "human_decision",
        title: "等待人工确认测试账号",
        reason: "缺少账号",
        impact: "阻塞验证",
        evidence_refs: ["job:12345678-aaaa"],
        recommended_action: "reply_to_agent",
        reversible: true,
        next_state: "running",
        priority: "high",
      },
      onOpen: () => {},
    }),
  );
  assert.match(cardHtml, /data-tone="warn"/);
  assert.match(cardHtml, /data-variant="warn"[^>]*>.*去回复/);
});

test("TaskOverview 在待处理超 6 项时提供展开全部入口，并以自适应多列无外框网格渲染", async () => {
  const { TaskOverview } = await import("./TaskOverview.js");
  const actions = Array.from({ length: 8 }, (_, idx) => ({
    id: `act-${idx + 1}`,
    kind: idx === 0 ? ("human_decision" as const) : ("model_repair" as const),
    title: `待处理事项 ${idx + 1}`,
    reason: "原因",
    impact: "影响",
    evidence_refs: [],
    recommended_action: idx === 0 ? ("reply_to_agent" as const) : ("inspect" as const),
    reversible: true,
    next_state: "running",
    priority: idx === 0 ? ("high" as const) : ("normal" as const),
  }));
  const html = renderToStaticMarkup(
    createElement(TaskOverview, {
      outcome: {
        objective: "验证总览人类关注层级",
        lifecycle: "running",
        lifecycle_reason: "进行中",
        confirmed_count: 1,
        pending_verification_count: 1,
        needs_human_count: 2,
        needs_human_fact_count: 1,
        conflict_count: 0,
        covered_scope: [],
        uncovered_scope: ["待复核导出路由"],
        current_report_version: 1,
        current_report_status: "succeeded",
        report_stale: true,
        last_updated_at: "2026-12-14T10:00:00Z",
      },
      actions,
      trace: [],
      confirmedFindings: [
        {
          id: "f-1",
          title: "已确认权限边界问题",
          severity: "high",
          profile: "security.vulnerability",
          location: "routes/export.ts:42",
        } as never,
      ],
      onOpenStat: () => {},
      onOpenView: () => {},
      onOpenFinding: () => {},
      onOpenAction: () => {},
    }),
  );
  assert.match(html, /1 项需你判断/);
  assert.match(html, /ds-action-grid/);
  assert.match(html, /展开其余 2 项/);
  assert.match(html, /1 条已确认/);
  assert.match(html, /task-overview-item is-confirmed/);
  assert.match(html, /1 项缺口/);
  assert.match(html, /已过时/);
  assert.match(html, /task-overview-stat-value is-warn/);
});
