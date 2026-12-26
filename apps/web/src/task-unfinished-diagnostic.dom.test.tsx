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
      stop_reason: "最后结束的运行成功，任务尚无完成记录或有效报告，不构成自动重试授权。",
      blocker: "MISSING_COMPLETION_OR_REPORT",
      available_actions: ["查看最后结束的运行详情", "核对任务总览与既有结果"],
      owner: "任务负责人",
      missing_evidence: "缺少任务完成记录（root_status=succeeded）或有效报告（report_status=succeeded）。",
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
  // 诊断区域只读展示停止原因、责任方与缺失证据
  const diagText = dom.window.document.querySelector('[aria-label="只读未收尾诊断"]')?.textContent ?? "";
  assert.match(diagText, /最后结束的运行成功.*不构成自动重试授权/);
  assert.match(diagText, /责任方：任务负责人/);
  assert.match(diagText, /缺失证据/);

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
      stop_reason: "最后结束的运行失联，当前没有后续工作。错误文本本身不构成重试授权。",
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
  assert.match(summaryText, /不构成自动重试授权/);

  await act(async () => {
    root.render(<JobRecoverySummary detail={succeededJob} events={[]} allowJobRetry={false} taskCompletionMissing={false} />);
  });
  assert.equal(dom.window.document.querySelector('[aria-label="恢复说明"]'), null);
});
