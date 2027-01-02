import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import {
  OPENUI_REPORT_MAX_BYTES,
  renderOfflineInteractiveReportHtml,
  validateOpenUIReportSource,
  type DeliverySummaryResponse,
  type ProjectGoalAutopilotResponse,
} from "@deepsonar/shared-types";
import { api, type FindingDetail } from "./api";
import { ConfirmDialogProvider } from "./components/ConfirmDialog";
import { deliveryAutomationApi } from "./delivery-automation-api";
import { ProjectDeliverySummaryPanel } from "./components/delivery-automation/ProjectDeliverySummaryPanel";
import { GoalDecisionHistoryPanel } from "./components/goal-autopilot/ProjectGoalBarPanels";
import {
  buildDeliverySummaryMarkdown,
  buildDeliverySummaryOpenUI,
} from "./components/openui-report/delivery-summary-openui";
import {
  buildFindingEvidenceMarkdown,
  buildFindingEvidenceOpenUI,
} from "./components/openui-report/finding-evidence-openui";
import {
  buildGoalAutopilotMarkdown,
  buildGoalAutopilotOpenUI,
  buildGoalEvaluationMarkdown,
  buildGoalEvaluationOpenUI,
} from "./components/openui-report/goal-autopilot-openui";
import { AuthProvider } from "./auth";
import { FindingDetailPanel } from "./FindingDetailPanel";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const CANVAS_ID = "22222222-2222-4222-8222-222222222222";
const FINDING_ID = "33333333-3333-4333-8333-333333333333";
const DECISION_JOB_ID = "44444444-4444-4444-8444-444444444444";

function makeFindingDetail(overrides?: {
  verify_status?: FindingDetail["finding"]["verify_status"];
  rounds?: FindingDetail["trace"]["rounds"];
  gaps?: FindingDetail["trace"]["gaps"];
}): FindingDetail {
  const verifyStatus = overrides?.verify_status ?? "pending";
  return {
    verification_control: {
      verify_status: verifyStatus,
      subject_revision: "git:abc12345",
      latest_round_id: null,
    },
    finding: {
      id: FINDING_ID,
      project_id: PROJECT_ID,
      canvas_id: CANVAS_ID,
      job_id: "job-analyze-1",
      node_id: "node-finding-1",
      fingerprint: "fp-1",
      title: "Webhook SSRF 探测云元数据",
      severity: "high",
      profile: "web-authz",
      category: "ssrf",
      tags_json: [],
      evidence_refs_json: ["fact-entry-1"],
      scoring_json: {},
      location: "POST /api/webhooks/test",
      summary: "服务端未校验回调地址归属。",
      verify_status: verifyStatus,
      disposition: "open",
      disposition_note: null,
      disposition_by: null,
      disposition_at: null,
      created_at: "2026-12-23T08:00:00.000Z",
      raw_json: {},
      source_job_type: "analyze",
      source_job_status: "succeeded",
    },
    verification_jobs: [],
    source_events: [],
    verification_rounds: [],
    trace: {
      source: {
        job_id: "job-analyze-1",
        job_type: "analyze",
        job_status: "succeeded",
        node_id: "node-finding-1",
        job_node_id: "node-job-1",
        canvas_id: CANVAS_ID,
        at: "2026-12-23T08:00:00.000Z",
      },
      evidence: {
        review: [
          {
            node_id: "node-review-1",
            job_id: "job-review-1",
            job_type: "review",
            job_status: "succeeded",
            outcome: "supports",
            title: "独立复核确认目标校验缺失",
            at: "2026-12-23T08:05:00.000Z",
          },
        ],
        test: [],
      },
      rounds: overrides?.rounds ?? [],
      intents: [],
      hubs: [],
      flow: {
        nodes: [
          { node_id: "node-finding-1", node_type: "finding", title: "Webhook SSRF", status: "open", job_id: "job-analyze-1", role: null, at: "2026-12-23T08:00:00.000Z" },
          { node_id: "node-review-1", node_type: "fact", title: "独立复核事实", status: "supports", job_id: "job-review-1", role: null, at: "2026-12-23T08:05:00.000Z" },
        ],
        edges: [
          {
            edge_id: "edge-1",
            from_node_id: "node-review-1",
            to_node_id: "node-finding-1",
            edge_type: "evidences",
          },
        ],
      },
      gaps: overrides?.gaps ?? ["missing_test"],
      node_ids: ["node-finding-1", "node-review-1"],
      edge_ids: ["edge-1"],
    },
  };
}

function makeDeliverySummary(overrides?: Partial<DeliverySummaryResponse>): DeliverySummaryResponse {
  return {
    generated_at: "2026-12-27T12:00:00.000Z",
    scope: { mode: "project", project_id: PROJECT_ID, delivery_batch: "2026-W52" },
    source_access: {
      assets_readable: true,
      findings_readable: true,
      platform_ops_readable: true,
    },
    counts: {
      total_tasks: 1,
      period_compliant: 1,
      baseline_matched: 1,
      baseline_version_mismatch: 0,
      baseline_object_mismatch: 0,
      baseline_unverified_missing_version: 0,
      baseline_unverified_missing_baseline: 0,
      verdict_accepted: 1,
      verdict_insufficient_evidence: 0,
      verdict_not_satisfied: 0,
      verdict_needs_human: 0,
      verdict_in_progress: 0,
      shared_blocker_still_blocked_tasks: 0,
    },
    available_batches: ["2026-W52"],
    shared_blockers: [],
    items: [
      {
        canvas_id: CANVAS_ID,
        project_id: PROJECT_ID,
        project_name: "Alpha",
        title: "v2 达标且独立验收通过",
        canvas_status: "active",
        created_at: "2026-12-27T08:00:00Z",
        delivery_batch: "2026-W52",
        check_item_key: "sec-1",
        expected_baseline: {
          declared: true,
          target_asset_id: "a1",
          object_key: "spec-A.md",
          target_version: "v2",
          source: "task_contract_delivery",
        },
        declared_baseline: "v2",
        context_asset_bindings: [],
        actual_citation: {
          asset_id: "a1",
          logical_key: "spec-A.md",
          version: 2,
          version_label: "v2",
          source: "report_citation",
          source_id: "r1",
          citations: [],
        },
        catalog_latest: {
          asset_id: "a1",
          logical_key: "spec-A.md",
          current_version: 2,
          newer_than_expected: false,
        },
        baseline_status: "matched",
        baseline_reason: "结果引用 spec-A.md 的 v2。",
        delivery_verdict: "accepted",
        verdict_reason: "独立判据评审已通过全部判据。",
        verdict_sources: [{ kind: "goal_review", id: "gr1", label: "独立判据评审", status: "satisfied" }],
        period_compliant: true,
        needs_human_reason: null,
        latest_job_id: "j1",
        latest_job_status: "succeeded",
        automation_origin: null,
      },
    ],
    truncated: false,
    ...overrides,
  };
}

function makeGoalAutopilotData(overrides?: Partial<ProjectGoalAutopilotResponse>): ProjectGoalAutopilotResponse {
  return {
    project_id: PROJECT_ID,
    ui_mode: "waiting_human",
    current_round: {
      id: "round-1",
      project_id: PROJECT_ID,
      round_number: 2,
      revision: 3,
      goal_text: "完成认证与支付模块静态和动态安全审计",
      max_concurrent_tasks: 2,
      status: "active",
      autopilot_enabled: true,
      sleep_reason_code: "waiting_human",
      sleep_reason_detail: "等待人工确认生产测试窗口",
      consecutive_no_progress: 0,
      created_by: "admin",
      updated_by: "admin",
      created_at: "2026-12-27T10:00:00.000Z",
      updated_at: "2026-12-27T10:00:00.000Z",
    },
    slots: {
      project_limit: 2,
      occupied_slots: 1,
      free_slots: 1,
      running_count: 0,
      waiting_human_count: 1,
      idle_count: 0,
      completed_count: 1,
      failed_count: 0,
      paused_count: 0,
      scheduled_count: 0,
    },
    in_flight_decision_job: null,
    latest_decision_job: null,
    platform_blocker: { active: false, cause_code: null, cause_label: null, detail: null },
    waiting_human_tasks: [
      {
        canvas_id: CANVAS_ID,
        title: "支付回调验签复核",
        reason: "等待人工确认生产测试窗口",
      },
    ],
    latest_decision: null,
    decisions: [
      {
        id: "dec-1",
        project_id: PROJECT_ID,
        goal_round_id: "round-1",
        goal_revision: 3,
        trigger_signal: "task_completed",
        trigger_canvas_id: null,
        decision_job_id: DECISION_JOB_ID,
        decision_job_status: "succeeded",
        decision_job_started_at: "2026-12-27T10:14:00.000Z",
        decision_job_finished_at: "2026-12-27T10:15:00.000Z",
        decision_job_error: null,
        outcome: "dispatched",
        reason_code: "dispatched",
        reason_detail: "派发支付回调验签审计任务",
        dispatched_canvas_ids: [CANVAS_ID],
        dispatched_tasks: [{ canvas_id: CANVAS_ID, title: "支付回调验签复核" }],
        created_at: "2026-12-27T10:15:00.000Z",
      },
    ],
    messages: [],
    past_rounds: [],
    ...overrides,
  };
}

async function setupDom(t: TestContext, url = `http://127.0.0.1/projects/${PROJECT_ID}/findings`) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url,
    pretendToBeVisual: true,
  });
  if (typeof dom.window.matchMedia !== "function") {
    Object.defineProperty(dom.window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLAnchorElement: dom.window.HTMLAnchorElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    matchMedia: dom.window.matchMedia.bind(dom.window),
    Node: dom.window.Node,
    Event: dom.window.Event,
    InputEvent: dom.window.InputEvent,
    MouseEvent: dom.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  t.after(() => {
    act(() => root.unmount());
    dom.window.close();
    for (const [k, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  });
  return { dom, container, root };
}

test("纯构建器满足 OpenUI 协议校验、领域 verdictLabel、无噪音与字节上限", () => {
  // 1) Finding pending 且 0 轮 Verify：不输出证据缺口噪音，无死 findingId 按钮
  const pendingDetail = makeFindingDetail({ verify_status: "pending", rounds: [], gaps: ["missing_test"] });
  const pendingSrc = buildFindingEvidenceOpenUI(pendingDetail);
  const pendingMd = buildFindingEvidenceMarkdown(pendingDetail);
  assert.equal(validateOpenUIReportSource(pendingSrc).ok, true);
  assert.ok(Buffer.byteLength(pendingSrc, "utf8") <= OPENUI_REPORT_MAX_BYTES);
  assert.doesNotMatch(pendingSrc, /当前存在 .* 项证据缺口/);
  assert.doesNotMatch(pendingMd, /## 当前证据缺口/);
  assert.match(pendingSrc, /"待验证 · 高危"/);
  assert.match(pendingSrc, /AttackPath\("证据链时序", "high", "",/);

  // 2) Finding 已有验证轮次：正确展示证据缺口提醒
  const roundDetail = makeFindingDetail({
    verify_status: "inconclusive",
    rounds: [
      {
        attempt: 1,
        status: "completed",
        outcome: "inconclusive",
        proposed_verdict: "inconclusive",
        summary: "缺少可复现报文",
        missing: ["poc"],
        verify_job_id: "job-verify-1",
        at: "2026-12-23T08:10:00.000Z",
        finished_at: "2026-12-23T08:12:00.000Z",
      },
    ],
    gaps: ["missing_test"],
  });
  const roundSrc = buildFindingEvidenceOpenUI(roundDetail);
  assert.equal(validateOpenUIReportSource(roundSrc).ok, true);
  assert.match(roundSrc, /当前存在 1 项证据缺口/);
  assert.match(buildFindingEvidenceMarkdown(roundDetail), /## 当前证据缺口/);

  // 3) 交付核对简报：正常、空态、权限受限均合法，且使用领域 verdictLabel
  const okSummary = makeDeliverySummary();
  const okSrc = buildDeliverySummaryOpenUI(okSummary);
  assert.equal(validateOpenUIReportSource(okSrc).ok, true);
  assert.ok(Buffer.byteLength(okSrc, "utf8") <= OPENUI_REPORT_MAX_BYTES);
  assert.match(okSrc, /"本期基线达标"/);
  assert.doesNotMatch(okSrc, /"无已确认漏洞"/);

  const emptySummary = makeDeliverySummary({
    source_access: { assets_readable: false, findings_readable: false, platform_ops_readable: false },
    counts: {
      total_tasks: 0,
      period_compliant: 0,
      baseline_matched: 0,
      baseline_version_mismatch: 0,
      baseline_object_mismatch: 0,
      baseline_unverified_missing_version: 0,
      baseline_unverified_missing_baseline: 0,
      verdict_accepted: 0,
      verdict_insufficient_evidence: 0,
      verdict_not_satisfied: 0,
      verdict_needs_human: 0,
      verdict_in_progress: 0,
      shared_blocker_still_blocked_tasks: 0,
    },
    items: [],
  });
  const emptySrc = buildDeliverySummaryOpenUI(emptySummary);
  assert.equal(validateOpenUIReportSource(emptySrc).ok, true);
  assert.match(emptySrc, /"暂无活跃任务"/);
  assert.match(emptySrc, /当前筛选范围内无交付任务/);
  assert.match(emptySrc, /来源权限范围受限/);
  assert.match(buildDeliverySummaryMarkdown(emptySummary), /未授权来源已跳过/);

  // 4) Goal Autopilot 推进简报：保留完整 decision_job_id、使用模式徽标文案、无漏洞 severity 徽标
  const goalData = makeGoalAutopilotData();
  const goalSrc = buildGoalAutopilotOpenUI(goalData);
  assert.equal(validateOpenUIReportSource(goalSrc).ok, true);
  assert.ok(Buffer.byteLength(goalSrc, "utf8") <= OPENUI_REPORT_MAX_BYTES);
  assert.match(goalSrc, /"等待人工处理"/);
  assert.match(goalSrc, new RegExp(DECISION_JOB_ID));
  assert.match(goalSrc, /AttackPath\("调度决策时序（旧 → 新）", "", "",/);
  assert.match(buildGoalAutopilotMarkdown(goalData), /等待人工处理/);
});

test("renderOfflineInteractiveReportHtml 输出零外链 HTML、转义脚本标签并包含离线隐私提示", () => {
  const openui = buildDeliverySummaryOpenUI(
    makeDeliverySummary({
      scope: { mode: "project", project_id: PROJECT_ID, delivery_batch: "批次</script><script>alert(1)" },
    }),
  );
  const html = renderOfflineInteractiveReportHtml({
    reportId: "delivery-summary-test",
    title: "测试简报</script>",
    version: 1,
    generatedAt: "2026-12-27T12:00:00.000Z",
    markdown: "# 测试简报",
    openuiSource: openui,
  });
  assert.doesNotMatch(html, /<(script|link)[^>]+(src|href)=["']https?:\/\//i);
  assert.doesNotMatch(html, /<\/script><script>alert\(1\)/i);
  assert.match(html, /\\u003c\/script\\u003e/);
  assert.match(html, /离线副本无法撤权，分享前请核对敏感信息/);
  assert.match(html, /p\.verdictLabel \|\| SEV_LABEL\[v\] \|\| v/);
});

test("FindingDetailPanel 默认交互证据链无死按钮、支持引用跳转并可切换原始时间线", async (t) => {
  const { container, root } = await setupDom(t, `http://127.0.0.1/projects/${PROJECT_ID}/findings?finding=${FINDING_ID}`);
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  const origFinding = api.finding;
  const origShared = api.findingSharedAssets;
  const origReports = api.findingReports;
  t.after(() => {
    api.finding = origFinding;
    api.findingSharedAssets = origShared;
    api.findingReports = origReports;
  });

  api.finding = async () => makeFindingDetail({ verify_status: "pending", rounds: [], gaps: ["missing_test"] });
  api.findingSharedAssets = async () => ({
    items: [],
    result_revision: "a".repeat(64),
    limit: 50,
    offset: 0,
    counts: { total: 0, kinds: {}, platforms: {}, roles: {}, domain_tags: {} },
  });
  api.findingReports = async () => [];

  let currentLoc = "";
  function LocationProbe() {
    const loc = useLocation();
    currentLoc = `${loc.pathname}${loc.search}`;
    return null;
  }

  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [`/projects/${PROJECT_ID}/findings`] },
        createElement(LocationProbe),
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(AuthProvider, null, createElement(FindingDetailPanel, { findingId: FINDING_ID, onClose: () => {} })),
        ),
      ),
    );
  });

  const body = document.body;
  assert.match(body.textContent ?? "", /待验证 · 高危/);
  assert.doesNotMatch(body.textContent ?? "", /当前存在 1 项证据缺口/);
  assert.doesNotMatch(body.textContent ?? "", /打开漏洞/);

  // 点击 node-review-1 引用触发路由导航到 traceUrl
  const refBtn = [...body.querySelectorAll("button")].find((b) => b.textContent?.includes("node-review-1"));
  assert.ok(refBtn, "应渲染证据节点引用按钮");
  await act(async () => { refBtn.click(); });
  assert.match(currentLoc, new RegExp(`focusNode=node-review-1`));

  // 切换到原始时间线
  const timelineTab = [...body.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) => b.textContent?.includes("原始时间线"));
  assert.ok(timelineTab);
  await act(async () => { timelineTab.click(); });
  assert.match(body.textContent ?? "", /Fact \/ Intent 流向/);
});

test("ProjectDeliverySummaryPanel 切换交付简报保留 FilterBar、显示领域徽标并支持离线 HTML 下载", async (t) => {
  const { dom, container, root } = await setupDom(t);
  const origGet = deliveryAutomationApi.getProjectDeliverySummary;
  const origClick = dom.window.HTMLAnchorElement.prototype.click;
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;

  const createdBlobs: Blob[] = [];
  let downloadedName = "";
  let revoked = false;
  t.after(() => {
    deliveryAutomationApi.getProjectDeliverySummary = origGet;
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
    dom.window.HTMLAnchorElement.prototype.click = origClick;
  });

  deliveryAutomationApi.getProjectDeliverySummary = async () => makeDeliverySummary();
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    createdBlobs.push(obj as Blob);
    return "blob:http://127.0.0.1/test-delivery";
  };
  URL.revokeObjectURL = () => { revoked = true; };
  dom.window.HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) {
    downloadedName = this.download;
  };

  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(ProjectDeliverySummaryPanel, { projectId: PROJECT_ID }),
      ),
    );
  });

  assert.ok(container.querySelector('input[id="da-summary-search"]'), "明细模式下应展示 FilterBar");

  const briefTab = [...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) => b.textContent?.includes("交付简报"));
  assert.ok(briefTab);
  await act(async () => { briefTab.click(); });

  assert.ok(container.querySelector('input[id="da-summary-search"]'), "交付简报模式下 FilterBar 必须保持可见");
  assert.match(container.textContent ?? "", /本期基线达标/);
  assert.doesNotMatch(container.textContent ?? "", /无已确认漏洞/);

  const exportBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("导出离线 HTML"));
  assert.ok(exportBtn);
  await act(async () => { exportBtn.click(); });
  assert.equal(downloadedName, `delivery-summary-${PROJECT_ID.slice(0, 8)}.html`);
  const blob = createdBlobs[0];
  assert.ok(blob);
  const exportedHtml = await blob.text();
  assert.match(exportedHtml, /本期基线达标/);
  assert.match(exportedHtml, /离线副本无法撤权，分享前请核对敏感信息/);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(revoked, true);
});

test("GoalDecisionHistoryPanel 切换推进简报显示模式徽标，点击完整决策 Job ID 触发 onInspectJob", async (t) => {
  const { dom, container, root } = await setupDom(t);
  const inspected: string[] = [];

  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(GoalDecisionHistoryPanel, {
          projectId: PROJECT_ID,
          data: makeGoalAutopilotData(),
          onInspectJob: (jobId: string) => inspected.push(jobId),
        }),
      ),
    );
  });

  assert.match(container.textContent ?? "", /近期调度记录/);
  const briefTab = [...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) => b.textContent?.includes("推进简报"));
  assert.ok(briefTab);
  await act(async () => { briefTab.click(); });

  assert.match(container.textContent ?? "", /等待人工处理/);
  assert.doesNotMatch(container.textContent ?? "", /无已确认漏洞/);

  const refBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(DECISION_JOB_ID));
  assert.ok(refBtn, "应展示完整 decision_job_id 供点击跳转");
  await act(async () => { refBtn.click(); });
  assert.deepEqual(inspected, [DECISION_JOB_ID]);
});

test("material.css 禁止嵌套双层模糊并为 .openui-inline-tabs 配置弱效果与透明降级", () => {
  const cssPath = path.resolve(import.meta.dirname, "material.css");
  const css = fs.readFileSync(cssPath, "utf8");
  assert.match(
    css,
    /:is\(\.theme-drawer,\s*\.ds-goal-surface\)\s*:is\(\.openui-report-card,\s*\.rpt-kpi-card\)[\s\S]*?backdrop-filter:\s*none\s*!important;/,
    "抽屉与目标条内嵌 OpenUI 卡片必须禁用第二层 backdrop-filter",
  );
  assert.match(
    css,
    /\.ds-goal-surface\s+\.openui-report-hero[\s\S]*?backdrop-filter:\s*none\s*!important;/,
    "目标条内嵌 OpenUI Hero 必须禁用第二层 backdrop-filter",
  );
  const weakMatches = css.match(/\.openui-inline-tabs/g) ?? [];
  assert.ok(weakMatches.length >= 3, ".openui-inline-tabs 必须覆盖常态、弱效果与系统降级块");
});

test("buildDeliverySummaryOpenUI 在材料已匹配但未验收时不得输出本期基线达标", () => {
  const cases = [
    {
      verdict: "accepted" as const,
      periodCompliant: 1,
      countsPatch: { verdict_accepted: 1 },
      expectedDocVerdict: "clean",
      expectedLabel: "本期基线达标",
    },
    {
      verdict: "insufficient_evidence" as const,
      periodCompliant: 0,
      countsPatch: { verdict_accepted: 0, verdict_insufficient_evidence: 1 },
      expectedDocVerdict: "needs_review",
      expectedLabel: "材料已匹配 · 证据不足",
    },
    {
      verdict: "in_progress" as const,
      periodCompliant: 0,
      countsPatch: { verdict_accepted: 0, verdict_in_progress: 1 },
      expectedDocVerdict: "low",
      expectedLabel: "材料已匹配 · 验收进行中",
    },
    {
      verdict: "not_satisfied" as const,
      periodCompliant: 0,
      countsPatch: { verdict_accepted: 0, verdict_not_satisfied: 1 },
      expectedDocVerdict: "needs_review",
      expectedLabel: "交付判据未满足",
    },
    {
      verdict: "needs_human" as const,
      periodCompliant: 0,
      countsPatch: { verdict_accepted: 0, verdict_needs_human: 1 },
      expectedDocVerdict: "needs_review",
      expectedLabel: "待人工复核",
    },
  ];

  for (const c of cases) {
    const base = makeDeliverySummary();
    const summary = makeDeliverySummary({
      counts: {
        ...base.counts,
        total_tasks: 1,
        baseline_matched: 1,
        period_compliant: c.periodCompliant,
        ...c.countsPatch,
      },
      items: [
        {
          ...base.items[0]!,
          baseline_status: "matched",
          delivery_verdict: c.verdict,
          period_compliant: c.periodCompliant === 1,
        },
      ],
    });
    const src = buildDeliverySummaryOpenUI(summary);
    assert.equal(validateOpenUIReportSource(src).ok, true, `${c.verdict} 应通过 OpenUI 校验`);
    assert.match(src, new RegExp(`"${c.expectedDocVerdict}"`), `${c.verdict} doc verdict 不符`);
    assert.match(src, new RegExp(`"${c.expectedLabel}"`), `${c.verdict} label 不符`);
    if (c.periodCompliant === 0) {
      assert.doesNotMatch(src, /"本期基线达标"/, `${c.verdict} 且 0 验收时不得输出本期基线达标`);
    }
  }
});

test("buildDeliverySummaryOpenUI 在扫描结果截断时限定肯定结论并保留明确阻塞等级", () => {
  const base = makeDeliverySummary();

  // 场景 1：不筛选时已读取 100/100 均达标，但 truncated=true（例如第 101 条仍在进行中）
  const truncatedAllCompliant = makeDeliverySummary({
    truncated: true,
    counts: {
      ...base.counts,
      total_tasks: 100,
      baseline_matched: 100,
      verdict_accepted: 100,
      period_compliant: 100,
    },
  });
  const compliantSrc = buildDeliverySummaryOpenUI(truncatedAllCompliant);
  const compliantMd = buildDeliverySummaryMarkdown(truncatedAllCompliant);
  assert.equal(validateOpenUIReportSource(compliantSrc).ok, true);
  assert.match(compliantSrc, /"needs_review"/);
  assert.match(compliantSrc, /"已读取的任务均达标（结果已截断）"/);
  assert.doesNotMatch(compliantSrc, /"本期基线达标"/);
  assert.match(compliantMd, /已读取的任务均达标（结果已截断）/);
  assert.doesNotMatch(compliantMd, /本期基线达标/);
  const compliantHtml = renderOfflineInteractiveReportHtml({
    reportId: "delivery-summary-truncated-compliant",
    title: "项目交付核对简报",
    version: 1,
    generatedAt: truncatedAllCompliant.generated_at,
    markdown: compliantMd,
    openuiSource: compliantSrc,
  });
  assert.match(compliantHtml, /已读取的任务均达标（结果已截断）/);
  assert.doesNotMatch(compliantHtml, /本期基线达标/);

  // 场景 2：只看进行中时已读取范围内 0 条匹配，但 truncated=true
  const truncatedEmpty = makeDeliverySummary({
    truncated: true,
    items: [],
    counts: {
      ...base.counts,
      total_tasks: 0,
      baseline_matched: 0,
      verdict_accepted: 0,
      period_compliant: 0,
    },
  });
  const emptySrc = buildDeliverySummaryOpenUI(truncatedEmpty);
  const emptyMd = buildDeliverySummaryMarkdown(truncatedEmpty);
  assert.equal(validateOpenUIReportSource(emptySrc).ok, true);
  assert.match(emptySrc, /"needs_review"/);
  assert.match(emptySrc, /"已读取范围内未找到匹配任务"/);
  assert.match(emptySrc, /Callout\("warn",\s*"已读取范围内未找到匹配任务"/);
  assert.doesNotMatch(emptySrc, /"暂无活跃任务"/);
  assert.match(emptyMd, /已读取范围内未找到匹配任务/);
  const emptyHtml = renderOfflineInteractiveReportHtml({
    reportId: "delivery-summary-truncated-empty",
    title: "项目交付核对简报",
    version: 1,
    generatedAt: truncatedEmpty.generated_at,
    markdown: emptyMd,
    openuiSource: emptySrc,
  });
  assert.match(emptyHtml, /已读取范围内未找到匹配任务/);
  assert.doesNotMatch(emptyHtml, /暂无活跃任务/);

  // 场景 3：截断时若已读取到阻塞或基线不符，不得降级 high 结论
  const truncatedWithBlocker = makeDeliverySummary({
    truncated: true,
    counts: {
      ...base.counts,
      total_tasks: 100,
      baseline_matched: 99,
      baseline_version_mismatch: 1,
      verdict_accepted: 99,
      period_compliant: 99,
    },
  });
  const blockerSrc = buildDeliverySummaryOpenUI(truncatedWithBlocker);
  assert.equal(validateOpenUIReportSource(blockerSrc).ok, true);
  assert.match(blockerSrc, /"high"/);
  assert.match(blockerSrc, /"存在阻塞或基线不符"/);
});

test("ProjectDeliverySummaryPanel 筛选变更挂起或刷新失败时禁用离线导出，避免导出陈旧数据", async (t) => {
  const { dom, container, root } = await setupDom(t);
  const origGet = deliveryAutomationApi.getProjectDeliverySummary;
  const origClick = dom.window.HTMLAnchorElement.prototype.click;
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;

  const createdBlobs: Blob[] = [];
  t.after(() => {
    deliveryAutomationApi.getProjectDeliverySummary = origGet;
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
    dom.window.HTMLAnchorElement.prototype.click = origClick;
  });

  URL.createObjectURL = (obj: Blob | MediaSource) => {
    createdBlobs.push(obj as Blob);
    return "blob:http://127.0.0.1/test-sync";
  };
  URL.revokeObjectURL = () => {};
  dom.window.HTMLAnchorElement.prototype.click = () => {};

  const alphaSummary = makeDeliverySummary({
    items: [{ ...makeDeliverySummary().items[0]!, title: "任务 ALPHA" }],
  });
  const betaSummary = makeDeliverySummary({
    items: [{ ...makeDeliverySummary().items[0]!, title: "任务 BETA" }],
  });

  let rejectBeta!: (reason: Error) => void;
  let resolveBetaRetry!: (value: DeliverySummaryResponse) => void;
  let callIndex = 0;
  deliveryAutomationApi.getProjectDeliverySummary = async (_projectId, params) => {
    callIndex += 1;
    if (callIndex === 1) return alphaSummary;
    if (params?.search === "BETA" && callIndex === 2) {
      return new Promise<DeliverySummaryResponse>((_resolve, reject) => {
        rejectBeta = reject;
      });
    }
    return new Promise<DeliverySummaryResponse>((resolve) => {
      resolveBetaRetry = resolve;
    });
  };

  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(ProjectDeliverySummaryPanel, { projectId: PROJECT_ID }),
      ),
    );
  });

  const getExportBtn = () =>
    [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("导出离线 HTML"));
  const searchInput = container.querySelector<HTMLInputElement>('input[id="da-summary-search"]');
  assert.ok(searchInput);
  assert.equal(getExportBtn()?.disabled, false, "初始 ALPHA 已同步时应允许导出");

  const setInputValue = (el: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };

  // 输入 BETA 后请求挂起：必须立即禁用导出并阻止生成 Blob
  await act(async () => { setInputValue(searchInput, "BETA"); });
  assert.equal(getExportBtn()?.disabled, true, "BETA 请求挂起期间应禁用导出");
  await act(async () => { getExportBtn()?.click(); });
  assert.equal(createdBlobs.length, 0, "挂起期间不得导出旧 ALPHA 数据");

  // BETA 刷新失败：仍须禁用导出，避免导出陈旧 ALPHA 数据
  await act(async () => { rejectBeta(new Error("网络波动")); });
  assert.equal(getExportBtn()?.disabled, true, "BETA 刷新失败期间应继续禁用导出");
  await act(async () => { getExportBtn()?.click(); });
  assert.equal(createdBlobs.length, 0, "刷新失败期间不得导出旧 ALPHA 数据");

  // 点击重新刷新并成功返回 BETA：恢复导出且内容仅含 BETA
  const retryBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("重新刷新"));
  assert.ok(retryBtn);
  await act(async () => { retryBtn.click(); });
  await act(async () => { resolveBetaRetry(betaSummary); });

  assert.equal(getExportBtn()?.disabled, false, "BETA 同步成功后应恢复导出");
  await act(async () => { getExportBtn()?.click(); });
  assert.equal(createdBlobs.length, 1);
  const blob = createdBlobs[0];
  assert.ok(blob);
  const html = await blob.text();
  assert.match(html, /任务 BETA/);
  assert.doesNotMatch(html, /任务 ALPHA/);
});

test("buildGoalEvaluationOpenUI 与 Markdown 输出合法 OpenUI、折叠长评估说明并安全降级空 findings_summary", () => {
  const longDetail = `第一句核心评估结论。\n${"补充核查细节与覆盖说明。".repeat(25)}`;
  const findingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const decision = {
    id: "dec-eval-1",
    project_id: PROJECT_ID,
    goal_round_id: "round-1",
    goal_revision: 2,
    trigger_signal: "task_completed" as const,
    trigger_canvas_id: null,
    decision_job_id: DECISION_JOB_ID,
    decision_job_status: "succeeded",
    decision_job_started_at: "2026-12-28T10:00:00.000Z",
    decision_job_finished_at: "2026-12-28T10:00:12.000Z",
    decision_job_error: null,
    outcome: "slept" as const,
    reason_code: "goal_achieved",
    reason_detail: longDetail,
    dispatched_canvas_ids: [],
    dispatched_tasks: [],
    created_at: "2026-12-28T10:00:12.000Z",
  };
  const data = makeGoalAutopilotData({
    ui_mode: "achieved",
    findings_summary: {
      confirmed_distinct_clusters: 4,
      confirmed_raw_count: 6,
      active_confirmed_distinct_clusters: 3,
      archived_confirmed_distinct_clusters: 1,
      active_confirmed_by_severity: {
        critical: 1,
        high: 1,
        medium: 1,
        low: 0,
        unset: 0,
      },
      current_round: {
        round_id: "round-1",
        round_number: 1,
        round_started_at: "2026-12-28T09:00:00.000Z",
        dispatched_canvas_count: 1,
        completed_canvas_count: 1,
        active_confirmed_distinct_clusters: 2,
        active_confirmed_by_severity: {
          critical: 1,
          high: 1,
          medium: 0,
          low: 0,
          unset: 0,
        },
      },
      pending_or_verifying_count: 2,
      needs_human_count: 1,
      refuted_or_false_positive_count: 0,
      inconclusive_count: 0,
      truncated: false,
    },
    recent_confirmed_findings: [
      {
        id: findingId,
        title: "JWT 签名未校验算法",
        severity: "high",
        verify_status: "confirmed",
        disposition: "open",
        in_current_round: true,
        canvas_id: CANVAS_ID,
        dedupe_cluster_id: null,
        cluster_confirmed_count: 2,
      },
    ],
    latest_decision: decision,
    decisions: [decision],
  });

  const openui = buildGoalEvaluationOpenUI(data, decision);
  const validation = validateOpenUIReportSource(openui);
  assert.equal(validation.ok, true, JSON.stringify(validation));
  assert.ok(Buffer.byteLength(openui, "utf8") <= OPENUI_REPORT_MAX_BYTES);
  assert.match(openui, /有效高危\/严重/);
  assert.match(openui, /有效已确认簇/);
  assert.match(openui, /本轮新增有效簇/);
  assert.doesNotMatch(openui, /在途任务/);
  assert.doesNotMatch(openui, /"运行中"/);
  assert.match(openui, new RegExp(findingId));
  assert.match(openui, /完整评估说明/);

  const md = buildGoalEvaluationMarkdown(data, decision);
  assert.match(md, /有效高危\/严重 2/);
  assert.match(md, /有效已确认簇 3/);
  assert.match(md, /本轮新增有效簇 2/);
  assert.match(md, /JWT 签名未校验算法/);

  const degradedData = makeGoalAutopilotData({
    findings_summary: null,
    recent_confirmed_findings: [],
    latest_decision: decision,
    decisions: [decision],
  });
  const degradedOpenui = buildGoalEvaluationOpenUI(degradedData, decision);
  assert.equal(validateOpenUIReportSource(degradedOpenui).ok, true);
  assert.doesNotMatch(degradedOpenui, /在途任务/);
  assert.match(degradedOpenui, /可补位/);
  assert.match(degradedOpenui, /已完成/);

  // #2002 / #2004: 短结论与 execSummary 一致时不重复生成 Callout("评估结论")，且无当前轮次时不展示本轮新增有效簇
  const shortDecision = {
    ...decision,
    outcome: "skipped_no_change" as const,
    reason_code: "no_new_surface",
    reason_detail: "当前暂无新增资产变更。",
  };
  const mergedData = makeGoalAutopilotData({
    ui_mode: "active",
    findings_summary: {
      confirmed_distinct_clusters: 4,
      confirmed_raw_count: 4,
      active_confirmed_distinct_clusters: 4,
      archived_confirmed_distinct_clusters: 0,
      active_confirmed_by_severity: {
        critical: 0,
        high: 1,
        medium: 3,
        low: 0,
        unset: 0,
      },
      current_round: null,
      pending_or_verifying_count: 2,
      needs_human_count: 0,
      refuted_or_false_positive_count: 0,
      inconclusive_count: 0,
      truncated: false,
    },
    recent_confirmed_findings: [],
    latest_decision: shortDecision,
    decisions: [shortDecision],
  });
  const mergedOpenui = buildGoalEvaluationOpenUI(mergedData, shortDecision);
  assert.equal(validateOpenUIReportSource(mergedOpenui).ok, true);
  assert.doesNotMatch(mergedOpenui, /Callout\([^)]*"评估结论"/);
  assert.match(mergedOpenui, /"有效高危\/严重"/);
  assert.match(mergedOpenui, /"有效已确认簇"/);
  assert.doesNotMatch(mergedOpenui, /"本轮新增有效簇"/);
  assert.doesNotMatch(mergedOpenui, /"已确认发现簇"/);
  assert.doesNotMatch(mergedOpenui, /"已确认原始数"/);
  assert.doesNotMatch(mergedOpenui, /"在途任务"/);
  assert.doesNotMatch(mergedOpenui, /"运行中"/);
});
