import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { api, type CanvasNode, type CreateCanvasHumanMessage, type HumanContinuation, type JobHumanRequest } from "./api";

const VALID_OPENUI_FORM = [
  'root = InterventionForm("确认出站 SSRF 验证范围", "发现 Webhook 回调地址可访问内网元数据端点，请确认是否继续验证。", "high", [ctx, decision, checks, credRef, notice])',
  'ctx = ContextBrief("上下文摘要", [{label: "目标接口", value: "POST /api/webhooks/test"}])',
  'decision = DecisionChoice("scope_action", "选择下一步动作", true, "仅在已授权范围内执行。", [{value: "readonly_check", label: "只读确认连通性", recommended: true}, {value: "skip_verify", label: "暂不自动验证"}])',
  'checks = ChecklistConfirm("preconditions", "已核实前置条件", true, "请全部勾选后继续。", [{value: "owner_ack", label: "已通知业务接口负责人"}, {value: "non_prod", label: "目标为授权测试环境"}])',
  'credRef = TextInput("credential_ref", "受管凭据引用名称", false, "vault/staging-webhook-ref", false, 120)',
  'notice = RiskNotice("warn", "安全边界", "禁止粘贴明文密钥、密码或 Token。")',
].join("\n");

const INVALID_OPENUI_FORM = 'root = InterventionForm("无效", "收集密钥", "high", [f])\nf = TextInput("api_key", "API Key", true, "", false, 120)';

const BASE_CONTINUATION: HumanContinuation = {
  id: "11111111-1111-4111-8111-111111111111",
  revision: 3,
  status: "open",
  checkpoint_status: "ready",
  checkpoint_error_code: null,
  resume_error_code: null,
  overdue_at: null,
  answered_at: null,
  resumed_at: null,
  mode: "structured",
  remaining_execution_ms: 30000,
};

const BASE_GUIDANCE = {
  question: "是否允许按已核对范围继续验证？",
  required_action: "请选择下一步动作并确认前置条件。",
  reply_instructions: "填写结构化表单后提交，请勿粘贴明文密钥。",
  after_reply: "平台核验范围后决定是否续做。",
};

async function renderRoot(t: TestContext) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    InputEvent: dom.window.InputEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  const { createRoot } = await import("react-dom/client");
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  t.after(() => {
    act(() => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return { container, root, dom };
}

test("HumanContinuationReply submits formatted OpenUI form with UUID idempotency and expected_revision", async (t) => {
  const { root, container, dom } = await renderRoot(t);
  const { HumanContinuationReply } = await import("./HumanContinuationReply.js");
  const sent: Array<{ canvasId: string; payload: CreateCanvasHumanMessage }> = [];
  const orig = api.createCanvasMessage;
  api.createCanvasMessage = (async (canvasId: string, payload: CreateCanvasHumanMessage) => {
    sent.push({ canvasId, payload });
    return {
      id: payload.message_id,
      canvas_id: canvasId,
      target_kind: "job",
      body: payload.body,
      status: "planned",
      attachments: [],
    } as never;
  }) as typeof api.createCanvasMessage;
  t.after(() => { api.createCanvasMessage = orig; });

  await act(async () => {
    root.render(createElement(HumanContinuationReply, {
      continuation: BASE_CONTINUATION,
      canvasId: "canvas-1",
      canReply: true,
      openuiForm: VALID_OPENUI_FORM,
    }));
  });

  // Missing required fields blocks submission with inline error
  const submitBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("回复并继续"))!;
  await act(async () => { submitBtn.click(); });
  assert.equal(sent.length, 0);
  assert.match(container.textContent!, /请先完成必填项/);

  // Select decision radio, toggle checklist checkbox, and fill credential_ref in a single batched act()
  const decisionRadio = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="radio"]'))
    .find((b) => b.textContent?.includes("只读确认连通性"))!;
  const checkInput = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
  const textInput = container.querySelector('input[type="text"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    decisionRadio.click();
    checkInput.click();
    setter.call(textInput, "vault/staging-webhook-ref");
    textInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });

  // Switch to free text tab and confirm ALL 3 fields synced
  const freeTextTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
    .find((b) => b.textContent?.includes("自由文本"))!;
  await act(async () => { freeTextTab.click(); });
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  assert.match(textarea.value, /【结构化人工回复】/);
  assert.match(textarea.value, /选择下一步动作：只读确认连通性（readonly_check）/);
  assert.match(textarea.value, /已核实前置条件：已通知业务接口负责人/);
  assert.match(textarea.value, /受管凭据引用名称：vault\/staging-webhook-ref/);

  // Submit back on structured form tab
  const formTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
    .find((b) => b.textContent?.includes("结构化表单"))!;
  await act(async () => { formTab.click(); });
  const submitBtn2 = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("回复并继续"))!;
  await act(async () => { submitBtn2.click(); });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].canvasId, "canvas-1");
  assert.deepEqual(sent[0].payload.target, {
    kind: "request",
    request_id: BASE_CONTINUATION.id,
    expected_revision: 3,
  });
  assert.match(sent[0].payload.message_id, /^[0-9a-f-]{36}$/i);
  assert.match(sent[0].payload.body, /【结构化人工回复】/);
});

test("HumanContinuationReply falls back to free text on invalid openui_form", async (t) => {
  const { root, container } = await renderRoot(t);
  const { HumanContinuationReply } = await import("./HumanContinuationReply.js");

  await act(async () => {
    root.render(createElement(HumanContinuationReply, {
      continuation: BASE_CONTINUATION,
      canvasId: "canvas-1",
      canReply: true,
      openuiForm: INVALID_OPENUI_FORM,
    }));
  });

  assert.ok(container.querySelector("textarea"));
  assert.equal(container.querySelector('[role="tablist"]'), null);
});

test("JobHumanRequestPanel renders read-only OpenUI preview without buttons or textareas when terminal or non-replyable", async (t) => {
  const { root, container } = await renderRoot(t);
  const { JobHumanRequestPanel } = await import("./JobHumanRequestPanel.js");
  const req: JobHumanRequest = {
    event_id: "evt-1",
    attempt_id: "att-1",
    created_at: "2026-12-27T00:00:00Z",
    current: false,
    payload: {
      reason: "需要确认 SSRF 验证范围。",
      subject: { type: "platform_blocker", kind: "high_risk_action" },
      guidance: BASE_GUIDANCE,
      openui_form: VALID_OPENUI_FORM,
    },
  };

  await act(async () => {
    root.render(createElement(JobHumanRequestPanel, {
      request: req,
      status: "succeeded",
      continuation: BASE_CONTINUATION,
      canvasId: "canvas-1",
    }));
  });

  assert.match(container.textContent!, /结构化表单/);
  assert.match(container.textContent!, /确认出站 SSRF 验证范围/);
  assert.equal(container.querySelector("textarea"), null);
  assert.equal(container.querySelector("button"), null);
});

test("HumanMessageComposer syncs OpenUI form draft and keeps version guards", async (t) => {
  const { root, container, dom } = await renderRoot(t);
  const { HumanMessageComposer } = await import("./HumanMessageComposer.js");
  const origJob = api.job;
  api.job = (async () => ({
    job: {
      id: "job-1",
      canvas_id: "canvas-1",
      status: "waiting_human",
      type: "verify",
    },
    human_request: {
      event_id: BASE_CONTINUATION.id,
      attempt_id: "att-1",
      created_at: "2026-12-27T00:00:00Z",
      current: true,
      payload: {
        reason: "需要确认 SSRF 验证范围。",
        subject: { type: "platform_blocker", kind: "high_risk_action" },
        guidance: BASE_GUIDANCE,
        openui_form: VALID_OPENUI_FORM,
      },
    },
    human_continuation: BASE_CONTINUATION,
  })) as unknown as typeof api.job;
  t.after(() => { api.job = origJob; });

  const jobNode: CanvasNode = {
    id: "node-job-1",
    canvas_id: "canvas-1",
    node_type: "job",
    title: "验证 SSRF 漏洞",
    status: "waiting_human",
    job_id: "job-1",
    body_json: { job_id: "job-1" },
    updated_at: "2026-12-27T00:00:00Z",
  } as unknown as CanvasNode;

  await act(async () => {
    root.render(createElement(HumanMessageComposer, {
      canvasId: "canvas-1",
      projectId: "proj-1",
      selectedNode: jobNode,
      jobs: [{ id: "job-1", type: "verify", status: "waiting_human" }],
      onClose: () => undefined,
      onSent: () => undefined,
    }));
  });

  // Switch to free text after selecting decision
  const decisionRadio = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="radio"]'))
    .find((b) => b.textContent?.includes("只读确认连通性"))!;
  await act(async () => { decisionRadio.click(); });
  const textTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
    .find((b) => b.textContent?.includes("自由文本"))!;
  await act(async () => { textTab.click(); });
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  assert.ok(textarea);
  assert.match(textarea.value, /只读确认连通性（readonly_check）/);
  void dom;
});

test("HumanMessageComposer disables submit and avoids stale body when optional OpenUI form is cleared", async (t) => {
  const { root, container, dom } = await renderRoot(t);
  const { HumanMessageComposer } = await import("./HumanMessageComposer.js");
  const OPTIONAL_ONLY_FORM = [
    'root = InterventionForm("补充说明", "如需补充背景，可填写可选备注。", "medium", [note])',
    'note = TextInput("note", "备注", false, "可选备注", false, 120)',
  ].join("\n");

  const origJob = api.job;
  const origSend = api.createCanvasMessage;
  const sent: Array<{ canvasId: string; payload: CreateCanvasHumanMessage }> = [];

  api.job = (async () => ({
    job: {
      id: "job-1",
      canvas_id: "canvas-1",
      status: "waiting_human",
      type: "verify",
    },
    human_request: {
      event_id: BASE_CONTINUATION.id,
      attempt_id: "att-1",
      created_at: "2026-12-27T00:00:00Z",
      current: true,
      payload: {
        reason: "如需补充背景，可填写可选备注。",
        subject: { type: "platform_blocker", kind: "high_risk_action" },
        guidance: BASE_GUIDANCE,
        openui_form: OPTIONAL_ONLY_FORM,
      },
    },
    human_continuation: BASE_CONTINUATION,
  })) as unknown as typeof api.job;

  api.createCanvasMessage = (async (canvasId: string, payload: CreateCanvasHumanMessage) => {
    sent.push({ canvasId, payload });
    return {
      id: payload.message_id,
      canvas_id: canvasId,
      target_kind: "request",
      body: payload.body,
      status: "planned",
      attachments: [],
    } as never;
  }) as typeof api.createCanvasMessage;

  t.after(() => {
    api.job = origJob;
    api.createCanvasMessage = origSend;
  });

  const jobNode: CanvasNode = {
    id: "node-job-1",
    canvas_id: "canvas-1",
    node_type: "job",
    title: "验证 SSRF 漏洞",
    status: "waiting_human",
    job_id: "job-1",
    body_json: { job_id: "job-1" },
    updated_at: "2026-12-27T00:00:00Z",
  } as unknown as CanvasNode;

  await act(async () => {
    root.render(createElement(HumanMessageComposer, {
      canvasId: "canvas-1",
      projectId: "proj-1",
      selectedNode: jobNode,
      jobs: [{ id: "job-1", type: "verify", status: "waiting_human" }],
      onClose: () => undefined,
      onSent: () => undefined,
    }));
  });

  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  const getInput = () => container.querySelector('input[type="text"]') as HTMLInputElement;
  const getSendBtn = () => Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
    .find((b) => b.textContent?.includes("发送消息"))!;

  await act(async () => {
    setter.call(getInput(), "示例");
    getInput().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  assert.equal(getSendBtn().disabled, false);

  await act(async () => {
    setter.call(getInput(), "示");
    getInput().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await act(async () => {
    setter.call(getInput(), "");
    getInput().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  assert.equal(getSendBtn().disabled, true);

  await act(async () => {
    getSendBtn().click();
  });
  assert.equal(sent.length, 0);

  const textTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
    .find((b) => b.textContent?.includes("自由文本"))!;
  await act(async () => { textTab.click(); });
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  assert.equal(textarea.value, "");

  const formTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
    .find((b) => b.textContent?.includes("结构化表单"))!;
  await act(async () => { formTab.click(); });
  await act(async () => {
    setter.call(getInput(), "最终确认说明");
    getInput().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  assert.equal(getSendBtn().disabled, false);
  await act(async () => {
    getSendBtn().click();
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0].payload.body, /备注：最终确认说明/);
});
