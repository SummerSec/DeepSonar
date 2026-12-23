import assert from "node:assert/strict";
import test from "node:test";
import { STDIN_CLOSED_BEFORE_WRITE_CODE, StdinClosedBeforeWriteError } from "@deepsonar/runtime-sandbox";
import {
  CANVAS_BROADCAST_PREVIEW_MAX_CHARS,
  compactCanvasBroadcastPreview,
  deliverCanvasMessage,
  formatCanvasBroadcastMessage,
  shouldSkipCanvasBroadcastForTarget,
} from "./canvas-updates.js";

test("Canvas 投递只在 send 成功后提交 injected", async () => {
  const order: string[] = [];
  const status = await deliverCanvasMessage({
    send: async () => { order.push("send"); },
    settleInjected: async () => { order.push("injected"); },
    settleUnknown: async () => { order.push("unknown"); },
  });
  assert.equal(status, "injected");
  assert.deepEqual(order, ["send", "injected"]);
});

test("Canvas 发送成功但状态提交失败时只记 unknown 且不重发", async () => {
  const order: string[] = [];
  let sends = 0;
  const status = await deliverCanvasMessage({
    send: async () => { sends += 1; order.push("send"); },
    settleInjected: async () => { order.push("injected"); throw new Error("提交确认失败"); },
    settleUnknown: async () => { order.push("unknown"); },
  });
  assert.equal(status, "unknown");
  assert.equal(sends, 1);
  assert.deepEqual(order, ["send", "injected", "unknown"]);
});

test("Canvas 发送失败时不写 injected 并进入 unknown", async () => {
  const order: string[] = [];
  const status = await deliverCanvasMessage({
    send: async () => { order.push("send"); throw new Error("发送结果未知"); },
    settleInjected: async () => { order.push("injected"); },
    settleNotSent: async () => { order.push("not_sent"); },
    settleUnknown: async () => { order.push("unknown"); },
  });
  assert.equal(status, "unknown");
  assert.deepEqual(order, ["send", "unknown"]);
});

test("#1671 Canvas 写前 stdin 已关闭时结算为 failed(not_sent)，发后或落库失败仍守住 unknown", async () => {
  const order: string[] = [];
  const status = await deliverCanvasMessage({
    send: async () => { order.push("send"); throw new StdinClosedBeforeWriteError(); },
    settleInjected: async () => { order.push("injected"); },
    settleNotSent: async (reason) => { order.push(`not_sent:${reason}`); },
    settleUnknown: async () => { order.push("unknown"); },
  });
  assert.equal(status, "failed");
  assert.deepEqual(order, ["send", "not_sent:stdin_closed_before_write"]);

  const fallbackOrder: string[] = [];
  const fallbackStatus = await deliverCanvasMessage({
    send: async () => { fallbackOrder.push("send"); throw new StdinClosedBeforeWriteError(); },
    settleInjected: async () => { fallbackOrder.push("injected"); },
    settleNotSent: async () => { fallbackOrder.push("not_sent"); throw new Error("db failed"); },
    settleUnknown: async () => { fallbackOrder.push("unknown"); },
  });
  assert.equal(fallbackStatus, "unknown");
  assert.deepEqual(fallbackOrder, ["send", "not_sent", "unknown"]);

  const postSendOrder: string[] = [];
  const postSendStatus = await deliverCanvasMessage({
    send: async () => { postSendOrder.push("send"); },
    settleInjected: async () => { postSendOrder.push("injected"); throw new StdinClosedBeforeWriteError(); },
    settleNotSent: async () => { postSendOrder.push("not_sent"); },
    settleUnknown: async () => { postSendOrder.push("unknown"); },
  });
  assert.equal(postSendStatus, "unknown");
  assert.deepEqual(postSendOrder, ["send", "injected", "unknown"]);

  // #1671 [P2]: 带相同 code 与 externalEffect 字段的普通 Error 不得被误认为写前证明，必须保持 unknown 且不重放。
  const forgedOrder: string[] = [];
  let forgedSends = 0;
  const forgedStatus = await deliverCanvasMessage({
    send: async () => {
      forgedSends += 1;
      forgedOrder.push("send");
      throw Object.assign(new Error("agent stdin 已关闭，无法追加消息"), {
        code: STDIN_CLOSED_BEFORE_WRITE_CODE,
        externalEffect: false,
      });
    },
    settleInjected: async () => { forgedOrder.push("injected"); },
    settleNotSent: async () => { forgedOrder.push("not_sent"); },
    settleUnknown: async () => { forgedOrder.push("unknown"); },
  });
  assert.equal(forgedStatus, "unknown");
  assert.equal(forgedSends, 1);
  assert.deepEqual(forgedOrder, ["send", "unknown"]);
});

test("跨角色画布广播显式标注 source_role 并区分线索交接与同角色去重", () => {
  const message = formatCanvasBroadcastMessage({
    nodeId: "node-1",
    nodeType: "fact",
    title: "新入口 workflow.tesla.cn",
    sourceJobId: "job-explore",
    sourceRole: "explore",
    targetRole: "audit",
    createdAt: "2026-12-13T05:51:16.000Z",
    preview: '{"description":"Spring Boot"}',
  });
  assert.match(message, /^\[DeepSonar 画布增量通知\]/);
  assert.match(message, /同一任务的 explore Worker 刚提交了一条新的 fact/);
  assert.match(message, /来源角色（explore）与你当前角色（audit）不同/);
  assert.match(message, /不代表你的职责已由对方覆盖/);
  assert.match(message, /\nsource_role: explore\n/);
  assert.match(message, /\nsource_job_id: job-explore\n/);
});

test("同角色或缺少角色时画布广播保持去重提示并清理控制字符", () => {
  const sameRole = formatCanvasBroadcastMessage({
    nodeId: "node-2",
    nodeType: "finding",
    title: "SQLi",
    sourceJobId: "job-audit-1",
    sourceRole: "audit",
    targetRole: "audit",
    createdAt: "2026-12-13T05:52:00.000Z",
    preview: "{}",
  });
  assert.match(sameRole, /同一任务的 audit Worker 刚提交了一条新的 finding/);
  assert.match(sameRole, /避免重复上报。/);
  assert.doesNotMatch(sameRole, /来源角色（audit）与你当前角色/);
  assert.match(sameRole, /\nsource_role: audit\n/);

  const unknownRole = formatCanvasBroadcastMessage({
    nodeId: "node-3",
    nodeType: "fact",
    title: "标题\n换行",
    sourceJobId: "job-x",
    sourceRole: null,
    targetRole: "audit",
    createdAt: "2026-12-13T05:53:00.000Z",
    preview: "{}",
  });
  assert.match(unknownRole, /同一任务的 其他 Worker 刚提交了一条新的 fact/);
  assert.match(unknownRole, /\ntitle: 标题 换行\n/);
  assert.match(unknownRole, /\nsource_role: 未知\n/);
});

test("A-T2: compactCanvasBroadcastPreview compresses 6KB payloads into bounded structured summaries and strips secrets", () => {
  const hugeFindingBody = {
    severity: "high",
    location: "apps/api/src/auth/reset.ts:88",
    rule_id: "AUTH-RESET-REPLAY",
    verify_status: "pending",
    summary: "重置令牌成功使用后未失效，可重放修改密码。" + "详细栈追踪与大段证据内容".repeat(400),
    api_key: "sk-secret-must-never-appear-in-broadcast",
    authorization: "Bearer secret-token",
    huge_raw_dump: "A".repeat(6_000),
  };
  const preview = compactCanvasBroadcastPreview({
    nodeId: "11111111-1111-4111-8111-111111111111",
    nodeType: "finding",
    bodyJson: hugeFindingBody,
  });
  assert.ok(
    preview.length <= CANVAS_BROADCAST_PREVIEW_MAX_CHARS,
    `finding preview (${preview.length}) must stay <= ${CANVAS_BROADCAST_PREVIEW_MAX_CHARS}`,
  );
  const parsed = JSON.parse(preview) as Record<string, unknown>;
  assert.equal(parsed.severity, "high");
  assert.equal(parsed.location, "apps/api/src/auth/reset.ts:88");
  assert.equal(parsed.rule_id, "AUTH-RESET-REPLAY");
  assert.equal(parsed.truncated, true);
  assert.match(String(parsed.detail_hint ?? ""), /graph_query\(kind="node"/);
  assert.equal(preview.includes("sk-secret"), false);
  assert.equal(preview.includes("Bearer secret-token"), false);

  // verification Fact 保留精简 verification 字段且严格受 480 字符上限约束
  const hugeFactBody = {
    location: "src/order/pay.ts:120",
    verification_status: "verified",
    description: "复现支付回调签名绕过，完整请求响应如下：" + "X".repeat(6_000),
    verification: {
      finding_id: "22222222-2222-4222-8222-222222222222",
      evidence_kind: "test",
      outcome: "supports",
      subject_revision: "app@deadbeef",
      steps: Array.from({ length: 20 }, (_, i) => `step-${i}-${"y".repeat(200)}`),
    },
    password: "do-not-leak-password",
  };
  const factPreview = compactCanvasBroadcastPreview({
    nodeId: "33333333-3333-4333-8333-333333333333",
    nodeType: "fact",
    bodyJson: hugeFactBody,
  });
  assert.ok(factPreview.length <= CANVAS_BROADCAST_PREVIEW_MAX_CHARS);
  const parsedFact = JSON.parse(factPreview) as Record<string, unknown>;
  assert.deepEqual(parsedFact.verification, {
    finding_id: "22222222-2222-4222-8222-222222222222",
    evidence_kind: "test",
    outcome: "supports",
    subject_revision: "app@deadbeef",
  });
  assert.equal(factPreview.includes("do-not-leak-password"), false);

  // formatCanvasBroadcastMessage 同样对超长 preview 施加硬上限
  const formatted = formatCanvasBroadcastMessage({
    nodeId: "node-huge",
    nodeType: "fact",
    title: "大体积事实",
    sourceJobId: "job-1",
    sourceRole: "explore",
    targetRole: "audit",
    createdAt: "2026-12-23T00:00:00.000Z",
    preview: "Z".repeat(6_000),
  });
  const dataLine = formatted.split("\ndata: ")[1] ?? "";
  assert.equal(dataLine.length, CANVAS_BROADCAST_PREVIEW_MAX_CHARS);

  // N=6 并发 Worker × M=10 条 6KB 节点时总广播数据量相对原始 6KB 方案压降 >85%
  const rawTotalBytes = 6 * 5 * 10 * 6_000;
  const compactTotalBytes = 6 * 5 * 10 * preview.length;
  assert.ok(compactTotalBytes < rawTotalBytes * 0.15);
});

test("A-T2: blind-verify guard skips broadcasting maker findings to verify/system subscribers", () => {
  assert.equal(
    shouldSkipCanvasBroadcastForTarget({ nodeType: "finding", targetRole: "review", targetRoleKind: "role" }),
    true,
  );
  assert.equal(
    shouldSkipCanvasBroadcastForTarget({ nodeType: "finding", targetRole: "verify", targetRoleKind: "system" }),
    true,
  );
  assert.equal(
    shouldSkipCanvasBroadcastForTarget({ nodeType: "finding", targetRole: "verify_finding", targetRoleKind: "system" }),
    true,
  );
  assert.equal(
    shouldSkipCanvasBroadcastForTarget({ nodeType: "finding", targetRole: "report", targetRoleKind: "system" }),
    true,
  );
  assert.equal(
    shouldSkipCanvasBroadcastForTarget({ nodeType: "finding", targetRole: "audit", targetRoleKind: "role" }),
    false,
  );
  assert.equal(
    shouldSkipCanvasBroadcastForTarget({ nodeType: "fact", targetRole: "review", targetRoleKind: "role" }),
    false,
  );
  assert.equal(
    shouldSkipCanvasBroadcastForTarget({ nodeType: "fact", targetRole: "verify", targetRoleKind: "system" }),
    false,
  );
});
