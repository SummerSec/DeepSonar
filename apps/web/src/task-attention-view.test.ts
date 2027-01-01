import assert from "node:assert/strict";
import test from "node:test";
import type { CanvasSummary } from "./api";
import {
  applyTaskAttentionUrlState,
  classifyTaskAttention,
  partitionTasksByAttention,
  readTaskAttentionUrlState,
  shouldAutoBypassTaskFocus,
} from "./task-attention-view";

const NOW = Date.parse("2026-12-28T08:00:00.000Z");

function makeCanvas(id: string, overrides: Partial<CanvasSummary> = {}): CanvasSummary {
  return {
    id,
    title: id,
    target_json: { kind: "standard" },
    created_at: "2026-12-27T08:00:00.000Z",
    status: "active",
    archived_at: null,
    started_at: "2026-12-27T08:01:00.000Z",
    ended_at: "2026-12-27T08:20:00.000Z",
    job_count: 1,
    active_count: 0,
    execution_active_count: 0,
    pending_count: 0,
    has_running_job: false,
    execution_state: "paused",
    root_status: "succeeded",
    report_status: null,
    finding_count: 0,
    confirmed_count: 0,
    last_job_id: `job-${id}`,
    last_job_status: "succeeded",
    last_job_priority: 0,
    last_job_at: "2026-12-27T08:20:00.000Z",
    last_terminal_job_id: null,
    last_terminal_job_status: null,
    ...overrides,
  };
}

test("#1940 平台异常/未结算副作用/等待人工/运行中任务永不被 7 天窗口或折叠隐藏", () => {
  const oldBase = {
    created_at: "2026-11-01T00:00:00.000Z",
    started_at: "2026-11-01T00:01:00.000Z",
    ended_at: "2026-11-01T01:00:00.000Z",
    last_job_at: "2026-11-01T01:00:00.000Z",
  };
  assert.equal(classifyTaskAttention(makeCanvas("running", { ...oldBase, active_count: 1, has_running_job: true, ended_at: null }), NOW), "urgent");
  assert.equal(classifyTaskAttention(makeCanvas("human-open", { ...oldBase, open_human_request_count: 1 }), NOW), "urgent");
  assert.equal(classifyTaskAttention(makeCanvas("recovery", { ...oldBase, platform_recovery_wait_count: 1 }), NOW), "urgent");
  assert.equal(classifyTaskAttention(makeCanvas("unsettled", {
    ...oldBase,
    unfinished_diagnostic: {
      kind: "unsettled_effect",
      last_progress_source: "effect",
      stop_reason: "存在未结算外部副作用",
      blocker: "effect_pending",
      available_actions: [],
      owner: "platform",
      missing_evidence: null,
      created_vs_finished_diverged: false,
      last_terminal_job_id: null,
      last_terminal_job_status: null,
      last_created_job_id: null,
      last_created_job_status: null,
      read_only: true,
      authorizes_retry: false,
    },
  }), NOW), "urgent");
  assert.equal(classifyTaskAttention(makeCanvas("interrupted", { ...oldBase, execution_state: "running", root_status: "active", last_terminal_job_status: "orphan" }), NOW), "urgent");
});

test("#1940 partitionTasksByAttention 精准区分近期有结果、无发现、仅待验证与 7 天前历史", () => {
  const partition = partitionTasksByAttention([
    makeCanvas("urgent-run", { active_count: 1, has_running_job: true, ended_at: null }),
    makeCanvas("confirmed-open", { finding_count: 2, confirmed_count: 2, confirmed_open_count: 1 }),
    makeCanvas("confirmed-all-archived", { finding_count: 2, confirmed_count: 2, confirmed_open_count: 0, needs_human_finding_count: 0, succeeded_report_count: 0 }),
    makeCanvas("needs-human-finding", { finding_count: 1, confirmed_count: 0, confirmed_open_count: 0, needs_human_finding_count: 1 }),
    makeCanvas("succeeded-report", { report_status: "succeeded", succeeded_report_count: 1 }),
    makeCanvas("recent-empty", { finding_count: 0 }),
    makeCanvas("recent-pending", { finding_count: 3, confirmed_count: 0, confirmed_open_count: 0 }),
    makeCanvas("old-done", {
      created_at: "2026-12-01T00:00:00.000Z",
      ended_at: "2026-12-01T01:00:00.000Z",
      last_job_at: "2026-12-01T01:00:00.000Z",
      finding_count: 5,
      confirmed_count: 2,
      confirmed_open_count: 2,
    }),
  ], NOW);

  assert.deepEqual(partition.primary.map((c) => c.id), ["urgent-run", "confirmed-open", "needs-human-finding", "succeeded-report"]);
  assert.deepEqual(partition.recentNoFindings.map((c) => c.id), ["recent-empty"]);
  assert.deepEqual(partition.recentPendingOnly.map((c) => c.id), ["confirmed-all-archived", "recent-pending"]);
  assert.deepEqual(partition.olderHistory.map((c) => c.id), ["old-done"]);
  assert.equal(partition.urgentCount, 1);
  assert.equal(partition.recentWithResultsCount, 3);
  assert.equal(partition.foldedCount, 4);
});

test("#1940 任务 URL 状态读写与旁路规则", () => {
  const params = new URLSearchParams("task_view=all&task_expanded=older_history,recent_no_findings,unknown");
  const parsed = readTaskAttentionUrlState(params);
  assert.equal(parsed.viewMode, "all");
  assert.deepEqual([...parsed.expandedBuckets].sort(), ["older_history", "recent_no_findings"]);

  const cleared = applyTaskAttentionUrlState(params, { task_view: "focus", task_expanded: new Set() });
  assert.equal(cleared.toString(), "");

  assert.equal(shouldAutoBypassTaskFocus({ listStatus: "active", filter: "", hasDateRange: false }), false);
  assert.equal(shouldAutoBypassTaskFocus({ listStatus: "archived", filter: "archived", hasDateRange: false }), true);
  assert.equal(shouldAutoBypassTaskFocus({ listStatus: "active", filter: "unfinished", hasDateRange: false }), true);
  assert.equal(shouldAutoBypassTaskFocus({ listStatus: "active", filter: "", hasDateRange: true }), true);
});

test("#2011 仅含低于门槛原语或已排除记录且无活跃发现的任务不得冒充近期有结果", () => {
  const partition = partitionTasksByAttention([
    makeCanvas("below-only", { finding_count: 0, confirmed_count: 0, below_threshold_finding_count: 2, report_status: "succeeded", succeeded_report_count: 1 }),
    makeCanvas("excluded-only", { finding_count: 0, confirmed_count: 0, excluded_or_archived_finding_count: 3, report_status: "succeeded", succeeded_report_count: 1 }),
    makeCanvas("truly-empty-report", { finding_count: 0, confirmed_count: 0, report_status: "succeeded", succeeded_report_count: 1 }),
    makeCanvas("hidden-plus-needs-human", { finding_count: 0, confirmed_count: 0, below_threshold_finding_count: 1, needs_human_finding_count: 1 }),
  ], NOW);

  assert.deepEqual(partition.primary.map((c) => c.id), ["truly-empty-report", "hidden-plus-needs-human"]);
  assert.deepEqual(partition.recentNoFindings.map((c) => c.id), ["below-only", "excluded-only"]);
});

test("#2088 六种任务状态可从地址恢复，未知值按默认视图处理", () => {
  const params = new URLSearchParams("task_view=all&task_expanded=older_history&other=1");
  for (const filter of ["unfinished", "archived", "knowledge_history", "active", "running", "findings"] as const) {
    const saved = applyTaskAttentionUrlState(params, { task_filter: filter });
    const restored = readTaskAttentionUrlState(new URLSearchParams(saved.toString()));
    assert.equal(restored.filter, filter);
    assert.equal(restored.viewMode, "all");
    assert.deepEqual([...restored.expandedBuckets], ["older_history"]);
    assert.equal(applyTaskAttentionUrlState(saved, { task_filter: "" }).toString(), params.toString());
  }
  assert.equal(readTaskAttentionUrlState(new URLSearchParams("task_filter=invalid")).filter, "");
});
