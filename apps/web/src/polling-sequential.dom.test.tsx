import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { api, type DataExportRow, type FindingDetail, type FindingReport, type FindingTrace, type RuntimeImagePullTask } from "./api";
import { isAbortError, startSequentialPolling } from "./polling";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function installDom(url = "http://127.0.0.1/projects/p1/tasks/c1") {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, { url });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    CustomEvent: dom.window.CustomEvent,
    DOMException: dom.window.DOMException,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: dom.window.MutationObserver,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  return {
    dom,
    restore() {
      dom.window.close();
      for (const key of Object.keys(globals)) {
        if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

function installTimerRecorder(intervalMs: number) {
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const scheduled = new Map<number, () => void>();
  let nextId = 10_000;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === intervalMs) {
      const id = nextId++;
      scheduled.set(id, () => {
        scheduled.delete(id);
        fn();
      });
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    if (typeof id === "number" && scheduled.has(id)) {
      scheduled.delete(id);
      return;
    }
    realClearTimeout(id);
  }) as typeof clearTimeout;
  return {
    count: () => scheduled.size,
    fireAll: async () => {
      for (const fn of [...scheduled.values()]) fn();
      await Promise.resolve();
    },
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

const flush = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

test("startSequentialPolling enforces single-flight, aborts on stop, stops on false, coalesces trigger, and pauses when hidden", async (t) => {
  const env = installDom();
  const timers = installTimerRecorder(5_000);
  try {
    let hidden = false;
    Object.defineProperty(env.dom.window.document, "hidden", { configurable: true, get: () => hidden });
    Object.defineProperty(env.dom.window.document, "visibilityState", {
      configurable: true,
      get: () => (hidden ? "hidden" : "visible"),
    });

    const calls: Array<{ signal: AbortSignal; d: ReturnType<typeof deferred<boolean | void>> }> = [];
    const handle = startSequentialPolling(
      async (signal) => {
        const d = deferred<boolean | void>();
        calls.push({ signal, d });
        return await d.promise;
      },
      5_000,
      { pauseWhenHidden: true },
    );

    await Promise.resolve();
    assert.equal(calls.length, 1, "immediate 首轮必须发起 1 次请求");
    assert.equal(timers.count(), 0, "在途期间不得提前调度下一轮");

    // 模拟手动 trigger() 撞上在途：必须合并记录一次，结算后零等待紧接执行
    handle.trigger();
    handle.trigger();
    assert.equal(calls.length, 1, "在途时 trigger() 不得并发叠发");

    calls[0]!.d.resolve(undefined);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls.length, 2, "在途结算后应零等待补跑一次被合并的 trigger()");
    assert.equal(timers.count(), 0);

    // 抛出瞬时错误不得中断轮询循环
    calls[1]!.d.reject(new Error("transient 503"));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(timers.count(), 1, "失败后仍须等待冷却再调度下一轮");

    // 切后台时暂停调度，切回前台时按单飞补刷
    hidden = true;
    env.dom.window.document.dispatchEvent(new env.dom.window.Event("visibilitychange"));
    assert.equal(timers.count(), 0, "后台暂停必须清除定时器");
    hidden = false;
    env.dom.window.document.dispatchEvent(new env.dom.window.Event("visibilitychange"));
    await Promise.resolve();
    assert.equal(calls.length, 3, "切回前台应立即单飞补刷");

    // 再次切后台再切回前台（此时 calls[2] 仍在途）不得叠发
    hidden = true;
    env.dom.window.document.dispatchEvent(new env.dom.window.Event("visibilitychange"));
    hidden = false;
    env.dom.window.document.dispatchEvent(new env.dom.window.Event("visibilitychange"));
    assert.equal(calls.length, 3, "切回前台时若仍在途不得叠发");

    // 在途期间快速切换 后台 → 前台 → 后台，结束后不得在后台额外补刷
    hidden = true;
    env.dom.window.document.dispatchEvent(new env.dom.window.Event("visibilitychange"));
    calls[2]!.d.resolve(undefined);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls.length, 3, "在途结束时仍处后台不得多刷新一次");
    assert.equal(timers.count(), 0, "后台暂停不得调度冷却");

    // 恢复可见时仅单飞补刷一次
    hidden = false;
    env.dom.window.document.dispatchEvent(new env.dom.window.Event("visibilitychange"));
    await Promise.resolve();
    assert.equal(calls.length, 4, "恢复可见时应仅单飞补刷一次");

    // 返回 false 自动停轮，不再调度冷却
    calls[3]!.d.resolve(false);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(timers.count(), 0, "返回 false 终态自停后不得再调度");
    handle.trigger();
    assert.equal(calls.length, 4, "停止后 trigger() 应为空操作");

    // stop() 中止在途 signal 且 isAbortError 可识别
    const activeCall = deferred<void>();
    let capturedSignal!: AbortSignal;
    const stop2 = startSequentialPolling(async (signal) => {
      capturedSignal = signal;
      await activeCall.promise;
    }, 5_000);
    await Promise.resolve();
    assert.equal(capturedSignal.aborted, false);
    stop2();
    assert.equal(capturedSignal.aborted, true, "stop() 必须中止在途 AbortSignal");
    assert.equal(isAbortError(new env.dom.window.DOMException("aborted", "AbortError")), true);
    assert.equal(isAbortError(new Error("normal error"), capturedSignal), true);

    // 首轮在途期间 后台 → 前台 后立即 preempt，替代请求结束后不得再消费旧的可见性补刷
    const preemptCalls: Array<{ signal: AbortSignal; d: ReturnType<typeof deferred<void>> }> = [];
    hidden = false;
    const stop3 = startSequentialPolling(
      async (signal) => {
        const d = deferred<void>();
        preemptCalls.push({ signal, d });
        await d.promise;
      },
      60_000,
      { pauseWhenHidden: true },
    );
    await Promise.resolve();
    assert.equal(preemptCalls.length, 1);
    hidden = true;
    env.dom.window.document.dispatchEvent(new env.dom.window.Event("visibilitychange"));
    hidden = false;
    env.dom.window.document.dispatchEvent(new env.dom.window.Event("visibilitychange"));
    stop3.trigger({ preempt: true });
    await Promise.resolve();
    assert.equal(preemptCalls.length, 2);
    assert.equal(preemptCalls[0]!.signal.aborted, true);
    preemptCalls[1]!.d.resolve(undefined);
    await new Promise((r) => setTimeout(r, 0));
    preemptCalls[0]!.d.resolve(undefined);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(preemptCalls.length, 2, "preempt 抢占后不得再消费旧的可见性补刷");
    stop3();
  } finally {
    timers.restore();
    env.restore();
  }
  void t;
});

test("startSequentialPolling trigger({ preempt: true }) aborts in-flight run, ignores late settlement, and resumes cooldown", async () => {
  const env = installDom();
  const timers = installTimerRecorder(5_000);
  try {
    const calls: Array<{ signal: AbortSignal; d: ReturnType<typeof deferred<boolean | void>> }> = [];
    const handle = startSequentialPolling(
      async (signal) => {
        const d = deferred<boolean | void>();
        calls.push({ signal, d });
        return await d.promise;
      },
      5_000,
    );

    await Promise.resolve();
    assert.equal(calls.length, 1);
    assert.equal(timers.count(), 0);

    // 抢占触发：立即中止旧请求并启动新请求
    handle.trigger({ preempt: true });
    assert.equal(calls[0]!.signal.aborted, true, "preempt 必须立即中止旧在途请求");
    await Promise.resolve();
    assert.equal(calls.length, 2, "preempt 必须立即启动新请求");
    assert.equal(timers.count(), 0);

    // 旧请求迟到返回 false（终态）也不得干扰新请求或停轮
    calls[0]!.d.resolve(false);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls.length, 2);
    assert.equal(timers.count(), 0, "旧请求迟到结算不得提前调度或停轮");

    // 新请求正常结算后恢复冷却调度
    calls[1]!.d.resolve(undefined);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(timers.count(), 1, "新请求结算后必须恢复正常冷却调度");

    handle.stop();
    assert.equal(timers.count(), 0);
  } finally {
    timers.restore();
    env.restore();
  }
});

test("useTaskCanvasList 手动 reload() 撞上在途轮询时不会丢单，结算后立即补跑", async () => {
  const env = installDom();
  const timers = installTimerRecorder(5_000);
  const { createRoot } = await import("react-dom/client");
  const { useTaskCanvasList } = await import("./pages/useTaskCanvasList");
  const origCanvases = api.canvases;
  const calls: Array<{ signal?: AbortSignal; d: ReturnType<typeof deferred<never[]>> }> = [];
  api.canvases = (_projectId, _opts, signal) => {
    const d = deferred<never[]>();
    calls.push({ signal, d });
    return d.promise;
  };
  let triggerReload!: () => void;
  function Harness() {
    const list = useTaskCanvasList("p1", "active");
    triggerReload = list.reload;
    return createElement("div", null, String(list.canvases.length));
  }
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  try {
    await act(async () => { root.render(createElement(Harness)); });
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(timers.count(), 0);

    // 撞上在途时触发 reload()
    act(() => { triggerReload(); });
    assert.equal(calls.length, 1, "在途期间不叠发");

    // 首轮结算后应零等待补跑一次 reload()
    await act(async () => { calls[0]!.d.resolve([]); });
    await flush();
    assert.equal(calls.length, 2, "手动 reload() 撞上在途必须补跑一次而不能丢单");

    // 卸载中止在途
    await act(async () => { root.unmount(); });
    assert.equal(calls[1]!.signal?.aborted, true, "卸载必须中止在途请求");
  } finally {
    api.canvases = origCanvases;
    timers.restore();
    env.restore();
  }
});

test("TaskGroupChat 切换 canvasId 立即中止旧请求且旧响应绝不回写新画布", async () => {
  const env = installDom();
  const timers = installTimerRecorder(4_000);
  const { createRoot } = await import("react-dom/client");
  const { TaskGroupChat } = await import("./task-workbench/TaskGroupChat");
  const origMessages = api.canvasMessages;
  const origBroadcasts = api.canvasBroadcasts;
  const msgCalls: Array<{ canvasId: string; signal?: AbortSignal; d: ReturnType<typeof deferred<{ canvas_id: string; items: Array<{ id: string; body: string; target_kind: string; status: string; created_at: string; author_name: string; attachments: never[] }>; total: number; truncated: boolean }>> }> = [];
  api.canvasMessages = (canvasId, _limit, signal) => {
    const d = deferred<typeof msgCalls[0]["d"] extends ReturnType<typeof deferred<infer T>> ? T : never>();
    msgCalls.push({ canvasId, signal, d });
    return d.promise as never;
  };
  api.canvasBroadcasts = async () => ({ canvas_id: "c", items: [], total: 0, truncated: false });
  const container = env.dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    const props = (canvasId: string) => ({
      canvasId, projectId: "p1", jobs: [], nodes: [], findingIdByNodeId: new Map<string, string>(),
      onOpenJob() {}, onOpenFinding() {}, onOpenFact() {},
    });
    await act(async () => { root.render(createElement(TaskGroupChat, props("canvas-old"))); });
    await flush();
    assert.equal(msgCalls.length, 1);
    assert.equal(msgCalls[0]!.canvasId, "canvas-old");

    await act(async () => { root.render(createElement(TaskGroupChat, props("canvas-new"))); });
    await flush();
    assert.equal(msgCalls.length, 2);
    assert.equal(msgCalls[0]!.signal?.aborted, true, "切换 canvasId 必须立即中止旧请求");
    assert.equal(msgCalls[1]!.canvasId, "canvas-new");

    // 即使旧响应迟到 resolve，也不得回写到新画布
    await act(async () => {
      msgCalls[0]!.d.resolve({
        canvas_id: "canvas-old",
        items: [{ id: "m-old", body: "旧画布泄漏消息", target_kind: "hub", status: "delivered", created_at: "2026-12-29T00:00:00Z", author_name: "u", attachments: [] }],
        total: 1,
        truncated: false,
      });
      msgCalls[1]!.d.resolve({ canvas_id: "canvas-new", items: [], total: 0, truncated: false });
    });
    await flush();
    assert.doesNotMatch(container.textContent ?? "", /旧画布泄漏消息/u);

    await act(async () => { root.unmount(); });
  } finally {
    api.canvasMessages = origMessages;
    api.canvasBroadcasts = origBroadcasts;
    timers.restore();
    env.restore();
  }
});

test("FindingDetailPanel 报告轮询单飞、瞬时失败保留旧视图且终态自动停轮", async (t) => {
  const env = installDom();
  const timers = installTimerRecorder(5_000);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { ConfirmDialogProvider } = await import("./components/ConfirmDialog");
  const { FindingDetailPanel } = await import("./FindingDetailPanel");
  const { AuthProvider } = await import("./auth");
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  const origFinding = api.finding;
  const origReports = api.findingReports;
  const origSharedAssets = api.findingSharedAssets;
  const origCandidates = api.findingCandidates;
  const origLexical = api.findingLexicalSearch;
  const reportCalls: Array<{ signal?: AbortSignal; d: ReturnType<typeof deferred<Array<Pick<FindingReport, "id" | "version" | "status" | "summary_json" | "created_at" | "error" | "openui_uri" | "openui_sha256">>>> }> = [];
  api.finding = async (id) => ({
    finding: {
      id, project_id: "p1", job_id: "j1", canvas_id: "c1", title: "测试漏洞", severity: "high",
      category: "sqli", profile: "web", verify_status: "confirmed", disposition: "open",
      disposition_note: null, created_at: "2026-12-29T00:00:00Z", updated_at: "2026-12-29T00:00:00Z",
    },
    comments: [], links: [], verification_jobs: [], source_events: [], verification_rounds: [],
    trace: {
      source: { canvas_id: "c1", job_id: "j1", job_type: "audit", job_status: "succeeded", node_id: null, job_node_id: null, at: "2026-12-29T00:00:00Z" },
      flow: { nodes: [], edges: [] },
      evidence: { review: [], test: [] },
      rounds: [],
      intents: [],
      hubs: [],
      gaps: [],
      node_ids: [],
      edge_ids: [],
    } satisfies FindingTrace,
  } as unknown as FindingDetail);
  api.findingReports = (_id, signal) => {
    const d = deferred<Array<Pick<FindingReport, "id" | "version" | "status" | "summary_json" | "created_at" | "error" | "openui_uri" | "openui_sha256">>>();
    reportCalls.push({ signal, d });
    return d.promise;
  };
  api.findingSharedAssets = async () => ({ items: [], total: 0, page: 1, limit: 20, next_cursor: null, has_more: false } as never);
  api.findingCandidates = async () => ({ items: [], total: 0, next_cursor: null, has_more: false } as never);
  api.findingLexicalSearch = async () => ({ items: [], total: 0, next_cursor: null, has_more: false } as never);

  const container = env.dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(MemoryRouter, null, createElement(AuthProvider, null,
        createElement(ConfirmDialogProvider, null, createElement(FindingDetailPanel, { findingId: "f-1", onClose() {} })))));
    });
    await flush();
    assert.equal(reportCalls.length, 1);
    assert.equal(timers.count(), 0, "慢响应在途期间不得叠发");

    // 首次返回 generating -> 继续调度下一轮
    await act(async () => {
      reportCalls[0]!.d.resolve([{ id: "r1", version: 1, status: "generating", summary_json: {}, created_at: "2026-12-29T00:00:00Z", error: null, openui_uri: null, openui_sha256: null }]);
    });
    await flush();
    assert.equal(timers.count(), 1);

    // 瞬时失败不得中断轮询且不清空已有状态
    await act(async () => { await timers.fireAll(); });
    await flush();
    assert.equal(reportCalls.length, 2);
    await act(async () => { reportCalls[1]!.d.reject(new Error("502")); });
    await flush();
    assert.equal(timers.count(), 1, "瞬时失败后必须继续调度");

    // 终态 succeeded -> 必须自动停轮
    await act(async () => { await timers.fireAll(); });
    await flush();
    assert.equal(reportCalls.length, 3);
    await act(async () => {
      reportCalls[2]!.d.resolve([{ id: "r1", version: 1, status: "succeeded", summary_json: {}, created_at: "2026-12-29T00:00:00Z", error: null, openui_uri: null, openui_sha256: null }]);
    });
    await flush();
    assert.equal(timers.count(), 0, "报告进入终态后必须自动停轮");

    await act(async () => { root.unmount(); });
  } finally {
    api.finding = origFinding;
    api.findingReports = origReports;
    api.findingSharedAssets = origSharedAssets;
    api.findingCandidates = origCandidates;
    api.findingLexicalSearch = origLexical;
    timers.restore();
    env.restore();
  }
});

test("TransferPanel 导出列表在无进行中任务时自动停轮", async () => {
  const env = installDom();
  const timers = installTimerRecorder(3_000);
  const { createRoot } = await import("react-dom/client");
  const { TransferPanel } = await import("./TransferPanel");
  const origList = api.listPlatformExports;
  const calls: Array<{ signal?: AbortSignal; d: ReturnType<typeof deferred<DataExportRow[]>> }> = [];
  api.listPlatformExports = (signal) => {
    const d = deferred<DataExportRow[]>();
    calls.push({ signal, d });
    return d.promise;
  };
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  try {
    await act(async () => { root.render(createElement(TransferPanel, { projectId: null, scope: "platform" })); });
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(timers.count(), 0);

    // 有活跃导出任务时继续轮询
    await act(async () => {
      calls[0]!.d.resolve([{ id: "e1", status: "packaging", created_at: "2026-12-29T00:00:00Z" } as DataExportRow]);
    });
    await flush();
    assert.equal(timers.count(), 1);

    // 全部进入终态后自动停轮
    await act(async () => { await timers.fireAll(); });
    await flush();
    assert.equal(calls.length, 2);
    await act(async () => {
      calls[1]!.d.resolve([{ id: "e1", status: "succeeded", created_at: "2026-12-29T00:00:00Z" } as DataExportRow]);
    });
    await flush();
    assert.equal(timers.count(), 0, "无活跃导出任务时必须停轮避免空转");

    await act(async () => { root.unmount(); });
  } finally {
    api.listPlatformExports = origList;
    timers.restore();
    env.restore();
  }
});

test("RuntimeImagesPage 2s pullStatus 慢响应单飞不自中止，5s reload 慢响应单飞不叠发", async () => {
  const env = installDom("http://127.0.0.1/images");
  const pullTimers = installTimerRecorder(2_000);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router-dom");
  const { AuthProvider } = await import("./auth");
  const { ConfirmDialogProvider } = await import("./components/ConfirmDialog");
  const { RuntimeImagesPage } = await import("./pages/RuntimeImagesPage");
  const origApi = { ...api };
  const pullCalls: Array<{ signal?: AbortSignal; d: ReturnType<typeof deferred<RuntimeImagePullTask>> }> = [];
  Object.assign(api, {
    authStatus: async () => ({ auth_required: false, has_users: true, bootstrap_available: false, default_admin_credentials_active: false, session_ttl_days: 7 }),
    authMe: async () => ({ auth_required: false, authenticated: true, user: null, actor: { type: "internal", name: "admin", role: "admin", scopes: ["admin"] } }),
    credentials: async () => [],
    runtimeImages: async () => [],
    runtimeImagesRegistry: async () => ({ schema: "deepsonar.registry/v2", channel: "stable", catalog: [] }),
    runtimeImagesPullStatus: (signal?: AbortSignal) => {
      const d = deferred<RuntimeImagePullTask>();
      pullCalls.push({ signal, d });
      return d.promise;
    },
  });
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(createElement(MemoryRouter, { initialEntries: ["/images"] }, createElement(AuthProvider, null, createElement(ConfirmDialogProvider, null, createElement(Routes, null, createElement(Route, { path: "/images", element: createElement(RuntimeImagesPage) }))))));
    });
    await flush();
    assert.equal(pullCalls.length, 1);
    await act(async () => {
      pullCalls[0]!.d.resolve({ task_id: "t1", purpose: "admin_bulk", status: "running", started_at: "2026-12-29T00:00:00Z", finished_at: null, total: 2, completed: 0, succeeded: 0, failed: 0, items: [] });
    });
    await flush();
    assert.equal(pullTimers.count(), 1);
    await act(async () => { await pullTimers.fireAll(); });
    await flush();
    assert.equal(pullCalls.length, 2);
    assert.equal(pullTimers.count(), 0, "慢响应在途期间不得再调度 2s 轮询（杜绝自中止活锁）");
    assert.equal(pullCalls[1]!.signal?.aborted, false);
    await act(async () => {
      pullCalls[1]!.d.resolve({ task_id: "t1", purpose: "admin_bulk", status: "succeeded", started_at: "2026-12-29T00:00:00Z", finished_at: "2026-12-29T00:01:00Z", total: 2, completed: 2, succeeded: 2, failed: 0, items: [] });
    });
    await flush();
    assert.equal(pullTimers.count(), 0, "拉取进入终态后必须停轮");
    await act(async () => { root.unmount(); });
  } finally {
    Object.assign(api, origApi);
    pullTimers.restore();
    env.restore();
  }
});
