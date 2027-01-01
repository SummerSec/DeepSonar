import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import type {
  ProjectAutodispatchDecisionItem,
  ProjectGoalAutopilotResponse,
} from "@deepsonar/shared-types";
import { api } from "../../api";
import { ConfirmDialogProvider } from "../ConfirmDialog";
import { ApiRequestError } from "../../login-error";
import { goalAutopilotApi } from "./goal-autopilot-api";
import { ProjectGoalBar } from "./ProjectGoalBar";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

function makeDecision(overrides: Partial<ProjectAutodispatchDecisionItem> = {}): ProjectAutodispatchDecisionItem {
  const dispatchedCanvasIds = overrides.dispatched_canvas_ids ?? [];
  return {
    id: "44444444-4444-4444-8444-444444444444",
    project_id: PROJECT_ID,
    goal_round_id: "22222222-2222-4222-8222-222222222222",
    goal_revision: 1,
    trigger_signal: "task_completed",
    trigger_canvas_id: null,
    decision_job_id: null,
    decision_job_status: null,
    decision_job_started_at: null,
    decision_job_finished_at: null,
    decision_job_error: null,
    outcome: "dispatched",
    reason_code: "dispatched",
    reason_detail: "派发支付回调验签审计任务",
    dispatched_canvas_ids: dispatchedCanvasIds,
    dispatched_tasks: dispatchedCanvasIds.map((canvas_id) => ({ canvas_id, title: `任务 ${canvas_id.slice(0, 8)}` })),
    created_at: "2026-12-22T10:15:00.000Z",
    ...overrides,
  };
}

function makeResponse(overrides: Partial<ProjectGoalAutopilotResponse> = {}): ProjectGoalAutopilotResponse {
  return {
    project_id: PROJECT_ID,
    ui_mode: "unset",
    current_round: null,
    slots: {
      project_limit: 2,
      occupied_slots: 0,
      free_slots: 2,
      running_count: 0,
      waiting_human_count: 0,
      idle_count: 0,
      completed_count: 0,
      failed_count: 0,
      paused_count: 0,
      scheduled_count: 0,
    },
    in_flight_decision_job: null,
    latest_decision_job: null,
    platform_blocker: { active: false, cause_code: null, cause_label: null, detail: null },
    waiting_human_tasks: [],
    latest_decision: null,
    decisions: [],
    messages: [],
    past_rounds: [],
    ...overrides,
  };
}

function makeRound(overrides: Partial<NonNullable<ProjectGoalAutopilotResponse["current_round"]>> = {}) {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    project_id: PROJECT_ID,
    round_number: 1,
    revision: 1,
    goal_text: "完成认证与支付模块静态和动态安全审计",
    max_concurrent_tasks: 1,
    status: "active" as const,
    autopilot_enabled: true,
    sleep_reason_code: null,
    sleep_reason_detail: null,
    consecutive_no_progress: 0,
    created_by: "admin",
    updated_by: "admin",
    created_at: "2026-12-22T10:00:00.000Z",
    updated_at: "2026-12-22T10:00:00.000Z",
    ...overrides,
  };
}

async function setupDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: `http://127.0.0.1/projects/${PROJECT_ID}/tasks`,
    pretendToBeVisual: true,
  });
  if (typeof dom.window.matchMedia !== "function") {
    Object.defineProperty(dom.window, "matchMedia", {
      configurable: true,
      writable: true,
      value: () => ({
        matches: false,
        media: "",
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
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    matchMedia: dom.window.matchMedia.bind(dom.window),
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  const polls = new Map<number, () => void>();
  const pollDelays = new Map<number, number>();
  let nextTimer = 0;
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const timerMocks = [
    mock.method(globalThis, "setInterval", (cb: () => void, delay: number) => {
      const id = ++nextTimer;
      if (delay === 6000 || delay === 2500) {
        polls.set(id, cb);
        pollDelays.set(id, delay);
      }
      return id;
    }),
    mock.method(globalThis, "clearInterval", (id: number) => {
      polls.delete(id);
      pollDelays.delete(id);
    }),
    mock.method(globalThis, "setTimeout", (cb: () => void, delay?: number, ...args: unknown[]) => {
      if (delay === 6000 || delay === 2500) {
        const id = ++nextTimer;
        pollDelays.set(id, delay);
        polls.set(id, () => {
          polls.delete(id);
          pollDelays.delete(id);
          cb();
        });
        return id as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(cb, delay, ...args);
    }),
    mock.method(globalThis, "clearTimeout", (id: ReturnType<typeof setTimeout>) => {
      if (typeof id === "number" && polls.has(id)) {
        polls.delete(id);
        pollDelays.delete(id);
        return;
      }
      realClearTimeout(id);
    }),
  ];

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  const setInputValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = el instanceof dom.window.HTMLTextAreaElement
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  };

  const cleanup = async () => {
    await act(async () => root.unmount());
    for (const m of timerMocks.reverse()) m.mock.restore();
    dom.window.close();
    for (const k of Object.keys(globals)) {
      const desc = Reflect.get(previous, k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  };

  return { dom, container, root, polls, pollDelays, setInputValue, cleanup };
}

test("项目目标条：未设目标填目标默认开启、并发任务默认 1、修改不改数量不覆写、后台轮询不打断编辑", async () => {
  const env = await setupDom();
  const savedPayloads: Array<Record<string, unknown>> = [];
  let currentData = makeResponse({ ui_mode: "unset", current_round: null });

  const mocks = [
    mock.method(goalAutopilotApi, "get", async () => currentData),
    mock.method(goalAutopilotApi, "saveGoal", async (_projectId: string, body: Record<string, unknown>) => {
      savedPayloads.push(body);
      const nextRound = makeRound({
        revision: savedPayloads.length,
        goal_text: String(body.goal_text),
        max_concurrent_tasks: typeof body.max_concurrent_tasks === "number"
          ? body.max_concurrent_tasks
          : (currentData.current_round?.max_concurrent_tasks ?? 1),
      });
      currentData = makeResponse({ ui_mode: "active", current_round: nextRound });
      return currentData;
    }),
  ];

  try {
    await act(async () => {
      env.root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ProjectGoalBar, { projectId: PROJECT_ID, projectActive: true }),
        ),
      );
    });

    // 1. unset 状态：默认任务数量为 1
    const input = env.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="项目目标"]');
    assert.ok(input);
    const valNode = env.container.querySelector<HTMLElement>(".ds-goal-step-val");
    assert.equal(valNode?.textContent?.trim(), "1");

    await act(async () => {
      env.setInputValue(input, "审计认证与支付接口");
    });
    const submitBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("设定目标并开启"));
    assert.ok(submitBtn);
    await act(async () => { submitBtn.click(); });

    assert.equal(savedPayloads.length, 1);
    assert.deepEqual(savedPayloads[0], { goal_text: "审计认证与支付接口" });
    assert.match(env.container.textContent ?? "", /自动推进中.*第 1 轮 · v1/);

    // 2. 点击「修改目标」，后台轮询触发不得清空正在输入的草稿；不改任务数量直接保存推进
    const editBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("修改目标"));
    assert.ok(editBtn);
    await act(async () => { editBtn.click(); });

    const textarea = env.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑项目目标"]');
    assert.ok(textarea);
    await act(async () => {
      env.setInputValue(textarea, "审计认证、支付与订单模块");
    });

    // 触发后台 5s 轮询，验证草稿与编辑器保持不变
    await act(async () => {
      for (const cb of env.polls.values()) cb();
    });
    const textareaAfterPoll = env.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑项目目标"]');
    assert.equal(textareaAfterPoll?.value, "审计认证、支付与订单模块", "后台轮询不得清空编辑中的目标草稿");

    const saveBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("保存并推进"));
    assert.ok(saveBtn);
    await act(async () => { saveBtn.click(); });

    assert.equal(savedPayloads.length, 2);
    assert.deepEqual(savedPayloads[1], { goal_text: "审计认证、支付与订单模块" }, "未改任务数量时不传覆盖值");

    // 3. 再次编辑并将并发任务 +1 -> 传 max_concurrent_tasks: 2
    const editBtn2 = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("修改目标"));
    await act(async () => { editBtn2!.click(); });
    const incBtn = env.container.querySelector<HTMLButtonElement>('button[aria-label="增加并发任务"]');
    assert.ok(incBtn);
    await act(async () => { incBtn.click(); });
    const saveBtn2 = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("保存并推进"));
    await act(async () => { saveBtn2!.click(); });

    assert.equal(savedPayloads.length, 3);
    assert.deepEqual(savedPayloads[2], {
      goal_text: "审计认证、支付与订单模块",
      max_concurrent_tasks: 2,
    });
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
    await env.cleanup();
  }
});

test("项目目标条：暂停/恢复、已达成开启下一轮、等待人工直达链接、平台阻塞与 403 清空旧数据", async () => {
  const env = await setupDom();
  let currentData = makeResponse({
    ui_mode: "waiting_human",
    current_round: makeRound({ max_concurrent_tasks: 2 }),
    waiting_human_tasks: [
      { canvas_id: "33333333-3333-4333-8333-333333333333", title: "支付回调验签", reason: "缺少沙箱测试凭据" },
    ],
    decisions: [
      makeDecision({
        dispatched_canvas_ids: ["33333333-3333-4333-8333-333333333333"],
        dispatched_tasks: [{ canvas_id: "33333333-3333-4333-8333-333333333333", title: "支付回调验签" }],
      }),
    ],
  });
  let rejectNextGetWith403 = false;
  const actions: string[] = [];
  const startedRounds: Array<Record<string, unknown>> = [];

  const mocks = [
    mock.method(goalAutopilotApi, "get", async () => {
      if (rejectNextGetWith403) {
        throw new ApiRequestError({
          method: "GET",
          path: `/projects/${PROJECT_ID}/goal-autopilot`,
          status: 403,
          errorCode: "PROJECT_MISMATCH",
          serverMessage: "forbidden",
        });
      }
      return currentData;
    }),
    mock.method(goalAutopilotApi, "updateState", async (_pid: string, action: "pause" | "resume" | "recheck") => {
      actions.push(action);
      if (action === "pause") {
        currentData = makeResponse({
          ui_mode: "paused",
          current_round: makeRound({ status: "paused", autopilot_enabled: false }),
        });
      } else {
        currentData = makeResponse({
          ui_mode: "achieved",
          current_round: makeRound({
            status: "achieved",
            autopilot_enabled: false,
            sleep_reason_code: "goal_achieved",
            sleep_reason_detail: "第一轮目标已达成",
          }),
        });
      }
      return currentData;
    }),
    mock.method(goalAutopilotApi, "startRound", async (_pid: string, body: Record<string, unknown>) => {
      startedRounds.push(body);
      currentData = makeResponse({
        ui_mode: "platform_blocked",
        current_round: makeRound({ round_number: 2, goal_text: String(body.goal_text) }),
        platform_blocker: {
          active: true,
          cause_code: "platform_claims_paused",
          cause_label: "平台认领已暂停",
          detail: "维护窗口暂停认领",
        },
        past_rounds: [makeRound({ round_number: 1, status: "achieved", autopilot_enabled: false })],
      });
      return currentData;
    }),
  ];

  try {
    await act(async () => {
      env.root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ProjectGoalBar, { projectId: PROJECT_ID, projectActive: true }),
        ),
      );
    });

    // 1. waiting_human 展示人工任务直达链接，展开记录可查看调度历史
    assert.match(env.container.textContent ?? "", /等待人工处理.*支付回调验签：去处理/);
    const historyBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("记录"));
    await act(async () => { historyBtn!.click(); });
    assert.match(env.container.textContent ?? "", /近期调度记录.*派发支付回调验签审计任务/);

    // 2. 暂停 -> 恢复进入 achieved -> 开启下一轮目标
    const pauseBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.trim() === "暂停");
    await act(async () => { pauseBtn!.click(); });
    assert.deepEqual(actions, ["pause"]);
    assert.match(env.container.textContent ?? "", /已暂停.*恢复自动推进/);

    const resumeBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("恢复自动推进"));
    await act(async () => { resumeBtn!.click(); });
    assert.match(env.container.textContent ?? "", /本轮已达成.*开启下一轮目标/);

    const nextRoundBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("开启下一轮目标"));
    await act(async () => { nextRoundBtn!.click(); });
    const roundInput = env.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="新一轮项目目标"]');
    await act(async () => { env.setInputValue(roundInput!, "第二轮：审查导出权限边界"); });
    const confirmRoundBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("开启并推进"));
    await act(async () => { confirmRoundBtn!.click(); });
    assert.deepEqual(startedRounds, [{ goal_text: "第二轮：审查导出权限边界" }]);
    assert.match(env.container.textContent ?? "", /平台暂不可用.*平台认领已暂停/);

    // 3. 失去权限（403）：立即清空历史目标展示
    rejectNextGetWith403 = true;
    await act(async () => {
      for (const cb of env.polls.values()) cb();
    });
    assert.doesNotMatch(env.container.textContent ?? "", /第二轮：审查导出权限边界/);
    assert.match(env.container.textContent ?? "", /无权查看当前项目的目标推进状态/);
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
    await env.cleanup();
  }
});

test("项目目标条：展示目标评估实时阶段、运行成功结果、失败诊断、首派回调与运行详情抽屉", async () => {
  const moduleHooks = registerHooks({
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
  const env = await setupDom();
  const JOB_RUNNING_ID = "55555555-5555-4555-8555-555555555555";
  const JOB_FAILED_ID = "66666666-6666-4666-8666-666666666666";
  const TASK_CANVAS_ID = "77777777-7777-4777-8777-777777777777";
  const dispatchedNotices: number[] = [];
  const stateActions: string[] = [];
  const loadedJobIds: string[] = [];
  let summaryCalls = 0;

  let currentData = makeResponse({
    ui_mode: "active",
    current_round: makeRound({ revision: 2 }),
    in_flight_decision_job: {
      id: JOB_RUNNING_ID,
      status: "running",
      goal_round_id: "22222222-2222-4222-8222-222222222222",
      goal_revision: 2,
      trigger_signal: "goal_updated",
      agent_cli: "pi",
      model: "gpt-5.4",
      created_at: new Date(Date.now() - 18_000).toISOString(),
      claimed_at: new Date(Date.now() - 16_000).toISOString(),
      started_at: new Date(Date.now() - 15_000).toISOString(),
      heartbeat_at: new Date(Date.now() - 2_000).toISOString(),
      latest_event_type: "progress",
      latest_event_message: "正在比对未覆盖的支付回调与退款接口",
      latest_event_at: new Date(Date.now() - 3_000).toISOString(),
    },
  });

  const mocks = [
    mock.method(goalAutopilotApi, "get", async () => currentData),
    mock.method(goalAutopilotApi, "updateState", async (_pid: string, action: "pause" | "resume" | "recheck") => {
      stateActions.push(action);
      return currentData;
    }),
    mock.method(api, "credentials", async () => []),
    mock.method(api, "authMe", async () => ({ scopes: ["tasks:read"], role: "member", username: "tester" }) as never),
    mock.method(api, "canvasSummary", async () => { summaryCalls++; throw new Error("unexpected summary"); }),
    mock.method(api, "job", async (id: string) => {
      loadedJobIds.push(id);
      return {
        job: {
          id,
          project_id: PROJECT_ID,
          canvas_id: id === JOB_RUNNING_ID ? TASK_CANVAS_ID : null,
          target_node_id: id === JOB_RUNNING_ID ? "55555555-5555-4555-8555-555555555559" : null,
          type: id === JOB_RUNNING_ID ? "explore" : "goal_dispatcher",
          status: id === JOB_FAILED_ID ? "failed" : "running",
          error: id === JOB_FAILED_ID ? "FROZEN_FINDING_PROTOCOL_MISSING" : null,
          payload_json: {
            goal_round_number: 1,
            goal_revision: 2,
            goal_text: "完成认证与支付模块静态和动态安全审计",
            trigger_signal: "goal_updated",
            allowed_dispatch_count: 1,
          },
          agent_snapshot_json: { agent_cli: "pi", model: "gpt-5.4", name: "goal_dispatcher" },
          started_at: "2026-12-23T12:00:00.000Z",
          finished_at: id === JOB_FAILED_ID ? "2026-12-23T12:00:02.000Z" : null,
          created_at: "2026-12-23T11:59:58.000Z",
        },
        events: [],
        findings: [],
        effects: [],
        dispatched_prompt: null,
        context_diagnostics: null,
        human_request: null,
        device_binding: null,
        process_diagnostics: [],
        gateway_stream_diagnostic: null,
        missing_modules: [],
      } as never;
    }),
    mock.method(api, "jobEvidence", async () => ({ manifest: { synthetic: false, files: [] } }) as never),
    mock.method(api, "jobStreamPage", async () => ({ items: [], next_cursor: null, has_more: false }) as never),
    mock.method(api, "jobEventsPage", async () => ({ items: [], next_cursor: null, has_more: false }) as never),
    mock.method(api, "jobSession", async () => {
      throw new Error("404 not found");
    }),
  ];

  try {
    await act(async () => {
      env.root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(
            ConfirmDialogProvider,
            null,
            createElement(ProjectGoalBar, {
              projectId: PROJECT_ID,
              projectActive: true,
              onTaskDispatched: () => { dispatchedNotices.push(Date.now()); },
            }),
          ),
        ),
      );
    });

    // 1. 评估中：可见具体阶段、触发原因、最新动态与「查看实时过程」按钮，且只安装单个 2.5s 轮询
    assert.equal(env.polls.size, 1, "同一项目只应保留一个轮询定时器");
    assert.deepEqual([...env.pollDelays.values()], [2500]);
    assert.match(env.container.textContent ?? "", /目标评估中/);
    assert.match(env.container.textContent ?? "", /目标评估 · 正在评估并规划任务/);
    assert.match(env.container.textContent ?? "", /触发：目标更新/);
    assert.match(env.container.textContent ?? "", /最新动态：正在比对未覆盖的支付回调与退款接口/);

    const inspectLiveBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("查看实时过程"));
    assert.ok(inspectLiveBtn, "评估中必须提供查看实时过程入口");
    await act(async () => {
      inspectLiveBtn.click();
      await Promise.resolve();
    });
    // Wait for lazy JobDetailPanel chunk resolution + data fetch
    for (let i = 0; i < 6 && loadedJobIds.length === 0; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    assert.deepEqual(loadedJobIds, [JOB_RUNNING_ID]);
    assert.equal("canvas" in api, false);
    assert.equal(summaryCalls, 0);
    assert.ok(env.dom.window.document.querySelector('[aria-label="向当前运行发送消息"] textarea'));
    assert.match(env.dom.window.document.body.textContent ?? "", /运行详情/);

    const closeDrawerBtn = env.dom.window.document.querySelector<HTMLButtonElement>('button[aria-label="关闭运行详情"]');
    assert.ok(closeDrawerBtn);
    await act(async () => { closeDrawerBtn.click(); });

    // 2. 首次评估成功并派发任务：默认视图直接展示成功结果、真实任务名、耗时、详情入口，并触发首次 onTaskDispatched
    const dispatchedDecision = makeDecision({
      id: "88888888-8888-4888-8888-888888888888",
      goal_revision: 2,
      trigger_signal: "goal_updated",
      decision_job_id: JOB_RUNNING_ID,
      decision_job_status: "succeeded",
      decision_job_started_at: "2026-12-23T12:00:00.000Z",
      decision_job_finished_at: "2026-12-23T12:00:18.000Z",
      outcome: "dispatched",
      reason_detail: "优先补齐支付回调验签与重放保护动态审计",
      dispatched_canvas_ids: [TASK_CANVAS_ID],
      dispatched_tasks: [{ canvas_id: TASK_CANVAS_ID, title: "审计支付回调签名校验" }],
    });
    currentData = makeResponse({
      ui_mode: "active",
      current_round: makeRound({ revision: 2 }),
      in_flight_decision_job: null,
      latest_decision: dispatchedDecision,
      decisions: [dispatchedDecision],
    });
    await act(async () => {
      for (const cb of [...env.polls.values()]) cb();
    });

    assert.equal(dispatchedNotices.length, 1, "首次派发成功必须触发 onTaskDispatched 刷新任务列表");
    assert.deepEqual([...env.pollDelays.values()], [6000], "退出评估态后应切回 6 秒常规轮询");
    assert.match(env.container.textContent ?? "", /最近评估 · 运行成功 · 已派发 1 项任务/);
    assert.match(env.container.textContent ?? "", /用时 18 秒/);
    assert.match(env.container.textContent ?? "", /优先补齐支付回调验签与重放保护动态审计/);
    assert.match(env.container.textContent ?? "", /审计支付回调签名校验/);
    const inspectDoneBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("查看执行详情"));
    assert.ok(inspectDoneBtn, "已完成评估必须提供查看执行详情入口");

    // 3. 未落决策表的终态失败 Job（防御性兜底）：默认视图必须显式报红并支持查看失败日志与立即重评
    currentData = makeResponse({
      ui_mode: "active",
      current_round: makeRound({ revision: 2 }),
      in_flight_decision_job: null,
      latest_decision: null,
      decisions: [],
      latest_decision_job: {
        id: JOB_FAILED_ID,
        status: "failed",
        goal_round_id: "22222222-2222-4222-8222-222222222222",
        goal_revision: 2,
        trigger_signal: "project_idle",
        error: "FROZEN_FINDING_PROTOCOL_MISSING",
        created_at: "2026-12-23T12:05:00.000Z",
        started_at: "2026-12-23T12:05:01.000Z",
        finished_at: "2026-12-23T12:05:02.000Z",
      },
    });
    await act(async () => {
      for (const cb of [...env.polls.values()]) cb();
    });
    assert.match(env.container.textContent ?? "", /最近评估运行失败/);
    assert.match(env.container.textContent ?? "", /FROZEN_FINDING_PROTOCOL_MISSING/);
    const recheckBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("立即重评"));
    assert.ok(recheckBtn, "失败后在存在空闲槽位时应提供立即重评按钮");
    await act(async () => { recheckBtn.click(); });
    assert.deepEqual(stateActions, ["recheck"]);
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
    await env.cleanup();
    moduleHooks.deregister();
  }
});

test("项目目标条：首次从空调度记录收到 dispatched 决策时触发任务列表刷新，重复轮询不重触，后续新派发再触发", async () => {
  const env = await setupDom();
  let currentData = makeResponse({
    ui_mode: "active",
    current_round: makeRound(),
    decisions: [],
  });
  let dispatchedCalls = 0;

  const mocks = [
    mock.method(goalAutopilotApi, "get", async () => currentData),
  ];

  const makeDispatched = (id: string, canvasId: string) => makeDecision({
    id,
    trigger_signal: "project_idle",
    reason_detail: "目标驱动派发新任务",
    dispatched_canvas_ids: [canvasId],
    created_at: "2026-12-23T12:00:00.000Z",
  });

  try {
    await act(async () => {
      env.root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ProjectGoalBar, {
            projectId: PROJECT_ID,
            projectActive: true,
            onTaskDispatched: () => { dispatchedCalls += 1; },
          }),
        ),
      );
    });
    assert.equal(dispatchedCalls, 0, "首屏加载不得误触发刷新");

    // 1. 首次从空列表变为第 1 条 dispatched -> 必须触发一次刷新
    currentData = makeResponse({
      ui_mode: "active",
      current_round: makeRound(),
      decisions: [makeDispatched("55555555-5555-4555-8555-555555555551", "66666666-6666-4666-8666-666666666661")],
    });
    await act(async () => {
      for (const cb of [...env.polls.values()]) cb();
    });
    assert.equal(dispatchedCalls, 1, "首次自动派发必须触发 onTaskDispatched");

    // 2. 相同决策 ID 再次轮询 -> 不得重复触发
    await act(async () => {
      for (const cb of [...env.polls.values()]) cb();
    });
    assert.equal(dispatchedCalls, 1);

    // 3. 出现第 2 条新 dispatched -> 再次触发
    currentData = makeResponse({
      ui_mode: "active",
      current_round: makeRound(),
      decisions: [
        makeDispatched("55555555-5555-4555-8555-555555555552", "66666666-6666-4666-8666-666666666662"),
        makeDispatched("55555555-5555-4555-8555-555555555551", "66666666-6666-4666-8666-666666666661"),
      ],
    });
    await act(async () => {
      for (const cb of [...env.polls.values()]) cb();
    });
    assert.equal(dispatchedCalls, 2);
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
    await env.cleanup();
  }
});

test("项目目标条：单轮询串行调度使慢响应（>2.5s）不被自取消，返回已派发结果退出评估态且只刷新列表一次；切换项目仍取消旧请求", async () => {
  const env = await setupDom();
  const PROJECT_B_ID = "99999999-9999-4999-8999-999999999999";
  const JOB_RUNNING_ID = "55555555-5555-4555-8555-555555555555";
  const TASK_CANVAS_ID = "77777777-7777-4777-8777-777777777777";
  let dispatchedCalls = 0;

  const evaluatingResp = makeResponse({
    ui_mode: "active",
    current_round: makeRound({ revision: 2 }),
    in_flight_decision_job: {
      id: JOB_RUNNING_ID,
      status: "running",
      goal_round_id: "22222222-2222-4222-8222-222222222222",
      goal_revision: 2,
      trigger_signal: "goal_updated",
      agent_cli: "pi",
      model: "gpt-5.4",
      created_at: "2026-12-23T12:00:00.000Z",
      claimed_at: "2026-12-23T12:00:01.000Z",
      started_at: "2026-12-23T12:00:02.000Z",
      heartbeat_at: "2026-12-23T12:00:05.000Z",
      latest_event_type: "progress",
      latest_event_message: "正在评估接口覆盖率",
      latest_event_at: "2026-12-23T12:00:04.000Z",
    },
  });
  const dispatchedDecision = makeDecision({
    id: "88888888-8888-4888-8888-888888888889",
    goal_revision: 2,
    decision_job_id: JOB_RUNNING_ID,
    decision_job_status: "succeeded",
    decision_job_started_at: "2026-12-23T12:00:02.000Z",
    decision_job_finished_at: "2026-12-23T12:00:15.000Z",
    outcome: "dispatched",
    reason_detail: "派发高危认证接口审计",
    dispatched_canvas_ids: [TASK_CANVAS_ID],
    dispatched_tasks: [{ canvas_id: TASK_CANVAS_ID, title: "审计认证令牌刷新接口" }],
  });
  const dispatchedResp = makeResponse({
    ui_mode: "active",
    current_round: makeRound({ revision: 2 }),
    in_flight_decision_job: null,
    latest_decision: dispatchedDecision,
    decisions: [dispatchedDecision],
  });

  type PendingCall = {
    projectId: string;
    signal?: AbortSignal;
    resolve: (v: ProjectGoalAutopilotResponse) => void;
  };
  const pendingCalls: PendingCall[] = [];
  let callIndex = 0;

  const mocks = [
    mock.method(goalAutopilotApi, "get", (pid: string, signal?: AbortSignal) => {
      callIndex += 1;
      if (callIndex === 1) return Promise.resolve(evaluatingResp);
      return new Promise<ProjectGoalAutopilotResponse>((resolve) => {
        pendingCalls.push({ projectId: pid, signal, resolve });
      });
    }),
  ];

  try {
    await act(async () => {
      env.root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ProjectGoalBar, {
            projectId: PROJECT_ID,
            projectActive: true,
            onTaskDispatched: () => { dispatchedCalls += 1; },
          }),
        ),
      );
    });
    assert.match(env.container.textContent ?? "", /目标评估中/);
    assert.equal(env.polls.size, 1, "评估态只应挂接单一轮询定时器");
    assert.deepEqual([...env.pollDelays.values()], [2500]);

    // 触发下一次评估轮询：模拟接口耗时 3 秒才返回（在途期间不得再挂接任何新定时器或取消当前请求）
    await act(async () => {
      for (const cb of [...env.polls.values()]) cb();
    });
    assert.equal(pendingCalls.length, 1);
    const slowPoll = pendingCalls[0]!;
    assert.equal(slowPoll.signal?.aborted, false, "慢响应在途期间不得被前序或并发轮询取消");
    assert.equal(env.polls.size, 0, "请求在途期间不得提前安排下一次轮询，避免 3s 响应被 2.5s 轮询打断");

    // 慢响应（3s）最终返回已派发结果：应顺利退出评估态、展示结果、且仅触发一次列表刷新
    await act(async () => {
      slowPoll.resolve(dispatchedResp);
    });
    assert.equal(dispatchedCalls, 1, "慢响应返回已派发结果后必须精确刷新任务列表一次");
    assert.doesNotMatch(env.container.textContent ?? "", /目标评估中/);
    assert.match(env.container.textContent ?? "", /最近评估 · 运行成功 · 已派发 1 项任务/);
    assert.equal(env.polls.size, 1);
    assert.deepEqual([...env.pollDelays.values()], [6000], "退出评估态后应恢复 6 秒单轮询");

    // 再次发起一次在途慢请求后立即切换项目：旧项目请求必须被取消，且其延迟返回不得覆盖新项目状态
    await act(async () => {
      for (const cb of [...env.polls.values()]) cb();
    });
    assert.equal(pendingCalls.length, 2);
    const staleProjectACall = pendingCalls[1]!;
    assert.equal(staleProjectACall.signal?.aborted, false);

    await act(async () => {
      env.root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(ProjectGoalBar, {
            projectId: PROJECT_B_ID,
            projectActive: true,
            onTaskDispatched: () => { dispatchedCalls += 1; },
          }),
        ),
      );
    });
    assert.equal(staleProjectACall.signal?.aborted, true, "切换项目必须立即中止旧项目在途请求");
    assert.equal(pendingCalls.length, 3);
    assert.equal(pendingCalls[2]!.projectId, PROJECT_B_ID);

    await act(async () => {
      pendingCalls[2]!.resolve(makeResponse({ project_id: PROJECT_B_ID, ui_mode: "unset", current_round: null }));
    });
    assert.match(env.container.textContent ?? "", /设定目标并开启/);
    assert.equal(dispatchedCalls, 1);
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
    await env.cleanup();
  }
});

test("goal_dispatcher 请求人工输入时可在项目目标条直接回复、重评并保留失败草稿与幂等重提，且 JobDetailPanel 展示目标回复框", async () => {
  const env = await setupDom();
  const ROUND_ID = "22222222-2222-4222-8222-222222222222";
  const JOB_SLEPT_ID = "77777777-7777-4777-8777-777777777709";
  const sleptDecision = makeDecision({
    id: "88888888-8888-4888-8888-888888888809",
    outcome: "slept",
    reason_code: "insufficient_inputs",
    reason_detail: "缺少测试账号凭据引用，请补充后再继续。",
    decision_job_id: JOB_SLEPT_ID,
    decision_job_status: "succeeded",
  });
  let currentData = makeResponse({
    ui_mode: "waiting_human",
    current_round: makeRound({
      id: ROUND_ID,
      sleep_reason_code: "insufficient_inputs",
      sleep_reason_detail: "缺少测试账号凭据引用，请补充后再继续。",
    }),
    waiting_human_tasks: [],
    latest_decision: sleptDecision,
    decisions: [sleptDecision],
    messages: [],
  });

  const sentPayloads: Array<{ projectId: string; body: Record<string, unknown> }> = [];
  const stateActions: string[] = [];
  let failNextSend = true;

  const mocks = [
    mock.method(goalAutopilotApi, "get", async () => currentData),
    mock.method(goalAutopilotApi, "updateState", async (_pid: string, action: "pause" | "resume" | "recheck") => {
      stateActions.push(action);
      return currentData;
    }),
    mock.method(goalAutopilotApi, "sendMessage", async (pid: string, body: Record<string, unknown>) => {
      sentPayloads.push({ projectId: pid, body });
      if (failNextSend) {
        failNextSend = false;
        throw new Error("网络暂时不可用");
      }
      const nextMsg = {
        id: String(body.message_id ?? "99999999-9999-4999-8999-999999999999"),
        project_id: pid,
        goal_round_id: ROUND_ID,
        goal_revision: 1,
        body: String(body.body ?? ""),
        sent_by: "tester",
        created_at: "2026-12-25T12:00:00.000Z",
      };
      currentData = makeResponse({
        ui_mode: "active",
        current_round: makeRound({ id: ROUND_ID, sleep_reason_code: null, sleep_reason_detail: null }),
        waiting_human_tasks: [],
        latest_decision: sleptDecision,
        decisions: [sleptDecision],
        messages: [nextMsg, ...currentData.messages],
      });
      return currentData;
    }),
    mock.method(api, "credentials", async () => []),
    mock.method(api, "authMe", async () => ({ scopes: ["tasks:read", "tasks:write"], role: "member", username: "tester" }) as never),
    mock.method(api, "job", async (id: string) => ({
      job: {
        id,
        project_id: PROJECT_ID,
        canvas_id: null,
        type: "goal_dispatcher",
        status: "succeeded",
        error: null,
        payload_json: {
          goal_round_id: ROUND_ID,
          goal_round_number: 1,
          goal_revision: 1,
          goal_text: "完成认证与支付模块静态和动态安全审计",
          trigger_signal: "project_idle",
          allowed_dispatch_count: 1,
        },
        agent_snapshot_json: { agent_cli: "pi", model: "gpt-5.4", name: "goal_dispatcher" },
        started_at: "2026-12-25T11:59:00.000Z",
        finished_at: "2026-12-25T11:59:20.000Z",
        created_at: "2026-12-25T11:58:58.000Z",
      },
      events: [],
      findings: [],
      attempts: [],
      effects: [],
      broadcasts: [],
      usage: [],
      dispatched_prompt: null,
      context_diagnostics: null,
      human_request: null,
      human_continuation: null,
      device_binding: null,
      process_diagnostics: [],
      gateway_stream_diagnostic: null,
      missing_modules: [],
    }) as never),
    mock.method(api, "jobEvidence", async () => ({ manifest: { synthetic: false, files: [] } }) as never),
    mock.method(api, "jobStreamPage", async () => ({ items: [], next_cursor: null, has_more: false }) as never),
    mock.method(api, "jobEventsPage", async () => ({ items: [], next_cursor: null, has_more: false }) as never),
    mock.method(api, "jobSession", async () => { throw new Error("404 not found"); }),
  ];

  try {
    await act(async () => {
      env.root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(
            ConfirmDialogProvider,
            null,
            createElement(ProjectGoalBar, { projectId: PROJECT_ID, projectActive: true }),
          ),
        ),
      );
    });

    // 1. waiting_human 且 0 个待人工画布时：首屏直接展示补充回复框与「立即重评」按钮
    const recheckBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("立即重评"));
    assert.ok(recheckBtn, "waiting_human 态必须提供立即重评按钮");
    await act(async () => { recheckBtn.click(); });
    assert.deepEqual(stateActions, ["recheck"]);

    const replyTextarea = env.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="向目标调度器发送补充回复"]');
    assert.ok(replyTextarea, "waiting_human 无任务阻塞时应直接展示内联回复框");
    await act(async () => {
      env.setInputValue(replyTextarea, "已配置测试凭据 ref-staging-01，请继续。");
    });

    // 后台轮询刷新不得清空正在输入的回复草稿
    await act(async () => {
      for (const cb of [...env.polls.values()]) cb();
    });
    assert.equal(replyTextarea.value, "已配置测试凭据 ref-staging-01，请继续。");

    // 2. 首次发送失败保留草稿并展示错误；立即重试复用相同 message_id 保证幂等
    const submitBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button[type='submit']")]
      .find((b) => b.textContent?.includes("发送并重评"));
    assert.ok(submitBtn);
    await act(async () => { submitBtn.click(); });
    assert.match(env.container.textContent ?? "", /网络暂时不可用/);
    assert.equal(replyTextarea.value, "已配置测试凭据 ref-staging-01，请继续。", "发送失败必须保留用户输入");

    await act(async () => { submitBtn.click(); });
    assert.equal(sentPayloads.length, 2);
    assert.equal(
      sentPayloads[0]!.body.message_id,
      sentPayloads[1]!.body.message_id,
      "失败后重试相同正文必须复用同一 message_id",
    );
    assert.equal(sentPayloads[1]!.body.goal_round_id, ROUND_ID);
    assert.match(env.container.textContent ?? "", /已发送补充回复，已触发新一轮评估/);

    // 3. 展开记录抽屉可见「本轮补充回复」历史，且在 active 态点击「发消息」可随时打开回复框
    const historyBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("记录"));
    assert.ok(historyBtn);
    await act(async () => { historyBtn.click(); });
    assert.match(env.container.textContent ?? "", /本轮补充回复/);
    assert.match(env.container.textContent ?? "", /ref-staging-01/);

    const openMsgBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("发消息"));
    assert.ok(openMsgBtn, "active 态应提供发消息入口");
    await act(async () => { openMsgBtn.click(); });
    assert.ok(env.container.querySelector('textarea[aria-label="向目标调度器发送补充回复"]'));

    // 4. 打开无画布 goal_dispatcher 的运行详情抽屉：结果页内同样展示目标调度器回复框并提交
    const inspectBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("查看执行详情"));
    assert.ok(inspectBtn);
    await act(async () => { inspectBtn.click(); await Promise.resolve(); });
    for (let i = 0; i < 8; i += 1) {
      if (env.dom.window.document.querySelector('textarea[aria-label="发消息给 goal_dispatcher"]')) break;
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
    }
    const detailComposer = env.dom.window.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="发消息给 goal_dispatcher"]');
    assert.ok(detailComposer, "无画布 goal_dispatcher 运行详情必须展示目标补充回复框");
    await act(async () => { env.setInputValue(detailComposer, "优先审计支付回调接口。"); });
    const detailSendBtn = [...env.dom.window.document.querySelectorAll<HTMLButtonElement>('[aria-label="向项目目标调度器发送补充回复"] button')]
      .find((b) => b.textContent?.includes("发送"));
    assert.ok(detailSendBtn);
    await act(async () => { detailSendBtn.click(); });
    assert.equal(sentPayloads.length, 3);
    assert.equal(sentPayloads[2]!.body.body, "优先审计支付回调接口。");
    assert.equal(sentPayloads[2]!.body.goal_round_id, ROUND_ID);
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
    await env.cleanup();
  }
});

test("项目目标条：写操作返回 403 时立即清空所有旧状态与草稿并停止轮询", async () => {
  const ROUND_ID = "22222222-2222-4222-8222-222222222222";
  const env = await setupDom();
  const mocks: Array<{ mock: { restore: () => void } }> = [];
  try {
    mocks.push(mock.method(goalAutopilotApi, "get", async () => makeResponse({
      ui_mode: "active",
      current_round: makeRound({ id: ROUND_ID }),
      messages: [{
        id: "77777777-7777-4777-8777-777777777777",
        project_id: PROJECT_ID,
        goal_round_id: ROUND_ID,
        goal_revision: 1,
        body: "机密补充消息内容",
        sent_by: "operator",
        created_at: "2026-12-22T10:20:00.000Z",
      }],
    })));
    mocks.push(mock.method(goalAutopilotApi, "sendMessage", async () => {
      throw new ApiRequestError({
        method: "POST",
        path: `/projects/${PROJECT_ID}/goal-autopilot/messages`,
        status: 403,
        errorCode: "FORBIDDEN",
        serverMessage: "forbidden",
      });
    }));

    await act(async () => {
      env.root.render(
        createElement(MemoryRouter, null, createElement(ProjectGoalBar, { projectId: PROJECT_ID, projectActive: true })),
      );
    });
    const historyBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("记录"));
    assert.ok(historyBtn);
    await act(async () => { historyBtn.click(); });
    assert.match(env.container.textContent ?? "", /机密补充消息内容/);

    const openMsgBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("发消息"));
    assert.ok(openMsgBtn);
    await act(async () => { openMsgBtn.click(); });
    const textarea = env.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="向目标调度器发送补充回复"]');
    assert.ok(textarea);
    await act(async () => { env.setInputValue(textarea, "撤权前未发草稿"); });

    const submitBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button[type='submit']")]
      .find((b) => b.textContent?.includes("发送"));
    assert.ok(submitBtn);
    await act(async () => { submitBtn.click(); });

    assert.match(env.container.textContent ?? "", /无权向当前项目目标发送回复，已停止展示历史数据/);
    assert.equal(env.container.textContent?.includes("机密补充消息内容"), false, "403 必须清空已展开历史消息");
    assert.equal(env.container.querySelector('textarea[aria-label="向目标调度器发送补充回复"]'), null, "403 必须收起回复框并清空草稿");
    assert.equal(env.polls.size, 0, "403 必须停止后续轮询");
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
    await env.cleanup();
  }
});

test("项目目标条：写操作返回 write-only 最小回执时立即清屏并停止轮询", async () => {
  const ROUND_ID = "22222222-2222-4222-8222-222222222222";
  const env = await setupDom();
  const mocks: Array<{ mock: { restore: () => void } }> = [];
  try {
    mocks.push(mock.method(goalAutopilotApi, "get", async () => makeResponse({
      ui_mode: "active",
      current_round: makeRound({ id: ROUND_ID }),
    })));
    mocks.push(mock.method(goalAutopilotApi, "saveGoal", async () => ({
      view_omitted: true as const,
      project_id: PROJECT_ID,
      goal_round_id: ROUND_ID,
      round_number: 1,
      revision: 2,
      status: "active" as const,
      autopilot_enabled: true,
    })));

    await act(async () => {
      env.root.render(
        createElement(MemoryRouter, null, createElement(ProjectGoalBar, { projectId: PROJECT_ID, projectActive: true })),
      );
    });
    const editBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("修改目标"));
    assert.ok(editBtn);
    await act(async () => { editBtn.click(); });
    const editor = env.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑项目目标"]');
    assert.ok(editor);
    await act(async () => { env.setInputValue(editor, "新目标正文"); });
    const saveBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button[type='submit']")]
      .find((b) => b.textContent?.includes("保存并推进"));
    assert.ok(saveBtn);
    await act(async () => { saveBtn.click(); });
    assert.match(env.container.textContent ?? "", /操作已保存，但当前账号无权查看项目目标推进状态/);
    assert.equal(env.container.textContent?.includes("完成认证与支付模块"), false, "write-only 回执不得残留旧目标正文");
    assert.equal(env.polls.size, 0, "write-only 回执必须停止轮询");
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
    await env.cleanup();
  }
});

test("项目目标条：超长目标支持展开/收起，最近评估渲染 OpenUI 卡片并支持点击 Finding 跳转", async () => {
  const env = await setupDom();
  const FINDING_ID = "99999999-9999-4999-8999-999999999999";
  const longGoal = `## 目标\n${"验证认证与支付链路越权风险，保留完整证据与复现链。".repeat(8)}`;
  const decision = makeDecision({
    id: "dec-openui-1",
    outcome: "slept",
    reason_code: "goal_achieved",
    reason_detail: "已确认高危发现满足本轮目标阈值。",
  });
  const mocks = [
    mock.method(goalAutopilotApi, "get", async () =>
      makeResponse({
        ui_mode: "achieved",
        current_round: makeRound({ status: "achieved", goal_text: longGoal }),
        findings_summary: {
          confirmed_distinct_clusters: 3,
          confirmed_raw_count: 5,
          active_confirmed_distinct_clusters: 2,
          archived_confirmed_distinct_clusters: 1,
          active_confirmed_by_severity: {
            critical: 0,
            high: 2,
            medium: 0,
            low: 0,
            unset: 0,
          },
          current_round: {
            round_id: "round-1",
            round_number: 1,
            round_started_at: "2026-12-28T09:00:00.000Z",
            dispatched_canvas_count: 1,
            completed_canvas_count: 1,
            active_confirmed_distinct_clusters: 1,
            active_confirmed_by_severity: {
              critical: 0,
              high: 1,
              medium: 0,
              low: 0,
              unset: 0,
            },
          },
          pending_or_verifying_count: 2,
          needs_human_count: 0,
          refuted_or_false_positive_count: 1,
          inconclusive_count: 0,
          truncated: false,
        },
        recent_confirmed_findings: [
          {
            id: FINDING_ID,
            title: "支付回调验签绕过",
            severity: "high",
            verify_status: "confirmed",
            disposition: "open",
            in_current_round: true,
            canvas_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            dedupe_cluster_id: null,
            cluster_confirmed_count: 1,
          },
        ],
        latest_decision: decision,
        decisions: [decision],
      }),
    ),
  ];

  const { Route, Routes } = await import("react-router-dom");
  try {
    await act(async () => {
      env.root.render(
        createElement(
          MemoryRouter,
          { initialEntries: [`/projects/${PROJECT_ID}/tasks`] },
          createElement(
            Routes,
            null,
            createElement(Route, {
              path: `/projects/${PROJECT_ID}/tasks`,
              element: createElement(ProjectGoalBar, { projectId: PROJECT_ID, projectActive: true }),
            }),
            createElement(Route, {
              path: `/projects/${PROJECT_ID}/findings/:findingId`,
              element: createElement("div", { "data-testid": "finding-target" }, `finding:${FINDING_ID}`),
            }),
          ),
        ),
      );
    });

    const expandBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("展开完整目标"));
    assert.ok(expandBtn, "超长目标默认应显示展开完整目标按钮");
    await act(async () => { expandBtn.click(); });
    assert.ok(
      [...env.container.querySelectorAll<HTMLButtonElement>("button")].some((b) => b.textContent?.includes("收起目标")),
      "点击后应切换为收起目标",
    );

    assert.match(env.container.textContent ?? "", /有效高危\/严重/);
    assert.match(env.container.textContent ?? "", /有效已确认簇/);
    assert.match(env.container.textContent ?? "", /本轮新增有效簇/);

    const findingSectionToggle = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("近期已确认发现"));
    if (findingSectionToggle && findingSectionToggle.getAttribute("aria-expanded") === "false") {
      await act(async () => { findingSectionToggle.click(); });
    }
    assert.match(env.container.textContent ?? "", /支付回调验签绕过/);
    const findingRow = [...env.container.querySelectorAll<HTMLTableRowElement>("tr")]
      .find((row) => row.textContent?.includes("支付回调验签绕过"));
    const findingLink = [...(findingRow?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
      .find((el) => el.textContent?.includes("查看详情"));
    assert.ok(findingLink, "OpenUI FindingTable 应渲染可点击的「查看详情」按钮");
    await act(async () => { findingLink.click(); });
    assert.equal(
      env.container.querySelector('[data-testid="finding-target"]')?.textContent,
      `finding:${FINDING_ID}`,
    );
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
    await env.cleanup();
  }
});

test("#2002 项目目标条：普通评估默认收起可展开且无重复条头，运行中条隐藏内部引擎与 role=", async () => {
  const env = await setupDom();
  const decision = makeDecision({
    id: "dec-collapse-1",
    outcome: "skipped_no_change",
    reason_code: "no_new_surface",
    reason_detail: "当前暂无新增高价值攻击面。",
  });
  // 两种详情生成器均读取 findings_summary，折叠时连输入也不应读取。
  let reads = 0;
  let loads = 0;
  const mocks = [
    mock.method(goalAutopilotApi, "get", async () => {
      loads++;
      const response = makeResponse({
        ui_mode: "active",
        current_round: makeRound({ status: "active" }),
        in_flight_decision_job: {
          id: "job-eval-2002",
          status: "running",
          goal_round_id: "22222222-2222-4222-8222-222222222222",
          goal_revision: 1,
          trigger_signal: "task_completed",
          agent_cli: "pi",
          model: "gpt-5.4",
          created_at: new Date(Date.now() - 26_000).toISOString(),
          claimed_at: new Date(Date.now() - 25_000).toISOString(),
          started_at: new Date(Date.now() - 25_000).toISOString(),
          heartbeat_at: new Date(Date.now() - 2_000).toISOString(),
          latest_event_type: "progress",
          latest_event_message: "正在对比支付回调接口（role=goal_dispatcher）",
          latest_event_at: new Date(Date.now() - 2_000).toISOString(),
        },
        latest_decision: decision,
        decisions: [decision],
      });
      return Object.defineProperty(response, "findings_summary", {
        get() { reads++; return undefined; },
      });
    }),
  ];

  try {
    const refresh = (refreshKey: number) => act(async () => {
      env.root.render(
        createElement(
          MemoryRouter,
          { initialEntries: [`/projects/${PROJECT_ID}/tasks`] },
          createElement(ProjectGoalBar, { projectId: PROJECT_ID, projectActive: true, refreshKey }),
        ),
      );
    });

    await refresh(0);
    await refresh(1);
    assert.ok(loads >= 2);
    assert.equal(reads, 0);
    const runningStrip = env.container.querySelector(".ds-goal-strip.is-running");
    assert.ok(runningStrip, "应渲染运行中条");
    assert.doesNotMatch(runningStrip.textContent ?? "", /pi \/ gpt-5\.4/);
    assert.doesNotMatch(runningStrip.textContent ?? "", /role=/);
    assert.match(runningStrip.querySelector(".ds-goal-strip-head")?.getAttribute("title") ?? "", /pi \/ gpt-5\.4/);

    assert.equal(env.container.querySelector(".ds-goal-openui-surface"), null, "普通状态默认不得挂载 OpenUI");
    const expandBtn = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("展开评估详情"));
    assert.ok(expandBtn, "应提供展开评估详情按钮");
    assert.equal(expandBtn.getAttribute("aria-expanded"), "false");

    await act(async () => { expandBtn.click(); });
    assert.ok(env.container.querySelector(".ds-goal-openui-surface"), "点击后应挂载 OpenUI");
    assert.equal(expandBtn.getAttribute("aria-expanded"), "true");
    assert.match(expandBtn.textContent ?? "", /收起评估详情/);
    assert.ok(reads > 0);

    const evalHead = env.container.querySelector(".ds-goal-strip:not(.is-running) .ds-goal-strip-head");
    assert.doesNotMatch(evalHead?.textContent ?? "", /触发：/);

    await act(async () => { expandBtn.click(); });
    assert.equal(env.container.querySelector(".ds-goal-openui-surface"), null, "再次点击后应收起 OpenUI");
    const before = loads;
    reads = 0;
    await refresh(2);
    assert.ok(loads > before);
    assert.equal(reads, 0);
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
    await env.cleanup();
  }
});
