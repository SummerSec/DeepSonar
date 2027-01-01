import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { api, type CanvasNode, type CreateCanvasHumanMessage } from "./api.js";
import { listHumanInterventions, openHumanInterventionForJob } from "./human-messages.js";
import { HumanInterventionDetailStore, mergeHumanInterventionDetails } from "./human-intervention-details.js";

test("a reply saved after leaving and returning to a task cannot close its new draft", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1" });
  const globals: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement, IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const { HumanMessageComposer } = await import("./HumanMessageComposer.js");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let save!: (value: Awaited<ReturnType<typeof api.createCanvasMessage>>) => void;
  const saved = new Promise<Awaited<ReturnType<typeof api.createCanvasMessage>>>(resolve => { save = resolve; });
  let sendError: Error | null = null;
  const createMessage = mock.method(api, "createCanvasMessage", (_canvasId: string, _message: CreateCanvasHumanMessage) => {
    if (sendError) return Promise.reject(sendError);
    return saved;
  });
  let loadRequest!: (value: Awaited<ReturnType<typeof api.job>>) => void;
  const requestLoaded = new Promise<Awaited<ReturnType<typeof api.job>>>(resolve => { loadRequest = resolve; });
  let requestResult = requestLoaded;
  const readJob = mock.method(api, "job", () => requestResult);
  const target = { id: "node-a", job_id: "job-a", node_type: "job", status: "running", title: "运行 A", body_json: {} } as CanvasNode;
  let oldCallback = 0;
  let newCallback = 0;
  const render = (onSent: () => void) => act(() => root.render(createElement(HumanMessageComposer, {
    canvasId: "canvas-a", projectId: "project-a", selectedNode: target,
    onClose: () => {}, onSent,
  })));
  const type = (value: string) => {
    const textarea = container.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
      textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const send = () => act(() => {
    const button = [...container.querySelectorAll("button")].find(node => node.textContent?.trim() === "发送消息")!;
    assert.equal(button.disabled, false);
    button.click();
  });
  try {
    render(() => { oldCallback++; });
    type("第一条已授权发送的回复");
    send();
    assert.equal(createMessage.mock.callCount(), 1);
    assert.equal(readJob.mock.callCount(), 0, "ordinary running messages do not read or answer a human request");
    assert.deepEqual(createMessage.mock.calls[0]!.arguments[1].target, { kind: "job", node_id: "node-a" });
    act(() => root.render(null)); // Leave A, then return with a fresh composer instance.
    render(() => { newCallback++; });
    type("返回 A 后尚未发送的新草稿");
    await act(async () => {
      save({
        id: "saved-a", canvas_id: "canvas-a", human_node_id: "human-a",
        target_kind: "job", target_node_id: "node-a", target_job_id: "job-a",
        body: "第一条已授权发送的回复", status: "planned", attachments: [],
        planned_at: "2026-11-09T06:00:00.000Z", delivered_at: null,
        acknowledged_at: null, ack_summary: null, error: null,
      });
      await saved;
    });
    assert.equal(oldCallback, 0, "old saved message must not call the unmounted composer's owner");
    assert.equal(newCallback, 0);
    assert.equal(container.querySelector("textarea")!.value, "返回 A 后尚未发送的新草稿");
    await act(async () => { send(); await saved; });
    assert.equal(newCallback, 1, "the current mounted composer can still report a successful send");

    act(() => root.render(null));
    const requests = Array.from({ length: 13 }, (_, index): CanvasNode => ({
      ...target, id: `human-${index}`, job_id: `job-${index}`, node_type: "human", status: "open",
      updated_at: `2026-11-09T06:${String(index).padStart(2, "0")}:00.000Z`,
    }));
    const selected = openHumanInterventionForJob(requests, "job-0")!;
    const preview = listHumanInterventions(requests).map(item => item.node);
    const waitingTarget = { ...target, job_id: "job-0", status: "waiting_human" };
    const renderWaiting = (intervention: ReturnType<typeof listHumanInterventions>[number] | null, node = waitingTarget, jobs?: { id: string; status: string }[]) => act(() => root.render(createElement(HumanMessageComposer, {
      canvasId: "canvas-a", projectId: "project-a", selectedNode: node, intervention, jobs,
      onClose: () => {}, onSent: () => { newCallback++; },
    })));
    const sendDisabled = () => [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "发送消息")!.disabled;
    renderWaiting(null);
    type("第十三条请求的草稿");
    assert.equal(sendDisabled(), true, "a waiting Job without its request must never bypass the guard");
    const store = new HumanInterventionDetailStore(async (_canvasId, id) => ({
      ...requests.find(item => item.id === id)!, body_json: { reason: `完整问题 ${id}`, guidance: {
        question: "是否继续？", required_action: "确认范围", reply_instructions: "回复范围", after_reply: "重新核验准入",
      } },
    }));
    store.refresh("canvas-a", preview, selected);
    const currentItem = () => mergeHumanInterventionDetails(listHumanInterventions([selected]), store.getSnapshot().entries)[0]!;
    renderWaiting(currentItem());
    assert.equal(sendDisabled(), true, "L1 is still loading");
    await new Promise<void>(resolve => setImmediate(resolve));
    store.refresh("canvas-a", [...preview].reverse(), selected);
    renderWaiting(currentItem());
    assert.match(container.textContent ?? "", /完整问题 human-0/);
    assert.equal(sendDisabled(), true, "canvas detail alone cannot authorize a durable request reply");
    const currentDetail = {
      job: { id: "job-0", canvas_id: "canvas-a", status: "waiting_human" },
      human_request: { event_id: "request-a", current: true, payload: { reason: "当前持久请求的完整问题" } },
      human_continuation: { id: "request-a", revision: 3, status: "open" },
    } as Awaited<ReturnType<typeof api.job>>;
    await act(async () => {
      loadRequest(currentDetail);
      await requestLoaded;
    });
    assert.match(container.textContent ?? "", /当前持久请求的完整问题/);
    assert.equal(sendDisabled(), false, "the current request and revision are loaded before sending");
    renderWaiting({ ...currentItem(), detailStatus: "error", detailVersionMatches: false, detailError: "画布详情暂时不可读" });
    assert.equal(sendDisabled(), true);
    assert.match(container.textContent ?? "", /画布详情暂时不可读/);
    assert.ok([...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "重试读取"));
    renderWaiting({ ...currentItem(), detailVersionMatches: false });
    assert.equal(sendDisabled(), true, "a changed request version disables the existing draft");
    assert.equal(createMessage.mock.callCount(), 2, "guarded drafts never reach the message API");
    renderWaiting(currentItem());
    await act(async () => { send(); await saved; });
    assert.deepEqual(createMessage.mock.calls[2]!.arguments[1].target, {
      kind: "request", request_id: "request-a", expected_revision: 3,
    }, "waiting_human replies must carry the durable request identity, not a generic Job target");
    assert.equal(createMessage.mock.calls[2]!.arguments[1].body, "第十三条请求的草稿");

    // Missing canvas preview must not hide a valid durable request or make the user guess its ID.
    act(() => root.render(null));
    requestResult = Promise.resolve(currentDetail);
    await act(async () => { renderWaiting(null); await requestResult; });
    type("无需画布摘要也能回复");
    assert.equal(sendDisabled(), false);
    assert.match(container.textContent ?? "", /当前持久请求的完整问题/);

    for (const detail of [
      { ...currentDetail, human_continuation: null },
      { ...currentDetail, human_continuation: { ...currentDetail.human_continuation!, status: "answered" as const } },
      { ...currentDetail, human_request: { ...currentDetail.human_request!, current: false } },
      { ...currentDetail, human_request: { ...currentDetail.human_request!, event_id: "different-request" } },
      { ...currentDetail, job: { ...currentDetail.job, canvas_id: "different-canvas" } },
    ]) {
      act(() => root.render(null));
      requestResult = Promise.resolve(detail);
      await act(async () => { renderWaiting(null); await requestResult; });
      type("不可发送的草稿");
      assert.equal(sendDisabled(), true, "missing, processed, historical or unrelated requests cannot be answered");
    }

    act(() => root.render(null));
    requestResult = Promise.resolve(currentDetail).then(() => { throw new Error("请求读取失败"); });
    await act(async () => { renderWaiting(null); await requestResult.catch(() => {}); });
    type("读取失败仍保留草稿");
    assert.equal(sendDisabled(), true);
    assert.match(container.textContent ?? "", /请求读取失败/);
    requestResult = Promise.resolve(currentDetail);
    await act(async () => {
      [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "重试读取")!.click();
      await requestResult;
    });
    assert.equal(sendDisabled(), false);
    assert.equal(container.querySelector("textarea")!.value, "读取失败仍保留草稿");
    assert.equal(createMessage.mock.callCount(), 3, "loading, blocked and retry actions never send a message");

    act(() => root.render(null));
    let finishOldRead!: (detail: typeof currentDetail) => void;
    const oldRead = new Promise<typeof currentDetail>(resolve => { finishOldRead = resolve; });
    requestResult = oldRead;
    renderWaiting(null);
    act(() => root.render(null));
    requestResult = Promise.resolve({ ...currentDetail,
      human_request: { ...currentDetail.human_request!, event_id: "request-b" },
      human_continuation: { ...currentDetail.human_continuation!, id: "request-b", revision: 7 },
    });
    await act(async () => { renderWaiting(null); await requestResult; });
    type("重新打开后回复当前问题");
    await act(async () => { finishOldRead(currentDetail); await oldRead; });
    await act(async () => { send(); await saved; });
    assert.deepEqual(createMessage.mock.calls[3]!.arguments[1].target, {
      kind: "request", request_id: "request-b", expected_revision: 7,
    }, "an old request read cannot overwrite the current composer's target");

    act(() => root.render(null));
    requestResult = Promise.resolve({ ...currentDetail,
      human_request: { ...currentDetail.human_request!, event_id: "request-b" },
      human_continuation: { ...currentDetail.human_continuation!, id: "request-b", revision: 7 },
    });
    await act(async () => { renderWaiting(null); await requestResult; });
    type("重新打开后回复当前问题");
    const radios = container.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    act(() => radios[0]!.click());
    let finishNewRead!: (detail: typeof currentDetail) => void;
    requestResult = new Promise(resolve => { finishNewRead = resolve; });
    act(() => radios[1]!.click());
    assert.equal(sendDisabled(), true, "returning from Hub must wait for a fresh read, not reuse a cached request");
    const nextDetail = { ...currentDetail,
      human_request: { ...currentDetail.human_request!, event_id: "request-b" },
      human_continuation: { ...currentDetail.human_continuation!, id: "request-b", revision: 8 },
    };
    await act(async () => { finishNewRead(nextDetail); await requestResult; });
    const confirmDraft = () => act(() => {
      [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "确认用此草稿回复当前问题")!.click();
    });
    assert.equal(sendDisabled(), true, "a refreshed revision must not silently rebind the draft");
    assert.equal(createMessage.mock.callCount(), 4);
    confirmDraft();
    sendError = new Error("HUMAN_REQUEST_CHANGED: 请求已变化");
    await act(async () => { send(); await saved; });
    assert.match(container.textContent ?? "", /HUMAN_REQUEST_CHANGED/);
    assert.equal(container.querySelector("textarea")!.value, "重新打开后回复当前问题");
    requestResult = Promise.resolve({ ...nextDetail,
      human_continuation: { ...nextDetail.human_continuation!, revision: 9 },
    });
    await act(async () => {
      [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "重新读取当前请求")!.click();
      await requestResult;
    });
    assert.equal(container.querySelector("textarea")!.value, "重新打开后回复当前问题");
    assert.equal(sendDisabled(), true);
    assert.equal(createMessage.mock.callCount(), 5, "rereading never submits or rebinds the draft without confirmation");
    confirmDraft();
    sendError = null;
    await act(async () => { send(); await saved; });
    assert.deepEqual(createMessage.mock.calls[5]!.arguments[1].target, {
      kind: "request", request_id: "request-b", expected_revision: 9,
    }, "after a stale revision is rejected, the retained draft can answer the freshly read request");

    act(() => root.render(null));
    requestResult = Promise.resolve(currentDetail);
    await act(async () => { renderWaiting(currentItem()); await requestResult; });
    type("写给问题 A 的草稿");
    const replacement = { ...currentDetail,
      human_request: { ...currentDetail.human_request!, event_id: "request-c", payload: { reason: "新的问题 B" } },
      human_continuation: { ...currentDetail.human_continuation!, id: "request-c", revision: 0 },
    };
    requestResult = Promise.resolve(replacement);
    const refreshedItem = { ...currentItem(), node: { ...currentItem().node, updated_at: "2026-11-20T07:00:00.000Z" } };
    await act(async () => { renderWaiting(refreshedItem); await requestResult; });
    assert.match(container.textContent ?? "", /新的问题 B/);
    assert.equal(container.querySelector("textarea")!.value, "写给问题 A 的草稿");
    assert.equal(sendDisabled(), true, "a new request on the same Job must never inherit the previous request's answer");
    act(() => [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "发送消息")!.click());
    renderWaiting(refreshedItem);
    assert.equal(sendDisabled(), true, "rerendering the new request cannot implicitly confirm the old draft");
    assert.equal(createMessage.mock.callCount(), 6, "no reply API call is allowed before confirming the new question");
    confirmDraft();
    assert.equal(createMessage.mock.callCount(), 6, "confirmation alone must not send anything");
    await act(async () => { send(); await saved; });
    assert.deepEqual(createMessage.mock.calls[6]!.arguments[1].target, {
      kind: "request", request_id: "request-c", expected_revision: 0,
    });
    assert.equal(createMessage.mock.calls[6]!.arguments[1].body, "写给问题 A 的草稿");

    act(() => root.render(null));
    requestResult = Promise.resolve(currentDetail);
    const runningTarget = { ...waitingTarget, status: "running" };
    await act(async () => {
      renderWaiting(null, runningTarget, [{ id: "job-0", status: "waiting_human" }]);
      await requestResult;
    });
    type("人工等待结束前写好的回复");
    assert.equal(sendDisabled(), false);
    renderWaiting(null, runningTarget, [{ id: "job-0", status: "running" }]);
    assert.equal(sendDisabled(), true, "a bound reply cannot become a generic Job message when the Job list updates");
    assert.match(container.textContent ?? "", /不再等待/);
    assert.equal(container.querySelector("textarea")!.value, "人工等待结束前写好的回复");
    act(() => [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "发送消息")!.click());
    assert.equal(createMessage.mock.callCount(), 7, "ending human wait must never send the old reply through the generic Job API");
    act(() => container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[0]!.click());
    assert.equal(sendDisabled(), false, "only an explicit target change can repurpose the retained draft");
    await act(async () => { send(); await saved; });
    assert.deepEqual(createMessage.mock.calls[7]!.arguments[1].target, { kind: "hub" });

    act(() => root.render(null));
    let finishFirstRead!: (detail: typeof currentDetail) => void;
    requestResult = new Promise(resolve => { finishFirstRead = resolve; });
    renderWaiting(null, runningTarget, [{ id: "job-0", status: "waiting_human" }]);
    type("首次请求读取期间写好的回复");
    renderWaiting(null, runningTarget, [{ id: "job-0", status: "running" }]);
    assert.equal(sendDisabled(), true, "reply purpose is fixed before the first request read completes");
    assert.equal(container.querySelector("textarea")!.value, "首次请求读取期间写好的回复");
    await act(async () => { finishFirstRead(currentDetail); await requestResult; });
    assert.equal(sendDisabled(), true, "a late first read cannot undo the wait-ended guard");
    act(() => [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "发送消息")!.click());
    assert.equal(createMessage.mock.callCount(), 8);
    act(() => container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[0]!.click());
    await act(async () => { send(); await saved; });
    assert.deepEqual(createMessage.mock.calls[8]!.arguments[1].target, { kind: "hub" });
  } finally {
    act(() => root.unmount());
    createMessage.mock.restore();
    readJob.mock.restore();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});

test("HumanMessageComposer sends valid UUID v4 message_id over plain HTTP when crypto.randomUUID is unavailable", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://192.168.3.23:8080" });
  const cryptoStub = {
    getRandomValues: (arr: Uint8Array) => {
      for (let i = 0; i < arr.length; i += 1) arr[i] = (i * 17 + 5) & 0xff;
      return arr;
    },
    randomUUID: undefined,
  };
  const globals: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement, crypto: cryptoStub,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const { createRoot } = await import("react-dom/client");
  const { HumanMessageComposer } = await import("./HumanMessageComposer.js");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let sentCount = 0;
  const createMessage = mock.method(api, "createCanvasMessage", async (_canvasId: string, msg: CreateCanvasHumanMessage) => ({
    id: msg.message_id, canvas_id: "canvas-http", human_node_id: "human-http",
    target_kind: "hub" as const, target_node_id: null, target_job_id: null,
    body: msg.body, status: "planned" as const, attachments: [],
    planned_at: "2026-12-13T15:00:00.000Z", delivered_at: null,
    acknowledged_at: null, ack_summary: null, error: null,
  }));
  const target = { id: "node-http", job_id: "job-http", node_type: "job", status: "running", title: "运行 HTTP", body_json: {} } as CanvasNode;
  try {
    act(() => root.render(createElement(HumanMessageComposer, {
      canvasId: "canvas-http", projectId: "project-http", selectedNode: target,
      onClose: () => {}, onSent: () => { sentCount += 1; },
    })));
    const textarea = container.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "普通 HTTP 下的测试消息");
      textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const sendBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "发送消息")!;
    assert.equal(sendBtn.disabled, false);
    await act(async () => { sendBtn.click(); });
    assert.equal(createMessage.mock.callCount(), 1, "clicking send must not fail silently without crypto.randomUUID");
    assert.equal(sentCount, 1);
    const sentId = createMessage.mock.calls[0]!.arguments[1].message_id;
    assert.match(sentId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  } finally {
    act(() => root.unmount());
    createMessage.mock.restore();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});

test("HumanMessageComposer binds durable request reference when targeting Hub in waiting_human (#1670)", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1" });
  const globals: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement, IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const { HumanMessageComposer } = await import("./HumanMessageComposer.js");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let resolveHubJob!: (value: Awaited<ReturnType<typeof api.job>>) => void;
  let hubJobPromise = new Promise<Awaited<ReturnType<typeof api.job>>>((resolve) => { resolveHubJob = resolve; });
  const readJob = mock.method(api, "job", (jobId: string) => {
    assert.equal(jobId, "hub-wait-1");
    return hubJobPromise;
  });
  const createMessage = mock.method(api, "createCanvasMessage", async (_canvasId: string, msg: CreateCanvasHumanMessage) => ({
    id: msg.message_id, canvas_id: "canvas-hub", human_node_id: "human-hub",
    target_kind: "job" as const, target_node_id: null, target_job_id: "hub-wait-1",
    body: msg.body, status: "planned" as const, attachments: [],
    planned_at: "2026-12-16T12:50:00.000Z", delivered_at: null,
    acknowledged_at: null, ack_summary: null, error: null,
  }));
  const runningWorker = { id: "node-w", job_id: "worker-1", node_type: "job", status: "running", title: "探索 Worker", body_json: {} } as CanvasNode;
  const jobs = [
    { id: "hub-old", type: "hub_reason", status: "succeeded", created_at: "2026-12-16T12:00:00.000Z" },
    { id: "hub-wait-1", type: "hub_reason", status: "waiting_human", created_at: "2026-12-16T12:20:00.000Z" },
    { id: "worker-1", type: "explore", status: "running", created_at: "2026-12-16T12:10:00.000Z" },
  ];
  const sendButton = () => [...container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "发送消息")!;
  const type = (value: string) => {
    const textarea = container.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
      textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  try {
    act(() => root.render(createElement(HumanMessageComposer, {
      canvasId: "canvas-hub", projectId: "project-hub", selectedNode: runningWorker, jobs,
      onClose: () => {}, onSent: () => {},
    })));
    type("管理员已核实效果，可以继续");
    const hubRadio = container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[0]!;
    act(() => hubRadio.click());
    assert.equal(readJob.mock.callCount(), 1, "selecting Hub in waiting_human must fetch the Hub request");
    assert.equal(sendButton().disabled, true, "Hub reply must wait for authoritative request_id/revision instead of sending bare hub");
    assert.equal(createMessage.mock.callCount(), 0);

    await act(async () => {
      resolveHubJob({
        job: { id: "hub-wait-1", canvas_id: "canvas-hub", status: "waiting_human" },
        human_request: { event_id: "hub-req-1", current: true, payload: { reason: "Hub 等待管理员核对 4 条效果" } },
        human_continuation: { id: "hub-req-1", revision: 2, status: "open" },
      } as Awaited<ReturnType<typeof api.job>>);
      await hubJobPromise;
    });
    assert.match(container.textContent ?? "", /Hub 等待管理员核对 4 条效果/);
    assert.equal(sendButton().disabled, false);

    // If Hub leaves waiting_human before submit, keep draft and block silent downgrade to bare { kind: "hub" }.
    act(() => root.render(createElement(HumanMessageComposer, {
      canvasId: "canvas-hub", projectId: "project-hub", selectedNode: runningWorker,
      jobs: jobs.map((j) => (j.id === "hub-wait-1" ? { ...j, status: "running" } : j)),
      onClose: () => {}, onSent: () => {},
    })));
    assert.equal(sendButton().disabled, true);
    assert.match(container.textContent ?? "", /不再等待/);
    assert.equal(createMessage.mock.callCount(), 0);

    const repurpose = [...container.querySelectorAll("button")].find(btn => btn.textContent?.includes("确认改作普通消息"));
    assert.ok(repurpose);
    await act(async () => { repurpose.click(); });
    assert.equal(createMessage.mock.callCount(), 0);
    assert.equal(container.querySelector("textarea")!.value, "管理员已核实效果，可以继续");
    assert.equal(sendButton().disabled, false);

    // Restore waiting_human Hub with same revision and verify target carries request_id + expected_revision.
    hubJobPromise = Promise.resolve({
      job: { id: "hub-wait-1", canvas_id: "canvas-hub", status: "waiting_human" },
      human_request: { event_id: "hub-req-1", current: true, payload: { reason: "Hub 等待管理员核对 4 条效果" } },
      human_continuation: { id: "hub-req-1", revision: 2, status: "open" },
    } as Awaited<ReturnType<typeof api.job>>);
    await act(async () => {
      root.render(createElement(HumanMessageComposer, {
        canvasId: "canvas-hub", projectId: "project-hub", selectedNode: runningWorker, jobs,
        onClose: () => {}, onSent: () => {},
      }));
      await hubJobPromise;
    });
    assert.equal(sendButton().disabled, false);
    await act(async () => { sendButton().click(); });
    assert.equal(createMessage.mock.callCount(), 1);
    assert.deepEqual(createMessage.mock.calls[0]!.arguments[1].target, {
      kind: "request", request_id: "hub-req-1", expected_revision: 2,
    });

    // #2089 未选过 Hub 的抽屉不能因为打开时 Hub 在等待而锁定普通消息。
    const renderWithoutNode = (waiting: boolean) => root.render(createElement(HumanMessageComposer, {
      key: "unselected", selectedNode: null, canvasId: "canvas-hub", projectId: "project-hub",
      jobs: waiting ? jobs : jobs.map(j => ({ ...j, status: "running" })),
      onClose: () => {}, onSent: () => {},
    }));
    await act(async () => { renderWithoutNode(true); });
    type("这是新的普通消息");
    await act(async () => { renderWithoutNode(false); });
    await act(async () => { container.querySelector<HTMLInputElement>('input[type="radio"]')!.click(); });
    assert.doesNotMatch(container.textContent ?? "", /不再等待/);
    assert.equal(sendButton().disabled, false);
    await act(async () => { sendButton().click(); });
    assert.equal(createMessage.mock.callCount(), 2);
    assert.deepEqual(createMessage.mock.calls[1]!.arguments[1].target, { kind: "hub" });
  } finally {
    act(() => root.unmount());
    createMessage.mock.restore();
    readJob.mock.restore();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
