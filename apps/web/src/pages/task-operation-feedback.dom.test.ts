import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactElement } from "react";
import { workspaceSnapshotsApi } from "../workspace-snapshots-api";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { api, type CanvasSummary, type Project } from "../api";
import { ApiRequestError } from "../login-error";
import { EMPTY_TASK_DEVICE, parseTaskDevice } from "../components/TaskDeviceEditor";
import { AuthProvider } from "../auth";
import { ConfirmDialogProvider } from "../components/ConfirmDialog";
import { goalAutopilotApi } from "../components/goal-autopilot/goal-autopilot-api";
import { clearToasts, ToastHost } from "../toast";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const canvas: CanvasSummary = {
  id: "task-a", title: "反馈回归任务", target_json: {}, created_at: "2026-11-21T00:00:00Z",
  status: "active", archived_at: null, started_at: null, ended_at: null,
  job_count: 1, active_count: 1, execution_active_count: 1, pending_count: 0,
  execution_state: "running", root_status: null, report_status: null,
  last_terminal_job_id: null, last_terminal_job_status: null,
  finding_count: 0, confirmed_count: 0, last_job_id: null,
  last_job_status: null, last_job_priority: null, last_job_at: null,
};

async function setup(context: TestContext, projects: Project[] = [], task: CanvasSummary | CanvasSummary[] = canvas, panel?: ReactElement) {
  const dom = new JSDOM("<!doctype html><div id='page'></div><div id='toasts'></div>", { url: "http://127.0.0.1", pretendToBeVisual: true });
  const replacements = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) Object.defineProperty(globalThis, key, { value, configurable: true });
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let nextTimer = 0;
  context.mock.method(globalThis, "setInterval", () => ++nextTimer);
  context.mock.method(globalThis, "clearInterval", () => {});
  context.mock.method(dom.window, "setInterval", () => ++nextTimer);
  context.mock.method(dom.window, "clearInterval", () => {});
  context.mock.method(api, "projects", async () => projects);
  context.mock.method(goalAutopilotApi, "get", async (projectId: string) => ({
    project_id: projectId,
    ui_mode: "unset" as const,
    current_round: null,
    slots: {
      project_limit: 2, occupied_slots: 0, free_slots: 2, running_count: 0,
      waiting_human_count: 0, idle_count: 0, completed_count: 0, failed_count: 0,
      paused_count: 0, scheduled_count: 0,
    },
    in_flight_decision_job: null,
    latest_decision_job: null,
    platform_blocker: { active: false, cause_code: null, cause_label: null, detail: null },
    waiting_human_tasks: [],
    latest_decision: null,
    decisions: [],
    messages: [],
    past_rounds: [],
  }));
  context.mock.method(api, "authStatus", async () => ({ auth_required: !panel, has_users: true, bootstrap_available: false, default_admin_credentials_active: false, session_ttl_days: 1 }));
  context.mock.method(api, "canvases", async () => (Array.isArray(task) ? task : [task]).map(item => ({ ...item })));
  const { createRoot } = await import("react-dom/client");
  const { TasksPage } = await import("./TasksPage");
  const container = dom.window.document.getElementById("page")!;
  const root = createRoot(container);
  const toastRoot = createRoot(dom.window.document.getElementById("toasts")!);
  let mounted = true;
  let navigate!: ReturnType<typeof useNavigate>;
  function Page() {
    navigate = useNavigate();
    return panel ?? createElement(TasksPage);
  }
  const unmountPage = () => {
    if (!mounted) return;
    act(() => root.unmount());
    mounted = false;
  };
  context.after(() => {
    unmountPage();
    act(() => toastRoot.unmount());
    clearToasts();
    context.mock.restoreAll();
    context.mock.timers.reset();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });
  await act(async () => {
    toastRoot.render(createElement(ToastHost));
    root.render(createElement(MemoryRouter, { initialEntries: ["/projects/A/tasks?task_view=all"] },
      createElement(AuthProvider, null, createElement(ConfirmDialogProvider, null,
        createElement(Routes, null, createElement(Route, { path: "/projects/:projectId/tasks", element: createElement(Page) }))))));
  });
  const click = async (label: string, within: ParentNode = container) => {
    const button = [...within.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent?.trim() === label);
    assert.ok(button, `${label} button exists`);
    await act(async () => button.click());
  };
  const archive = async () => {
    await click("归档");
    const dialog = dom.window.document.querySelector('[role="alertdialog"]');
    assert.ok(dialog);
    assert.match(dialog.textContent ?? "", /工作区快照将一并归档.*释放配额.*回收只读卷.*只读审计.*宽限期后永久清理.*不会恢复快照/);
    await click("归档任务", dialog);
  };
  return {
    container, dom, click, archive, unmountPage,
    tick: async (ms: number) => { await act(async () => context.mock.timers.tick(ms)); },
    switchProject: () => act(async () => navigate("/projects/B/tasks?task_view=all")),
    toasts: () => [...dom.window.document.querySelectorAll(".app-toast")],
  };
}

for (const mounted of [true, false]) {
  test(`#2042 ${mounted ? "任务" : "项目"}快照归档前说明保留结果，取消时不提交`, async context => {
    const item = { id: "snapshot", canvas_id: canvas.id, canvas_title: canvas.title, kind: "source_baseline",
      snapshot_version: 3, content_sha256: "a".repeat(64), origin: "human", active_ref_count: 0,
      total_ref_count: mounted ? 1 : 0, status: "active", created_at: new Date().toISOString() };
    const page = async () => ({ items: [item], total: 1, has_more: false });
    context.mock.method(workspaceSnapshotsApi, "list", page);
    context.mock.method(workspaceSnapshotsApi, "listByProject", page);
    const submit = context.mock.method(workspaceSnapshotsApi, "archive", async () => { item.status = "archived"; });
    const panel = mounted
      ? createElement((await import("../task-workbench/WorkspaceSnapshotsPanel")).WorkspaceSnapshotsPanel, { projectId: "A", canvasId: canvas.id })
      : createElement((await import("../components/ProjectWorkspaceSnapshotsPanel")).ProjectWorkspaceSnapshotsPanel, { projectId: "A" });
    const env = await setup(context, [], canvas, panel);
    for (const action of ["取消", "归档快照"]) {
      await env.click("归档");
      const dialog = env.dom.window.document.querySelector('[role="alertdialog"]');
      assert.ok(dialog);
      assert.match(dialog.textContent ?? "", /无法恢复.*释放配额.*回收只读卷/);
      assert.match(dialog.textContent ?? "", mounted ? /只读审计/ : /宽限期后将永久清理/);
      const confirm = [...dialog.querySelectorAll("button")].find(button => button.textContent?.trim() === "归档快照");
      assert.ok(confirm);
      assert.equal(confirm.classList.contains("bg-red-600"), !mounted);
      await env.click(action, dialog);
      assert.equal(submit.mock.callCount(), action === "取消" ? 0 : 1);
    }
    assert.match(env.container.textContent ?? "", mounted ? /只读审计/ : /宽限期后清理/);
  });
}

test("#2051 永久删除被保留记录阻止时，用中文展示原因且不移除任务", async context => {
  const env = await setup(context, []);
  context.mock.method(api, "deleteTask", async () => { throw new ApiRequestError({ method: "DELETE",
    path: `/tasks/${canvas.id}`, status: 409, errorCode: "TASK_DELETE_KNOWLEDGE_RETAINED",
    serverMessage: "23503: foreign key constraint", retryFeedback: {
      retained_kinds: ["quality_observation", "external_duplicate", "external_reference"],
    } }); });
  await env.click("删除");
  const dialog = env.dom.window.document.querySelector('[role="alertdialog"]');
  assert.ok(dialog);
  assert.match(dialog.textContent ?? "", /全部工作区快照.*永久删除.*无法恢复.*没有其他快照引用/);
  await env.click("永久删除", dialog);
  const message = env.container.querySelector('[role="alert"]')?.textContent ?? "";
  assert.match(message, /质量观测记录、其他任务的重复处置记录、其他任务的执行或报告引用.*归档/);
  assert.doesNotMatch(message, /[a-zA-Z]|23503/);
  assert.ok(env.container.textContent?.includes(canvas.title));
});

test("task retry checks retention before opening the destructive confirmation", async context => {
  const env = await setup(context, [], { ...canvas, active_count: 0, execution_active_count: 0, execution_state: "running" });
  context.mock.method(api, "taskRetryAvailability", async () => ({ allowed: false,
    error_code: "TASK_DELETE_KNOWLEDGE_RETAINED", retained_kinds: ["device_lease"], retained_reason: "device_history" }));
  let retried = 0;
  context.mock.method(api, "retryTask", async () => { retried++; return { id: canvas.id, status: "pending" }; });
  await env.click("重试");
  assert.equal(env.dom.window.document.querySelector('[role="alertdialog"]'), null);
  assert.equal(retried, 0);
  assert.match(env.container.querySelector('[role="alert"]')?.textContent ?? "", /设备使用历史.*下达任务/);
});

test("task retry handles a new retention conflict after the user confirms", async context => {
  const env = await setup(context, [], { ...canvas, active_count: 0, execution_active_count: 0, execution_state: "running" });
  context.mock.method(api, "taskRetryAvailability", async () => ({ allowed: true }));
  context.mock.method(api, "retryTask", async () => { throw new ApiRequestError({ method: "POST",
    path: `/tasks/${canvas.id}/retry`, status: 409, errorCode: "TASK_DELETE_KNOWLEDGE_RETAINED",
    retryFeedback: { retained_kinds: ["device_lease"], next_action: "请通过「下达任务」新建任务。" } }); });
  await env.click("重试");
  const dialog = env.dom.window.document.querySelector('[role="alertdialog"]');
  assert.ok(dialog);
  await env.click("清空并重试", dialog);
  assert.match(env.container.querySelector('[role="alert"]')?.textContent ?? "", /设备使用历史.*下达任务/);
});

test("list retry ignores an earlier response and confirms only the latest task identity", async context => {
  const tasks = ["task-a", "task-b"].map(id => ({ ...canvas, id, title: id, active_count: 0, execution_active_count: 0 }));
  const env = await setup(context, [], tasks);
  const first = deferred<Awaited<ReturnType<typeof api.taskRetryAvailability>>>();
  const second = deferred<Awaited<ReturnType<typeof api.taskRetryAvailability>>>();
  const signals: AbortSignal[] = [];
  context.mock.method(api, "taskRetryAvailability", (id: string, signal?: AbortSignal) => {
    assert.ok(signal);
    signals.push(signal);
    return id === "task-a" ? first.promise : second.promise;
  });
  const retried: string[] = [];
  context.mock.method(api, "retryTask", async (id: string) => { retried.push(id); return { id, status: "pending" }; });
  const buttons = [...env.container.querySelectorAll<HTMLButtonElement>("button")].filter(node => node.textContent?.trim() === "重试");
  assert.equal(buttons.length, 2);
  await act(async () => buttons[0].click());
  await act(async () => buttons[1].click());
  assert.equal(signals[0].aborted, true);
  await act(async () => second.resolve({ allowed: true }));
  const dialog = env.dom.window.document.querySelector('[role="alertdialog"]');
  assert.ok(dialog);
  assert.match(dialog.textContent ?? "", /任务编号 task-b/);
  await act(async () => first.resolve({ allowed: true }));
  assert.equal(env.dom.window.document.querySelector('[role="alertdialog"]'), dialog);
  assert.doesNotMatch(dialog.textContent ?? "", /task-a/);
  await env.click("清空并重试", dialog);
  assert.deepEqual(retried, ["task-b"]);
});

for (const boundary of ["unmount", "project change"] as const) {
  test(`list retry drops late checks and closes pending confirmation after ${boundary}`, async context => {
    const env = await setup(context, [], { ...canvas, active_count: 0, execution_active_count: 0 });
    const first = deferred<Awaited<ReturnType<typeof api.taskRetryAvailability>>>();
    context.mock.method(api, "taskRetryAvailability", () => first.promise);
    let retried = 0;
    context.mock.method(api, "retryTask", async () => { retried++; return { id: canvas.id, status: "pending" }; });
    await env.click("重试");
    if (boundary === "unmount") env.unmountPage();
    else await env.switchProject();
    await act(async () => first.resolve({ allowed: true }));
    assert.equal(env.dom.window.document.querySelector('[role="alertdialog"]'), null);
    assert.equal(retried, 0);
    if (boundary === "project change") {
      await env.click("重试");
      assert.ok(env.dom.window.document.querySelector('[role="alertdialog"]'));
      env.unmountPage();
      assert.equal(env.dom.window.document.querySelector('[role="alertdialog"]'), null);
      assert.equal(retried, 0);
    }
  });
}

test("a newer list retry dismisses the previous task confirmation before its check returns", async context => {
  const tasks = ["task-a", "task-b"].map(id => ({ ...canvas, id, title: id, active_count: 0, execution_active_count: 0 }));
  const env = await setup(context, [], tasks);
  const second = deferred<Awaited<ReturnType<typeof api.taskRetryAvailability>>>();
  context.mock.method(api, "taskRetryAvailability", (id: string) => id === "task-a" ? Promise.resolve({ allowed: true }) : second.promise);
  const buttons = [...env.container.querySelectorAll<HTMLButtonElement>("button")].filter(node => node.textContent?.trim() === "重试");
  await act(async () => buttons[0].click());
  assert.match(env.dom.window.document.querySelector('[role="alertdialog"]')?.textContent ?? "", /task-a/);
  await act(async () => buttons[1].click());
  assert.equal(env.dom.window.document.querySelector('[role="alertdialog"]'), null);
  await act(async () => second.resolve({ allowed: true }));
  assert.match(env.dom.window.document.querySelector('[role="alertdialog"]')?.textContent ?? "", /任务编号 task-b/);
});

for (const operation of ["archive", "pause"] as const) {
  test(`task ${operation} API rejection stays an alert until a new success replaces it`, async context => {
    const env = await setup(context);
    const error = operation === "archive" ? "archive request denied" : "pause request denied";
    context.mock.method(api, "archiveTask", async () => { throw new Error(error); });
    context.mock.method(api, "pauseTask", async () => { throw new Error(error); });
    if (operation === "archive") await env.archive();
    else await env.click("暂停");
    assert.match(env.container.querySelector('[role="alert"]')?.textContent ?? "", new RegExp(error));
    assert.ok(env.toasts().some(node => node.getAttribute("role") === "alert" && node.textContent?.includes(error)));
    await env.tick(60_000);
    const alert = env.container.querySelector('[role="alert"]');
    assert.ok(alert, "the inline error remains after all transient lifetimes");
    assert.match(alert.textContent ?? "", new RegExp(error));
    context.mock.method(api, "pauseTask", async () => ({
      canvas_id: canvas.id, execution_state: "paused", active_count: 0, pending_count: 0, changed: true,
    }));
    await env.click("暂停");
    assert.equal(env.container.querySelector('[role="alert"]'), null);
    assert.doesNotMatch(env.container.textContent ?? "", new RegExp(error));
    assert.match(env.container.querySelector('[role="status"]')?.textContent ?? "", /任务已暂停/);
    assert.equal(env.toasts().some(node => node.textContent?.includes(error)), false);
    await env.tick(3200);
    assert.doesNotMatch(env.container.textContent ?? "", /任务已暂停/);
  });
}

test("task failure can be dismissed and a partial pause is a warning", async context => {
  const env = await setup(context);
  context.mock.method(api, "pauseTask", async () => { throw new Error("permission denied"); });
  await env.click("暂停");
  const alert = env.container.querySelector('[role="alert"]');
  assert.ok(alert);
  const dismiss = alert.querySelector<HTMLButtonElement>("button");
  assert.ok(dismiss, "the inline failure has a dismiss control");
  await act(async () => dismiss.click());
  assert.equal(env.container.querySelector('[role="alert"]'), null);
  assert.equal(env.toasts().length, 0);
  context.mock.method(api, "pauseTask", async () => ({
    canvas_id: canvas.id, execution_state: "pausing", active_count: 1, pending_count: 0, changed: true,
  }));
  await env.click("暂停");
  assert.match(env.container.querySelector('[role="status"]')?.textContent ?? "", /暂停中/);
  assert.ok(env.toasts().some(node => node.classList.contains("is-warn")));
  await env.tick(3200);
  assert.match(env.container.textContent ?? "", /暂停中，尚有 1 个 Job 安全收尾/);
  await env.tick(2800);
  assert.doesNotMatch(env.container.textContent ?? "", /暂停中，尚有 1 个 Job 安全收尾/);
});

for (const boundary of ["unmount", "project change"] as const) {
  test(`a late task API rejection produces no toast after ${boundary}`, async context => {
    const env = await setup(context);
    const pending = deferred<Awaited<ReturnType<typeof api.pauseTask>>>();
    context.mock.method(api, "pauseTask", () => pending.promise);
    await env.click("暂停");
    if (boundary === "unmount") env.unmountPage();
    else await env.switchProject();
    await act(async () => pending.reject(new Error("late pause failure")));
    assert.equal(env.toasts().length, 0, "the toast host stays mounted to detect stale callbacks");
    assert.doesNotMatch(env.container.textContent ?? "", /late pause failure/);
    await env.tick(60_000);
    assert.equal(env.toasts().length, 0);
  });
}

test("unmounting the task page also removes its existing error toast", async context => {
  const env = await setup(context);
  context.mock.method(api, "pauseTask", async () => { throw new Error("pause denied before unmount"); });
  await env.click("暂停");
  assert.equal(env.toasts().length, 1);
  env.unmountPage();
  assert.equal(env.toasts().length, 0, "page cleanup removes its toast while the global host remains alive");
  await env.tick(60_000);
  assert.equal(env.toasts().length, 0);
});

for (const transport of ["", "hdc", "adb"] as const) {
  test(`task creation sends only the explicit ${transport || "no-device"} selection`, async context => {
    context.mock.method(api, "settings", async () => ({ effective_finding_protocol: null }));
    const env = await setup(context, [{ id: "A", name: "device project", status: "active" } as Project]);
    const requests: Parameters<typeof api.createTask>[1][] = [];
    context.mock.method(api, "createTask", async (_projectId: string, payload: Parameters<typeof api.createTask>[1]) => {
      requests.push(payload);
      throw new Error("synthetic create failure");
    });
    await env.click("下达任务");
    const fill = async (selector: string, value: string) => {
      const input = env.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
      assert.ok(input, selector);
      const prototype = input.tagName === "TEXTAREA" ? env.dom.window.HTMLTextAreaElement.prototype : env.dom.window.HTMLInputElement.prototype;
      await act(async () => {
        Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new env.dom.window.Event("input", { bubbles: true }));
      });
    };
    await fill("#task-title", "设备选择回归");
    await fill("#task-content", "在已授权的模拟器上检查连通性");
    if (transport) {
      await act(async () => env.container.querySelector<HTMLButtonElement>('[aria-label="设备连接方式"]')!.click());
      const option = [...env.dom.window.document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(node => node.textContent?.includes(transport));
      assert.ok(option);
      await act(async () => option.click());
    }
    await env.click("创建任务");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].allow_egress, undefined, "device selection preserves the chosen network policy");
    if (transport) assert.deepEqual(requests[0].device, parseTaskDevice({ ...EMPTY_TASK_DEVICE, transport }).device);
    else assert.equal(Object.hasOwn(requests[0], "device"), false, "task prose does not infer a requirement");
    assert.match(env.container.textContent ?? "", /synthetic create failure/);
  });
}

test("invalid task device roles and rig fail before submission", () => {
  assert.ok(parseTaskDevice({ ...EMPTY_TASK_DEVICE, transport: "hdc", roles: " " }).error);
  assert.ok(parseTaskDevice({ ...EMPTY_TASK_DEVICE, transport: "hdc", rigId: "invalid/rig" }).error);
  assert.deepEqual(parseTaskDevice({ ...EMPTY_TASK_DEVICE, roles: " " }), { device: undefined, error: null });
});
