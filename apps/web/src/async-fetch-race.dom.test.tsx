import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { api, type CanvasNode, type FactDetail, type JobDetail, type JobSummary, type Project, type RuntimeImagePullTask } from "./api";

function installDom(url = "http://127.0.0.1/projects/proj-a/tasks") {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url,
    pretendToBeVisual: true,
  });
  dom.window.HTMLElement.prototype.scrollIntoView = () => undefined;
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value: v, writable: true, configurable: true });
  }
  return {
    dom,
    restore() {
      dom.window.close();
      for (const [k, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFactDetail(id: string, title: string): FactDetail {
  const usage = {
    kind: "observation" as const,
    finding_usage: "none" as const,
    used_by_finding_ids: [],
    used_by_findings_truncated: false,
    attention_required: false,
    reasons: [],
    next_action: "none" as const,
    report_quantity_gate: false,
    integrity: { status: "ok" as const, blockers: [] },
  };
  return {
    fact: {
      id,
      canvas_id: "canvas-1",
      title,
      description: `Description for ${title}`,
      verification_status: "unverified",
      evidence_kind: "code",
      evidence_ref: `${id}.ts:1`,
      job_id: null,
      finding_id: null,
      updated_at: "2026-12-24T00:00:00.000Z",
      usage,
    },
    finding: null,
    job: null,
    usage,
    control_check_diagnosis: null,
    trace: { nodes: [], edges: [] },
  } as unknown as FactDetail;
}

function makeJobDetail(id: string, status: string, prompt: string): JobDetail {
  return {
    job: {
      id,
      project_id: "proj-a",
      canvas_id: "canvas-1",
      type: "worker",
      status,
      prompt,
      agent_cli: "pi",
      agent_snapshot_json: {},
      payload_json: {},
      created_at: "2026-12-24T00:00:00.000Z",
      updated_at: "2026-12-24T00:00:00.000Z",
    },
    events: [],
    human_request: null,
    human_continuation: null,
  } as unknown as JobDetail;
}

test("FactDetailPanel aborts stale fact request and ignores out-of-order resolution or 404 rejection", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { ConfirmDialogProvider } = await import("./components/ConfirmDialog");
  const { FactDetailPanel } = await import("./FactDetailPanel");

  const origApi = { ...api };
  const signals = new Map<string, AbortSignal | undefined>();
  const reqA = deferred<FactDetail>();
  const reqB = deferred<FactDetail>();

  Object.assign(api, {
    fact: (_canvasId: string, factId: string, signal?: AbortSignal) => {
      signals.set(factId, signal);
      return factId === "fact-a" ? reqA.promise : reqB.promise;
    },
  });

  const root = createRoot(env.dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(FactDetailPanel, {
            canvasId: "canvas-1",
            factId: "fact-a",
            onClose: () => undefined,
            onOpenFinding: () => undefined,
            onOpenJob: () => undefined,
          }),
        ),
      );
    });

    assert.equal(signals.get("fact-a")?.aborted, false);

    // 迅速切换到 fact-b
    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(FactDetailPanel, {
            canvasId: "canvas-1",
            factId: "fact-b",
            onClose: () => undefined,
            onOpenFinding: () => undefined,
            onOpenJob: () => undefined,
          }),
        ),
      );
    });

    assert.equal(signals.get("fact-a")?.aborted, true, "切换 factId 时必须中止旧请求");
    assert.equal(signals.get("fact-b")?.aborted, false);

    // 新请求 fact-b 先返回
    await act(async () => {
      reqB.resolve(makeFactDetail("fact-b", "FACT_TITLE_B"));
      await Promise.resolve();
    });
    assert.ok(env.dom.window.document.body.textContent?.includes("FACT_TITLE_B"));

    // 即使旧请求 fact-a 延迟返回，也绝不能覆盖 fact-b
    await act(async () => {
      reqA.resolve(makeFactDetail("fact-a", "FACT_TITLE_A_STALE"));
      await Promise.resolve();
    });
    const text = env.dom.window.document.body.textContent ?? "";
    assert.ok(text.includes("FACT_TITLE_B"));
    assert.ok(!text.includes("FACT_TITLE_A_STALE"));
  } finally {
    await act(async () => {
      root.unmount();
    });
    Object.assign(api, origApi);
    env.restore();
  }
});

test("Sidebar aborts stale api.job request when switching canvas nodes", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { ConfirmDialogProvider } = await import("./components/ConfirmDialog");
  const { Sidebar } = await import("./Sidebar");

  const origApi = { ...api };
  const signals = new Map<string, AbortSignal | undefined>();
  const jobA = deferred<JobDetail>();
  const jobB = deferred<JobDetail>();

  Object.assign(api, {
    job: (jobId: string, signal?: AbortSignal) => {
      signals.set(jobId, signal);
      return jobId === "job-a" ? jobA.promise : jobB.promise;
    },
  });

  const nodeA: CanvasNode = {
    id: "node-a",
    node_type: "job",
    title: "Node A",
    body_json: {},
    x: 0,
    y: 0,
    w: 200,
    h: 100,
    status: "succeeded",
    verification_status: null,
    job_id: "job-a",
    updated_at: "2026-12-24T00:00:00.000Z",
  };
  const nodeB: CanvasNode = {
    ...nodeA,
    id: "node-b",
    title: "Node B",
    job_id: "job-b",
  };

  const root = createRoot(env.dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Sidebar, {
            node: nodeA,
            canvasId: "canvas-1",
            onClose: () => undefined,
          }),
        ),
      );
    });
    assert.equal(signals.get("job-a")?.aborted, false);

    await act(async () => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Sidebar, {
            node: nodeB,
            canvasId: "canvas-1",
            onClose: () => undefined,
          }),
        ),
      );
    });
    assert.equal(signals.get("job-a")?.aborted, true, "切换节点时必须中止旧 job 请求");

    await act(async () => {
      jobB.resolve(makeJobDetail("job-b", "succeeded", "PROMPT_B_FRESH"));
      await Promise.resolve();
    });
    await act(async () => {
      jobA.resolve(makeJobDetail("job-a", "failed", "PROMPT_A_STALE"));
      await Promise.resolve();
    });

    const text = env.dom.window.document.body.textContent ?? "";
    assert.ok(text.includes("Node B"));
    assert.ok(!text.includes("PROMPT_A_STALE"));
  } finally {
    await act(async () => {
      root.unmount();
    });
    Object.assign(api, origApi);
    env.restore();
  }
});

test("startSequentialPolling skips queued initial microtask when stopped immediately", async () => {
  const { startSequentialPolling } = await import("./polling");
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let scheduledCount = 0;
  let calls = 0;

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 5000) {
      scheduledCount += 1;
    }
    return origSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    origClearTimeout(id);
  }) as typeof clearTimeout;

  try {
    const stop = startSequentialPolling(async () => {
      calls += 1;
    }, 5000);
    stop();

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(calls, 0, "启动后立即调用 stop()，微任务不得再触发 task()");
    assert.equal(scheduledCount, 0, "启动后立即调用 stop()，不得调度下一轮定时器");
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test("JobsPage uses sequential polling so slow /jobs requests never livelock, and still ignores stale responses", async (context) => {
  const hooks = registerHooks({
    load(url, options, nextLoad) {
      if (url.endsWith("/TerminalPanel.tsx")) {
        return { format: "module", source: "export function TerminalPanel() { return null; }", shortCircuit: true };
      }
      if (url.endsWith(".css")) {
        return { format: "module", source: "export {};", shortCircuit: true };
      }
      return nextLoad(url, options);
    },
  });
  context.after(() => hooks.deregister());
  const env = installDom("http://127.0.0.1/jobs");
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { ConfirmDialogProvider } = await import("./components/ConfirmDialog");
  const { JobsPage } = await import("./pages/JobsPage");

  const origApi = { ...api };
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduledPolls: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  let nextTimerId = 10_000;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 5000) {
      const entry = { id: ++nextTimerId, fn: () => fn(...args), ms, cleared: false };
      scheduledPolls.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    const entry = scheduledPolls.find((item) => item.id === (id as unknown as number));
    if (entry) {
      entry.cleared = true;
      return;
    }
    origClearTimeout(id);
  }) as typeof clearTimeout;

  const jobCalls: Array<{ signal?: AbortSignal; d: ReturnType<typeof deferred<JobSummary[]>> }> = [];
  Object.assign(api, {
    projects: async () => [] as Project[],
    jobsPage: (_opts?: unknown, signal?: AbortSignal) => {
      const d = deferred<JobSummary[]>();
      jobCalls.push({ signal, d });
      return d.promise.then(items => ({ items, has_more: false, next_cursor: null }));
    },
  });

  const makeRow = (id: string, prompt: string, status: string): JobSummary => ({
    id,
    project_id: "proj-a",
    project_name: "Demo",
    canvas_id: "canvas-1",
    canvas_title: prompt,
    type: "worker",
    status,
    agent_cli: "pi",
    model: "model-1",
    created_at: "2026-12-24T00:00:00.000Z",
    updated_at: "2026-12-24T00:00:00.000Z",
  } as unknown as JobSummary);

  const root = createRoot(env.dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/jobs"] },
          createElement(ConfirmDialogProvider, null, createElement(JobsPage)),
        ),
      );
    });
    assert.equal(jobCalls.length, 1);
    assert.equal(jobCalls[0]!.signal?.aborted, false);
    assert.equal(scheduledPolls.length, 0, "首轮请求仍在途时不得调度下一轮 5s 轮询，防止慢请求被自中止活锁");

    // 首轮慢请求完成后，才渲染首屏并调度下一次 5s 轮询
    await act(async () => {
      jobCalls[0]!.d.resolve([makeRow("job-first", "FIRST_CANVAS_STATUS", "running")]);
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(env.dom.window.document.body.textContent?.includes("FIRST_CANVAS_STATUS"));
    assert.equal(scheduledPolls.length, 1, "首轮完成后应调度下一轮 5s 轮询");

    // 触发第二轮轮询并完成，更新为最新状态
    await act(async () => {
      scheduledPolls[0]!.fn();
      await Promise.resolve();
    });
    assert.equal(jobCalls.length, 2);
    await act(async () => {
      jobCalls[1]!.d.resolve([makeRow("job-fresh", "FRESH_CANVAS_STATUS", "succeeded")]);
      await Promise.resolve();
      await Promise.resolve();
    });
    const text = env.dom.window.document.body.textContent ?? "";
    assert.ok(text.includes("FRESH_CANVAS_STATUS"));
    assert.ok(!text.includes("FIRST_CANVAS_STATUS"));
    assert.equal(scheduledPolls.length, 2);
  } finally {
    await act(async () => {
      root.unmount();
    });
    assert.equal(scheduledPolls.at(-1)?.cleared, true, "卸载时必须清理已挂起的下轮轮询定时器");
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    Object.assign(api, origApi);
    env.restore();
  }
});

test("#1825 切换项目及撤回权限后，账本清除旧明细并忽略迟到响应", async (t) => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthProvider, useAuth } = await import("./auth");
  const { setLocalToken } = await import("./auth-session");
  const { writeUsageLedgerCollapsed } = await import("./usage-ledger");
  const { UsageLedgerBoard } = await import("./UsageLedgerBoard");
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => {
    await act(async () => root.unmount());
    setLocalToken("");
    env.restore();
  });
  let scopes = ["projects:read", "tasks:read"];
  setLocalToken("本地合成身份");
  t.mock.method(api, "authStatus", async () => ({ auth_required: true }));
  t.mock.method(api, "authMe", async () => ({ authenticated: true, auth_required: true,
    actor: { type: "api_token", name: "测试", scopes }, user: null }));
  const counts = { requests: 1, unknown: 1, not_reported: 0, settled: 0, jobs: 1, tasks: 1, projects: 1,
    input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  function board(id: string) {
    const item = { ...counts, project_id: id, project_name: id, canvas_id: id, title: `任务-${id}`, last_observed_at: "2026-08-19T01:00:00Z" };
    return { task_details_visible: true, totals: counts, workloads: { main: counts, observational_memory: counts },
      range: { days: ["2026-08-19"] }, series: [], projects: [], tasks: [item], models: [], unconfirmed_models: [],
      reconciliation: { prior: { unknown: 1, not_reported: 0 }, unconfirmed_jobs: 1, unconfirmed_tasks: 1,
        settled_zero: 0, affected_tasks: [item] } };
  }
  const pending = deferred<ReturnType<typeof board>>();
  const read = t.mock.method(api, "dashboardUsage", async ({ project_id }: { project_id: string }) =>
    project_id === "b" ? pending.promise : board(project_id));
  let refresh!: () => Promise<void>;
  function Ledger({ id, task }: { id: string; task: boolean }) {
    refresh = useAuth().refresh;
    return <UsageLedgerBoard scope={task ? "task" : "project"} projectId={id} canvasId={task ? id : undefined} />;
  }
  const render = async (id: string, task = false) => {
    writeUsageLedgerCollapsed("测试", `project:${id}`, false);
    await act(async () => root.render(<MemoryRouter><AuthProvider><Ledger id={id} task={task} /></AuthProvider></MemoryRouter>));
  };
  await render("a");
  assert.match(document.body.textContent!, /任务-a/);
  await render("b");
  assert.doesNotMatch(document.body.textContent!, /任务-a/);
  await render("c");
  assert.match(document.body.textContent!, /任务-c/);
  scopes = ["projects:read"];
  await act(async () => refresh());
  await act(async () => pending.resolve(board("b")));
  assert.match(document.body.textContent!, /未确认 1 笔/);
  assert.doesNotMatch(document.body.textContent!, /任务-[abc]|任务（主任务）/);
  assert.equal(document.querySelector('a[href*="/tasks/"]'), null);
  const calls = read.mock.callCount();
  await render("c", true);
  assert.equal(read.mock.callCount(), calls);
  assert.match(document.body.textContent!, /无权/);
  scopes = [];
  await act(async () => refresh());
  await render("c");
  assert.doesNotMatch(document.body.textContent!, /未确认 \d+ 笔/);
  assert.equal(read.mock.callCount(), calls);
});

test("ProjectLayout aborts stale api.projects request when switching projectId", async () => {
  const env = installDom("http://127.0.0.1/projects/proj-a/tasks");
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes, useNavigate } = await import("react-router-dom");
  const { ProjectLayout } = await import("./pages/ProjectLayout");

  const origApi = { ...api };
  const calls: Array<{ signal?: AbortSignal; d: ReturnType<typeof deferred<Project[]>> }> = [];
  Object.assign(api, {
    projects: (signal?: AbortSignal) => {
      const d = deferred<Project[]>();
      calls.push({ signal, d });
      return d.promise;
    },
  });

  let navigateTo!: (to: string) => void;
  function NavHarness() {
    navigateTo = useNavigate();
    return createElement(ProjectLayout);
  }

  const root = createRoot(env.dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/projects/proj-a/tasks"] },
          createElement(
            Routes,
            null,
            createElement(
              Route,
              { path: "/projects/:projectId/*", element: createElement(NavHarness) },
            ),
          ),
        ),
      );
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.signal?.aborted, false);

    await act(async () => {
      navigateTo("/projects/proj-b/tasks");
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.signal?.aborted, true, "切换项目路由时必须中止旧项目列表请求");

    await act(async () => {
      calls[1]!.d.resolve([
        { id: "proj-a", name: "PROJECT_A_STALE" } as Project,
        { id: "proj-b", name: "PROJECT_B_FRESH" } as Project,
      ]);
      await Promise.resolve();
    });
    assert.ok(env.dom.window.document.body.textContent?.includes("PROJECT_B_FRESH"));

    // 旧请求迟到返回，不得覆盖当前项目标题
    await act(async () => {
      calls[0]!.d.resolve([{ id: "proj-a", name: "PROJECT_A_STALE" } as Project]);
      await Promise.resolve();
    });
    const text = env.dom.window.document.body.textContent ?? "";
    assert.ok(text.includes("PROJECT_B_FRESH"));
    assert.ok(!text.includes("PROJECT_A_STALE"));
  } finally {
    await act(async () => {
      root.unmount();
    });
    Object.assign(api, origApi);
    env.restore();
  }
});

test("RuntimeImagesPage interval cleanup does not abort project-switch pullStatus request and ignores stale poll", async () => {
  const env = installDom("http://127.0.0.1/projects/proj-a/images");
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes, useNavigate } = await import("react-router-dom");
  const { AuthProvider } = await import("./auth");
  const { ConfirmDialogProvider } = await import("./components/ConfirmDialog");
  const { RuntimeImagesPage } = await import("./pages/RuntimeImagesPage");

  const origApi = { ...api };
  const origWinSetInterval = env.dom.window.setInterval;
  const origWinClearInterval = env.dom.window.clearInterval;
  const origGlobalSetInterval = globalThis.setInterval;
  const origGlobalClearInterval = globalThis.clearInterval;
  const origGlobalSetTimeout = globalThis.setTimeout.bind(globalThis);
  const origGlobalClearTimeout = globalThis.clearTimeout.bind(globalThis);

  const intervals = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 1;
  const fakeSetInterval = ((fn: () => void, ms?: number) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms: ms ?? 0 });
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  const fakeClearInterval = ((id: ReturnType<typeof setInterval>) => {
    intervals.delete(id as unknown as number);
  }) as typeof clearInterval;

  env.dom.window.setInterval = fakeSetInterval as unknown as typeof env.dom.window.setInterval;
  env.dom.window.clearInterval = fakeClearInterval as unknown as typeof env.dom.window.clearInterval;
  globalThis.setInterval = fakeSetInterval;
  globalThis.clearInterval = fakeClearInterval;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 2000) {
      const id = nextTimerId++;
      intervals.set(id, { fn: () => { intervals.delete(id); fn(); }, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return origGlobalSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    if (typeof id === "number" && intervals.has(id)) {
      intervals.delete(id);
      return;
    }
    origGlobalClearTimeout(id);
  }) as typeof clearTimeout;

  const pullCalls: Array<{ signal?: AbortSignal; d: ReturnType<typeof deferred<RuntimeImagePullTask>> }> = [];
  const makePullTask = (taskId: string, status: RuntimeImagePullTask["status"], completed: number, total: number): RuntimeImagePullTask => ({
    task_id: taskId,
    purpose: "admin_bulk",
    status,
    started_at: "2026-12-24T00:00:00.000Z",
    finished_at: status === "succeeded" ? "2026-12-24T00:01:00.000Z" : null,
    total,
    completed,
    succeeded: completed,
    failed: 0,
    items: [],
  });

  Object.assign(api, {
    authStatus: async () => ({
      auth_required: false,
      has_users: true,
      bootstrap_available: false,
      default_admin_credentials_active: false,
      session_ttl_days: 7,
    }),
    authMe: async () => ({
      auth_required: false,
      authenticated: true,
      user: null,
      actor: { type: "internal", name: "admin", role: "admin", scopes: ["admin"] },
    }),
    credentials: async () => [],
    runtimeImages: async () => [],
    runtimeImagesPullStatus: (signal?: AbortSignal) => {
      const d = deferred<RuntimeImagePullTask>();
      pullCalls.push({ signal, d });
      return d.promise;
    },
  });

  let navigateTo!: (to: string) => void;
  function NavHarness() {
    navigateTo = useNavigate();
    return createElement(RuntimeImagesPage, { embedded: true });
  }

  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const fire2sPoll = async () => {
    await act(async () => {
      for (const entry of [...intervals.values()]) {
        if (entry.ms === 2000) entry.fn();
      }
    });
  };

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/projects/proj-a/images"] },
          createElement(
            AuthProvider,
            null,
            createElement(
              ConfirmDialogProvider,
              null,
              createElement(Routes, null, createElement(Route, { path: "/projects/:projectId/images", element: createElement(NavHarness) })),
            ),
          ),
        ),
      );
    });
    await flush();
    assert.equal(pullCalls.length, 1);

    // 首次返回 running，激活 2s 轮询定时器
    await act(async () => {
      pullCalls[0]!.d.resolve(makePullTask("task-a", "running", 1, 3));
      await Promise.resolve();
    });
    await flush();

    // 触发第 1 次 2s 轮询（保持在途）：串行单飞不得再调度第 2 次 2s 定时器，避免自中止活锁
    await fire2sPoll();
    assert.equal(pullCalls.length, 2);
    assert.equal(pullCalls[1]!.signal?.aborted, false);
    assert.equal(
      [...intervals.values()].some((entry) => entry.ms === 2000),
      false,
      "在途期间不得再调度重叠的 2s 轮询定时器",
    );

    // 切换到 proj-b：发起 proj-b 新请求，同时中止 proj-a 在途轮询请求；
    // 即使 proj-a 的轮询 effect 随后因状态变化清理，也绝不得误中止 proj-b 的新请求。
    await act(async () => {
      navigateTo("/projects/proj-b/images");
    });
    await flush();
    assert.equal(pullCalls.length, 3);
    assert.equal(pullCalls[1]!.signal?.aborted, true, "切换项目时必须中止旧项目的轮询请求");
    assert.equal(pullCalls[2]!.signal?.aborted, false, "轮询 effect 清理绝不得误中止新项目的首屏 pullStatus 请求");

    // proj-b 请求完成后返回 idle，旧 proj-a 迟到响应绝不能回写 running
    await act(async () => {
      pullCalls[2]!.d.resolve(makePullTask("task-b", "idle", 0, 0));
      await Promise.resolve();
    });
    await act(async () => {
      pullCalls[1]!.d.resolve(makePullTask("task-a-stale", "running", 1, 3));
      await Promise.resolve();
    });
    await flush();
    assert.equal(
      [...intervals.values()].some((entry) => entry.ms === 2000),
      false,
      "迟到的 running 轮询不得重新把 idle 状态回写为 running",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    env.dom.window.setInterval = origWinSetInterval;
    env.dom.window.clearInterval = origWinClearInterval;
    globalThis.setInterval = origGlobalSetInterval;
    globalThis.clearInterval = origGlobalClearInterval;
    globalThis.setTimeout = origGlobalSetTimeout;
    globalThis.clearTimeout = origGlobalClearTimeout;
    Object.assign(api, origApi);
    env.restore();
  }
});
