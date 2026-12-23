import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import type { ProjectGoalAutopilotResponse } from "@deepsonar/shared-types";
import { ApiRequestError } from "../../login-error";
import { goalAutopilotApi } from "./goal-autopilot-api";
import { ProjectGoalBar } from "./ProjectGoalBar";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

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
    in_flight_decision_job_id: null,
    platform_blocker: { active: false, cause_code: null, cause_label: null, detail: null },
    waiting_human_tasks: [],
    latest_decision: null,
    decisions: [],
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
    max_dispatch_per_wake: 1,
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
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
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
  let nextTimer = 0;
  const timerMocks = [
    mock.method(globalThis, "setInterval", (cb: () => void, delay: number) => {
      const id = ++nextTimer;
      if (delay === 6000) polls.set(id, cb);
      return id;
    }),
    mock.method(globalThis, "clearInterval", (id: number) => { polls.delete(id); }),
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

  return { dom, container, root, polls, setInputValue, cleanup };
}

test("项目目标条：未设目标填目标默认开启、任务数量默认 1、修改不改数量不覆写、后台轮询不打断编辑", async () => {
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
        max_dispatch_per_wake: typeof body.max_dispatch_per_wake === "number"
          ? body.max_dispatch_per_wake
          : (currentData.current_round?.max_dispatch_per_wake ?? 1),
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
    const input = env.container.querySelector<HTMLInputElement>('input[aria-label="项目目标"]');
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

    // 3. 再次编辑并将任务数量 +1 -> 传 max_dispatch_per_wake: 2
    const editBtn2 = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("修改目标"));
    await act(async () => { editBtn2!.click(); });
    const incBtn = env.container.querySelector<HTMLButtonElement>('button[aria-label="增加任务数量"]');
    assert.ok(incBtn);
    await act(async () => { incBtn.click(); });
    const saveBtn2 = [...env.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.includes("保存并推进"));
    await act(async () => { saveBtn2!.click(); });

    assert.equal(savedPayloads.length, 3);
    assert.deepEqual(savedPayloads[2], {
      goal_text: "审计认证、支付与订单模块",
      max_dispatch_per_wake: 2,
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
    current_round: makeRound({ max_dispatch_per_wake: 2 }),
    waiting_human_tasks: [
      { canvas_id: "33333333-3333-4333-8333-333333333333", title: "支付回调验签", reason: "缺少沙箱测试凭据" },
    ],
    decisions: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        project_id: PROJECT_ID,
        goal_round_id: "22222222-2222-4222-8222-222222222222",
        goal_revision: 1,
        trigger_signal: "task_completed",
        trigger_canvas_id: null,
        decision_job_id: null,
        outcome: "dispatched",
        reason_code: "dispatched",
        reason_detail: "补位支付回调验签审计任务",
        dispatched_canvas_ids: ["33333333-3333-4333-8333-333333333333"],
        created_at: "2026-12-22T10:15:00.000Z",
      },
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
    assert.match(env.container.textContent ?? "", /近期调度记录.*补位支付回调验签审计任务/);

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

  const makeDispatched = (id: string, canvasId: string) => ({
    id,
    project_id: PROJECT_ID,
    goal_round_id: "22222222-2222-4222-8222-222222222222",
    goal_revision: 1,
    trigger_signal: "project_idle" as const,
    trigger_canvas_id: null,
    decision_job_id: null,
    outcome: "dispatched" as const,
    reason_code: "dispatched",
    reason_detail: "自动补位新任务",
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
      for (const cb of env.polls.values()) cb();
    });
    assert.equal(dispatchedCalls, 1, "首次自动派发必须触发 onTaskDispatched");

    // 2. 相同决策 ID 再次轮询 -> 不得重复触发
    await act(async () => {
      for (const cb of env.polls.values()) cb();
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
      for (const cb of env.polls.values()) cb();
    });
    assert.equal(dispatchedCalls, 2);
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
    await env.cleanup();
  }
});
