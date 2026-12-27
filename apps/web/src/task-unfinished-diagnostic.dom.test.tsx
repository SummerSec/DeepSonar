import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router-dom";
import type { CanvasSummary, JobDetail } from "./api";
import { deriveCanvasLifecycle } from "./task-lifecycle";
import { TaskListCard } from "./pages/TaskListCard";
import { JobRecoverySummary } from "./JobRecoverySummary";

const JOB_A = "00000000-0000-4000-8000-00000000000a";
const JOB_B = "00000000-0000-4000-8000-00000000000b";

function makeCanvas(overrides: Partial<CanvasSummary> = {}): CanvasSummary {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    title: "合成反序未收尾任务",
    target_json: { target: "https://target.example.test" },
    created_at: "2026-12-20T00:00:00.000Z",
    status: "active",
    archived_at: null,
    started_at: "2026-12-20T01:00:00.000Z",
    ended_at: "2026-12-20T01:10:00.000Z",
    job_count: 2,
    active_count: 0,
    execution_active_count: 0,
    pending_count: 0,
    has_running_job: false,
    execution_state: "running",
    root_status: "active",
    report_status: null,
    last_terminal_job_id: JOB_A,
    last_terminal_job_status: "succeeded",
    finding_count: 0,
    confirmed_count: 0,
    last_job_id: JOB_B,
    last_job_status: "failed",
    last_job_priority: 1,
    last_job_at: "2026-12-20T01:02:00.000Z",
    unfinished_diagnostic: {
      kind: "succeeded_unreported",
      last_progress_source: `最后结束的运行（${JOB_A.slice(0, 8)}）状态为「成功」；另有一项最后创建的运行（${JOB_B.slice(0, 8)}）状态为「失败」，两者顺序不同`,
      stop_reason: "最后结束的运行成功，暂无完成记录或报告",
      blocker: "MISSING_COMPLETION_OR_REPORT",
      available_actions: ["查看最后结束的运行详情", "核对任务总览与既有结果"],
      owner: "任务负责人",
      missing_evidence: "缺少完成记录或有效报告",
      created_vs_finished_diverged: true,
      last_terminal_job_id: JOB_A,
      last_terminal_job_status: "succeeded",
      last_created_job_id: JOB_B,
      last_created_job_status: "failed",
      read_only: true,
      authorizes_retry: false,
    },
    ...overrides,
  };
}

test("#1822 评论 #3 回归：A 先创建后结束成功、B 后创建先失败、目标文字非空时正文与提示一致", async (t) => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  t.after(() => {
    for (const [k, d] of previous) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const noop = () => {};

  const reversed = makeCanvas();
  await act(async () => {
    root.render(
      <MemoryRouter>
        <TaskListCard
          projectId="proj-1"
          canvas={reversed}
          index={0}
          clock={Date.parse("2026-12-20T02:00:00.000Z")}
          onToggleExecution={noop}
          onCancelLastJob={noop}
          onStartNow={noop}
          onResume={noop}
          onRetry={noop}
          onArchive={noop}
          onUnarchive={noop}
          onDelete={noop}
        />
      </MemoryRouter>,
    );
  });

  const text = dom.window.document.body.textContent ?? "";
  // 卡片提供直达最后结束运行 A 的只读详情链接（与 #1859 既有文案测试互补，不重复断言）
  const link = [...dom.window.document.querySelectorAll("a")].find((el) => el.textContent?.trim() === "查看运行详情");
  assert.ok(link, "未收尾卡片应提供查看运行详情入口");
  assert.equal(link.getAttribute("href"), `/projects/proj-1/tasks/${reversed.id}?job=${JOB_A}`);
  assert.doesNotMatch(text, /查看中断详情/);
  // 诊断区域只读展示停止原因与责任角标，缺失证据收纳在 title 提示
  const diagEl = dom.window.document.querySelector('[aria-label="只读未收尾诊断"]');
  const diagText = diagEl?.textContent ?? "";
  assert.match(diagText, /最后结束的运行成功，暂无完成记录或报告/);
  assert.match(diagText, /任务负责人/);
  assert.doesNotMatch(diagText, /责任方：|缺失证据：/);
  assert.match(diagEl?.getAttribute("title") ?? "", /缺少完成记录或有效报告/);

  // 验证未收尾筛选语义：补入有效报告后移出未收尾
  const unfinishedState = deriveCanvasLifecycle(reversed);
  assert.equal(unfinishedState.status, "unfinished");
  const reported = makeCanvas({ report_status: "succeeded" });
  const reportedState = deriveCanvasLifecycle(reported);
  assert.equal(reportedState.status, "completed");
  assert.equal(reportedState.interrupted, false);

  // interrupted 卡片直达 last_terminal_job_id
  const interruptedCanvas = makeCanvas({
    last_terminal_job_status: "orphan",
    last_terminal_job_id: JOB_A,
    last_job_id: JOB_A,
    last_job_status: "orphan",
    unfinished_diagnostic: {
      ...reversed.unfinished_diagnostic!,
      kind: "interrupted",
      stop_reason: "最后结束的运行失联，当前无后续运行",
      blocker: "EXECUTION_ORPHANED",
      owner: "平台管理员",
      created_vs_finished_diverged: false,
    },
  });
  await act(async () => {
    root.render(
      <MemoryRouter>
        <TaskListCard
          projectId="proj-1"
          canvas={interruptedCanvas}
          index={0}
          clock={Date.parse("2026-12-20T02:00:00.000Z")}
          onToggleExecution={noop}
          onCancelLastJob={noop}
          onStartNow={noop}
          onResume={noop}
          onRetry={noop}
          onArchive={noop}
          onUnarchive={noop}
          onDelete={noop}
        />
      </MemoryRouter>,
    );
  });
  const interruptedLink = [...dom.window.document.querySelectorAll("a")].find((el) => el.textContent?.trim() === "查看中断详情");
  assert.ok(interruptedLink);
  assert.equal(interruptedLink.getAttribute("href"), `/projects/proj-1/tasks/${interruptedCanvas.id}?job=${JOB_A}`);

  // JobRecoverySummary：运行成功但任务整体无完成记录/有效报告时不再留白
  const succeededJob: JobDetail = {
    job: {
      id: JOB_A,
      project_id: "proj-1",
      canvas_id: reversed.id,
      type: "audit",
      status: "succeeded",
      error: null,
      started_at: "2026-12-20T01:00:00.000Z",
      finished_at: "2026-12-20T01:10:00.000Z",
      payload_json: {},
      agent_snapshot_json: {},
    },
    events: [],
    findings: [],
    attempts: [],
    effects: [],
    broadcasts: [],
    usage: [],
    missing_modules: [],
    dispatched_prompt: null,
    context_diagnostics: null,
    human_request: null,
  };
  await act(async () => {
    root.render(<JobRecoverySummary detail={succeededJob} events={[]} allowJobRetry={false} taskCompletionMissing />);
  });
  const summaryText = dom.window.document.querySelector('[aria-label="恢复说明"]')?.textContent ?? "";
  assert.match(summaryText, /本次运行成功，任务整体交付尚无完成记录或有效报告/);
  assert.match(summaryText, /请任务负责人核对任务总览/);

  await act(async () => {
    root.render(<JobRecoverySummary detail={succeededJob} events={[]} allowJobRetry={false} taskCompletionMissing={false} />);
  });
  assert.equal(dom.window.document.querySelector('[aria-label="恢复说明"]'), null);
});

test("#1822 P1 界面回归：无活动运行、过期报告标签、stalePhaseNote 与归档未结清风险均不得被隐藏", async (t) => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  t.after(() => {
    for (const [k, d] of previous) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const noop = () => {};
  const renderCard = async (canvas: CanvasSummary) => {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <TaskListCard
            projectId="proj-1"
            canvas={canvas}
            index={0}
            clock={Date.parse("2026-12-20T02:00:00.000Z")}
            onToggleExecution={noop}
            onCancelLastJob={noop}
            onStartNow={noop}
            onResume={noop}
            onRetry={noop}
            onArchive={noop}
            onUnarchive={noop}
            onDelete={noop}
          />
        </MemoryRouter>,
      );
    });
  };

  // 1) active_count=0 + ended_at 非空 + 旧 report_status='generating' + 最后运行失败
  const staleFailed = makeCanvas({
    report_status: "generating",
    last_terminal_job_id: JOB_A,
    last_terminal_job_status: "failed",
    last_job_id: JOB_A,
    last_job_status: "failed",
    unfinished_diagnostic: {
      ...makeCanvas().unfinished_diagnostic!,
      kind: "interrupted",
      stop_reason: "最后结束的运行失败，当前无后续运行",
      blocker: "EXECUTION_FAILED",
      owner: "操作员",
      missing_evidence: "历史标签「generating」，当前无活动运行。",
      created_vs_finished_diverged: false,
    },
  });
  assert.equal(deriveCanvasLifecycle(staleFailed).interrupted, true);
  assert.notEqual(deriveCanvasLifecycle(staleFailed).status, "reporting");
  await renderCard(staleFailed);
  const staleFailedText = dom.window.document.body.textContent ?? "";
  assert.doesNotMatch(staleFailedText, /生成报告/);
  assert.match(staleFailedText, /运行失败/);
  const staleFailedDiagEl = dom.window.document.querySelector('[aria-label="只读未收尾诊断"]');
  assert.match(staleFailedDiagEl?.textContent ?? "", /最后结束的运行失败，当前无后续运行/);
  assert.match(staleFailedDiagEl?.textContent ?? "", /操作员/);
  assert.match(staleFailedDiagEl?.getAttribute("title") ?? "", /当前无活动运行/);

  // 2) stalePhaseNote 兜底（kind='none'、blocker='MISSING_COMPLETION_OR_REPORT'、ended_at=null）
  const staleNoTerminal = makeCanvas({
    ended_at: null,
    root_status: "reporting",
    report_status: "generating",
    last_terminal_job_id: null,
    last_terminal_job_status: null,
    last_job_id: null,
    last_job_status: null,
    unfinished_diagnostic: {
      kind: "none",
      last_progress_source: "存在运行记录，但缺少可用的运行编号",
      stop_reason: "历史记录停留在报告/分析阶段，但当前无活动运行，无法确认报告是否仍在生成。",
      blocker: "MISSING_COMPLETION_OR_REPORT",
      available_actions: ["查看任务总览与历史运行记录"],
      owner: "任务负责人",
      missing_evidence: "历史标签仍记录为「reporting」，但当前无活动运行，不能证明报告仍在生成。缺少有效报告或任务完成记录。",
      created_vs_finished_diverged: false,
      last_terminal_job_id: null,
      last_terminal_job_status: null,
      last_created_job_id: null,
      last_created_job_status: null,
      read_only: true,
      authorizes_retry: false,
    },
  });
  assert.equal(deriveCanvasLifecycle(staleNoTerminal).status, "idle");
  await renderCard(staleNoTerminal);
  const staleNoTerminalText = dom.window.document.body.textContent ?? "";
  assert.doesNotMatch(staleNoTerminalText, /生成报告/);
  const staleNoTerminalDiag = dom.window.document.querySelector('[aria-label="只读未收尾诊断"]')?.textContent ?? "";
  assert.match(staleNoTerminalDiag, /无法确认报告是否仍在生成/);
  assert.match(staleNoTerminalDiag, /任务负责人/);

  // 3) archived + has_unsettled_effect=true：保持已归档标签并展示未结清风险
  const archivedUnsettled = makeCanvas({
    status: "archived",
    archived_at: "2026-12-20T01:30:00.000Z",
    unfinished_diagnostic: {
      ...makeCanvas().unfinished_diagnostic!,
      kind: "unsettled_effect",
      stop_reason: "已归档，仍有未结清外部操作",
      blocker: "EXTERNAL_EFFECT_UNSETTLED",
      owner: "平台管理员",
      missing_evidence: "缺少外部操作结算回执",
      created_vs_finished_diverged: false,
    },
  });
  assert.equal(deriveCanvasLifecycle(archivedUnsettled).status, "archived");
  await renderCard(archivedUnsettled);
  assert.match(dom.window.document.body.textContent ?? "", /已归档/);
  const archivedDiag = dom.window.document.querySelector('[aria-label="只读未收尾诊断"]')?.textContent ?? "";
  assert.match(archivedDiag, /已归档，仍有未结清外部操作/);
  assert.match(archivedDiag, /平台管理员/);

  // 4) 普通 archived（kind='none' 且 blocker=null）不渲染多余诊断条
  const archivedClean = makeCanvas({
    status: "archived",
    archived_at: "2026-12-20T01:30:00.000Z",
    unfinished_diagnostic: {
      ...makeCanvas().unfinished_diagnostic!,
      kind: "none",
      stop_reason: "任务已归档，停止调度",
      blocker: null,
      owner: "无需处理",
      missing_evidence: null,
      created_vs_finished_diverged: false,
    },
  });
  await renderCard(archivedClean);
  assert.equal(dom.window.document.querySelector('[aria-label="只读未收尾诊断"]'), null);
});
