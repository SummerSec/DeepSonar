import assert from "node:assert/strict";
import { mock, test } from "node:test";

// The exporter and process counters are real; only scrape-time database gauges are stubbed.
let skillSourceRows: Array<{ name: string; age: number | null }> = [];
mock.module(new URL("./db.js", import.meta.url), {
  namedExports: { sql: async (strings: TemplateStringsArray) => {
    const query = strings.join("?");
    if (query.includes("FROM skill_sources")) {
      assert.ok(query.includes("now() - synced_at"));
      assert.ok(!query.includes("created_at"), "creation time cannot masquerade as a successful sync");
      return skillSourceRows;
    }
    return [{ n: 0, paused: false }];
  } },
});
const { inc, observe, observeQuantileBucketSeconds, observeThresholdCounts, recordPrivateJobFilesFailure, renderMetrics } = await import("./metrics.js");

test("Prometheus exports gateway database conflict counts with workload and SQLSTATE labels", async () => {
  const name = "deepsonar_gateway_db_conflict_retries_total";
  inc(name, { workload: "main", code: "40P01" });
  inc(name, { workload: "main", code: "40P01" }, 2);
  inc(name, { workload: "observational_memory", code: "40001" }, 2);
  inc(name, { workload: "observational_memory", code: "55P03" });
  inc("deepsonar_gateway_db_conflict_exhausted_total", { workload: "observational_memory", code: "55P03" });

  const output = await renderMetrics();
  assert.match(output, /^# HELP deepsonar_gateway_db_conflict_retries_total .+$/mu);
  assert.match(output, /^# TYPE deepsonar_gateway_db_conflict_retries_total counter$/mu);
  assert.match(output, /^deepsonar_gateway_db_conflict_retries_total\{workload="main",code="40P01"\} 3$/mu);
  assert.match(output, /^deepsonar_gateway_db_conflict_retries_total\{workload="observational_memory",code="40001"\} 2$/mu);
  assert.match(output, /^deepsonar_gateway_db_conflict_retries_total\{workload="observational_memory",code="55P03"\} 1$/mu);
  assert.equal(output.split("\n").filter((line) => line.startsWith(`${name}{`)).length, 3);
  assert.match(output, /^# HELP deepsonar_gateway_db_conflict_exhausted_total .+$/mu);
  assert.match(output, /^# TYPE deepsonar_gateway_db_conflict_exhausted_total counter$/mu);
  assert.match(output, /^deepsonar_gateway_db_conflict_exhausted_total\{workload="observational_memory",code="55P03"\} 1$/mu);
});

test("never verified Skill age is valid Prometheus +Inf, not creation age or fake zero", async () => {
  skillSourceRows = [{ name: 'never\\verified\n"source"', age: null }, { name: "approved", age: 90 }];
  try {
    const output = await renderMetrics();
    const samples = output.split("\n").filter(line => line.startsWith("deepsonar_skill_source_age_seconds{"));
    assert.deepEqual(samples, [
      'deepsonar_skill_source_age_seconds{source="never\\\\verified\\n\\"source\\""} +Inf',
      'deepsonar_skill_source_age_seconds{source="approved"} 90',
    ]);
    assert.ok(!output.includes(" Infinity"));
  } finally { skillSourceRows = []; }
});

test("Prometheus exports context database conflict counts with operation and SQLSTATE labels", async () => {
  const name = "deepsonar_database_conflict_retries_total";
  inc(name, { operation: "context", code: "40P01" });
  inc(name, { operation: "context", code: "40P01" }, 2);
  inc(name, { operation: "context", code: "40001" }, 2);
  inc(name, { operation: "context", code: "55P03" });
  inc("deepsonar_database_conflict_exhausted_total", { operation: "context", code: "40001" });

  const output = await renderMetrics();
  assert.match(output, /^# HELP deepsonar_database_conflict_retries_total .+$/mu);
  assert.match(output, /^# TYPE deepsonar_database_conflict_retries_total counter$/mu);
  assert.match(output, /^deepsonar_database_conflict_retries_total\{operation="context",code="40P01"\} 3$/mu);
  assert.match(output, /^deepsonar_database_conflict_retries_total\{operation="context",code="40001"\} 2$/mu);
  assert.match(output, /^deepsonar_database_conflict_retries_total\{operation="context",code="55P03"\} 1$/mu);
  assert.match(output, /^# HELP deepsonar_database_conflict_exhausted_total .+$/mu);
  assert.match(output, /^# TYPE deepsonar_database_conflict_exhausted_total counter$/mu);
  assert.match(output, /^deepsonar_database_conflict_exhausted_total\{operation="context",code="40001"\} 1$/mu);
  assert.equal(output.split("\n").filter((line) => line.startsWith(`${name}{`)).length, 3);
});

test("Prometheus exports list query latency histogram with cumulative buckets (#1136)", async () => {
  observe("deepsonar_api_list_query_seconds", 0.03, { endpoint: "jobs", paginated: "no" });
  observe("deepsonar_api_list_query_seconds", 12, { endpoint: "jobs", paginated: "no" });
  observe("deepsonar_api_list_query_seconds", -1, { endpoint: "jobs", paginated: "no" });
  observe("deepsonar_api_list_query_seconds", 0.4, { endpoint: "jobs", paginated: "yes" });

  const output = await renderMetrics();
  assert.match(output, /^# TYPE deepsonar_api_list_query_seconds histogram$/mu);
  // 累积桶：12s 只落在 30 与 +Inf；0.03 落在 0.05 及以上的所有桶
  assert.match(output, /^deepsonar_api_list_query_seconds_bucket\{endpoint="jobs",paginated="no",le="0.05"\} 1$/mu);
  assert.match(output, /^deepsonar_api_list_query_seconds_bucket\{endpoint="jobs",paginated="no",le="5"\} 1$/mu);
  assert.match(output, /^deepsonar_api_list_query_seconds_bucket\{endpoint="jobs",paginated="no",le="\+Inf"\} 2$/mu);
  assert.match(output, /^deepsonar_api_list_query_seconds_count\{endpoint="jobs",paginated="no"\} 2$/mu);
  assert.match(output, /^deepsonar_api_list_query_seconds_sum\{endpoint="jobs",paginated="no"\} 12\.03$/mu);
  // 分页维度独立成组
  assert.match(output, /^deepsonar_api_list_query_seconds_count\{endpoint="jobs",paginated="yes"\} 1$/mu);
  // 失败查询单独成组（评审 P2：最慢的失败样本不能被静默排除）
  observe("deepsonar_api_list_query_seconds", 30, { endpoint: "jobs", paginated: "no", result: "error" });
  observe("deepsonar_api_list_query_seconds", 45, { endpoint: "jobs", paginated: "no", result: "error" });
  observe("deepsonar_api_list_query_seconds", 90, { endpoint: "jobs", paginated: "no", result: "error" });
  observe("deepsonar_api_list_query_seconds", 180, { endpoint: "jobs", paginated: "no", result: "error" });
  observe("deepsonar_api_list_query_seconds", 360, { endpoint: "jobs", paginated: "no", result: "error" });
  const withError = await renderMetrics();
  assert.match(withError, /^deepsonar_api_list_query_seconds_bucket\{endpoint="jobs",paginated="no",result="error",le="30"\} 1$/mu);
  assert.match(withError, /^deepsonar_api_list_query_seconds_bucket\{endpoint="jobs",paginated="no",result="error",le="60"\} 2$/mu);
  assert.match(withError, /^deepsonar_api_list_query_seconds_bucket\{endpoint="jobs",paginated="no",result="error",le="120"\} 3$/mu);
  assert.match(withError, /^deepsonar_api_list_query_seconds_bucket\{endpoint="jobs",paginated="no",result="error",le="300"\} 4$/mu);
  assert.match(withError, /^deepsonar_api_list_query_seconds_bucket\{endpoint="jobs",paginated="no",result="error",le="\+Inf"\} 5$/mu);
  assert.match(withError, /^deepsonar_api_list_query_seconds_count\{endpoint="jobs",paginated="no",result="error"\} 5$/mu);
  assert.match(withError, /^deepsonar_api_list_query_seconds_sum\{endpoint="jobs",paginated="no",result="error"\} 705$/mu);
});

test("#1260 分位是桶上界近似：11s 与 27s 都落在 30s 桶，阈值计数才分得清", () => {
  const name = "deepsonar_gateway_allowance_duration_seconds";
  assert.equal(observeQuantileBucketSeconds(name), null, "无样本必须返回 null");
  const empty = observeThresholdCounts(name, 15);
  assert.deepEqual(empty, { above: 0, total: 0 }, "无样本时计数为 0，不得冒充未知");
  for (const seconds of [0.2, 0.2, 11, 27]) observe(name, seconds, { result: "ok" });
  const p50 = observeQuantileBucketSeconds(name, 0.5);
  const p95 = observeQuantileBucketSeconds(name, 0.95);
  assert.deepEqual(p95, { bucketSeconds: 30, overflow: false }, "27s 只能读到 30s 桶上界，不是精确值");
  assert.deepEqual(p50, { bucketSeconds: 0.25, overflow: false });
  assert.deepEqual(observeThresholdCounts(name, 15), { above: 1, total: 4 },
    "越过 15 秒的样本数必须能分辨（11s 不算、27s 算）");
  assert.deepEqual(observeThresholdCounts(name, 1), { above: 2, total: 4 });
});

test("#1260 分位落进 +Inf 桶时报溢出，不用 300 秒低报尾部", () => {
  // 该直方图被本文件其他用例观测过，因此用增量断言而不是绝对值。
  const name = "deepsonar_api_list_query_seconds";
  const before = observeThresholdCounts(name, 300);
  for (let i = 0; i < 100; i += 1) observe(name, 400);
  const after = observeThresholdCounts(name, 300);
  assert.equal(after.total - before.total, 100, "新观测 100 条必须全部计入总数");
  assert.equal(after.above - before.above, 100, "超过 300 秒的样本必须逐条计入，不能被最大桶吸收");
  // 95% 目标超过「≤300 秒」的累计数 → 只能报溢出，不能拿 300 秒冒充。
  assert.deepEqual(observeQuantileBucketSeconds(name, 0.95), { bucketSeconds: null, overflow: true });
});

test("#1508 Prometheus exports Reaper tick, step failure, skipped tick, and health gauges", async () => {
  const { setGauge } = await import("./metrics.js");
  inc("deepsonar_reaper_ticks_total", { result: "partial_error" });
  inc("deepsonar_reaper_step_failures_total", { step: "execution_timeout", reason: "lock_timeout" });
  inc("deepsonar_reaper_skipped_ticks_total");
  setGauge("deepsonar_reaper_consecutive_failures", 2);
  setGauge("deepsonar_reaper_last_tick_timestamp_seconds", 1_700_000_030);
  setGauge("deepsonar_reaper_last_success_timestamp_seconds", 1_700_000_000);
  setGauge("deepsonar_reaper_in_flight", 0);
  setGauge("deepsonar_reaper_execution_timeout_last_success_timestamp_seconds", 1_700_000_030);
  setGauge("deepsonar_reaper_lease_orphans_last_success_timestamp_seconds", 1_700_000_030);
  setGauge("deepsonar_reaper_stalled_execution_last_success_timestamp_seconds", 1_700_000_000);
  setGauge("deepsonar_reaper_provision_timeout_last_success_timestamp_seconds", 1_700_000_000);

  const output = await renderMetrics();
  assert.match(output, /^deepsonar_reaper_ticks_total\{result="partial_error"\} 1$/mu);
  assert.match(output, /^deepsonar_reaper_step_failures_total\{step="execution_timeout",reason="lock_timeout"\} 1$/mu);
  assert.match(output, /^deepsonar_reaper_skipped_ticks_total 1$/mu);
  assert.match(output, /^deepsonar_reaper_consecutive_failures 2$/mu);
  assert.match(output, /^deepsonar_reaper_last_tick_timestamp_seconds 1700000030$/mu);
  assert.match(output, /^deepsonar_reaper_last_success_timestamp_seconds 1700000000$/mu);
  assert.match(output, /^deepsonar_reaper_in_flight 0$/mu);
  assert.match(output, /^deepsonar_reaper_execution_timeout_last_success_timestamp_seconds 1700000030$/mu);
  assert.match(output, /^deepsonar_reaper_lease_orphans_last_success_timestamp_seconds 1700000030$/mu);
  assert.match(output, /^deepsonar_reaper_stalled_execution_last_success_timestamp_seconds 1700000000$/mu);
  assert.match(output, /^deepsonar_reaper_provision_timeout_last_success_timestamp_seconds 1700000000$/mu);
});

test("#1753 Prometheus exports completion commit deferred counter with low-cardinality reasons", async () => {
  inc("deepsonar_completion_commit_deferred_total", { reason: "blocking_effect" });
  inc("deepsonar_completion_commit_deferred_total", { reason: "handler_delivery_failed" });
  const output = await renderMetrics();
  assert.match(output, /^# HELP deepsonar_completion_commit_deferred_total .+$/mu);
  assert.match(output, /^# TYPE deepsonar_completion_commit_deferred_total counter$/mu);
  assert.match(output, /^deepsonar_completion_commit_deferred_total\{reason="blocking_effect"\} 1$/mu);
  assert.match(output, /^deepsonar_completion_commit_deferred_total\{reason="handler_delivery_failed"\} 1$/mu);
});

test("Prometheus exports sub-second sandbox startup stage histogram and warm pool counters", async () => {
  observe("deepsonar_sandbox_startup_stage_duration_seconds", 0.18, {
    stage: "provision_total",
    provider: "opensandbox",
    result: "ok",
  });
  observe("deepsonar_sandbox_startup_stage_duration_seconds", 0.04, {
    stage: "assets_prepare",
    provider: "opensandbox",
    result: "ok",
  });
  inc("deepsonar_sandbox_warm_pool_events_total", { result: "hit" }, 2);
  inc("deepsonar_sandbox_warm_pool_events_total", { result: "bypass" });

  const output = await renderMetrics();
  assert.match(output, /^# TYPE deepsonar_sandbox_startup_stage_duration_seconds histogram$/mu);
  assert.match(
    output,
    /^deepsonar_sandbox_startup_stage_duration_seconds_bucket\{stage="provision_total",provider="opensandbox",result="ok",le="0\.25"\} 1$/mu,
  );
  assert.match(
    output,
    /^deepsonar_sandbox_startup_stage_duration_seconds_bucket\{stage="assets_prepare",provider="opensandbox",result="ok",le="0\.05"\} 1$/mu,
  );
  assert.match(output, /^deepsonar_sandbox_warm_pool_events_total\{result="hit"\} 2$/mu);
  assert.match(output, /^deepsonar_sandbox_warm_pool_events_total\{result="bypass"\} 1$/mu);
});

test("#2122 Prometheus exports deepsonar_private_job_files_failures_total with strict low-cardinality enums", async () => {
  recordPrivateJobFilesFailure("create", "invalid_names");
  recordPrivateJobFilesFailure("create", "timeout");
  recordPrivateJobFilesFailure("create", "transport_unreachable");
  recordPrivateJobFilesFailure("create", "host_unavailable");
  recordPrivateJobFilesFailure("check", "exit_nonzero");
  recordPrivateJobFilesFailure("cleanup", "stdout_too_long");
  recordPrivateJobFilesFailure("pi-auth", "protocol_unexpected");
  // Any unexpected value (stderr, filename, secret) must collapse to "unknown".
  recordPrivateJobFilesFailure("secret-file.json", "Bearer sk-synthetic-secret stderr=boom");

  const output = await renderMetrics();
  assert.match(output, /^# HELP deepsonar_private_job_files_failures_total .+$/mu);
  assert.match(output, /^# TYPE deepsonar_private_job_files_failures_total counter$/mu);
  assert.match(output, /^deepsonar_private_job_files_failures_total\{operation="create",reason="invalid_names"\} 1$/mu);
  assert.match(output, /^deepsonar_private_job_files_failures_total\{operation="create",reason="timeout"\} 1$/mu);
  assert.match(output, /^deepsonar_private_job_files_failures_total\{operation="create",reason="transport_unreachable"\} 1$/mu);
  assert.match(output, /^deepsonar_private_job_files_failures_total\{operation="create",reason="host_unavailable"\} 1$/mu);
  assert.match(output, /^deepsonar_private_job_files_failures_total\{operation="check",reason="exit_nonzero"\} 1$/mu);
  assert.match(output, /^deepsonar_private_job_files_failures_total\{operation="cleanup",reason="stdout_too_long"\} 1$/mu);
  assert.match(output, /^deepsonar_private_job_files_failures_total\{operation="pi-auth",reason="protocol_unexpected"\} 1$/mu);
  assert.match(output, /^deepsonar_private_job_files_failures_total\{operation="unknown",reason="unknown"\} 1$/mu);
  assert.doesNotMatch(output, /secret-file\.json|sk-synthetic-secret|stderr=boom/u);

  const { readFileSync } = await import("node:fs");
  const metricsSrc = readFileSync(new URL("./metrics.ts", import.meta.url), "utf8");
  assert.match(metricsSrc, /@deepsonar\/runtime-sandbox\/private-job-files-contract/);
  assert.doesNotMatch(metricsSrc, /from "@deepsonar\/runtime-sandbox"/);
  const nativeSummarySrc = readFileSync(new URL("./executor-native-status-summary.ts", import.meta.url), "utf8");
  assert.match(nativeSummarySrc, /onPrivateJobFilesFailure:\s*\(\{\s*operation,\s*reason\s*\}\)\s*=>\s*\{\s*recordPrivateJobFilesFailure\(operation,\s*reason\);\s*\}/);
});
