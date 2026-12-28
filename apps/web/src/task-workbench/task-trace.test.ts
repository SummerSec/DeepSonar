import assert from "node:assert/strict";
import test from "node:test";
import { projectTaskTrace, taskTraceDigest } from "./task-trace";

test("trace keeps intent → report order with digest and timestamps", () => {
  const created = "2026-09-10T08:00:00.000Z";
  const rows = projectTaskTrace({
    objective: "确认登录绕过",
    createdAt: created,
    jobs: [
      { id: "hub-1", type: "hub_reason", status: "succeeded", role_name: "hub", created_at: "2026-09-10T08:05:00.000Z" },
      { id: "job-1", type: "review", status: "running", role_name: "review", created_at: "2026-09-10T08:10:00.000Z" },
    ],
    facts: [{ id: "fact-1", verification_status: "verified", created_at: "2026-09-10T08:12:00.000Z" }],
    findings: [{ id: "find-1", verify_status: "confirmed", created_at: "2026-09-10T08:15:00.000Z" }],
    report: { id: "rep-1", version: 3, status: "succeeded", generated_at: "2026-09-10T09:00:00.000Z" },
    lifecycleLabel: "进行中",
    lifecycleReason: "仍有 1 个活动运行",
  });

  assert.deepEqual(rows.map((row) => row.kind), ["intent", "plan", "capability", "run", "evidence", "decision", "report"]);
  assert.equal(rows[0]?.title, "确认登录绕过");
  assert.equal(rows[0]?.digest, null);
  assert.ok(rows[1]?.source_refs.includes("job:hub-1"));
  assert.ok(rows[1]?.digest);
  assert.equal(rows[1]?.digest, taskTraceDigest(["job:hub-1"], "2026-09-10T08:05:00.000Z"));
  assert.match(rows[2]?.title ?? "", /review/);
  assert.equal(rows[6]?.title, "报告 v3");
  assert.equal(rows[6]?.created_at, "2026-09-10T09:00:00.000Z");
  assert.equal(rows[5]?.reason, "仍有 1 个活动运行");
});

test("empty trace still emits the pipeline without inventing a report success", () => {
  const rows = projectTaskTrace({
    objective: "  ",
    createdAt: "2026-09-11T00:00:00.000Z",
  });
  assert.equal(rows.length, 7);
  assert.equal(rows[6]?.status, "none");
  assert.equal(rows[3]?.status, "pending");
  assert.equal(rows[0]?.title, "任务目标");
});

test("trace projects Plan v2 autonomous DAG, user attestation gate, and stopped state", () => {
  const autoRunning = projectTaskTrace({
    objective: "审计认证链路",
    createdAt: "2026-12-13T10:00:00.000Z",
    targetJson: {
      plan_objective: {
        v: 1,
        objective_id: "11111111-1111-4111-8111-111111111111",
        revision: "1",
        origin: "scheduler_default",
        require_operator_attestation: false,
        budget: { max_tasks: 60, max_rounds: 12, max_no_progress_rounds: 2, max_parallel_tasks: 6 },
        status: "active",
        updated_at: "2026-12-13T10:01:00.000Z",
      },
      plan_execution: {
        v: 1,
        plan_job_id: "hub-plan-1",
        route_revision: "1",
        lifetime_tasks_dispatched: 2,
        stop_reason: null,
        last_progress_at: "2026-12-13T10:05:00.000Z",
      },
    },
  });
  assert.equal(autoRunning[1]?.title, "Plan v2（Hub 自主 DAG · 路线 r1 · 派发 2/60）");
  assert.equal(autoRunning[1]?.status, "running");
  assert.deepEqual(autoRunning[1]?.source_refs, ["job:hub-plan-1", "plan_objective:11111111-1111-4111-8111-111111111111"]);

  const userCompleted = projectTaskTrace({
    objective: "用户验收计划",
    createdAt: "2026-12-13T10:00:00.000Z",
    targetJson: {
      plan_objective: {
        v: 1,
        objective_id: "22222222-2222-4222-8222-222222222222",
        revision: "2",
        origin: "user",
        require_operator_attestation: true,
        budget: { max_tasks: 8, max_rounds: 4, max_no_progress_rounds: 2, max_parallel_tasks: 2 },
        status: "completed",
        updated_at: "2026-12-13T10:10:00.000Z",
      },
      plan_execution: {
        v: 1,
        plan_job_id: "hub-plan-2",
        route_revision: "2",
        lifetime_tasks_dispatched: 4,
        stop_reason: "complete",
        stopped_at: "2026-12-13T10:15:00.000Z",
      },
    },
  });
  assert.equal(userCompleted[1]?.title, "Plan v2（用户目标 · 需人工验签 · 路线 r2 · 派发 4/8）");
  assert.equal(userCompleted[1]?.status, "succeeded");
  assert.match(userCompleted[1]?.reason ?? "", /等待操作员判据签收/);

  const stopped = projectTaskTrace({
    objective: "遇错停止",
    createdAt: "2026-12-13T10:00:00.000Z",
    targetJson: {
      plan_objective: { origin: "scheduler_default", require_operator_attestation: false, status: "stopped" },
      plan_execution: { route_revision: "1", lifetime_tasks_dispatched: 1, stop_reason: "missing_output" },
    },
  });
  assert.equal(stopped[1]?.status, "failed");
  assert.equal(stopped[1]?.reason, "停止原因：前置子任务缺少留存输出");
  assert.doesNotMatch(stopped[1]?.reason ?? "", /missing_output/);
});
