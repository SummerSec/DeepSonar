import assert from "node:assert/strict";
import test from "node:test";
import { buildDashboardOps } from "./ops.js";

const NOW = new Date("2026-08-19T10:00:00.000+08:00");

function ops(overrides: Partial<Parameters<typeof buildDashboardOps>[0]> = {}) {
  return buildDashboardOps({
    now: NOW,
    projects: 2,
    tasks: 3,
    jobs: [
      { key: "running", count: 1 },
      { key: "waiting_human", count: 1 },
      { key: "succeeded", count: 2 },
    ],
    findingsSeverity: [{ key: "critical", count: 1 }, { key: "high", count: 1 }],
    findingsDisposition: [{ key: "open", count: 2 }],
    findingsVerify: [{ key: "pending", count: 2 }],
    coverage: { projects_with_findings: 1, tasks_with_findings: 1 },
    highRisk: [{
      id: "f-open",
      title: "开放高风险",
      severity: "critical",
      verify_status: "pending",
      disposition: "open",
      project_id: "p1",
      project_name: "登录",
      canvas_id: "c1",
      created_at: "2026-08-19T01:00:00.000Z",
    }],
    highRiskTotal: 1,
    finishedJobs: [
      {
        type: "audit",
        status: "succeeded",
        started_at: "2026-08-18T01:00:00.000Z",
        finished_at: "2026-08-18T01:10:00.000Z",
      },
      {
        type: "audit",
        status: "failed",
        started_at: "2026-08-18T02:00:00.000Z",
        finished_at: "2026-08-18T02:05:00.000Z",
      },
      {
        type: "review",
        status: "cancelled",
        started_at: "2026-08-18T03:00:00.000Z",
        finished_at: "2026-08-18T03:01:00.000Z",
      },
      {
        type: "test",
        status: "timeout",
        started_at: null,
        finished_at: "2026-08-18T04:00:00.000Z",
      },
    ],
    attemptFailures: [],
    waitingHuman: 1,
    globalCap: 4,
    ...overrides,
  });
}

test("ops snapshot labels query planes and keeps empty buckets as real zeros", () => {
  const body = ops({
    jobs: [],
    findingsSeverity: [],
    findingsDisposition: [],
    findingsVerify: [],
    finishedJobs: [],
    highRisk: [],
    highRiskTotal: 0,
    projects: 0,
    tasks: 0,
    waitingHuman: 0,
  });
  assert.deepEqual(body.query_planes, { snapshot: "current", throughput: "history" });
  assert.equal(body.calendar_timezone, "Asia/Shanghai");
  assert.equal(body.totals.jobs, 0);
  assert.equal(body.totals.findings, 0);
  assert.equal(body.findings.severity.find((item) => item.key === "critical")?.count, 0);
  assert.equal(body.jobs.throughput.success_rate, null);
  assert.equal(body.jobs.duration.avg_ms, null);
});

test("throughput treats cancelled as finished and waiting_human as neither success nor failure", () => {
  const body = ops();
  assert.equal(body.jobs.throughput.finished, 4);
  assert.equal(body.jobs.throughput.succeeded, 1);
  assert.equal(body.jobs.throughput.failed, 2);
  assert.equal(body.jobs.throughput.cancelled, 1);
  assert.equal(body.jobs.throughput.success_rate, 0.25);
  assert.equal(body.jobs.concurrency.waiting_human, 1);
  assert.equal(body.jobs.concurrency.active, 1);
  assert.equal(body.jobs.concurrency.utilization, 0.25);
});

test("#1988 concurrency active and utilization count only execution-slot statuses", () => {
  const prodCase = ops({
    jobs: [
      { key: "running", count: 4 },
      { key: "waiting_human", count: 8 },
      { key: "pending", count: 4 },
      { key: "succeeded", count: 10 },
    ],
    waitingHuman: 8,
    globalCap: 12,
  });
  assert.equal(prodCase.jobs.concurrency.active, 4);
  assert.equal(prodCase.jobs.concurrency.waiting_human, 8);
  assert.equal(prodCase.jobs.concurrency.global_cap, 12);
  assert.equal(prodCase.jobs.concurrency.utilization, 0.3333);

  const mixedSlots = ops({
    jobs: [
      { key: "claimed", count: 1 },
      { key: "provisioning", count: 2 },
      { key: "running", count: 4 },
      { key: "pending", count: 5 },
      { key: "waiting_human", count: 6 },
    ],
    waitingHuman: 6,
    globalCap: 10,
  });
  assert.equal(mixedSlots.jobs.concurrency.active, 7);
  assert.equal(mixedSlots.jobs.concurrency.waiting_human, 6);
  assert.equal(mixedSlots.jobs.concurrency.utilization, 0.7);
});

test("duration ignores Jobs that never started, and confirmed_vuln is not open high-risk", () => {
  const body = ops({
    highRisk: [
      {
        id: "f-closed",
        title: "已确认漏洞",
        severity: "critical",
        verify_status: "confirmed",
        disposition: "confirmed_vuln",
        project_id: "p1",
        project_name: "登录",
        canvas_id: "c1",
        created_at: "2026-08-19T01:00:00.000Z",
      },
    ],
    highRiskTotal: 0,
  });
  assert.equal(body.jobs.duration.count, 3);
  assert.equal(body.jobs.duration.avg_ms, Math.round((600_000 + 300_000 + 60_000) / 3));
  assert.deepEqual(body.findings.open_high_risk.items, []);
  assert.deepEqual(body.jobs.failure_reasons, [], "作业错误原文和取消状态不作为失败执行的原因");
  assert.deepEqual(body.jobs.manual_recovery, { manual_rerun: 0, recovered: 0, ratio: null });
});

test("人工恢复比例只统计来源明确且下一次执行成功的失败记录", () => {
  const { jobs } = ops({ attemptFailures: [
    { failure_code: "sandbox_start_failed", recovery: "manual_rerun", recovered: true, count: 1 },
    { failure_code: "sandbox_start_failed", recovery: "manual_rerun", recovered: false, count: 2 },
    { failure_code: "provision_retry", recovery: "auto_provision_retry", recovered: true, count: 3 },
    { failure_code: "pi_stream_truncated", recovery: "auto_retry", recovered: true, count: 1 },
    { failure_code: "pi_stream_truncated", recovery: "auto_retry", recovered: false, count: 1 },
    { failure_code: "egress_port_conflict", recovery: "unknown", recovered: false, count: 1 },
    { failure_code: "timeout", recovery: "none", recovered: false, count: 1 },
  ] });
  assert.deepEqual(jobs.manual_recovery, { manual_rerun: 1, recovered: 5, ratio: 0.2 });
  assert.deepEqual(jobs.failure_reasons, [
    { key: "provision_retry", count: 3 }, { key: "sandbox_start_failed", count: 3 },
    { key: "pi_stream_truncated", count: 2 }, { key: "egress_port_conflict", count: 1 }, { key: "timeout", count: 1 },
  ]);
});

test("unlimited global quota has no utilization denominator", () => {
  const result = ops({ globalCap: null });
  assert.equal(result.jobs.concurrency.global_cap, null);
  assert.equal(result.jobs.concurrency.utilization, null);
});

test("vulnology summary passes through read-only counts without altering finding totals", () => {
  const result = ops({
    vulnology: {
      total: 5,
      proved: 2,
      rejected: 1,
      deduction_only: 1,
      unavailable: 1,
      would_block: 2,
      blocking: 1,
    },
  });
  assert.equal(result.totals.findings, 2);
  assert.deepEqual(result.findings.vulnology, {
    total: 5,
    proved: 2,
    rejected: 1,
    deduction_only: 1,
    unavailable: 1,
    would_block: 2,
    blocking: 1,
  });
});

test("#2011 ops totals expose secondary below-threshold and excluded counts without inflating active findings", () => {
  const result = ops({
    belowThresholdFindings: 3,
    excludedOrArchivedFindings: 2,
  });
  assert.equal(result.totals.findings, 2);
  assert.equal(result.totals.below_threshold_findings, 3);
  assert.equal(result.totals.excluded_or_archived_findings, 2);
});
