import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { api, type CanvasHumanMessage, type CanvasNode, type JobSummary } from "../api";
import { ApiRequestError } from "../login-error";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  emitOpen() {
    this.onopen?.();
  }

  emitMessage(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  close() {
    this.closed = true;
  }
}

function makeJob(overrides: Partial<JobSummary> & { id: string }): JobSummary {
  return {
    project_id: "proj-1",
    canvas_id: "canvas-1",
    type: "explore",
    status: "running",
    priority: 0,
    created_at: "2026-12-14T10:00:00.000Z",
    started_at: "2026-12-14T10:00:05.000Z",
    finished_at: null,
    role_name: "Explore",
    agent_cli: "pi",
    model: "test-model",
    runtime_image_key: "base",
    credential_provider: "openai",
    error: null,
    ...overrides,
  };
}

function makeNode(overrides: Partial<CanvasNode> & { id: string }): CanvasNode {
  return {
    node_type: "job",
    title: "Explore",
    body_json: {},
    x: 0,
    y: 0,
    w: 200,
    h: 100,
    status: "running",
    verification_status: null,
    job_id: "worker-1",
    updated_at: "2026-12-14T10:00:05.000Z",
    ...overrides,
  };
}

async function setupDom(context: TestContext) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1:5173" });
  dom.window.Element.prototype.scrollIntoView = () => {};
  FakeWebSocket.instances = [];
  const replacements: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    HTMLElement: dom.window.HTMLElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    WebSocket: FakeWebSocket,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(replacements).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const originalApi = { ...api };
  const [{ createRoot }, { TaskGroupChat }, { LiveStream }] = await Promise.all([
    import("react-dom/client"),
    import("./TaskGroupChat"),
    import("../LiveStream"),
  ]);
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  context.after(async () => {
    await act(async () => { root.unmount(); });
    Object.assign(api, originalApi);
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  });
  return { dom, container, root, TaskGroupChat, LiveStream };
}

async function setTextareaValue(dom: JSDOM, textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    textarea.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
}

async function attachFiles(dom: JSDOM, fileInput: HTMLInputElement, files: File[]) {
  await act(async () => {
    Object.defineProperty(fileInput, "files", { value: files, configurable: true });
    fileInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
}

test("#2098 群聊投递原因按需展开，状态变更时移除旧说明", async (t) => {
  const { container, root } = await setupDom(t);
  const { GroupTimelineCard } = await import("./TaskGroupChatViews");
  const render = async (status: CanvasHumanMessage["status"], reason?: CanvasHumanMessage["delivery_blocked_reason"]) => {
    const at = "2026-12-14T10:10:00.000Z";
    const message: CanvasHumanMessage = {
      id: "m", canvas_id: "c", human_node_id: "n", target_kind: "hub", target_node_id: null,
      target_job_id: "j", body: "补充任务说明", attachments: [], status, delivery_blocked_reason: reason,
      planned_at: at, delivered_at: null, acknowledged_at: null, ack_summary: null, error: null,
    };
    await act(async () => root.render(createElement(GroupTimelineCard, {
      entry: { kind: "human", id: "m", at, sender: "操作员", targetLabel: "Hub", targetJobId: "j", targetStage: null, message },
      onMentionJob: () => {}, onSelectMember: () => {},
    })));
  };
  await render("planned", "resume_pending");
  const details = container.querySelector("details")!;
  const summary = details.querySelector("summary")!;
  assert.match(summary.textContent ?? "", /等待注入会话.*投递原因/);
  assert.equal(details.open, false);
  summary.click();
  assert.equal(details.open, true);
  assert.match(details.querySelector("p")?.textContent ?? "", /等待会话恢复/);
  await render("failed", "planned_timeout");
  const failed = container.querySelector("details")!;
  assert.equal(failed.open, false);
  failed.querySelector("summary")!.click();
  assert.ok(failed.open);
  assert.match(failed.textContent ?? "", /10 分钟内未能开始投递/);
  assert.doesNotMatch(container.textContent ?? "", /等待会话恢复/);
  for (const status of ["unknown", "injected", "acknowledged"] as const) {
    await render(status, "planned_timeout");
    assert.equal(container.querySelector("details"), null);
    assert.doesNotMatch(container.textContent ?? "", /10 分钟内未能开始投递/);
  }
});

test("#1633 暂停时给已有活跃成员和 Hub 发消息分别报告事实口径，且只触发单次消息后刷新", async (t) => {
  const { dom, container, root, TaskGroupChat } = await setupDom(t);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  const workerJob = makeJob({ id: "worker-1", type: "explore", role_name: "Explore", status: "running" });
  const workerNode = makeNode({ id: "node-worker-1", job_id: "worker-1", status: "running" });
  const archivedHub = makeJob({ id: "hub-old", type: "hub_reason", role_name: "Hub", status: "succeeded" });

  const sentRequests: Array<{ target: unknown; body: string }> = [];
  const createdMessages: CanvasHumanMessage[] = [];
  let onMessageCreatedCount = 0;

  const createdCanvasMessages: CanvasHumanMessage[] = [];
  Object.assign(api, {
    canvasMessages: async () => ({ items: [...createdMessages], limit: 200 }),
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
    createCanvasMessage: async (_canvasId: string, body: { message_id: string; target: { kind: "hub" | "job" | "request"; node_id?: string }; body: string }) => {
      sentRequests.push({ target: body.target, body: body.body });
      const msg: CanvasHumanMessage = {
        id: body.message_id,
        canvas_id: "canvas-1",
        human_node_id: `hn-${sentRequests.length}`,
        target_kind: body.target.kind === "job" ? "job" : "hub",
        target_node_id: body.target.kind === "job" ? (body.target.node_id ?? null) : null,
        target_job_id: body.target.kind === "job" ? "worker-1" : "hub-new",
        body: body.body,
        status: "planned",
        delivery_status: "planned",
        canvas_paused: true,
        planned_at: `2026-12-14T10:0${sentRequests.length}:00.000Z`,
        delivered_at: null,
        acknowledged_at: null,
        ack_summary: null,
        error: null,
        attachments: [],
      };
      createdMessages.push(msg);
      return msg;
    },
  });

  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-1",
      projectId: "proj-1",
      jobs: [workerJob, archivedHub],
      nodes: [workerNode],
      executionPaused: true,
      onOpenJob: () => {},
      onMessageCreated: () => { onMessageCreatedCount += 1; },
    }));
  });

  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  assert.ok(textarea, "群聊输入框必须渲染");
  const sendBtn = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("发送")) as HTMLButtonElement;
  assert.ok(sendBtn, "发送按钮必须渲染");

  // 1) 暂停态下给已有活跃成员 @explore 发消息：陈述目标存在活跃运行，不误称 Hub 队列，也不承诺恢复后启动 Hub。
  await setTextareaValue(dom, textarea, "@explore 请重点核对会话接口");
  await act(async () => { sendBtn.click(); });
  const textAfterWorker = container.textContent ?? "";
  assert.match(textAfterWorker, /消息已保存至 @explore（尚未注入，尚未获 Agent 确认）/);
  assert.match(textAfterWorker, /当前任务处于暂停状态，目标存在活跃运行，实际投递结果以账本状态为准/);
  assert.doesNotMatch(textAfterWorker, /恢复执行后将自动启动|写入 Hub 队列/);
  assert.equal(onMessageCreatedCount, 1);

  // 2) 暂停态下给 Hub 发消息（当前仅有已结束 Hub）：陈述目标当前无活跃运行，不承诺恢复后自动启动并注入。
  await setTextareaValue(dom, textarea, "排查完权限后再查导入导出");
  await act(async () => { sendBtn.click(); });
  const textAfterHub = container.textContent ?? "";
  assert.match(textAfterHub, /消息已保存至 Hub（尚未注入，尚未获 Agent 确认）/);
  assert.match(textAfterHub, /当前任务处于暂停状态，目标当前无活跃运行，实际投递结果以队列与账本状态为准/);
  assert.doesNotMatch(textAfterHub, /恢复执行后将自动启动/);
  assert.match(textAfterHub, /Hub #2 待调度（任务已暂停）/);
  assert.equal(onMessageCreatedCount, 2);
});

test("#1633 重叠的慢轮询响应晚于新消息与后续刷新到达时，不得覆盖新消息或倒退投递状态", async (t) => {
  const { dom, container, root, TaskGroupChat } = await setupDom(t);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  const oldMsg: CanvasHumanMessage = {
    id: "msg-old",
    canvas_id: "canvas-1",
    human_node_id: "hn-old",
    target_kind: "hub",
    target_node_id: null,
    target_job_id: "hub-old",
    body: "旧消息正文",
    status: "acknowledged",
    planned_at: "2026-12-14T10:00:00.000Z",
    delivered_at: "2026-12-14T10:00:01.000Z",
    acknowledged_at: "2026-12-14T10:00:02.000Z",
    ack_summary: "已收到",
    error: null,
    attachments: [],
  };

  let feedCall = 0;
  const slowPollMessages = deferred<{ items: CanvasHumanMessage[]; limit: number }>();
  const postSendMessages = deferred<{ items: CanvasHumanMessage[]; limit: number }>();

  const createdCanvasMessages: CanvasHumanMessage[] = [];
  Object.assign(api, {
    canvasMessages: async () => {
      feedCall += 1;
      if (feedCall === 1) return { items: [oldMsg], limit: 200 };
      if (feedCall === 2) return slowPollMessages.promise;
      return postSendMessages.promise;
    },
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
    createCanvasMessage: async (_canvasId: string, body: { message_id: string; body: string }) => ({
      id: body.message_id,
      canvas_id: "canvas-1",
      human_node_id: "hn-new",
      target_kind: "hub",
      target_node_id: null,
      target_job_id: "hub-new",
      body: body.body,
      status: "planned",
      delivery_status: "planned",
      planned_at: "2026-12-14T10:05:00.000Z",
      delivered_at: null,
      acknowledged_at: null,
      ack_summary: null,
      error: null,
      attachments: [],
    }),
  });

  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-1",
      projectId: "proj-1",
      jobs: [makeJob({ id: "hub-old", type: "hub_reason", role_name: "Hub", status: "succeeded" })],
      nodes: [],
      onOpenJob: () => {},
    }));
  });
  assert.equal(feedCall, 1);

  // 触发一次 4s 轮询，但让它在途挂起（返回旧快照 [oldMsg]）。
  await act(async () => { t.mock.timers.tick(4000); });
  assert.equal(feedCall, 2);

  // 慢轮询尚未返回时发送一条新消息，触发第 3 次刷新。
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  const sendBtn = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("发送")) as HTMLButtonElement;
  await setTextareaValue(dom, textarea, "并发期间发送的新消息");
  await act(async () => { sendBtn.click(); });
  assert.equal(feedCall, 3);
  assert.match(container.textContent ?? "", /并发期间发送的新消息/);

  // 第 3 次刷新先返回，携带已注入的新消息状态。
  const injectedNewMsg: CanvasHumanMessage = {
    id: "msg-injected",
    canvas_id: "canvas-1",
    human_node_id: "hn-new",
    target_kind: "hub",
    target_node_id: null,
    target_job_id: "hub-new",
    body: "并发期间发送的新消息",
    status: "injected",
    planned_at: "2026-12-14T10:05:00.000Z",
    delivered_at: "2026-12-14T10:05:01.000Z",
    acknowledged_at: null,
    ack_summary: null,
    error: null,
    attachments: [],
  };
  await act(async () => {
    postSendMessages.resolve({ items: [oldMsg, injectedNewMsg], limit: 200 });
    await Promise.resolve();
  });
  assert.match(container.textContent ?? "", /已注入会话，等待 Agent 确认/);

  // 较早发出的慢轮询（第 2 次）此时晚到，仅含旧消息 [oldMsg]，必须被代际序号丢弃。
  await act(async () => {
    slowPollMessages.resolve({ items: [oldMsg], limit: 200 });
    await Promise.resolve();
  });
  const finalText = container.textContent ?? "";
  assert.match(finalText, /并发期间发送的新消息/);
  assert.match(finalText, /已注入会话，等待 Agent 确认/);
});

test("#1633 启动中 Hub 从 provisioning 平滑过渡到实时流连接且不被 409 JOB_NOT_RUNNING 误判为结束", async (t) => {
  const { container, root, LiveStream } = await setupDom(t);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

  let ticketCalls = 0;
  const createdCanvasMessages: CanvasHumanMessage[] = [];
  Object.assign(api, {
    jobStreamPage: async () => ({
      items: [],
      next_cursor: null,
      has_more: false,
      visibility: "available",
      live: true,
      unpersisted: false,
      truncated: false,
      gap: false,
    }),
    createWsTicket: async () => {
      ticketCalls += 1;
      if (ticketCalls === 1) {
        throw new ApiRequestError({
          method: "POST",
          path: "/auth/ws-ticket",
          status: 409,
          errorCode: "JOB_NOT_RUNNING",
          serverMessage: "job is not running",
          jobStatus: "provisioning",
        });
      }
      return { ticket: "ws-ticket-ok", expires_at: "2026-12-14T10:10:00.000Z" };
    },
  });

  // 阶段 1：provisioning 启动态，展示启动提示，不显示已结束。
  await act(async () => {
    root.render(createElement(LiveStream, {
      jobId: "hub-new",
      active: true,
      jobStatus: "provisioning",
      agentLabel: "pi · Hub",
    }));
  });
  assert.match(container.textContent ?? "", /正在准备沙箱与运行环境/);
  assert.doesNotMatch(container.textContent ?? "", /Job 已结束|会话已结束/);
  assert.equal(ticketCalls, 0);

  // 阶段 2：切入 running，首次申请 ws-ticket 遭遇过渡态 409 JOB_NOT_RUNNING(provisioning)，保持可重试而不误判结束。
  await act(async () => {
    root.render(createElement(LiveStream, {
      jobId: "hub-new",
      active: true,
      jobStatus: "running",
      agentLabel: "pi · Hub",
    }));
  });
  assert.equal(ticketCalls, 1);
  assert.match(container.textContent ?? "", /正在准备沙箱与运行环境/);
  assert.doesNotMatch(container.textContent ?? "", /Job 已结束|会话已结束/);

  // 阶段 3：退避重试拿到票据并建立 WebSocket，收到实时帧后正确渲染流内容。
  await act(async () => {
    t.mock.timers.tick(600);
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(ticketCalls, 2);
  assert.equal(FakeWebSocket.instances.length, 1);
  await act(async () => {
    FakeWebSocket.instances[0]!.emitOpen();
    FakeWebSocket.instances[0]!.emitMessage({
      attempt_id: "att-1",
      seq: 1,
      at: 1_760_000_000_000,
      type: "text.delta",
      delta: "Hub 已连接并开始分析",
    });
  });
  const liveText = container.textContent ?? "";
  assert.match(liveText, /live/);
  assert.match(liveText, /对话实时同步中/);
  assert.doesNotMatch(liveText, /Pi 对话/);
  assert.match(liveText, /Hub 已连接并开始分析/);
  assert.doesNotMatch(liveText, /Job 已结束|会话已结束/);
});

test("#1633 TaskCanvasPage 群聊发消息仅触发单次 jobs 刷新，且早发慢响应不会覆盖新唤醒 Hub 状态", async (t) => {
  const { registerHooks } = await import("node:module");
  const { createMemoryRouter, RouterProvider } = await import("react-router-dom");
  const { AuthProvider, RequireAuth } = await import("../auth");
  const { ConfirmDialogProvider } = await import("../components/ConfirmDialog");

  const hooks = registerHooks({
    load(url, options, nextLoad) {
      for (const name of ["CanvasView", "TerminalPanel"]) {
        if (url.endsWith(`/${name}.tsx`)) return { format: "module", source: `export function ${name}() { return null; }`, shortCircuit: true };
      }
      if (url.endsWith(".css")) return { format: "module", source: "export {};", shortCircuit: true };
      return nextLoad(url, options);
    },
  });
  t.after(() => hooks.deregister());

  const { dom, container, root } = await setupDom(t);
  const { TaskCanvasPage } = await import("../pages/TaskCanvasPage");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

  const archivedHub = makeJob({ id: "hub-old", project_id: "proj-1", canvas_id: "canvas-1", type: "hub_reason", role_name: "Hub", status: "succeeded", created_at: "2026-12-14T10:00:00.000Z" });
  const awakenedHub = makeJob({ id: "hub-new", project_id: "proj-1", canvas_id: "canvas-1", type: "hub_reason", role_name: "Hub", status: "provisioning", created_at: "2026-12-14T10:05:00.000Z" });

  let jobsCalls = 0;
  const slowPollJobs = deferred<{ items: JobSummary[]; after: null; has_more: boolean; next_cursor: null }>();
  const postSendJobs = deferred<{ items: JobSummary[]; after: null; has_more: boolean; next_cursor: null }>();

  const createdCanvasMessages: CanvasHumanMessage[] = [];
  Object.assign(api, {
    authStatus: async () => ({ auth_required: false }),
    projects: async () => [{ id: "proj-1", name: "测试项目", created_at: "2026-12-14T09:00:00.000Z" }],
    canvas: async () => ({
      id: "canvas-1",
      project_id: "proj-1",
      title: "联调任务",
      status: "active",
      execution_state: "running",
      created_at: "2026-12-14T09:00:00.000Z",
      target_json: {},
    }),
    canvasGraph: async () => ({ nodes: [], edges: [] }),
    canvasJobs: async () => [archivedHub],
    jobsPage: async () => {
      jobsCalls += 1;
      if (jobsCalls === 1) return { items: [archivedHub], after: null, has_more: false, next_cursor: null };
      if (jobsCalls === 2) return slowPollJobs.promise;
      return postSendJobs.promise;
    },
    findingsPage: async () => ({ items: [], after: null, next_cursor: null, has_more: false, watermark: "now", live: false }),
    factsPage: async () => ({ items: [], has_more: false, next_cursor: null }),
    factsSummary: async () => ({ canvas_id: "canvas-1", total: 0, verification_status: [], conflict_count: 0, latest_updated_at: null }),
    projectFindingsSummary: async () => ({ total: 0, by_severity: {}, by_verify_status: {}, by_disposition: {} }),
    projectReports: async () => ({ tasks: [] }),
    canvasReports: async () => [],
    canvasConvergence: async () => ({
      canvas_id: "canvas-1",
      ready: false,
      blocking_reasons: [],
      open_findings: 0,
      unverified_findings: 0,
      pending_human_requests: 0,
      active_jobs: 0,
      blocking_effects: [],
      blocking_effects_truncated: false,
      usage_awaiting_verification: [],
      usage_awaiting_verification_truncated: false,
      report_available: false,
      latest_report_id: null,
    }),
    canvasMessages: async () => ({ items: [...createdCanvasMessages], limit: 200 }),
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
    createCanvasMessage: async (_canvasId: string, body: { message_id: string; body: string }) => {
      const created: CanvasHumanMessage = {
        id: body.message_id,
        canvas_id: "canvas-1",
        human_node_id: "hn-wake",
        target_kind: "hub",
        target_node_id: null,
        target_job_id: "hub-new",
        body: body.body,
        status: "planned",
        delivery_status: "planned",
        planned_at: "2026-12-14T10:05:00.000Z",
        delivered_at: null,
        acknowledged_at: null,
        ack_summary: null,
        error: null,
        attachments: [],
      };
      createdCanvasMessages.push(created);
      return created;
    },
  });

  const router = createMemoryRouter([{
    path: "/projects/:projectId/tasks/:canvasId",
    element: createElement(RequireAuth, null, createElement(TaskCanvasPage)),
  }], { initialEntries: ["/projects/proj-1/tasks/canvas-1?tab=chat"] });

  await act(async () => {
    root.render(createElement(AuthProvider, null, createElement(ConfirmDialogProvider, null, createElement(RouterProvider, { router }))));
  });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(jobsCalls, 1);

  // 触发 5 秒定时轮询（第 2 次 jobsPage），让它在途挂起。
  await act(async () => { t.mock.timers.tick(5000); });
  assert.equal(jobsCalls, 2);

  // 发送群聊消息：TaskCanvasPage 只能触发 1 次消息后 jobsPage 刷新（jobsCalls 2 -> 3，而非 2 -> 4）。
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  assert.ok(textarea, "TaskCanvasPage 群聊页签输入框必须渲染");
  const sendBtn = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("发送")) as HTMLButtonElement;
  await setTextareaValue(dom, textarea, "请并行核查越权路径");
  await act(async () => { sendBtn.click(); });
  assert.equal(jobsCalls, 3, "发送消息后必须仅触发单次 jobs 刷新，避免重复请求");

  // 第 3 次刷新先返回（新 Hub 已进入 provisioning），随后早发的第 2 次慢轮询返回旧状态（仅 archivedHub）。
  await act(async () => {
    postSendJobs.resolve({ items: [awakenedHub, archivedHub], after: null, has_more: false, next_cursor: null });
    await Promise.resolve();
  });
  assert.match(container.textContent ?? "", /Hub #2准备环境/);
  assert.match(container.textContent ?? "", /Hub #2 准备沙箱中/);

  await act(async () => {
    slowPollJobs.resolve({ items: [archivedHub], after: null, has_more: false, next_cursor: null });
    await Promise.resolve();
  });
  assert.match(container.textContent ?? "", /Hub #2准备环境/, "晚到的旧 jobs 轮询响应不得回退新唤醒 Hub 状态");
  assert.match(container.textContent ?? "", /Hub #2 准备沙箱中/, "晚到的旧 jobs 轮询响应不得回退消息卡片上的新 Hub 阶段");
});

test("#1670 Hub 处于 waiting_human 时，群聊直接发送或点击 @回复此请求 必须携带权威 request_id 和 expected_revision", async (t) => {
  const { dom, container, root, TaskGroupChat } = await setupDom(t);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  const waitingHub = makeJob({ id: "hub-wait-1", type: "hub_reason", role_name: "Hub", status: "waiting_human" });
  const interventionNode = makeNode({
    id: "human-node-1",
    node_type: "human",
    job_id: "hub-wait-1",
    status: "open",
    title: "需要人工结清阻塞效果",
    body_json: { reason: "完成提案被 4 条未决效果阻塞" },
  });

  const jobDetailDeferred = deferred<Awaited<ReturnType<typeof api.job>>>();
  let readJobCalls = 0;
  const sentPayloads: Array<{ target: unknown; body: string }> = [];

  Object.assign(api, {
    canvasMessages: async () => ({ items: [], limit: 200 }),
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
    job: async (jobId: string) => {
      readJobCalls += 1;
      assert.equal(jobId, "hub-wait-1");
      return jobDetailDeferred.promise;
    },
    createCanvasMessage: async (_canvasId: string, body: { message_id: string; target: unknown; body: string }) => {
      sentPayloads.push({ target: body.target, body: body.body });
      return {
        id: body.message_id,
        canvas_id: "canvas-1",
        human_node_id: "hn-reply-1",
        target_kind: "job" as const,
        target_node_id: null,
        target_job_id: "hub-wait-1",
        body: body.body,
        status: "planned" as const,
        delivery_status: "planned" as const,
        planned_at: "2026-12-16T12:50:12.000Z",
        delivered_at: null,
        acknowledged_at: null,
        ack_summary: null,
        error: null,
        attachments: [],
      };
    },
  });

  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-1",
      projectId: "proj-1",
      jobs: [waitingHub],
      nodes: [interventionNode],
      onOpenJob: () => {},
    }));
  });
  await act(async () => { await Promise.resolve(); });

  assert.equal(readJobCalls, 1, "Hub 处于 waiting_human 时群聊必须立即读取权威人工请求");
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  const sendBtn = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("发送")) as HTMLButtonElement;
  await setTextareaValue(dom, textarea, "已核实并保持阻塞");
  assert.equal(sendBtn.disabled, true, "请求版本加载完成前禁止以裸 hub 目标发送");
  assert.match(container.textContent ?? "", /绑定人工请求/);

  await act(async () => {
    jobDetailDeferred.resolve({
      job: { id: "hub-wait-1", canvas_id: "canvas-1", status: "waiting_human" },
      human_request: { event_id: "req-hub-1", current: true, payload: { reason: "完成提案被 4 条未决效果阻塞" } },
      human_continuation: { id: "req-hub-1", revision: 0, status: "open" },
    } as Awaited<ReturnType<typeof api.job>>);
    await Promise.resolve();
    await Promise.resolve();
  });

  assert.equal(sendBtn.disabled, false);
  await act(async () => { sendBtn.click(); });
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0], {
    target: { kind: "request", request_id: "req-hub-1", expected_revision: 0 },
    body: "已核实并保持阻塞",
  });

  // 点击人工求助卡片上的「@ 回复此请求」按钮，写入 @hub 后依然绑定 request 引用而非裸 { kind: "hub" }。
  const replyBtn = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("@ 回复此请求")) as HTMLButtonElement;
  assert.ok(replyBtn, "人工求助卡片应提供 @ 回复此请求 快捷按钮");
  await act(async () => { replyBtn.click(); });
  assert.equal(textarea.value, "@hub ");
  await setTextareaValue(dom, textarea, "@hub 确认按原计划继续");
  await act(async () => { sendBtn.click(); });
  assert.equal(sentPayloads.length, 2);
  assert.deepEqual(sentPayloads[1], {
    target: { kind: "request", request_id: "req-hub-1", expected_revision: 0 },
    body: "确认按原计划继续",
  });
});

test("#1670 群聊已有草稿与附件时，请求 A 替换为请求 B 或版本变化必须拦截发送并保留草稿与附件", async (t) => {
  const { dom, container, root, TaskGroupChat } = await setupDom(t);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  const waitingHub = makeJob({ id: "hub-wait-1", type: "hub_reason", role_name: "Hub", status: "waiting_human" });
  const nodeA = makeNode({
    id: "human-node-a",
    node_type: "human",
    job_id: "hub-wait-1",
    status: "open",
    title: "问题 A",
    updated_at: "2026-12-16T13:00:00.000Z",
    body_json: { reason: "问题 A：是否放行外网扫描" },
  });
  const nodeB = makeNode({
    id: "human-node-b",
    node_type: "human",
    job_id: "hub-wait-1",
    status: "open",
    title: "问题 B",
    updated_at: "2026-12-16T13:02:00.000Z",
    body_json: { reason: "问题 B：是否批准生产账号验证" },
  });

  let currentJobDetail = {
    job: { id: "hub-wait-1", canvas_id: "canvas-1", status: "waiting_human" },
    human_request: { event_id: "req-hub-a", current: true, payload: { reason: "问题 A：是否放行外网扫描" } },
    human_continuation: { id: "req-hub-a", revision: 0, status: "open" },
  } as Awaited<ReturnType<typeof api.job>>;
  const uploadedFiles: string[] = [];
  const sentPayloads: Array<{ target: unknown; body: string; attachment_version_ids?: string[] }> = [];

  Object.assign(api, {
    canvasMessages: async () => ({ items: [], limit: 200 }),
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
    job: async () => currentJobDetail,
    uploadProjectSharedAsset: async (_projectId: string, file: File) => {
      uploadedFiles.push(file.name);
      return { version_id: `ver-${uploadedFiles.length}` };
    },
    createCanvasMessage: async (
      _canvasId: string,
      body: { message_id: string; target: unknown; body: string; attachment_version_ids?: string[] },
    ) => {
      sentPayloads.push({ target: body.target, body: body.body, attachment_version_ids: body.attachment_version_ids });
      return {
        id: body.message_id,
        canvas_id: "canvas-1",
        human_node_id: "hn-reply-b",
        target_kind: "job" as const,
        target_node_id: null,
        target_job_id: "hub-wait-1",
        body: body.body,
        status: "planned" as const,
        delivery_status: "planned" as const,
        planned_at: "2026-12-16T13:03:00.000Z",
        delivered_at: null,
        acknowledged_at: null,
        ack_summary: null,
        error: null,
        attachments: [],
      };
    },
  });

  const renderChat = async (nodes: CanvasNode[]) => {
    await act(async () => {
      root.render(createElement(TaskGroupChat, {
        canvasId: "canvas-1",
        projectId: "proj-1",
        jobs: [waitingHub],
        nodes,
        onOpenJob: () => {},
      }));
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  };

  await renderChat([nodeA]);

  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
  const sendBtn = () => Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "发送") as HTMLButtonElement;

  await setTextareaValue(dom, textarea, "写给问题 A 的审批草稿");
  await attachFiles(dom, fileInput, [new dom.window.File(["dummy-evidence"], "evidence-a.txt", { type: "text/plain" })]);
  assert.equal(sendBtn().disabled, false);
  assert.match(container.textContent ?? "", /evidence-a\.txt/);

  // 轮询期间问题 A 被替换为问题 B：必须阻断静默改投，保留正文与附件，且不得自动上传或发送。
  currentJobDetail = {
    job: { id: "hub-wait-1", canvas_id: "canvas-1", status: "waiting_human" },
    human_request: { event_id: "req-hub-b", current: true, payload: { reason: "问题 B：是否批准生产账号验证" } },
    human_continuation: { id: "req-hub-b", revision: 0, status: "open" },
  } as Awaited<ReturnType<typeof api.job>>;
  await renderChat([{ ...nodeA, status: "closed" }, nodeB]);

  assert.equal(sendBtn().disabled, true, "请求 A 替换为请求 B 后不得沿用旧草稿直接发送");
  assert.equal(textarea.value, "写给问题 A 的审批草稿", "请求变化后必须保留已输入正文");
  assert.match(container.textContent ?? "", /evidence-a\.txt/, "请求变化后必须保留已添加附件");
  assert.match(container.textContent ?? "", /人工请求或版本已变化/);
  await act(async () => { sendBtn().click(); });
  assert.equal(uploadedFiles.length, 0);
  assert.equal(sentPayloads.length, 0);

  // 点击显式确认仅解除阻断，绝不自动提交。
  const confirmBtn = () => Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("确认用此草稿回复当前请求")) as HTMLButtonElement | undefined;
  assert.ok(confirmBtn(), "必须提供显式确认按钮");
  await act(async () => { confirmBtn()!.click(); });
  assert.equal(uploadedFiles.length, 0, "确认按钮本身不得自动上传附件");
  assert.equal(sentPayloads.length, 0, "确认按钮本身不得自动发送消息");
  assert.equal(sendBtn().disabled, false);

  // 同请求 B 的 revision 再次递增（0 -> 1）：同样必须重新拦截、保留草稿与附件并等待再次显式确认。
  currentJobDetail = {
    job: { id: "hub-wait-1", canvas_id: "canvas-1", status: "waiting_human" },
    human_request: { event_id: "req-hub-b", current: true, payload: { reason: "问题 B（修订 1）：补充范围" } },
    human_continuation: { id: "req-hub-b", revision: 1, status: "open" },
  } as Awaited<ReturnType<typeof api.job>>;
  await renderChat([{ ...nodeA, status: "closed" }, { ...nodeB, updated_at: "2026-12-16T13:04:00.000Z" }]);
  assert.equal(sendBtn().disabled, true, "同请求版本变化后必须重新拦截发送");
  assert.equal(textarea.value, "写给问题 A 的审批草稿");
  assert.match(container.textContent ?? "", /evidence-a\.txt/);
  await act(async () => { confirmBtn()!.click(); });
  assert.equal(uploadedFiles.length, 0);
  assert.equal(sentPayloads.length, 0);
  assert.equal(sendBtn().disabled, false);

  // 显式点击发送后，才携带请求 B 最新修订的权威引用和保留的附件发送。
  await act(async () => { sendBtn().click(); });
  assert.deepEqual(uploadedFiles, ["evidence-a.txt"]);
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0], {
    target: { kind: "request", request_id: "req-hub-b", expected_revision: 1 },
    body: "写给问题 A 的审批草稿",
    attachment_version_ids: ["ver-1"],
  });
});

test("#1670 群聊已有草稿与附件时，waiting_human 结束回退为普通 Hub 必须拦截静默降级并保留草稿与附件", async (t) => {
  const { dom, container, root, TaskGroupChat } = await setupDom(t);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  const waitingHub = makeJob({ id: "hub-wait-1", type: "hub_reason", role_name: "Hub", status: "waiting_human" });
  const runningHub = makeJob({ id: "hub-wait-1", type: "hub_reason", role_name: "Hub", status: "running" });
  const openNode = makeNode({
    id: "human-node-1",
    node_type: "human",
    job_id: "hub-wait-1",
    status: "open",
    title: "等待确认",
    updated_at: "2026-12-16T13:10:00.000Z",
    body_json: { reason: "等待人工确认范围" },
  });

  const firstRead = deferred<Awaited<ReturnType<typeof api.job>>>();
  const uploadedFiles: string[] = [];
  const sentPayloads: Array<{ target: unknown; body: string; attachment_version_ids?: string[] }> = [];

  Object.assign(api, {
    canvasMessages: async () => ({ items: [], limit: 200 }),
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
    job: async () => firstRead.promise,
    uploadProjectSharedAsset: async (_projectId: string, file: File) => {
      uploadedFiles.push(file.name);
      return { version_id: `ver-${uploadedFiles.length}` };
    },
    createCanvasMessage: async (
      _canvasId: string,
      body: { message_id: string; target: unknown; body: string; attachment_version_ids?: string[] },
    ) => {
      sentPayloads.push({ target: body.target, body: body.body, attachment_version_ids: body.attachment_version_ids });
      return {
        id: body.message_id,
        canvas_id: "canvas-1",
        human_node_id: "hn-hub-1",
        target_kind: "hub" as const,
        target_node_id: null,
        target_job_id: "hub-wait-1",
        body: body.body,
        status: "planned" as const,
        delivery_status: "planned" as const,
        planned_at: "2026-12-16T13:12:00.000Z",
        delivered_at: null,
        acknowledged_at: null,
        ack_summary: null,
        error: null,
        attachments: [],
      };
    },
  });

  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-1",
      projectId: "proj-1",
      jobs: [waitingHub],
      nodes: [openNode],
      onOpenJob: () => {},
    }));
  });

  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
  const sendBtn = () => Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "发送") as HTMLButtonElement;

  // 在首次请求读取尚未返回前即写入正文与附件，锁定回复意图。
  await setTextareaValue(dom, textarea, "范围确认草稿");
  await attachFiles(dom, fileInput, [new dom.window.File(["scope-proof"], "scope.txt", { type: "text/plain" })]);
  assert.equal(sendBtn().disabled, true);

  // waiting_human 结束（Hub 回到 running），目标回退为普通 Hub：必须阻断静默降级发送并保留草稿与附件。
  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-1",
      projectId: "proj-1",
      jobs: [runningHub],
      nodes: [{ ...openNode, status: "closed" }],
      onOpenJob: () => {},
    }));
  });
  await act(async () => {
    firstRead.resolve({
      job: { id: "hub-wait-1", canvas_id: "canvas-1", status: "waiting_human" },
      human_request: { event_id: "req-hub-1", current: true, payload: { reason: "等待人工确认范围" } },
      human_continuation: { id: "req-hub-1", revision: 0, status: "open" },
    } as Awaited<ReturnType<typeof api.job>>);
    await Promise.resolve();
    await Promise.resolve();
  });

  assert.equal(sendBtn().disabled, true, "等待人工结束后不得静默降级为普通 Hub 消息发送");
  assert.equal(textarea.value, "范围确认草稿", "等待结束后必须保留草稿正文");
  assert.match(container.textContent ?? "", /scope\.txt/, "等待结束后必须保留草稿附件");
  assert.match(container.textContent ?? "", /不再等待人工回复/);
  await act(async () => { sendBtn().click(); });
  assert.equal(uploadedFiles.length, 0);
  assert.equal(sentPayloads.length, 0);

  // 仅在显式点击「确认改作普通消息」后解锁，且确认本身不自动发送。
  const repurposeBtn = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("确认改作普通消息")) as HTMLButtonElement;
  assert.ok(repurposeBtn, "必须提供显式改作普通消息确认按钮");
  await act(async () => { repurposeBtn.click(); });
  assert.equal(uploadedFiles.length, 0);
  assert.equal(sentPayloads.length, 0);
  assert.equal(sendBtn().disabled, false);

  await act(async () => { sendBtn().click(); });
  assert.deepEqual(uploadedFiles, ["scope.txt"]);
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0], {
    target: { kind: "hub" },
    body: "范围确认草稿",
    attachment_version_ids: ["ver-1"],
  });
});

test("#1670 首次读取 A 尚未返回时同 Job 切到 B 且 B 先返回，必须拦截静默改投并保留正文与附件", async (t) => {
  const { dom, container, root, TaskGroupChat } = await setupDom(t);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  const waitingHub = makeJob({ id: "hub-wait-1", type: "hub_reason", role_name: "Hub", status: "waiting_human" });
  const nodeA = makeNode({
    id: "human-node-a",
    node_type: "human",
    job_id: "hub-wait-1",
    status: "open",
    title: "问题 A",
    updated_at: "2026-12-16T13:20:00.000Z",
    body_json: { reason: "问题 A：是否放行灰度扫描" },
  });
  const nodeB = makeNode({
    id: "human-node-b",
    node_type: "human",
    job_id: "hub-wait-1",
    status: "open",
    title: "问题 B",
    updated_at: "2026-12-16T13:21:00.000Z",
    body_json: { reason: "问题 B：是否批准生产回放" },
  });

  const readA = deferred<Awaited<ReturnType<typeof api.job>>>();
  const readB = deferred<Awaited<ReturnType<typeof api.job>>>();
  let jobReads = 0;
  const uploadedFiles: string[] = [];
  const sentPayloads: Array<{ target: unknown; body: string; attachment_version_ids?: string[] }> = [];

  Object.assign(api, {
    canvasMessages: async () => ({ items: [], limit: 200 }),
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
    job: async (jobId: string) => {
      assert.equal(jobId, "hub-wait-1");
      jobReads += 1;
      return jobReads === 1 ? readA.promise : readB.promise;
    },
    uploadProjectSharedAsset: async (_projectId: string, file: File) => {
      uploadedFiles.push(file.name);
      return { version_id: `ver-${uploadedFiles.length}` };
    },
    createCanvasMessage: async (
      _canvasId: string,
      body: { message_id: string; target: unknown; body: string; attachment_version_ids?: string[] },
    ) => {
      sentPayloads.push({ target: body.target, body: body.body, attachment_version_ids: body.attachment_version_ids });
      return {
        id: body.message_id,
        canvas_id: "canvas-1",
        human_node_id: "hn-reply-b",
        target_kind: "job" as const,
        target_node_id: null,
        target_job_id: "hub-wait-1",
        body: body.body,
        status: "planned" as const,
        delivery_status: "planned" as const,
        planned_at: "2026-12-16T13:22:00.000Z",
        delivered_at: null,
        acknowledged_at: null,
        ack_summary: null,
        error: null,
        attachments: [],
      };
    },
  });

  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-1",
      projectId: "proj-1",
      jobs: [waitingHub],
      nodes: [nodeA],
      onOpenJob: () => {},
    }));
  });
  assert.equal(jobReads, 1);

  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
  const sendBtn = () => Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "发送") as HTMLButtonElement;

  // 在 A 的权威详情尚在途时填写正文与附件，锁定的是 A 的版本提示。
  await setTextareaValue(dom, textarea, "写给问题 A 的草稿");
  await attachFiles(dom, fileInput, [new dom.window.File(["pending-a"], "pending-a.txt", { type: "text/plain" })]);
  assert.equal(sendBtn().disabled, true, "A 尚未返回权威引用前禁止发送");

  // 同一个 waiting_human Hub 切到问题 B，且 B 的详情先返回。
  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-1",
      projectId: "proj-1",
      jobs: [waitingHub],
      nodes: [{ ...nodeA, status: "closed" }, nodeB],
      onOpenJob: () => {},
    }));
  });
  assert.equal(jobReads, 2, "同 Job 节点版本提示变化必须重新读取权威请求");

  await act(async () => {
    readB.resolve({
      job: { id: "hub-wait-1", canvas_id: "canvas-1", status: "waiting_human" },
      human_request: { event_id: "req-hub-b", current: true, payload: { reason: "问题 B：是否批准生产回放" } },
      human_continuation: { id: "req-hub-b", revision: 0, status: "open" },
    } as Awaited<ReturnType<typeof api.job>>);
    await Promise.resolve();
    await Promise.resolve();
  });

  assert.equal(sendBtn().disabled, true, "A 未返回期间切到 B 且 B 先返回，不得静默把 B 补进旧草稿锁");
  assert.equal(textarea.value, "写给问题 A 的草稿", "拦截后必须保留已输入正文");
  assert.match(container.textContent ?? "", /pending-a\.txt/, "拦截后必须保留已添加附件");
  assert.match(container.textContent ?? "", /人工请求或版本已变化/);
  await act(async () => { sendBtn().click(); });
  assert.equal(uploadedFiles.length, 0);
  assert.equal(sentPayloads.length, 0);

  // 即使迟到的 A 响应随后返回，也绝不能解除阻断或覆盖 B。
  await act(async () => {
    readA.resolve({
      job: { id: "hub-wait-1", canvas_id: "canvas-1", status: "waiting_human" },
      human_request: { event_id: "req-hub-a", current: true, payload: { reason: "问题 A：是否放行灰度扫描" } },
      human_continuation: { id: "req-hub-a", revision: 0, status: "open" },
    } as Awaited<ReturnType<typeof api.job>>);
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(sendBtn().disabled, true);
  assert.equal(uploadedFiles.length, 0);
  assert.equal(sentPayloads.length, 0);

  // 仅在人工核对并显式确认后解锁（不自动发送），手动点击发送才提交到 B。
  const confirmBtn = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("确认用此草稿回复当前请求")) as HTMLButtonElement;
  assert.ok(confirmBtn, "必须提供显式确认按钮");
  await act(async () => { confirmBtn.click(); });
  assert.equal(uploadedFiles.length, 0);
  assert.equal(sentPayloads.length, 0);
  assert.equal(sendBtn().disabled, false);

  await act(async () => { sendBtn().click(); });
  assert.deepEqual(uploadedFiles, ["pending-a.txt"]);
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0], {
    target: { kind: "request", request_id: "req-hub-b", expected_revision: 0 },
    body: "写给问题 A 的草稿",
    attachment_version_ids: ["ver-1"],
  });
});

test("群聊成员栏按轮次聚合 Hub 与派生 Agent，不活跃历史轮次默认折叠并按数字顺序区分成员", async (t) => {
  const { container, root, TaskGroupChat } = await setupDom(t);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  const jobs: JobSummary[] = [
    makeJob({ id: "hub-1", type: "hub_reason", role_name: "Hub", status: "succeeded", created_at: "2026-12-14T10:00:00.000Z" }),
    makeJob({ id: "exp-1", parent_job_id: "hub-1", type: "explore", role_name: "Explore", status: "succeeded", created_at: "2026-12-14T10:01:00.000Z" }),
    makeJob({ id: "hub-2", type: "hub_reason", role_name: "Hub", status: "succeeded", created_at: "2026-12-14T10:10:00.000Z" }),
    makeJob({ id: "aud-1", parent_job_id: "hub-2", type: "audit", role_name: "Audit", status: "failed", created_at: "2026-12-14T10:11:00.000Z" }),
    makeJob({ id: "hub-3", type: "hub_reason", role_name: "Hub", status: "succeeded", created_at: "2026-12-14T10:20:00.000Z" }),
    makeJob({ id: "aud-2", parent_job_id: "hub-3", type: "audit", role_name: "Audit", status: "running", created_at: "2026-12-14T10:21:00.000Z" }),
  ];

  Object.assign(api, {
    canvasMessages: async () => ({ items: [], limit: 200 }),
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
    jobStreamPage: async () => ({
      items: [],
      next_cursor: null,
      has_more: false,
      visibility: "available",
      live: false,
      unpersisted: false,
      truncated: false,
      gap: false,
    }),
  });

  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-rounds",
      projectId: "proj-1",
      jobs,
      nodes: [makeNode({ id: "n-aud-2", job_id: "aud-2", status: "running" })],
      onOpenJob: () => {},
    }));
  });

  const rail = container.querySelector('aside[aria-label="群聊成员栏"]') as HTMLElement;
  assert.ok(rail, "成员栏必须渲染");

  // 活跃轮次（第 3 轮）默认展开，包含 Hub #3 与 @audit-2
  assert.match(rail.textContent ?? "", /第 3 轮/);
  assert.match(rail.textContent ?? "", /Hub #3/);
  assert.match(rail.textContent ?? "", /@audit-2/);

  // 历史轮次（第 1、2 轮）默认整体折叠：不直接暴露 Hub #1 / Hub #2 / @explore-1 / @audit-1
  assert.match(rail.textContent ?? "", /历史轮次 \(2 轮 · 4 成员\)/);
  assert.doesNotMatch(rail.textContent ?? "", /Hub #1|Hub #2|@explore-1|@audit-1/);

  // 展开历史轮次后，每轮先以单行折叠态呈现（避免多轮一次倾泻全部成员）
  const historyToggle = Array.from(rail.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("历史轮次 (2 轮 · 4 成员)"),
  ) as HTMLButtonElement;
  assert.ok(historyToggle);
  assert.equal(historyToggle.getAttribute("aria-expanded"), "false");
  await act(async () => { historyToggle.click(); });
  assert.equal(historyToggle.getAttribute("aria-expanded"), "true");
  assert.match(rail.textContent ?? "", /第 2 轮/);
  assert.match(rail.textContent ?? "", /第 1 轮/);
  assert.match(rail.textContent ?? "", /1 异常/);
  assert.doesNotMatch(rail.textContent ?? "", /Hub #2|@audit-1|Hub #1|@explore-1/);

  // 点击展开第 2 轮：Hub #2 与该轮的 @audit-1 一起展开，第 1 轮仍保持折叠
  const round2Toggle = Array.from(rail.querySelectorAll("button")).find((btn) =>
    btn.getAttribute("aria-label")?.startsWith("第 2 轮"),
  ) as HTMLButtonElement;
  assert.ok(round2Toggle);
  await act(async () => { round2Toggle.click(); });
  assert.equal(round2Toggle.getAttribute("aria-expanded"), "true");
  assert.match(rail.textContent ?? "", /Hub #2/);
  assert.match(rail.textContent ?? "", /@audit-1/);
  assert.doesNotMatch(rail.textContent ?? "", /Hub #1|@explore-1/);

  // 点击进入 Hub #2 单聊，顶栏展示 Hub #2 与 第 2 轮 标识
  const hub2Btn = Array.from(rail.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("Hub #2"),
  ) as HTMLButtonElement;
  assert.ok(hub2Btn);
  await act(async () => { hub2Btn.click(); });
  const mainHeader = container.querySelector(".ds-chat-header") as HTMLElement;
  assert.match(mainHeader.textContent ?? "", /Hub #2/);
  assert.match(mainHeader.textContent ?? "", /第 2 轮/);

  // 第 3 轮全部结束后，所有轮次都自动折叠到历史轮次，不再残留展开的不活跃 Hub
  const allEndedJobs = jobs.map((job) => ({ ...job, status: job.id === "aud-1" ? "failed" : "succeeded" }));
  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-rounds-done",
      projectId: "proj-1",
      jobs: allEndedJobs,
      nodes: [],
      onOpenJob: () => {},
    }));
  });
  const doneRail = container.querySelector('aside[aria-label="群聊成员栏"]') as HTMLElement;
  assert.match(doneRail.textContent ?? "", /暂无活跃轮次/);
  assert.match(doneRail.textContent ?? "", /历史轮次 \(3 轮 · 6 成员\)/);
  assert.doesNotMatch(doneRail.textContent ?? "", /Hub #1|Hub #2|Hub #3/);
});

test("PR #1709 P1：选中合成成员 A 写草稿后翻旧页追加同角色成员 B，点击发送不得静默写给 B，须保留草稿并要求重新确认", async (t) => {
  const { dom, container, root, TaskGroupChat } = await setupDom(t);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  const hub2 = makeJob({ id: "hub-2222-0002", type: "hub_reason", role_name: "Hub", status: "succeeded", created_at: "2026-12-16T10:09:00.000Z" });
  const jobA = makeJob({ id: "aaaa-1111-0001", parent_job_id: hub2.id, type: "audit", role_name: "audit", status: "running", created_at: "2026-12-16T10:10:00.000Z" });
  const hub1 = makeJob({ id: "hub-1111-0001", type: "hub_reason", role_name: "Hub", status: "succeeded", created_at: "2026-12-16T09:59:00.000Z" });
  const jobB = makeJob({ id: "bbbb-2222-0002", parent_job_id: hub1.id, type: "audit", role_name: "audit", status: "running", created_at: "2026-12-16T10:00:00.000Z" });
  const nodeA = makeNode({ id: "node-a", job_id: jobA.id, title: "合成审计 A", status: "running" });
  const nodeB = makeNode({ id: "node-b", job_id: jobB.id, title: "合成审计 B", status: "running" });

  const uploadedFiles: string[] = [];
  const sentPayloads: Array<{ target: unknown; body: string; attachment_version_ids?: string[] }> = [];

  Object.assign(api, {
    canvasMessages: async () => ({ items: [], limit: 200 }),
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
    uploadProjectSharedAsset: async (_projectId: string, file: File) => {
      uploadedFiles.push(file.name);
      return { version_id: `ver-${uploadedFiles.length}` };
    },
    createCanvasMessage: async (
      _canvasId: string,
      body: { message_id: string; target: unknown; body: string; attachment_version_ids?: string[] },
    ) => {
      sentPayloads.push({ target: body.target, body: body.body, attachment_version_ids: body.attachment_version_ids });
      return {
        id: body.message_id,
        canvas_id: "canvas-p1-rebind",
        human_node_id: "hn-p1",
        target_kind: "job" as const,
        target_node_id: typeof (body.target as { node_id?: string }).node_id === "string"
          ? (body.target as { node_id?: string }).node_id!
          : null,
        target_job_id: (body.target as { node_id?: string }).node_id === "node-a" ? jobA.id : jobB.id,
        body: body.body,
        status: "planned" as const,
        delivery_status: "planned" as const,
        planned_at: "2026-12-16T10:15:00.000Z",
        delivered_at: null,
        acknowledged_at: null,
        ack_summary: null,
        error: null,
        attachments: [],
      };
    },
  });

  // 1) 第一页仅加载 A（此时展示为 @audit-1），点击成员 A 的 @ 按钮并输入草稿和附件。
  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-p1-rebind",
      projectId: "proj-1",
      jobs: [hub2, jobA],
      nodes: [nodeA],
      hasMoreJobs: true,
      onOpenJob: () => {},
    }));
  });

  const mentionBtnA = container.querySelector('button[aria-label="在群聊中 @audit-1"]') as HTMLButtonElement;
  assert.ok(mentionBtnA, "成员 A 在第一页应提供 @audit-1 快捷按钮");
  await act(async () => { mentionBtnA.click(); });

  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
  const sendBtn = () => Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "发送") as HTMLButtonElement;
  assert.equal(textarea.value, "@audit-1 ");

  await setTextareaValue(dom, textarea, "@audit-1 仅发给合成成员 A 的核对指令");
  await attachFiles(dom, fileInput, [new dom.window.File(["proof-a"], "proof-a.txt", { type: "text/plain" })]);
  assert.equal(sendBtn().disabled, false);

  // 2) 翻旧页加载更早活跃成员 B：B 变为 @audit-1，A 变为 @audit-2。
  //    草稿前缀仍为 @audit-1，必须阻断发送，绝不得静默写给 B，且保留正文和附件。
  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-p1-rebind",
      projectId: "proj-1",
      jobs: [hub2, jobA, hub1, jobB],
      nodes: [nodeA, nodeB],
      hasMoreJobs: false,
      onOpenJob: () => {},
    }));
  });

  assert.equal(sendBtn().disabled, true, "成员编号重排换绑后必须禁用发送按钮");
  assert.equal(textarea.value, "@audit-1 仅发给合成成员 A 的核对指令", "换绑阻断后必须保留草稿正文");
  assert.match(container.textContent ?? "", /proof-a\.txt/, "换绑阻断后必须保留已添加附件");
  assert.match(container.textContent ?? "", /不再指向原目标/);
  assert.match(container.textContent ?? "", /aaaa-111/);
  assert.match(container.textContent ?? "", /bbbb-222/);

  await act(async () => { sendBtn().click(); });
  assert.equal(uploadedFiles.length, 0, "阻断期间点击发送不得上传附件");
  assert.equal(sentPayloads.length, 0, "阻断期间点击发送绝不得写给成员 B");

  // 3) 点击「切回原目标 @audit-2」只修正草稿前缀和锁，不自动发送；随后人工点击发送才投递给 A（node-a）。
  const switchBackBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("切回原目标 @audit-2"),
  ) as HTMLButtonElement;
  assert.ok(switchBackBtn, "原目标 A 仍活跃时必须提供切回原目标按钮");
  await act(async () => { switchBackBtn.click(); });
  assert.equal(textarea.value, "@audit-2 仅发给合成成员 A 的核对指令");
  assert.equal(uploadedFiles.length, 0, "切回原目标本身不得自动上传附件");
  assert.equal(sentPayloads.length, 0, "切回原目标本身不得自动发送消息");
  assert.equal(sendBtn().disabled, false);

  await act(async () => { sendBtn().click(); });
  assert.deepEqual(uploadedFiles, ["proof-a.txt"]);
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0], {
    target: { kind: "job", node_id: "node-a" },
    body: "仅发给合成成员 A 的核对指令",
    attachment_version_ids: ["ver-1"],
  });
});

test("PR #1709 P1：编号历史 Hub（@hub-1）不得静默转交给另一轮待回复 Hub 或通用 Hub，且历史 Hub 不暴露 @ 入口", async (t) => {
  const { dom, container, root, TaskGroupChat } = await setupDom(t);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  const hub1Ended = makeJob({ id: "hub-round-1", type: "hub_reason", role_name: "Hub", status: "succeeded", created_at: "2026-12-16T10:00:00.000Z" });
  const hub2Waiting = makeJob({ id: "hub-round-2", type: "hub_reason", role_name: "Hub", status: "waiting_human", created_at: "2026-12-16T10:10:00.000Z" });
  const waitingNode = makeNode({
    id: "human-wait-2",
    node_type: "human",
    job_id: hub2Waiting.id,
    status: "open",
    title: "第 2 轮等待人工确认",
    body_json: { reason: "请确认第 2 轮高危验证授权" },
  });

  const uploadedFiles: string[] = [];
  const sentPayloads: Array<{ target: unknown; body: string }> = [];
  Object.assign(api, {
    canvasMessages: async () => ({ items: [], limit: 200 }),
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
    uploadProjectSharedAsset: async (_projectId: string, file: File) => {
      uploadedFiles.push(file.name);
      return { version_id: `ver-${uploadedFiles.length}` };
    },
    job: async () => ({
      job: { id: hub2Waiting.id, canvas_id: "canvas-p1-hub", status: "waiting_human" },
      human_request: { event_id: "req-round-2", current: true, payload: { reason: "请确认第 2 轮高危验证授权" } },
      human_continuation: { id: "req-round-2", revision: 0, status: "open" },
    }) as Awaited<ReturnType<typeof api.job>>,
    createCanvasMessage: async (_canvasId: string, body: { target: unknown; body: string }) => {
      sentPayloads.push({ target: body.target, body: body.body });
      throw new Error("should not send for historical @hub-1");
    },
  });

  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-p1-hub",
      projectId: "proj-1",
      jobs: [hub1Ended, hub2Waiting],
      nodes: [waitingNode],
      onOpenJob: () => {},
    }));
  });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  // 展开历史轮次（单轮直接展开）核对已结束 Hub #1 不暴露 @ 快捷按钮
  const historyBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("历史轮次 (1 轮 · 1 成员)"),
  ) as HTMLButtonElement;
  assert.ok(historyBtn);
  await act(async () => { historyBtn.click(); });
  assert.equal(container.querySelector('button[aria-label="在群聊中 @hub-1"]'), null, "已结束历史 Hub 不得展示 @ 快捷按钮");
  assert.ok(container.querySelector('button[aria-label="在群聊中 @hub-2"]'), "待人工 Hub #2 应保留 @hub-2 快捷按钮");

  // 在输入框明确写入编号历史 @hub-1 并附加文件：必须拒绝并保留草稿与附件，在上传与写入前同时拦截按钮与键盘提交
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
  const sendBtn = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "发送") as HTMLButtonElement;
  await setTextareaValue(dom, textarea, "@hub-1 补一条第 1 轮说明");
  await attachFiles(dom, fileInput, [new dom.window.File(["hist-note"], "hist-note.txt", { type: "text/plain" })]);
  assert.equal(sendBtn.disabled, true, "命中历史编号 @hub-1 时必须禁用发送");
  assert.match(container.textContent ?? "", /Hub #1（@hub-1）已结束，不会自动转交给通用 Hub 或其他轮次/);
  await act(async () => {
    textarea.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    textarea.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    sendBtn.click();
  });
  assert.equal(uploadedFiles.length, 0, "历史 @hub-1 被拒绝时不得上传附件");
  assert.equal(sentPayloads.length, 0, "点击发送或键盘提交绝不得把历史 @hub-1 转交第 2 轮或通用 Hub");
  assert.equal(textarea.value, "@hub-1 补一条第 1 轮说明", "拒绝时必须保留用户草稿");
  assert.match(container.textContent ?? "", /hist-note\.txt/, "拒绝时必须保留用户附件");
});

test("PR #1709 P1 续评：客户端列表未刷新而服务端已换轮时，活跃非待人工 @hub-2 必须在上传与写入前拦截，改用无编号 @hub 才可发往当前轮", async (t) => {
  const { dom, container, root, TaskGroupChat } = await setupDom(t);
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

  // 客户端仍停留在第 2 轮快照（Hub #2 running），而服务端已切换至第 3 轮（hub-round-3）。
  const hub1Ended = makeJob({ id: "hub-round-1", type: "hub_reason", role_name: "Hub", status: "succeeded", created_at: "2026-12-16T10:00:00.000Z" });
  const hub2RunningStale = makeJob({ id: "hub-round-2", type: "hub_reason", role_name: "Hub", status: "running", created_at: "2026-12-16T10:10:00.000Z" });
  const serverActiveHubId = "hub-round-3";

  const uploadedFiles: string[] = [];
  const writtenToServerHubs: Array<{ serverHubId: string; target: unknown; body: string }> = [];

  Object.assign(api, {
    canvasMessages: async () => ({ items: [], limit: 200 }),
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
    uploadProjectSharedAsset: async (_projectId: string, file: File) => {
      uploadedFiles.push(file.name);
      return { version_id: `ver-${uploadedFiles.length}` };
    },
    createCanvasMessage: async (_canvasId: string, body: { message_id: string; target: unknown; body: string }) => {
      writtenToServerHubs.push({ serverHubId: serverActiveHubId, target: body.target, body: body.body });
      return {
        id: body.message_id,
        canvas_id: "canvas-p1-server-rotate",
        human_node_id: "hn-rotate",
        target_kind: "hub" as const,
        target_node_id: null,
        target_job_id: serverActiveHubId,
        body: body.body,
        status: "planned" as const,
        delivery_status: "planned" as const,
        planned_at: "2026-12-16T10:20:00.000Z",
        delivered_at: null,
        acknowledged_at: null,
        ack_summary: null,
        error: null,
        attachments: [],
      };
    },
  });

  await act(async () => {
    root.render(createElement(TaskGroupChat, {
      canvasId: "canvas-p1-server-rotate",
      projectId: "proj-1",
      jobs: [hub1Ended, hub2RunningStale],
      nodes: [],
      onOpenJob: () => {},
    }));
  });

  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
  const sendBtn = () => Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "发送") as HTMLButtonElement;

  // 点击成员栏运行中 Hub #2 的 @ 按钮应明确写入无编号 @hub，而不是伪装可锁定单轮的 @hub-2。
  const activeHubMentionBtn = container.querySelector('button[aria-label="在群聊中 @hub"]') as HTMLButtonElement;
  assert.ok(activeHubMentionBtn, "活跃非待人工 Hub 的 @ 入口应明确标注 @hub");
  assert.equal(container.querySelector('button[aria-label="在群聊中 @hub-2"]'), null);
  await act(async () => { activeHubMentionBtn.click(); });
  assert.equal(textarea.value, "@hub ");

  // 用户手动输入显式编号 @hub-2 并附带附件：即使客户端列表未变、服务端已换到 hub-round-3，也必须直接阻断。
  await setTextareaValue(dom, textarea, "@hub-2 只允许第 2 轮执行的指令");
  await attachFiles(dom, fileInput, [new dom.window.File(["r2-only"], "r2-only.txt", { type: "text/plain" })]);
  assert.equal(sendBtn().disabled, true, "非待人工显式编号 @hub-2 必须禁用发送");
  assert.match(container.textContent ?? "", /编号仅用于展示.*改用无编号 @hub/);

  await act(async () => {
    textarea.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    textarea.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    sendBtn().click();
  });
  assert.equal(uploadedFiles.length, 0, "显式编号 @hub-2 阻断时不得上传附件");
  assert.equal(writtenToServerHubs.length, 0, "客户端列表未变而服务端已换轮时，绝不得把 @hub-2 写入新轮 hub-round-3");
  assert.equal(textarea.value, "@hub-2 只允许第 2 轮执行的指令", "阻断时必须保留草稿正文");
  assert.match(container.textContent ?? "", /r2-only\.txt/, "阻断时必须保留草稿附件");

  // 仅当用户明确改为无编号 @hub 后才允许发送往当前轮。
  await setTextareaValue(dom, textarea, "@hub 确认改发给当前活跃轮次");
  assert.equal(sendBtn().disabled, false);
  await act(async () => { sendBtn().click(); });
  assert.deepEqual(uploadedFiles, ["r2-only.txt"]);
  assert.equal(writtenToServerHubs.length, 1);
  assert.deepEqual(writtenToServerHubs[0], {
    serverHubId: serverActiveHubId,
    target: { kind: "hub" },
    body: "确认改发给当前活跃轮次",
  });
});

test("#2103 群聊 Fact 里程碑卡片经 buildGroupChatTimeline 投影使用 VERIFICATION_META 中性文案，不退化为待验证/验证中", async (t) => {
  const { container, root } = await setupDom(t);
  const { GroupTimelineCard } = await import("./TaskGroupChatViews");
  const { buildGroupChatTimeline } = await import("./task-group-chat-model");

  const nodes = [
    makeNode({
      id: "fact-unverified",
      node_type: "fact",
      title: "记录条目 A",
      status: "open",
      verification_status: "unverified",
      updated_at: "2026-12-30T10:00:00.000Z",
    }),
    makeNode({
      id: "fact-verifying",
      node_type: "fact",
      title: "记录条目 B",
      status: "open",
      verification_status: "verifying",
      updated_at: "2026-12-30T10:01:00.000Z",
    }),
    makeNode({
      id: "fact-verified",
      node_type: "fact",
      title: "记录条目 C",
      status: "open",
      verification_status: "verified",
      updated_at: "2026-12-30T10:02:00.000Z",
    }),
    makeNode({
      id: "fact-open-fallback",
      node_type: "fact",
      title: "记录条目 D",
      status: "open",
      verification_status: null,
      updated_at: "2026-12-30T10:03:00.000Z",
    }),
    makeNode({
      id: "finding-verifying",
      node_type: "finding",
      title: "候选项 E",
      status: "open",
      body_json: { verify_status: "verifying" },
      updated_at: "2026-12-30T10:04:00.000Z",
    }),
  ];

  const entries = buildGroupChatTimeline({
    members: [],
    messages: [],
    broadcasts: [],
    nodes,
    findingIdByNodeId: new Map([["finding-verifying", "finding-1"]]),
  });

  assert.equal(entries.length, 5);
  await act(async () => {
    root.render(
      createElement(
        "div",
        null,
        ...entries.map((entry) =>
          createElement(GroupTimelineCard, {
            key: entry.id,
            entry,
            onSelectMember: () => {},
            onMentionJob: () => {},
          }),
        ),
      ),
    );
  });

  const cards = Array.from(container.querySelectorAll("article"));
  assert.equal(cards.length, 5);
  const chipText = (card: Element | undefined) => card?.querySelector("header .ds-sem-chip")?.textContent?.trim();
  assert.equal(chipText(cards[0]), "已记录 · 未经人工确认");
  assert.equal(chipText(cards[1]), "历史验证记录");
  assert.equal(chipText(cards[2]), "人工已确认");
  assert.equal(chipText(cards[3]), "已记录 · 未经人工确认");
  assert.equal(chipText(cards[4]), "验证中");
});

test("#2080 侧栏切换页签保留连接和内容，切换运行隔离旧帧，4403 结束重连", async (t) => {
  const { root, container } = await setupDom(t);
  const { ConfirmDialogProvider } = await import("../components/ConfirmDialog");
  const { Sidebar } = await import("../Sidebar");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let tickets = 0;
  const pages: Array<string | null> = [];
  Object.assign(api, {
    job: async (id: string) => ({ job: makeJob({ id }), events: [] }),
    jobStreamPage: async (_id: string, { after }: { after: string | null }) => {
      pages.push(after);
      return { items: [], live: true, has_more: false, visibility: "available" };
    },
    createWsTicket: async () => ({ ticket: `test-${++tickets}` }),
  });
  const show = (id: string) => act(async () => {
    root.render(createElement(ConfirmDialogProvider, null, createElement(Sidebar, {
      node: makeNode({ id: "node-" + id, job_id: id }),
      canvasId: "canvas-1", onClose: () => {},
    })));
  });
  const click = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
    assert.ok(button, label);
    await act(async () => { button.click(); });
  };
  const emit = (ws: FakeWebSocket, seq: number, delta: string) => ws.emitMessage({
    type: "text.delta", attempt_id: "a", at: 1760000000000, seq, delta, cursor: `pos-${seq}`,
  });
  await show("one");
  const first = FakeWebSocket.instances[0]!;
  await act(async () => { first.emitOpen(); emit(first, 1, "第一条"); });
  await click("概览");
  assert.equal(first.closed, false);
  await act(async () => { emit(first, 2, "第二条"); });
  await click("事件");
  await click("实时流");
  assert.equal(tickets, 1);
  assert.deepEqual(pages, [null]);
  assert.match(container.textContent ?? "", /第一条.*第二条/s);
  await act(async () => { first.onclose?.({ code: 1006 }); t.mock.timers.tick(800); });
  assert.deepEqual(pages, [null, "pos-2"]);
  const second = FakeWebSocket.instances[1]!;
  await show("two");
  assert.equal(second.closed, true);
  const current = FakeWebSocket.instances[2]!;
  await act(async () => { second.emitMessage({ type: "text.delta", seq: 6, at: 1760000000000, delta: "旧帧" }); });
  assert.doesNotMatch(container.textContent ?? "", /第一条|第二条|旧帧/);
  await act(async () => { current.emitOpen(); emit(current, 1, "已收内容"); current.onclose?.({ code: 4403 }); });
  await act(async () => { t.mock.timers.tick(15000); });
  assert.equal(tickets, 3);
  assert.match(container.textContent ?? "", /无权查看实时流/);
  assert.doesNotMatch(container.textContent ?? "", /正在重连|重连中|正在同步|已收内容/);
});

function streamTestMessage(body: string): CanvasHumanMessage {
  return {
    id: "m1", canvas_id: "c", human_node_id: "h", target_kind: "job", target_node_id: "n",
    target_job_id: "j", body, status: "injected", planned_at: "2026-12-14T10:00:00Z",
    delivered_at: "2026-12-14T10:00:01Z", acknowledged_at: null, ack_summary: null, error: null, attachments: [],
  };
}

for (const [stage, status] of [["page", 403], ["ticket", 401], ["archive", 403], ["socket", 4401]] as const) {
  test(`#2080 ${stage} 拒绝 ${status} 后清理流、提示和消息并停止重试`, async (t) => {
    const { root, container, LiveStream } = await setupDom(t);
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    let calls = 0;
    let reject = false;
    const denied = new ApiRequestError({ status, method: "GET", path: "/stream" });
    Object.assign(api, {
      jobStreamPage: async () => {
        calls++;
        if (reject && stage !== "ticket") throw denied;
        return { items: [], live: true };
      },
      createWsTicket: async () => {
        if (reject) throw denied;
        return { ticket: "test" };
      },
    });
    const message = streamTestMessage("模拟消息");
    await act(async () => root.render(createElement(LiveStream, {
      jobId: "j", active: true, dispatchedPrompt: "模拟提示", humanMessages: [message],
    })));
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.emitOpen();
      ws.emitMessage({ type: "text.delta", seq: 1, at: 1760000000000, delta: "模拟正文" });
    });
    for (const token of ["模拟提示", "模拟消息", "模拟正文"]) assert.ok(container.textContent?.includes(token), token);
    reject = true;
    await act(async () => {
      ws.onclose?.({ code: stage === "archive" ? 4409 : stage === "socket" ? 4401 : 1006 });
      t.mock.timers.tick(600);
    });
    const count = calls;
    await act(async () => {
      ws.emitMessage({ type: "text.delta", seq: 2, at: 1760000000000, delta: "模拟迟到" });
      t.mock.timers.tick(10000);
    });
    assert.equal(calls, count);
    assert.match(container.textContent ?? "", status === 403 ? /无权查看/ : /重新登录/);
    assert.doesNotMatch(container.textContent ?? "", /模拟|重试|重连/);
  });
}

test("#2080 同一运行切换身份后隔离旧连接，普通网络失败仍可恢复", async (t) => {
  const { root, container, LiveStream } = await setupDom(t);
  const { setLocalToken } = await import("../auth-session");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let calls = 0;
  Object.assign(api, {
    jobStreamPage: async () => {
      if (++calls === 2) throw new Error("offline");
      return { items: [], live: true };
    },
    createWsTicket: async () => ({ ticket: "test" }),
  });
  const render = () => act(async () => root.render(createElement(LiveStream, { jobId: "j", active: true })));
  await render();
  const first = FakeWebSocket.instances[0]!;
  await act(async () => {
    first.emitOpen();
    first.emitMessage({ type: "text.delta", seq: 1, at: 1760000000000, delta: "原会话" });
  });
  assert.match(container.textContent ?? "", /原会话/);
  setLocalToken("模拟身份变更");
  await render();
  assert.equal(first.closed, true);
  assert.match(container.textContent ?? "", /正在重试/);
  await act(async () => {
    first.emitMessage({ type: "text.delta", seq: 2, at: 1760000000000, delta: "迟到消息" });
    t.mock.timers.tick(600);
  });
  assert.doesNotMatch(container.textContent ?? "", /原会话|迟到消息/);
  assert.equal(FakeWebSocket.instances.length, 2);
  setLocalToken("");
});

test("#2080 身份切换后父层仍传旧提示和消息，在途、拒绝与新快照三阶段隔离", async (t) => {
  const { root, container, LiveStream } = await setupDom(t);
  const { setLocalToken } = await import("../auth-session");
  const pending = deferred<never>();
  let calls = 0;
  Object.assign(api, {
    jobStreamPage: async () => ++calls === 2 ? pending.promise : { items: [], live: true },
    createWsTicket: async () => ({ ticket: "test" }),
  });
  const show = (label: string, owner = "initial") => act(async () => root.render(createElement(LiveStream, {
    key: owner, jobId: "j", active: true, dispatchedPrompt: label + "提示", humanMessages: [streamTestMessage(label + "消息")],
  })));
  const snapshot = () => act(async () => FakeWebSocket.instances.at(-1)!.emitMessage({ items: [], live: true }));
  await show("旧");
  await snapshot();
  assert.match(container.textContent ?? "", /旧提示/);
  assert.match(container.textContent ?? "", /旧消息/);
  setLocalToken("模拟受限身份");
  await show("旧");
  assert.doesNotMatch(container.textContent ?? "", /旧提示|旧消息/);
  await act(async () => pending.reject(new ApiRequestError({ method: "GET", path: "/stream", status: 403 })));
  assert.match(container.textContent ?? "", /无权查看/);
  assert.doesNotMatch(container.textContent ?? "", /旧提示|旧消息/);
  setLocalToken("模拟可读身份");
  await show("旧");
  await act(async () => FakeWebSocket.instances.at(-1)!.emitOpen());
  assert.doesNotMatch(container.textContent ?? "", /旧提示|旧消息/);
  // 新流先到，旧父级还没有完成读取。流权限不能代替人工消息权限。
  await snapshot();
  await show("旧");
  assert.doesNotMatch(container.textContent ?? "", /旧提示|旧消息/);
  // 实际数据所有者 CanvasView / JobDetailPanel / TaskGroupChat 都按身份重新挂载。
  await show("新", "new-owner");
  await snapshot();
  assert.match(container.textContent ?? "", /新提示/);
  assert.match(container.textContent ?? "", /新消息/);
  assert.doesNotMatch(container.textContent ?? "", /旧提示|旧消息/);
  setLocalToken("");
});

test("#2080 不可见的归档不展示父层提示和消息", async (t) => {
  const { root, container, LiveStream } = await setupDom(t);
  Object.assign(api, { jobStreamPage: async () => ({ items: [], live: false, visibility: "unavailable" }) });
  await act(async () => root.render(createElement(LiveStream, {
    jobId: "j", active: true, dispatchedPrompt: "模拟提示", humanMessages: [streamTestMessage("模拟消息")],
  })));
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.doesNotMatch(container.textContent ?? "", /模拟提示|模拟消息/);
});

test("#2080 同一画布换身份时群聊重新读取人工消息，新读取完成前不复用旧消息", async (t) => {
  const { root, container, TaskGroupChat } = await setupDom(t);
  const { setLocalToken } = await import("../auth-session");
  const pending = deferred<{ items: CanvasHumanMessage[]; limit: number }>();
  let calls = 0;
  Object.assign(api, {
    canvasMessages: async () => ++calls === 1 ? { items: [streamTestMessage("旧群聊内容")], limit: 200 } : pending.promise,
    canvasBroadcasts: async () => ({ items: [], limit: 500 }),
  });
  const render = () => act(async () => root.render(createElement(TaskGroupChat, {
    canvasId: "c", projectId: "p", jobs: [makeJob({ id: "j" })], nodes: [makeNode({ id: "n", job_id: "j" })],
    onOpenJob: () => {},
  })));
  await render();
  assert.match(container.textContent ?? "", /旧群聊内容/);
  setLocalToken("合成新身份");
  await render();
  assert.equal(calls, 2);
  assert.doesNotMatch(container.textContent ?? "", /旧群聊内容/);
  await act(async () => pending.resolve({ items: [streamTestMessage("新群聊内容")], limit: 200 }));
  assert.match(container.textContent ?? "", /新群聊内容/);
  assert.doesNotMatch(container.textContent ?? "", /旧群聊内容/);
  setLocalToken("");
});
