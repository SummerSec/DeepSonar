import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHumanMessageHubInstruction,
  evaluateHumanMessageHubDoneWithoutDecision,
  hasActivePlanObjective,
  isHumanMessageHubTrigger,
  parseJobPayloadObject,
} from "./human-message-hub.js";

test("isHumanMessageHubTrigger detects object and legacy JSON string payloads safely", () => {
  assert.equal(isHumanMessageHubTrigger({ trigger: { kind: "human_message", message_id: "m-1" } }), true);
  assert.equal(isHumanMessageHubTrigger('{"trigger":{"kind":"human_message"}}'), true);
  assert.equal(isHumanMessageHubTrigger({ trigger: { kind: "canvas_idle" } }), false);
  assert.equal(isHumanMessageHubTrigger("{bad-json"), false);
  assert.deepEqual(parseJobPayloadObject(null), {});
});

test("buildHumanMessageHubInstruction adapts guidance for concurrent workers, active Plan v2, and idle canvases", () => {
  const concurrent = buildHumanMessageHubInstruction({
    hasHumanMessages: true,
    activePlan: false,
    activeWorkers: [
      { id: "11111111-1111-4111-8111-111111111111", type: "role_run", role: "audit", status: "running", title: "审计认证模块" },
    ],
  });
  assert.match(concurrent, /ack_human_message/);
  assert.match(concurrent, /\[running\] audit：审计认证模块/);
  assert.match(concurrent, /立即并行增派新 Worker/);
  assert.match(concurrent, /不得在仍有活跃工作时提交 `complete`/);
  assert.match(concurrent, /可直接调用 `mark_job_done` 结束本轮/);

  const withPlan = buildHumanMessageHubInstruction({
    hasHumanMessages: true,
    activePlan: true,
    activeWorkers: [
      { id: "22222222-2222-4222-8222-222222222222", type: "role_run", role: "recon", status: "pending", title: "扫描接口" },
    ],
  });
  assert.match(withPlan, /活动 Plan v2/);
  assert.match(withPlan, /submit_plan/);

  const idle = buildHumanMessageHubInstruction({
    hasHumanMessages: true,
    activePlan: false,
    activeWorkers: [],
  });
  assert.match(idle, /当前画布无其他活跃工作/);
  assert.match(idle, /仍须按常规提交 `submit_hub_decision`/);
});

test("evaluateHumanMessageHubDoneWithoutDecision allows ack-only exit only when human message is acked and active work remains", async () => {
  const makeFakeDb = (opts: { total: number; ack: number; otherActive: boolean; targetJson?: unknown }) =>
    ((strings: TemplateStringsArray) => {
      const text = strings.join("");
      if (text.includes("FROM human_messages")) {
        return Promise.resolve([{ total_count: opts.total, ack_count: opts.ack }]);
      }
      if (text.includes("FROM jobs")) {
        return Promise.resolve(opts.otherActive ? [{ "?column?": 1 }] : []);
      }
      if (text.includes("FROM canvases")) {
        return Promise.resolve([{ target_json: opts.targetJson ?? {} }]);
      }
      return Promise.resolve([]);
    }) as never;

  const ordinary = await evaluateHumanMessageHubDoneWithoutDecision(
    makeFakeDb({ total: 0, ack: 0, otherActive: true }),
    { jobId: "hub-1", canvasId: "c-1", payloadJson: { trigger: { kind: "canvas_idle" } }, acknowledgedInSession: 0 },
  );
  assert.equal(ordinary.allowed, false);

  const unacked = await evaluateHumanMessageHubDoneWithoutDecision(
    makeFakeDb({ total: 1, ack: 0, otherActive: true }),
    { jobId: "hub-1", canvasId: "c-1", payloadJson: { trigger: { kind: "human_message" } }, acknowledgedInSession: 0 },
  );
  assert.equal(unacked.allowed, false);
  assert.match(unacked.reason ?? "", /ack_human_message/);

  const noActiveWork = await evaluateHumanMessageHubDoneWithoutDecision(
    makeFakeDb({ total: 1, ack: 1, otherActive: false }),
    { jobId: "hub-1", canvasId: "c-1", payloadJson: { trigger: { kind: "human_message" } }, acknowledgedInSession: 1 },
  );
  assert.equal(noActiveWork.allowed, false);
  assert.match(noActiveWork.reason ?? "", /已无其他活跃工作/);

  const allowedConcurrent = await evaluateHumanMessageHubDoneWithoutDecision(
    makeFakeDb({ total: 1, ack: 1, otherActive: true }),
    { jobId: "hub-1", canvasId: "c-1", payloadJson: { trigger: { kind: "human_message" } }, acknowledgedInSession: 1 },
  );
  assert.equal(allowedConcurrent.allowed, true);

  // Promoted non-human_message trigger carrying a bound acknowledged human message while active work runs.
  const promotedAllowed = await evaluateHumanMessageHubDoneWithoutDecision(
    makeFakeDb({ total: 1, ack: 1, otherActive: true }),
    { jobId: "hub-1", canvasId: "c-1", payloadJson: { trigger: { kind: "graph_progress" } }, acknowledgedInSession: 1 },
  );
  assert.equal(promotedAllowed.allowed, true);

  assert.equal(hasActivePlanObjective({}), false);
});
