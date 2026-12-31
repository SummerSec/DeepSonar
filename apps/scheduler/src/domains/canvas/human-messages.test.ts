import assert from "node:assert/strict";
import test from "node:test";
import { STDIN_CLOSED_BEFORE_WRITE_CODE, StdinClosedBeforeWriteError } from "@deepsonar/runtime-sandbox";
import { AckHumanMessagePayload, resolvePlatformTools } from "@deepsonar/shared-types";
import { readFileSync } from "node:fs";
import {
  canIgnoreHumanNode,
  canSettleHumanMessageNotSent,
  classifyHubWakeBlocker,
  HUMAN_IGNORE_CONTINUE_HINT,
  humanIgnoreBodyPatch,
  humanMessageWorkspacePath,
  isAlreadyIgnoredHumanNode,
  resolveHumanMessageFailureStatus,
  safeHumanMessageFilename,
} from "./human-messages.js";
import { actorHasScope, requiredScopeForRoute, type Actor } from "../../auth.js";

test("human message attachment paths remain inside the scheduler-owned inbox", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  assert.equal(safeHumanMessageFilename("../../报告 final?.txt"), "_final_.txt");
  assert.equal(
    humanMessageWorkspacePath(id, "../../payload.bin"),
    `/workspace/.deepsonar/inbox/${id}/payload.bin`,
  );
  assert.doesNotMatch(humanMessageWorkspacePath(id, "../x"), /\/\.\.\//u);
});

test("acknowledgement contract is strict and cannot be disabled per role", () => {
  const messageId = "22222222-2222-4222-8222-222222222222";
  assert.deepEqual(AckHumanMessagePayload.parse({ message_id: messageId, summary: "已纳入当前工作" }), {
    message_id: messageId,
    summary: "已纳入当前工作",
  });
  assert.equal(AckHumanMessagePayload.safeParse({ message_id: messageId, extra: true }).success, false);
  assert.equal(AckHumanMessagePayload.safeParse({ message_id: messageId, summary: "x".repeat(501) }).success, false);
  assert.ok(resolvePlatformTools("audit", "role", { ack_human_message: false }).includes("ack_human_message"));
});

test("human message routes use task read/write scopes", () => {
  assert.equal(requiredScopeForRoute("GET", "/canvases/:id/messages"), "tasks:read");
  assert.equal(requiredScopeForRoute("POST", "/canvases/:id/messages"), "tasks:write");
  assert.equal(requiredScopeForRoute("POST", "/canvases/:id/human-nodes/:nodeId/ignore"), "jobs:control");
});

test("human replies reference a versioned request and ignore cannot enqueue execution", () => {
  const source = readFileSync(new URL("./human-messages.ts", import.meta.url), "utf8");
  assert.match(source, /HUMAN_REQUEST_REFERENCE_REQUIRED/);
  assert.match(source, /HUMAN_REPLY_REQUIRED/);
  assert.match(source, /pumpHumanContinuations/);
  assert.match(source, /isStdinClosedBeforeWriteError/);
  assert.match(source, /delivery_status:\s*"not_sent",\s*external_effect:\s*false,\s*reason:\s*"stdin_closed_before_write"/);
  assert.doesNotMatch(source, /async function resumeWaitingHumanJob/);
  assert.match(source, /const storedSummary = summary === undefined \? null : fitPostgresText\(summary, 500\);/);
  assert.match(source, /payload_json:\s*\{\s*message_id:\s*messageId,\s*summary:\s*storedSummary\s*\}/);
  assert.match(source, /ack_summary=\$\{storedSummary\}/);
});

test("only open human nodes can be ignored and ignored is a terminal resolution", () => {
  assert.equal(canIgnoreHumanNode({ node_type: "human", status: "open" }), true);
  assert.equal(canIgnoreHumanNode({ node_type: "human", status: null }), true);
  assert.equal(canIgnoreHumanNode({ node_type: "human", status: "acknowledged" }), false);
  assert.equal(canIgnoreHumanNode({ node_type: "intent", status: "open" }), false);
  assert.equal(isAlreadyIgnoredHumanNode({ status: "ignored" }), true);
  assert.equal(isAlreadyIgnoredHumanNode({ status: "open", body_json: { resolution: "ignored" } }), true);
  assert.equal(canIgnoreHumanNode({ node_type: "human", status: "ignored" }), false);
  assert.equal(canIgnoreHumanNode({ node_type: "human", status: "expired" }), false);
  assert.equal(canIgnoreHumanNode({ node_type: "human", status: "open", body_json: { resolution: "expired" } }), false);
  const patch = humanIgnoreBodyPatch("2026-08-21T00:00:00.000Z", "alice");
  assert.equal(patch.resolution, "ignored");
  assert.equal(patch.instruction, HUMAN_IGNORE_CONTINUE_HINT);
  assert.match(HUMAN_IGNORE_CONTINUE_HINT, /不要再次为同一事项调用 request_human/);
});

test("attachment messages accept assets read, management, or admin authority", () => {
  const actor = (scopes: string[]): Actor => ({ type: "api_token", id: "token", name: "test", projectId: null, scopes });
  assert.equal(actorHasScope(actor(["tasks:write"]), "assets:read"), false);
  assert.equal(actorHasScope(actor(["assets:read"]), "assets:read"), true);
  assert.equal(actorHasScope(actor(["assets:manage"]), "assets:read"), true);
  assert.equal(actorHasScope(actor(["admin"]), "assets:read"), true);
});

test("human messages link created human nodes into the canvas edge graph", () => {
  const source = readFileSync(new URL("./human-messages.ts", import.meta.url), "utf8");
  assert.match(source, /node_type IN \('job','intent'\)/);
  assert.match(source, /INSERT INTO canvas_edges \(canvas_id, from_node_id, to_node_id, edge_type\)/);
  assert.match(source, /incomingSourceId.*humanNodeId.*'next'/);
  assert.match(source, /canvas_paused:\s*true/);
});

test("hub wake blockers classify archived, finished, exhausted budget, and fallback states as explicit 409 reasons", () => {
  assert.equal(
    classifyHubWakeBlocker({ canvasStatus: "archived", rootStatus: "running", succeededHubRounds: 0, maxHubRounds: 10 }).code,
    "HUB_WAKE_CANVAS_ARCHIVED",
  );
  for (const rootStatus of ["analysis_complete", "reporting", "succeeded"]) {
    assert.equal(
      classifyHubWakeBlocker({ canvasStatus: "active", rootStatus, succeededHubRounds: 1, maxHubRounds: 10 }).code,
      "HUB_WAKE_TASK_FINISHED",
    );
  }
  assert.equal(
    classifyHubWakeBlocker({ canvasStatus: "active", rootStatus: "running", succeededHubRounds: 5, maxHubRounds: 5 }).code,
    "HUB_WAKE_BUDGET_EXHAUSTED",
  );
  assert.equal(
    classifyHubWakeBlocker({ canvasStatus: "active", rootStatus: "running", succeededHubRounds: 99, maxHubRounds: 0 }).code,
    "HUB_WAKE_UNAVAILABLE",
  );
});

test("classifyHubWakeBlocker maps archived, finished, and budget-exhausted tasks to explicit 409 codes", () => {
  assert.equal(
    classifyHubWakeBlocker({ canvasStatus: "archived", rootStatus: "running", succeededHubRounds: 0, maxHubRounds: 5 }).code,
    "HUB_WAKE_CANVAS_ARCHIVED",
  );
  assert.equal(
    classifyHubWakeBlocker({ canvasStatus: "active", rootStatus: "analysis_complete", succeededHubRounds: 1, maxHubRounds: 5 }).code,
    "HUB_WAKE_TASK_FINISHED",
  );
  assert.equal(
    classifyHubWakeBlocker({ canvasStatus: "active", rootStatus: "succeeded", succeededHubRounds: 1, maxHubRounds: 5 }).code,
    "HUB_WAKE_TASK_FINISHED",
  );
  assert.equal(
    classifyHubWakeBlocker({ canvasStatus: "active", rootStatus: "running", succeededHubRounds: 5, maxHubRounds: 5 }).code,
    "HUB_WAKE_BUDGET_EXHAUSTED",
  );
  assert.equal(
    classifyHubWakeBlocker({ canvasStatus: "active", rootStatus: "running", succeededHubRounds: 1, maxHubRounds: 0 }).code,
    "HUB_WAKE_UNAVAILABLE",
  );
});

test("dual-mode Hub resume validates source, conflicts active Hub, checks idempotency, and audits hub_mode", () => {
  const service = readFileSync(new URL("./human-messages.ts", import.meta.url), "utf8");
  const routes = readFileSync(new URL("./routes.ts", import.meta.url), "utf8");
  assert.match(routes, /hub_mode:\s*z\.enum\(\["auto", "fresh", "resume"\]\)\.optional\(\)/);
  assert.match(routes, /resume_from_job_id:\s*z\.string\(\)\.uuid\(\)\.optional\(\)/);
  assert.match(routes, /hub_resume_mode/);
  assert.match(service, /HUB_RESUME_SOURCE_REQUIRED/);
  assert.match(service, /HUB_RESUME_MODE_CONFLICT/);
  assert.match(service, /HUB_RESUME_CONFLICT_ACTIVE_HUB/);
  assert.match(service, /HUB_RESUME_SOURCE_INVALID/);
  assert.match(service, /existingResumeJobId === requestedResumeJobId && existingHubMode === requestedHubMode/);
});

test("parallel_dispatch authorization is explicit, idempotency-checked, audited, and never applied to ordinary messages", () => {
  const service = readFileSync(new URL("./human-messages.ts", import.meta.url), "utf8");
  const routes = readFileSync(new URL("./routes.ts", import.meta.url), "utf8");
  assert.match(routes, /parallel_dispatch:\s*z\.boolean\(\)\.optional\(\)/);
  assert.match(routes, /parallel_dispatch:\s*body\.target\.kind === "hub" && body\.target\.parallel_dispatch === true/);
  assert.match(service, /existingParallelDispatch === parallelDispatch/);
  assert.match(service, /if \(parallelDispatch && String\(targetJob\.status\) === "pending"\)/);
  assert.match(service, /parallel_dispatch_authorized/);
  assert.doesNotMatch(service, /human_message_attached/);
});

test("#1671 canSettleHumanMessageNotSent requires zero attachments, unsent state, and an unforgeable host proof", () => {
  const genuine = new StdinClosedBeforeWriteError();
  const forged = Object.assign(new Error("agent stdin 已关闭，无法追加消息"), {
    code: STDIN_CLOSED_BEFORE_WRITE_CODE,
    externalEffect: false,
  });

  assert.equal(
    canSettleHumanMessageNotSent({
      sendingAttemptId: "attempt-1",
      sent: false,
      attachmentCount: 0,
      workspaceAttachmentWriteStarted: false,
      error: genuine,
    }),
    true,
  );
  assert.equal(
    canSettleHumanMessageNotSent({
      sendingAttemptId: "attempt-1",
      sent: false,
      attachmentCount: 1,
      workspaceAttachmentWriteStarted: true,
      error: genuine,
    }),
    false,
    "已向运行工作区写入附件后不得声称 external_effect=false",
  );
  assert.equal(
    canSettleHumanMessageNotSent({
      sendingAttemptId: "attempt-1",
      sent: false,
      attachmentCount: 1,
      workspaceAttachmentWriteStarted: false,
      error: genuine,
    }),
    false,
  );
  assert.equal(
    canSettleHumanMessageNotSent({
      sendingAttemptId: "attempt-1",
      sent: false,
      attachmentCount: 0,
      workspaceAttachmentWriteStarted: true,
      error: genuine,
    }),
    false,
  );
  assert.equal(
    canSettleHumanMessageNotSent({
      sendingAttemptId: "attempt-1",
      sent: true,
      attachmentCount: 0,
      workspaceAttachmentWriteStarted: false,
      error: genuine,
    }),
    false,
  );
  assert.equal(
    canSettleHumanMessageNotSent({
      sendingAttemptId: "attempt-1",
      sent: false,
      attachmentCount: 0,
      workspaceAttachmentWriteStarted: false,
      error: forged,
    }),
    false,
    "携带相同字段的普通 Error 不得绕过宿主写前证明",
  );
  assert.deepEqual(
    resolveHumanMessageFailureStatus({
      sendingAttemptId: undefined,
      sent: false,
      attachmentCount: 1,
      workspaceAttachmentWriteStarted: true,
      error: new Error("attachment write failed before ledger"),
    }),
    { status: "unknown", preWriteClosed: false },
    "一旦开始向工作区写附件，即使建账前失败也不得降级为普通 failed",
  );
  assert.deepEqual(
    resolveHumanMessageFailureStatus({
      sendingAttemptId: undefined,
      sent: false,
      attachmentCount: 1,
      workspaceAttachmentWriteStarted: false,
      error: new Error("目标 Job 的活动 Attempt 已结束"),
    }),
    { status: "failed", preWriteClosed: false },
    "未开始写附件且建账失败时无外部副作用，可保留 failed",
  );

  const source = readFileSync(new URL("./human-messages.ts", import.meta.url), "utf8");
  const beginIdx = source.indexOf("await beginEffect(");
  const writeIdx = source.indexOf("await activeControl.writeWorkspaceFile(");
  assert.ok(beginIdx > 0 && writeIdx > beginIdx, "必须先写入 effect_pending 账本再向运行工作区写入附件");
});
