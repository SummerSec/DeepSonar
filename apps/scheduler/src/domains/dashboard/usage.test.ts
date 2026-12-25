import assert from "node:assert/strict";
import test from "node:test";
import {
  USAGE_MAX_DAYS,
  USAGE_TOP_N,
  buildDashboardUsage,
  resolveUsageWindow,
  type UsageLedgerRow,
  type UsageQueryError,
  type UsageWindow,
} from "./usage.js";

const NOW = new Date("2026-08-19T10:00:00.000+08:00");

function errorCode(value: UsageWindow | UsageQueryError): string | undefined {
  return "error_code" in value ? value.error_code : undefined;
}

function row(overrides: Partial<UsageLedgerRow> = {}): UsageLedgerRow {
  return {
    observed_at: "2026-08-19T01:00:00.000Z",
    input_tokens: 10,
    output_tokens: 4,
    total_tokens: 14,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    adjustment_tokens: 0,
    settlement_status: "settled",
    provider: "anthropic",
    model: "claude",
    job_id: "job-1",
    project_id: "project-1",
    project_name: "登录审计",
    canvas_id: "canvas-1",
    canvas_title: "探测入口",
    ...overrides,
  };
}

test("#1825 全量、每日和受影响任务的请求数一致，未确认不算零消耗", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW }) as UsageWindow;
  const rows = Array.from({ length: 103_492 }, (_, i) => row({
    job_id: `job-${i % 308}`,
    canvas_id: `task-${i % 308 % 136}`,
    observed_at: i % 2 ? "2026-08-18T04:00:00Z" : "2026-08-19T01:00:00Z",
    settlement_status: i < 211 ? "unknown" : i < 1_239 ? "not_reported" : "settled",
    workload: i % 2 ? "main" : "observational_memory",
    input_tokens: 0, output_tokens: 0, total_tokens: i <= 1_240 ? 0 : 10,
    adjustment_tokens: i === 1_240 ? -1 : 0,
  }));
  const { totals, series, reconciliation } = buildDashboardUsage({ window, rows, canReadTasks: true });
  assert.deepEqual([totals.requests, totals.settled, totals.unknown, totals.not_reported], [103_492, 102_253, 211, 1_028]);
  assert.equal(reconciliation.settled_zero, 1);
  assert.equal(reconciliation.unconfirmed_jobs, 308);
  assert.equal(reconciliation.unconfirmed_tasks, 136);
  assert.equal(reconciliation.affected_tasks.length, 136);
  for (const field of ["settled", "unknown", "not_reported"] as const) {
    assert.equal(series.reduce((sum, day) => sum + day[field], 0), totals[field]);
  }
  for (const field of ["unknown", "not_reported"] as const) {
    assert.equal(reconciliation.affected_tasks.reduce((sum, item) => sum + item[field], 0), totals[field]);
  }
});

test("#1825 未绑定画布的请求按项目归组，只计入受影响工作数", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW }) as UsageWindow;
  const missing = row({ canvas_id: null, canvas_title: null, settlement_status: "unknown" });
  const { reconciliation } = buildDashboardUsage({ window, canReadTasks: true, rows: [missing, { ...missing, project_id: "other", job_id: "other" }] });
  assert.equal(reconciliation.unconfirmed_tasks, 0);
  assert.equal(reconciliation.unconfirmed_jobs, 2);
  assert.equal(reconciliation.affected_tasks.length, 2);
  assert.equal(reconciliation.affected_tasks[0]?.canvas_id, null);
});

test("#1825 排行以外的主任务和记忆后台未确认请求都能按授权找到对应任务", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW }) as UsageWindow;
  const rows = [
    ...Array.from({ length: USAGE_TOP_N }, (_, i) => row({ job_id: `j${i}`, canvas_id: `t${i}` })),
    row({ job_id: "late", canvas_id: "outside", settlement_status: "not_reported", input_tokens: 0, output_tokens: 0, total_tokens: 0 }),
    row({ job_id: "mem", canvas_id: "memory", workload: "observational_memory", settlement_status: "unknown",
      input_tokens: 0, output_tokens: 0, total_tokens: 0 }),
  ];
  const { tasks, reconciliation } = buildDashboardUsage({ window, rows, canReadTasks: true });
  assert.equal(tasks.length, USAGE_TOP_N);
  assert.ok(tasks.every(task => task.canvas_id !== "outside" && task.canvas_id !== "memory"));
  assert.deepEqual(reconciliation.affected_tasks.map(t => [t.canvas_id, t.unknown, t.not_reported]), [
    ["memory", 1, 0], ["outside", 0, 1],
  ]);
});

test("#1825 没有明确任务授权时只保留汇总，不投影任务名称、编号或趋势", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW }) as UsageWindow;
  const usage = buildDashboardUsage({ window, rows: [row({ settlement_status: "unknown" })], canvasId: "canvas-1" });
  assert.equal(usage.task_details_visible, false);
  assert.equal(usage.reconciliation.unconfirmed_tasks, 1);
  assert.equal(usage.reconciliation.unconfirmed_jobs, 1);
  assert.deepEqual(usage.reconciliation.affected_tasks, []);
  assert.deepEqual(usage.tasks, []);
  assert.equal(usage.task_context_trend, undefined);
  assert.doesNotMatch(JSON.stringify(usage), /canvas-1|job-1|canvas_id|last_observed_at/);
});

test("preset windows use Asia/Shanghai calendar days through now", () => {
  const week = resolveUsageWindow({ period: "week", now: NOW });
  assert.equal("error_code" in week, false);
  if ("error_code" in week) return;
  assert.equal(week.period, "week");
  assert.deepEqual(week.days, [
    "2026-08-13",
    "2026-08-14",
    "2026-08-15",
    "2026-08-16",
    "2026-08-17",
    "2026-08-18",
    "2026-08-19",
  ]);
  assert.equal(week.start.toISOString(), "2026-08-12T16:00:00.000Z");
  assert.equal(week.endExclusive.toISOString(), NOW.toISOString());

  const day = resolveUsageWindow({ period: "day", now: NOW });
  assert.equal("error_code" in day, false);
  if ("error_code" in day) return;
  assert.deepEqual(day.days, ["2026-08-19"]);

  const month = resolveUsageWindow({ period: "month", now: NOW });
  assert.equal("error_code" in month, false);
  if ("error_code" in month) return;
  assert.equal(month.days.length, 30);
  assert.equal(month.days[0], "2026-07-21");
  assert.equal(month.days.at(-1), "2026-08-19");
});

test("custom Shanghai dates are inclusive and clamp the open end to now", () => {
  const window = resolveUsageWindow({ period: "custom", from: "2026-08-17", to: "2026-08-19", now: NOW });
  assert.equal("error_code" in window, false);
  if ("error_code" in window) return;
  assert.deepEqual(window.days, ["2026-08-17", "2026-08-18", "2026-08-19"]);
  assert.equal(window.start.toISOString(), "2026-08-16T16:00:00.000Z");
  assert.equal(window.endExclusive.toISOString(), NOW.toISOString());
});

test("custom ISO instants keep the caller range and still bucket by Shanghai day", () => {
  const window = resolveUsageWindow({
    period: "custom",
    from: "2026-08-17T12:00:00.000+08:00",
    to: "2026-08-18T18:00:00.000+08:00",
    now: NOW,
  });
  assert.equal("error_code" in window, false);
  if ("error_code" in window) return;
  assert.deepEqual(window.days, ["2026-08-17", "2026-08-18"]);
  assert.equal(window.start.toISOString(), "2026-08-17T04:00:00.000Z");
  assert.equal(window.endExclusive.toISOString(), "2026-08-18T10:00:00.000Z");
});

test("custom range validation rejects missing, inverted, future, and oversized windows", () => {
  assert.equal(errorCode(resolveUsageWindow({ period: "custom", now: NOW })), "USAGE_RANGE_REQUIRED");
  assert.equal(errorCode(resolveUsageWindow({ period: "custom", from: "2026-08-19", to: "2026-08-18", now: NOW })), "USAGE_RANGE_ORDER");
  assert.equal(errorCode(resolveUsageWindow({ period: "custom", from: "2026-08-20", to: "2026-08-21", now: NOW })), "USAGE_RANGE_IN_FUTURE");
  assert.equal(errorCode(resolveUsageWindow({ period: "custom", from: "not-a-date", to: "2026-08-19", now: NOW })), "USAGE_RANGE_INVALID");
  const long = resolveUsageWindow({ period: "custom", from: "2025-01-01", to: "2026-08-19", now: NOW });
  assert.equal("error_code" in long, true);
  if (!("error_code" in long)) return;
  assert.equal(long.error_code, "USAGE_RANGE_TOO_LONG");
  assert.match(long.error, new RegExp(String(USAGE_MAX_DAYS)));
  // #490: an unknown period is a client error, not a silent `week` default.
  assert.equal(errorCode(resolveUsageWindow({ period: "bogus", now: NOW })), "USAGE_PERIOD_INVALID");
  assert.equal(errorCode(resolveUsageWindow({ period: "bogus", from: "2026-08-18", to: "2026-08-19", now: NOW })), "USAGE_PERIOD_INVALID");
});

test("from/to without period implies a custom window", () => {
  const window = resolveUsageWindow({ from: "2026-08-18", to: "2026-08-18", now: NOW });
  assert.equal("error_code" in window, false);
  if ("error_code" in window) return;
  assert.equal(window.period, "custom");
  assert.deepEqual(window.days, ["2026-08-18"]);
});

test("usage board aggregates tokens by day, project, task, and model", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW });
  assert.equal("error_code" in window, false);
  if ("error_code" in window) return;
  const usage = buildDashboardUsage({
    window,
    canReadTasks: true,
    rows: [
      row(),
      row({
        observed_at: "2026-08-18T02:00:00.000Z",
        input_tokens: 20,
        output_tokens: 6,
        total_tokens: 26,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 12,
        job_id: "job-2",
        canvas_id: "canvas-2",
        canvas_title: "复测",
        model: "sonnet",
      }),
      row({
        observed_at: "2026-08-18T03:00:00.000Z",
        project_id: "project-2",
        project_name: "支付",
        job_id: "job-3",
        canvas_id: "canvas-3",
        canvas_title: "支付链路",
        provider: "openai",
        model: "gpt",
        settlement_status: "unknown",
        total_tokens: 14,
      }),
      row({
        observed_at: "2026-08-18T04:00:00.000Z",
        input_tokens: 6,
        output_tokens: 3,
        total_tokens: 9,
        project_id: "project-3",
        project_name: "memory-background",
        job_id: "job-om",
        canvas_id: "canvas-om",
        canvas_title: "memory-background",
        provider: "openai",
        model: "memory-model",
        workload: "observational_memory",
      }),
    ],
  });

  assert.equal(usage.totals.requests, 4);
  assert.equal(usage.totals.input_tokens, 46);
  assert.equal(usage.totals.output_tokens, 17);
  assert.equal(usage.totals.total_tokens, 63);
  assert.equal(usage.totals.cache_read_input_tokens, 80);
  assert.equal(usage.totals.cache_creation_input_tokens, 12);
  assert.equal(usage.series.find((day) => day.date === "2026-08-18")?.cache_read_input_tokens, 80);
  assert.equal(usage.totals.jobs, 4);
  assert.equal(usage.totals.projects, 3);
  assert.equal(usage.totals.tasks, 4);
  assert.equal(usage.totals.settled, 3);
  assert.equal(usage.totals.unknown, 1);
  assert.equal(usage.series.find((day) => day.date === "2026-08-18")?.total_tokens, 49);
  assert.equal(usage.series.find((day) => day.date === "2026-08-19")?.total_tokens, 14);
  assert.deepEqual(usage.projects.map((item) => item.id), ["project-1", "project-2"]);
  assert.equal(usage.tasks[0]?.title, "复测");
  assert.equal(usage.workloads.main.total_tokens, 54);
  assert.equal(usage.workloads.observational_memory.total_tokens, 9);
  assert.equal(usage.workloads.observational_memory.requests, 1);
  assert.deepEqual(usage.projects.map((item) => item.id), ["project-1", "project-2"]);
  assert.deepEqual(usage.models.map((item) => item.model), ["sonnet", "claude", "gpt", "memory-model"]);
});

test("the same frozen model has distinct main and memory totals, including unsettled usage", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW });
  assert.ok(!("error_code" in window));
  const main = row({ workload: "main", total_tokens: 10 });
  const memory = row({ workload: "observational_memory", total_tokens: 900, settlement_status: "unknown" });
  const usage = buildDashboardUsage({ window, canReadTasks: true, rows: [main, memory] });
  assert.equal(usage.models.length, 2);
  assert.equal(usage.workloads.main.total_tokens, 10);
  assert.equal(usage.workloads.observational_memory.total_tokens, 900);
  assert.equal(usage.workloads.observational_memory.unknown, 1);
  assert.equal(usage.projects[0]!.total_tokens, 10);
  assert.equal(usage.tasks[0]!.total_tokens, 10);
  assert.equal(usage.totals.total_tokens, 910);
});

test("unconfirmed model usage remains visible when zero tokens falls outside the token top list", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW });
  assert.ok(!("error_code" in window));
  const usage = buildDashboardUsage({
    window,
    rows: [
      ...Array.from({ length: 9 }, (_, index) => row({ model: `reported-${index}`, total_tokens: 100 + index })),
      row({ model: "missing", settlement_status: "not_reported", total_tokens: 0 }),
      row({ model: "missing", settlement_status: "not_reported", total_tokens: 0 }),
      row({ model: "missing", settlement_status: "settled", total_tokens: 0 }),
      row({ model: "missing", workload: "observational_memory", settlement_status: "unknown", total_tokens: 0 }),
    ],
  });
  assert.equal(usage.models.some((model) => model.model === "missing"), false);
  assert.deepEqual(usage.unconfirmed_models.map(({ model, workload, requests, settled, unknown, not_reported }) =>
    ({ model, workload, requests, settled, unknown, not_reported })), [
    { model: "missing", workload: "main", requests: 3, settled: 1, unknown: 0, not_reported: 2 },
    { model: "missing", workload: "observational_memory", requests: 1, settled: 0, unknown: 1, not_reported: 0 },
  ]);
  assert.equal(usage.totals.not_reported, 2);
  assert.equal(usage.totals.unknown, 1);
});

test("#1580 task_context_trend tracks per-job prompt context growth and cache hit rate from Gateway ledger", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW });
  assert.ok(!("error_code" in window));
  const usage = buildDashboardUsage({
    window,
    canReadTasks: true,
    canvasId: "canvas-1",
    rows: [
      row({
        canvas_id: "canvas-1",
        job_id: "job-round-1",
        observed_at: "2026-08-18T01:00:00.000Z",
        input_tokens: 1000,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 1000,
        total_tokens: 2100,
      }),
      row({
        canvas_id: "canvas-1",
        job_id: "job-round-2",
        observed_at: "2026-08-18T02:00:00.000Z",
        input_tokens: 400,
        cache_read_input_tokens: 3200,
        cache_creation_input_tokens: 400,
        total_tokens: 4100,
      }),
      row({
        canvas_id: "canvas-1",
        job_id: "job-round-2",
        workload: "observational_memory",
        observed_at: "2026-08-18T02:05:00.000Z",
        input_tokens: 9999,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        total_tokens: 9999,
      }),
    ],
  });
  assert.ok(usage.task_context_trend);
  assert.equal(usage.task_context_trend.canvas_id, "canvas-1");
  assert.equal(usage.task_context_trend.rounds.length, 2);
  assert.equal(usage.task_context_trend.rounds[0]!.prompt_tokens, 2000);
  assert.equal(usage.task_context_trend.rounds[0]!.cache_hit_rate, 0);
  assert.equal(usage.task_context_trend.rounds[0]!.context_growth_ratio, 1);
  assert.equal(usage.task_context_trend.rounds[1]!.prompt_tokens, 4000);
  assert.equal(usage.task_context_trend.rounds[1]!.cache_hit_rate, 0.8);
  assert.equal(usage.task_context_trend.rounds[1]!.context_growth_ratio, 2);
  assert.equal(usage.task_context_trend.peak_prompt_tokens, 4000);
  assert.equal(usage.task_context_trend.overall_growth_ratio, 2);
  assert.equal(usage.task_context_trend.overall_cache_hit_rate, 0.5333);
});
