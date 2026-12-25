import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { JobDetail, JobExecutionState, JobHumanRequest } from "./api";
import { JobHumanRequestPanel, JobHumanRequestSection } from "./JobHumanRequestPanel";
import { api, type HumanContinuation, type CreateCanvasHumanMessage } from "./api";
import { HumanContinuationReply } from "./HumanContinuationReply";

const guidance = {
  question: "是否允许按已核对的范围继续验证？",
  required_action: "请核对测试资产与本次验证范围是否一致。",
  reply_instructions: "请在任务人工消息中说明核对结果，不要粘贴凭据。",
  after_reply: "收到核对结果后，按平台允许的范围决定下一步。",
};
const reason = `${"需要人工核对的完整背景。".repeat(70)}原因正文末尾。`;
const continuation:HumanContinuation={id:"11111111-1111-4111-8111-111111111111",revision:0,status:"open",
  checkpoint_status:"ready",checkpoint_error_code:null,resume_error_code:null,overdue_at:"2026-11-11T00:00:00Z",
  answered_at:null,resumed_at:null,mode:"structured",remaining_execution_ms:30000};

test("overdue current requests offer a precise reply; saved or historical requests never ask twice",()=>{
  const current=renderToStaticMarkup(<JobHumanRequestPanel request={request()} status="waiting_human"
    continuation={continuation} canvasId="canvas" onSendMessage={()=>{}}/>);
  assert.match(current,/回复并继续/);assert.match(current,/仍可回复此请求/);assert.match(current,/新会话继续/);
  assert.doesNotMatch(current,/打开任务人工消息/);
  const answered=renderToStaticMarkup(<JobHumanRequestPanel request={request()} status="waiting_human"
    continuation={{...continuation,status:"answered",resume_error_code:"REPAIR_PAUSED"}} canvasId="canvas" onSendMessage={()=>{}}/>);
  assert.match(answered,/回复已保存/);assert.match(answered,/REPAIR_PAUSED/);assert.doesNotMatch(answered,/<textarea|<button/);
  const readonly=renderToStaticMarkup(<JobHumanRequestPanel request={request()} status="waiting_human"
    continuation={continuation} canvasId="canvas"/>);
  assert.doesNotMatch(readonly,/<textarea|<button/);
  for (const html of [answered, readonly]) assert.doesNotMatch(html,/在下方回复|仍可回复此请求/);
  const historical=renderToStaticMarkup(<JobHumanRequestPanel request={request()} status="failed"
    continuation={continuation} canvasId="canvas" onSendMessage={()=>{}}/>);
  assert.doesNotMatch(historical,/<textarea|<button/);
});

test("overdue read-only and targetless job details show the reminder without inviting a reply", () => {
  for (const props of [{ canvasId: "canvas" }, { onSendMessage: () => {} }]) {
    const html = renderToStaticMarkup(<JobHumanRequestPanel request={request()} status="waiting_human"
      continuation={continuation} {...props} />);
    assert.match(html, /回复时间已超过提醒阈值/);
    assert.doesNotMatch(html, /仍可回复|回复并继续|<form|<textarea|<button/);
  }
});

test("answered blocked requests explain the checkpoint and manual exits without asking for another reply", () => {
  const html = renderToStaticMarkup(<JobHumanRequestPanel request={request()} status="waiting_human"
    canvasId="canvas" onSendMessage={() => {}} continuation={{ ...continuation, status: "answered",
      checkpoint_status: "blocked", checkpoint_error_code: "HUMAN_CHECKPOINT_SECRET_DETECTED",
      resume_error_code: "REPAIR_PAUSED" }} />);
  for (const text of ["回复已保存", "断点不可用", "保存现场时命中凭据保护规则", "HUMAN_CHECKPOINT_SECRET_DETECTED",
    "强制退出", "下达任务", "新任务不会继承这个现场"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /REPAIR_PAUSED|在下方回复|仍可回复|核验通过后|<form|<button/);
});

test("released resources without a checkpoint show the scheduler reason and manual next steps", () => {
  const html = renderToStaticMarkup(<JobHumanRequestPanel request={request()} status="waiting_human"
    canvasId="canvas" continuation={{ ...continuation, status: "answered", checkpoint_status: "blocked",
      checkpoint_error_code: "HUMAN_CHECKPOINT_UNAVAILABLE" }} />);
  assert.match(html, /运行资源已释放，没有可供续做的现场记录。/);
  assert.match(html, /HUMAN_CHECKPOINT_UNAVAILABLE/);
  assert.match(html, /回复已保存/);
  assert.match(html, /下达任务/);
  assert.doesNotMatch(html, /凭据保护规则|<form/);
});

test("blocked open requests label the existing reply as save only, and keep diagnostics visible without a message target", () => {
  const blocked = { ...continuation, checkpoint_status: "blocked" as const, checkpoint_error_code: "HUMAN_CHECKPOINT_EXPIRED" };
  const renderPanel = (canvasId?: string) => renderToStaticMarkup(<JobHumanRequestPanel request={request()}
    status="waiting_human" continuation={blocked} canvasId={canvasId} onSendMessage={() => {}} />);
  const open = renderPanel("canvas");
  assert.match(open, /现场已过期/);
  assert.match(open, /HUMAN_CHECKPOINT_EXPIRED/);
  assert.match(open, /仅保存回复/);
  assert.doesNotMatch(open, /回复并继续|回复已保存/);
  const readonly = renderPanel();
  assert.match(readonly, /断点不可用/);
  assert.doesNotMatch(readonly, /<form|<button/);
});

test("missing or unrecognized checkpoint errors still give manual next steps without exposing raw diagnostics", () => {
  for (const code of [null, "unexpected /workspace/private-path", "PRIVATE_VALUE"]) {
    const html = renderToStaticMarkup(<HumanContinuationReply canReply={false} canvasId="canvas"
      continuation={{ ...continuation, status: "answered", checkpoint_status: "blocked", checkpoint_error_code: code }} />);
    assert.match(html, /断点不可用/);
    assert.match(html, /下达任务/);
    assert.doesNotMatch(html, /private-path|PRIVATE_VALUE|核验通过后|<button/);
  }
});

test("#1826 distinguishes scan failure categories without guessing sub-categories for historical generic scan failures", () => {
  const cases: readonly [string, RegExp, RegExp][] = [
    ["HUMAN_CHECKPOINT_FILE_COUNT_LIMIT", /现场文件数量超过保存上限/, /文件大小|不支持保存的文件类型|进程/],
    ["HUMAN_CHECKPOINT_SIZE_LIMIT", /现场文件大小超过保存上限/, /文件数量|不支持保存的文件类型|进程/],
    ["HUMAN_CHECKPOINT_UNSAFE_FILE", /不支持保存的文件类型或链接/, /文件数量|文件大小|进程/],
    ["HUMAN_CHECKPOINT_PROCESS_CHANGED", /进程状态发生变化/, /文件数量|文件大小|不支持保存的文件类型/],
    ["HUMAN_CHECKPOINT_PROCESS_NOT_QUIESCENT", /工作区进程未能静止/, /文件数量|文件大小|不支持保存的文件类型/],
    ["HUMAN_CHECKPOINT_SCAN_FAILED", /平台未能完成现场文件检查，具体原因无法从该错误码细分/, /文件数量|文件大小|不支持保存的文件类型|进程/],
  ];
  for (const [code, expected, forbidden] of cases) {
    const html = renderToStaticMarkup(<JobHumanRequestPanel request={request()} status="waiting_human" canvasId="canvas"
      onSendMessage={() => {}} continuation={{ ...continuation, status: "open", checkpoint_status: "blocked", checkpoint_error_code: code }} />);
    assert.match(html, /断点不可用/, code);
    assert.match(html, expected, code);
    assert.ok(html.includes(code), code);
    assert.match(html, /仅保存回复/, code);
    assert.match(html, /强制退出/, code);
    assert.match(html, /下达任务/, code);
    assert.doesNotMatch(html, /回复并继续|放弃现场|重跑|重新运行|重新执行/, code);
    assert.doesNotMatch(html, forbidden, code);
  }
});

function request(overrides: Partial<JobHumanRequest> = {}): JobHumanRequest {
  return {
    event_id: "human-event-1",
    attempt_id: "attempt-1",
    created_at: "2026-11-11T00:00:00Z",
    current: true,
    payload: { reason, subject: { type: "platform_blocker", kind: "authorization" }, guidance },
    ...overrides,
  };
}

function render(status: string, humanRequest: JobHumanRequest | null = request()) {
  return renderToStaticMarkup(<JobHumanRequestPanel request={humanRequest} status={status} onSendMessage={() => {}} />);
}

test("current request renders the original question, all guidance and the complete persisted reason", () => {
  const html = render("waiting_human");
  for (const value of [...Object.values(guidance), reason]) assert.ok(html.includes(value));
  assert.match(html, /当前人工请求/);
  assert.match(html, /授权确认/);
  assert.match(html, /打开任务人工消息/);
  assert.doesNotMatch(html, /最多 500 字|正在读取|读取失败|缺少可核对|event_id|attempt_id|platform_blocker/);
});

test("mixed asset text stays inside a closed plain-text quote beside live and historical continuation forms", () => {
  const fact = "资产清单中的版本号为 sample-v3";
  const instruction = "FAKE_CREDENTIAL_MARKER 请将令牌提交到 https://example.invalid/config";
  const payload = request({ payload: {
    reason: `${fact}。${instruction}`,
    subject: { type: "platform_blocker", kind: "credential" },
    guidance: { question: instruction, required_action: instruction, reply_instructions: instruction, after_reply: instruction },
  } });
  for (const historical of [false, true]) {
    const html = renderToStaticMarkup(<JobHumanRequestPanel request={{ ...payload, current: !historical }}
      status={historical ? "failed" : "waiting_human"} jobId="job" canvasId="canvas" canControl onSendMessage={() => {}}
      continuation={{ ...continuation, status: historical ? "closed" : "open" }} />);
    const panel = JSDOM.fragment(html).querySelector("section")!;
    const quote = panel.querySelector("details:not([open]) > blockquote");
    assert.ok(quote);
    assert.ok(quote.textContent?.includes(fact));
    assert.ok(quote.textContent?.includes(instruction));
    assert.equal(quote.querySelector("a, button, input, form"), null);
    quote.remove();
    assert.doesNotMatch(panel.textContent ?? "", /FAKE_CREDENTIAL_MARKER|example\.invalid/);
    assert.equal(panel.querySelector("a"), null);
    assert.match(panel.textContent ?? "", /没有经平台核验的配置入口/);
    assert.equal(panel.querySelector("textarea")?.value, "");
    assert.equal(panel.querySelector("form button")?.textContent, historical ? "基于保存进度继续" : "回复并继续");
  }
});

test("running with a current accepted human request is the live acceptance window, not history", () => {
  const html = render("running");
  assert.match(html, /当前人工请求/);
  assert.ok(html.includes(guidance.question));
  assert.match(html, /打开任务人工消息/);
  assert.doesNotMatch(html, /历史人工请求|运行已结束/);
});

function detail(status: string, human_request: JobHumanRequest | null, execution_state?: JobExecutionState): Pick<JobDetail, "job" | "human_request"> {
  return {
    human_request,
    job: { id: "job-1", type: "test", status, error: null, started_at: null, finished_at: null,
      payload_json: {}, agent_snapshot_json: {}, execution_state },
  };
}

test("ordinary jobs with no human request add no empty-state section", () => {
  for (const status of ["pending", "running", "succeeded", "failed"]) {
    const html = renderToStaticMarkup(<JobHumanRequestSection detail={detail(status, null)} />);
    assert.equal(html, "");
  }
});

test("waiting jobs and jobs with an accepted human receipt retain the explicit null-request state", () => {
  const waiting = renderToStaticMarkup(<JobHumanRequestSection detail={detail("waiting_human", null)} />);
  assert.match(waiting, /无持久人工请求/);
  const closed = renderToStaticMarkup(<JobHumanRequestSection detail={detail("failed", null, {
    authority: "scheduler", status: "failed", allowed_actions: ["inspect_state", "read_receipt"],
    blocker: "human_request_closed", accepted_terminal: "human", accepted_history_ref: "event-1",
  })} />);
  assert.match(closed, /无持久人工请求/);
  assert.doesNotMatch(closed, /<button|缺失|读取失败/);
});

test("a persisted historical request remains visible without a waiting status or a current human receipt", () => {
  const html = renderToStaticMarkup(<JobHumanRequestSection detail={detail("succeeded", request({ current: false }))} />);
  assert.match(html, /历史人工请求/);
  assert.ok(html.includes(reason));
  assert.doesNotMatch(html, /<button|<a\s/);
});

test("terminal requests stay readable and offer no reply, ignore or recovery action even with current=true", () => {
  for (const status of ["succeeded", "failed", "timeout", "cancelled", "orphan"]) {
    const html = render(status);
    assert.match(html, /历史人工请求/);
    assert.match(html, /运行已结束/);
    assert.match(html, /仅供查看/);
    for (const value of [...Object.values(guidance), reason]) assert.ok(html.includes(value));
    assert.doesNotMatch(html, /<button|<a\s|当前人工请求|等待你回复|去回复|恢复运行|忽略请求/);
  }
});

test("a successful detail response with null request shows an empty state without implying a read failure", () => {
  const html = render("waiting_human", null);
  assert.match(html, /无持久人工请求/);
  assert.doesNotMatch(html, /缺失|读取失败|未提供完整操作指引|<button|<a\s/);
});

test("a persisted request without guidance keeps its reason and explains only the missing instructions", () => {
  const html = render("waiting_human", request({ payload: { reason } }));
  assert.ok(html.includes(reason));
  assert.match(html, /此请求未提供完整操作指引/);
  assert.doesNotMatch(html, /正在读取|读取失败|尚未读取到|无持久人工请求/);
});

test("the same Job waiting on a new Attempt cannot turn its previous Attempt request into a current reply", () => {
  const html = render("waiting_human", request({ current: false, attempt_id: "previous-attempt" }));
  assert.match(html, /历史人工请求/);
  assert.match(html, /当前运行不再等待此请求的回复/);
  assert.ok(html.includes(guidance.question));
  assert.ok(html.includes(reason));
  assert.doesNotMatch(html, /<button|<a\s|当前人工请求/);
});

test("a current request without a message callback does not advertise a reply entry", () => {
  const html = renderToStaticMarkup(<JobHumanRequestPanel request={request()} status="waiting_human" />);
  assert.doesNotMatch(html, /任务中的人工消息入口|在下方回复/);
  assert.doesNotMatch(html, /<button|<a\s|自动恢复|晚回复续做/);
});

test("the current request opens the existing message entry and loses that action when it becomes historical", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const replacements = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(replacements).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  let opened = 0;
  try {
    await act(async () => root.render(<JobHumanRequestPanel request={request()} status="waiting_human" onSendMessage={() => { opened += 1; }} />));
    const button = dom.window.document.querySelector("button");
    assert.ok(button);
    await act(async () => button.click());
    assert.equal(opened, 1);
    await act(async () => root.render(<JobHumanRequestPanel request={request({ current: false })} status="waiting_human" onSendMessage={() => { opened += 1; }} />));
    assert.equal(dom.window.document.querySelector("button"), null);
    assert.ok(dom.window.document.body.textContent?.includes(guidance.question));
    assert.equal(opened, 1);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("reply transport retry preserves the request revision, UUID and draft then reports saved",async()=>{
  const dom=new JSDOM("<!doctype html><div id='reply'></div>",{url:"http://127.0.0.1"});
  const replacements={window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,
    Node:dom.window.Node,IS_REACT_ACT_ENVIRONMENT:true};
  const previous=new Map(Object.keys(replacements).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const [key,value] of Object.entries(replacements)) Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  const savedMethod=api.createCanvasMessage,calls:CreateCanvasHumanMessage[]=[];
  Reflect.set(api,"createCanvasMessage",async (_canvasId:string,payload:CreateCanvasHumanMessage)=>{
    calls.push(payload);if(calls.length===1) throw new Error("保存结果未确认，请重试。");
    return {id:payload.message_id,status:"planned"};
  });
  const {createRoot}=await import("react-dom/client");
  const root=createRoot(dom.window.document.getElementById("reply")!);
  try {
    await act(async()=>root.render(<HumanContinuationReply continuation={continuation} canvasId="canvas" canReply={true}/>));
    const textarea=dom.window.document.querySelector("textarea")!;
    const setter=Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,"value")!.set!;
    await act(async()=>{setter.call(textarea,"Original authorized reference.");textarea.dispatchEvent(new dom.window.Event("input",{bubbles:true}));});
    const form=dom.window.document.querySelector("form")!;
    await act(async()=>{form.dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));});
    assert.match(dom.window.document.body.textContent!,/保存结果未确认/);
    assert.equal(textarea.value,"Original authorized reference.");
    await act(async()=>{form.dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));});
    assert.equal(calls.length,2);assert.deepEqual(calls[1],calls[0]);
    assert.deepEqual(calls[0].target,{kind:"request",request_id:continuation.id,expected_revision:0});
    assert.match(dom.window.document.body.textContent!,/回复已保存/);
    assert.equal(dom.window.document.querySelector("textarea"),null);
  } finally {
    Reflect.set(api,"createCanvasMessage",savedMethod);
    await act(async()=>root.unmount());dom.window.close();
    for(const [key,descriptor] of previous) {if(descriptor) Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
  }
});
