/**
 * 指标（§13.1）：进程内计数器 + 抓取时 DB 聚合 gauge，Prometheus 文本格式。
 * Level A 单节点设计：无外部依赖；多实例时需换 pushgateway/OTel。
 */
import { sql } from "./db.js";
import { loadAttemptFailures } from "./attempt-failures.js";
import {
  PRIVATE_JOB_FILES_FAILURE_OPERATIONS,
  PRIVATE_JOB_FILES_FAILURE_REASONS,
} from "@deepsonar/runtime-sandbox/private-job-files-contract";

const counters = new Map<string, number>();
const processGauges = new Map<string, number>();

function key(name: string, labels?: Record<string, string>): string {
  if (!labels) return name;
  const l = Object.entries(labels)
    .map(([k, v]) => `${k}="${v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"')}"`)
    .join(",");
  return `${name}{${l}}`;
}

/** 计数器 +n（默认 +1）；labels 仅放低基数值（reason/provider 等），禁止放 job_id */
export function inc(name: string, labels?: Record<string, string>, n = 1): void {
  const k = key(name, labels);
  counters.set(k, (counters.get(k) ?? 0) + n);
}

/** 直方图桶（秒）：保留原边界，并细分超过 30 秒的尾部；超过 300 秒仍进入 +Inf。 */
const OBSERVE_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300] as const;

interface ObserveSample {
  counts: number[];
  sum: number;
  count: number;
}

const observes = new Map<string, { name: string; labels?: Record<string, string>; sample: ObserveSample }>();

/**
 * 需要「精确」判定的时间界线（秒）。桶上界表达不了这些界线
 * （10–30 秒桶会把 11s 与 27s 混在一起），因此在 observe() 时单独累计。
 */
const OBSERVE_THRESHOLDS: Record<string, readonly number[]> = {
  deepsonar_gateway_allowance_duration_seconds: [15],
};

/** key: `${name}|${threshold}`；值是严格大于该阈值的样本数。 */
const overThreshold = new Map<string, number>();

/**
 * 记录一次耗时观测（秒），Prometheus histogram 语义（#1136：列表 P50/P95）。
 * 只允许低基数标签；进程内累计，重启清零，和既有 counter 口径一致。
 */
export function observe(name: string, seconds: number, labels?: Record<string, string>): void {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  if (!(name in OBSERVE_HELP)) throw new Error(`未登记的直方图：${name}`);
  const k = key(name, labels);
  const entry = observes.get(k) ?? { name, labels, sample: { counts: OBSERVE_BUCKETS.map(() => 0), sum: 0, count: 0 } };
  const sample = entry.sample;
  OBSERVE_BUCKETS.forEach((bound, index) => {
    if (seconds <= bound) sample.counts[index] += 1;
  });
  sample.sum += seconds;
  sample.count += 1;
  observes.set(k, entry);
  for (const threshold of OBSERVE_THRESHOLDS[name] ?? []) {
    if (seconds > threshold) {
      const t = `${name}|${threshold}`;
      overThreshold.set(t, (overThreshold.get(t) ?? 0) + 1);
    }
  }
}

/**
 * 读回进程内直方图的**桶上界近似**分位（不是精确 P95）：
 * 返回「首个累计数量达到 q×count 的桶上界」。桶边界较粗（…5、10、30、60…），
 * 因此 11s 与 27s 的样本都会读成 30s 桶——需要判断具体阈值时请用
 * `observeThresholdCounts` 取原始计数，不要把本值当成精确分位。
 * 目标分位落进 +Inf 桶时返回 `overflow`，**不**用最大桶 300s 冒充（否则低报尾部）。
 * 无样本返回 null；样本是进程启动以来累计，重启清零，与其它进程内指标同口径。
 */
export type QuantileBucket =
  | { bucketSeconds: number; overflow: false }
  | { bucketSeconds: null; overflow: true }
  | null;

export function observeQuantileBucketSeconds(name: string, quantile = 0.95): QuantileBucket {
  const merged = OBSERVE_BUCKETS.map(() => 0);
  let count = 0;
  for (const entry of observes.values()) {
    if (entry.name !== name) continue;
    entry.sample.counts.forEach((value, index) => { merged[index] = (merged[index] ?? 0) + value; });
    count += entry.sample.count;
  }
  if (count === 0) return null;
  const target = Math.min(Math.max(quantile, 0), 1) * count;
  for (const [index, bound] of OBSERVE_BUCKETS.entries()) {
    if ((merged[index] ?? 0) >= target) return { bucketSeconds: bound, overflow: false };
  }
  return { bucketSeconds: null, overflow: true };
}

/**
 * 同名直方图里严格大于阈值的样本数与总数（跨 result 标签合并）。
 * 用于判断「是否越过某个具体界线」（例如客户端 15s 期限）——桶边界本身表达不了这种判断。
 */
export function observeThresholdCounts(name: string, thresholdSeconds: number): { above: number; total: number } {
  let total = 0;
  for (const entry of observes.values()) if (entry.name === name) total += entry.sample.count;
  if (total === 0) return { above: 0, total: 0 };
  const registered = (OBSERVE_THRESHOLDS[name] ?? []).includes(thresholdSeconds);
  if (registered) {
    // 精确：observe() 时按真实秒数判定，不受桶边界影响。
    return { above: overThreshold.get(`${name}|${thresholdSeconds}`) ?? 0, total };
  }
  // 未登记的阈值只能是桶近似：取「最后一个 ≤ 阈值 的桶」的累计数作为不超过阈值的样本数。
  let lastWithin = -1;
  OBSERVE_BUCKETS.forEach((bound, index) => { if (bound <= thresholdSeconds) lastWithin = index; });
  let atOrBelow = 0;
  if (lastWithin >= 0) {
    for (const entry of observes.values()) {
      if (entry.name === name) atOrBelow += entry.sample.counts[lastWithin] ?? 0;
    }
  }
  return { above: Math.max(0, total - atOrBelow), total };
}

/** 更新由后台对账维护的进程内 gauge；抓取路径不得在这里访问 Docker 等外部系统。 */
export function setGauge(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`无效的 gauge 值：${name}`);
  processGauges.set(name, value);
}

/** 读取由后台对账维护的进程内 gauge 当前值（未设置时返回 0，与 Prometheus 导出一致）。 */
export function getProcessGauge(name: string): number {
  return processGauges.get(name) ?? 0;
}

interface Gauge {
  help: string;
  query: () => Promise<number>;
}

interface LabeledGaugeSample {
  labels: Record<string, string>;
  value: number;
}

interface LabeledGauge {
  help: string;
  query: () => Promise<LabeledGaugeSample[]>;
}

/** 抓取时现算的 gauge（DB 是唯一真相，进程重启不丢） */
const GAUGES: Record<string, Gauge> = {
  deepsonar_jobs_active: {
    help: "Jobs in non-terminal states",
    query: async () =>
      (await sql<[{ n: number }]>`
        SELECT COUNT(*)::int AS n FROM jobs
        WHERE status IN ('pending','claimed','provisioning','running','waiting_human')`)[0].n,
  },
  deepsonar_queue_depth: {
    help: "Pending jobs waiting to be claimed",
    query: async () =>
      (await sql<[{ n: number }]>`
        SELECT COUNT(*)::int AS n FROM jobs WHERE status = 'pending'`)[0].n,
  },
  deepsonar_sandbox_active: {
    help: "Running jobs with a live sandbox_id",
    query: async () =>
      (await sql<[{ n: number }]>`
        SELECT COUNT(*)::int AS n FROM jobs
        WHERE status = 'running' AND sandbox_id IS NOT NULL`)[0].n,
  },
  deepsonar_platform_claims_paused: {
    help: "1 when an admin paused platform-wide Job claims (#740), else 0; missing state fails closed as 1",
    query: async () => {
      const [row] = await sql<{ paused: boolean | null }[]>`
        SELECT claims_paused AS paused FROM global_settings WHERE id = 'global'`;
      return row?.paused === false ? 0 : 1;
    },
  },
  deepsonar_audit_logs_total: {
    help: "Audit log rows (append-only)",
    query: async () =>
      (await sql<[{ n: number }]>`
        SELECT COUNT(*)::int AS n FROM audit_logs`)[0].n,
  },
};

/** 带标签的抓取期 gauge（#954）：低基数标签（源名）按行展开，缺省无样本即不输出。 */
const LABELED_GAUGES: Record<string, LabeledGauge> = {
  deepsonar_job_attempt_failures_7d: {
    help: "近七个上海日历日内的失败执行数；仅来源明确且紧接的执行成功时 recovered 为 true",
    query: async () => (await loadAttemptFailures(null)).map(({ failure_code, recovery, recovered, count }) => ({
      labels: { failure_code, recovered: String(recovered), recovery },
      value: count,
    })),
  },
  deepsonar_skill_source_age_seconds: {
    help: "Seconds since the last successful verification of the approved trusted+enabled Skill source; +Inf when never verified",
    query: async () => (await sql<Array<{ name: string; age: number | string | null }>>`
      SELECT name, EXTRACT(EPOCH FROM (now() - synced_at))::float8 AS age
        FROM skill_sources
       WHERE enabled = true AND trust_status = 'trusted'
       ORDER BY name ASC`).map((row) => ({
      labels: { source: String(row.name) },
      value: row.age == null ? Infinity : Math.max(0, Number(row.age)),
    })),
  },
};

const HELP: Record<string, string> = {
  deepsonar_jobs_created_total: "Jobs created",
  deepsonar_jobs_failed_total: "Jobs reaching failed/timeout terminal states, by reason",
  deepsonar_job_transition_audit_failures_total: "按触发方统计终态、授权撤销、验证门禁和自动描述同步的审计写入失败次数",
  deepsonar_jobs_orphan_total: "Jobs marked orphan",
  deepsonar_job_duration_seconds_sum: "Sum of finished job durations (succeeded/failed)",
  deepsonar_job_duration_seconds_count: "Count of finished jobs with duration",
  deepsonar_model_requests_total: "Model gateway forwarded requests",
  deepsonar_gateway_credential_leak_total: "Model gateway requests denied because a Job credential appeared in business data",
  deepsonar_model_tokens_total: "Model gateway usage tokens (best-effort from usage fields)",
  deepsonar_provider_errors_total: "Model gateway upstream/provider errors",
  deepsonar_gateway_upstream_attempts_total: "Model gateway upstream attempts",
  deepsonar_gateway_upstream_retries_total: "Model gateway upstream retries by reason",
  deepsonar_gateway_upstream_exhausted_total: "Model gateway upstream retry exhaustion by reason",
  deepsonar_human_delivery_blocked_total: "未开始投递的消息阻塞原因变化和投递超时次数",
  deepsonar_verify_policy_gap_total: "Unknown and promoted verification policy gaps",
  deepsonar_verify_policy_gap_by_category_total: "Verification policy gaps by bounded escalation category",
  deepsonar_gateway_allowance_refusal_total: "仅预算读取阶段的 /gateway/_allowance 拒绝分布（凭据失效、绑定不匹配等在预算读取之前返回，不计入），按拒绝码家族（job/repair/gateway/other）与结果（denied/error）区分；标签只含固定枚举（#1338）",
  deepsonar_gateway_upstream_error_total:
    "Upstream 4xx/5xx responses seen at the model gateway, labelled by provider and status. Body text never enters the metric.",
  deepsonar_gateway_settlement_total: "Settlement receipt queries to the model gateway by result (settled/not_started/pending/unknown/not_found/invalid)",
  deepsonar_gateway_db_conflict_retries_total: "Model gateway admission database conflicts during bounded retries, by workload and SQLSTATE",
  deepsonar_database_conflict_retries_total: "Database conflicts during bounded transaction retries, by operation and SQLSTATE",
  deepsonar_gateway_db_conflict_exhausted_total: "Model gateway admission database conflict retry exhaustion, by workload and SQLSTATE",
  deepsonar_database_conflict_exhausted_total: "Database conflict retry exhaustion, by operation and SQLSTATE",
  deepsonar_api_auth_failed_total: "API auth failures (401/403)",
  deepsonar_sandbox_provision_seconds_sum: "Sum of sandbox provision durations by provider",
  deepsonar_sandbox_provision_seconds_count: "Count of successful sandbox provisions by provider",
  deepsonar_sandbox_provision_failed_total: "Sandbox provision failures by provider",
  deepsonar_sandbox_provision_retry_total: "Automatic sandbox provision retries",
  deepsonar_sandbox_warm_pool_events_total: "Clean sandbox warm pool acquire outcomes by result (hit/miss/bypass/evict)",
  deepsonar_hub_resume_total: "Hub session continuation outcomes by scope, mode, status and reason",
  deepsonar_goal_autopilot_circuit_trips_total: "Project goal autopilot consecutive same-error circuit breaker trips by normalized error code",
  deepsonar_pi_stream_truncation_retry_total: "Automatic Job retries after Pi Anthropic stream truncation",
  deepsonar_agent_context_window_exceeded_total: "Agent runs that hit provider context window limits (Prompt is too long)",
  deepsonar_context_window_exceeded_retry_total: "Automatic Job retries after context_window_exceeded with prompt compaction",
  deepsonar_sandbox_cleanup_failed_total: "Sandbox destroy/cleanup failures",
  deepsonar_worker_pty_health_check_requested_total: "Per-worker PTY health checks requested after distinct-task transport failures (#1339)",
  deepsonar_worker_pty_health_check_total: "Per-worker PTY health check results (#1339; unhealthy is the only path that pauses dispatch)",
  deepsonar_provision_duplicate_sandboxes_total: "Same-attempt provision lookups that found more than one sandbox (#1309; report only, never retried or deleted)",
  deepsonar_shared_assets_cleanup_failed_total: "共享资产卷清理失败次数",
  deepsonar_shared_assets_lifecycle_conflicts_total: "Shared asset lifecycle conflicts, by operation and reason",
  deepsonar_shared_assets_lifecycle_lock_wait_seconds_sum: "Sum of shared asset lifecycle lock wait durations in seconds, by operation",
  deepsonar_shared_assets_lifecycle_lock_wait_seconds_count: "Count of shared asset lifecycle lock waits, by operation",
  deepsonar_desired_state_cleanup_failures_total: "Desired-state cleanup failures by managed resource type",
  deepsonar_runtime_image_gc_removed_total: "Runtime image references removed by safe GC",
  deepsonar_runtime_image_gc_already_absent_total: "Runtime image GC candidates whose known refs were already absent (idempotent success)",
  deepsonar_runtime_image_gc_failures_total: "Runtime image GC failures by reason",
  deepsonar_runtime_image_tools_manifest_overwrite_total: "Registry sync overwrote a non-empty tools_manifest_sha256 with a different catalog value",
  deepsonar_host_disk_check_failures_total: "Host filesystem statfs failures",
  deepsonar_graph_snapshots_total: "Bounded graph prompt projections by scope and truncation",
  deepsonar_graph_yaml_chars_total: "Total characters injected through bounded graph projections by scope",
  deepsonar_control_input_warnings_total: "Malformed runtime lines and forbidden control-file attempts",
  deepsonar_event_rate_limited_total: "Semantic events rejected by the persistent per-Job rate limiter, by bucket",
  deepsonar_usage_ledger_write_failures_total: "Model Gateway usage ledger write failures, by source",
  deepsonar_finding_no_progress_total: "Findings settled as inconclusive because the fact-first gate conclusion did not change",
  deepsonar_hub_budget_exhausted_total: "Hub self-drive stopped because the optional round-count guardrail was exhausted",
  deepsonar_report_auto_retry_total: "Task report jobs automatically re-dispatched after a terminal failure",
  deepsonar_report_root_settled_total: "Canvases whose root left reporting after report retry budget exhaustion",
  deepsonar_opensandbox_management_claim_transitions_total: "OpenSandbox 管理面导致的新任务领取暂停和恢复次数，按 state 区分",
  deepsonar_opensandbox_create_failures_total: "OpenSandbox provision failures recorded by the create circuit",
  deepsonar_opensandbox_create_circuit_close_ignored_total: "OpenSandbox create circuit successful outcomes ignored because their probe episode is stale or absent",
  deepsonar_opensandbox_create_circuit_close_total: "OpenSandbox create circuit closures after successful provision",
  deepsonar_opensandbox_create_circuit_open_total: "OpenSandbox create circuit openings and reopenings after observed provision failures",
  deepsonar_opensandbox_upload_failures_total: "OpenSandbox worker upload failures matching the transient-upload classifier after per-call retries",
  deepsonar_opensandbox_upload_circuit_trips_total: "OpenSandbox upload circuit trips (persistent upload-5xx waves)",
  deepsonar_opensandbox_upload_alerts_total: "Ops alerts emitted for persistent OpenSandbox upload failures",
  deepsonar_opensandbox_upload_self_heal_total: "OpenSandbox upload circuit self-heal attempts by result",
  deepsonar_opensandbox_upload_probe_failures_total: "OpenSandbox pre-dispatch upload probe failures",
  deepsonar_skill_source_sync_failures_total: "Skill source sync failures by source; scheduled failures include a bounded safe reason code",
  deepsonar_skill_catalog_changed_total: "Skill source syncs whose catalog commit/content actually changed, by source",
  deepsonar_runtime_process_terminations_total: "Host-observed PTY terminations by fixed termination, actual caller and DELETE result; not an OOM diagnosis",
  deepsonar_worker_pty_transport_failures_total: "Post-connect PTY stream transport failures separated by worker vs unknown host scope (#1339)",
  deepsonar_worker_pty_threshold_crossed_total: "Per-worker PTY transport failure observation threshold crossings (window_threshold); 仅内存观测，不代表任何派发隔离或重试，unknown host 从不计入 (#1339)",
  deepsonar_reaper_ticks_total: "Reaper ticks completed, by result (ok/partial_error/error) (#1508)",
  deepsonar_reaper_step_failures_total: "Reaper step failures by step and classified reason (lock_timeout/statement_timeout/deadlock/pool_or_connection/error) (#1508)",
  deepsonar_reaper_skipped_ticks_total: "Reaper scheduled ticks skipped because a previous tick was still in flight (#1508)",
  deepsonar_vulnology_verifications_total: "DeepSonar-Vulnology Lean 4 formal verification evaluations by mode (advisory/enforce), status, and blocking (#1581/#1809)",
  deepsonar_vulnology_platform_unavailable_total: "DeepSonar-Vulnology platform verifier unavailable failures separated from model evidence rejections (#1581)",
  deepsonar_vulnology_would_block_total: "DeepSonar-Vulnology shadow/enforce evaluations whose verdict meets graded blocking criteria (#1809)",
  deepsonar_vulnology_override_total: "Audited admin review notes recorded for Vulnology formal-gate findings without bypassing automated gates (#1809)",
  deepsonar_vulnology_auto_request_total: "Host auto-assembled Vulnology verification requests by rule family (#1809)",
  deepsonar_completion_commit_deferred_total: "Durable mark_job_done commit deliveries deferred by gate or runtime handler failure, by low-cardinality reason (#1753)",
  deepsonar_platform_api_handler_failed_total: "Platform Control API unhandled runtime handler failures (HTTP 500 HANDLER_FAILED), by operation and error_name (#1938)",
  deepsonar_platform_api_handler_repeated_failed_total: "Repeated consecutive HANDLER_FAILED occurrences for the same Job and operation (#1938)",
  deepsonar_private_job_files_failures_total: "Private credential file protocol failures by fixed operation and reason (#2122)",
};

const PRIVATE_JOB_FILES_OPERATIONS = new Set<string>(PRIVATE_JOB_FILES_FAILURE_OPERATIONS);
const PRIVATE_JOB_FILES_REASONS = new Set<string>(PRIVATE_JOB_FILES_FAILURE_REASONS);

/** 记录私有凭据文件协议失败（严格限定低基数枚举标签，绝不写入 stderr/文件名/凭据原文，#2122）。 */
export function recordPrivateJobFilesFailure(operation: string, reason: string): void {
  const safeOp = PRIVATE_JOB_FILES_OPERATIONS.has(operation) ? operation : "unknown";
  const safeReason = PRIVATE_JOB_FILES_REASONS.has(reason) ? reason : "unknown";
  inc("deepsonar_private_job_files_failures_total", { operation: safeOp, reason: safeReason });
}

const OBSERVE_HELP: Record<string, string> = {
  deepsonar_gateway_allowance_duration_seconds: "Advisory /gateway/_allowance 咨询耗时分布，按 ok/denied/error 区分；allowance 只是咨询，真正扣减在 admission 的 Job 锁内（#1260）",
  deepsonar_gateway_allowance_stage_duration_seconds: "Advisory /gateway/_allowance 分阶段耗时分布（秒），按 stage（lookup/budget）区分，便于定位连接池等待与预算 SQL 耗时（#1997）",
  deepsonar_api_list_query_seconds: "Job 列表查询（GET /jobs）耗时分布，按分页与结果（success/error）区分；失败查询同样计入（#1136）",
  deepsonar_vulnology_duration_seconds: "DeepSonar-Vulnology Lean 4 verification call latency in seconds, by status (#1581)",
  deepsonar_sandbox_startup_stage_duration_seconds: "沙箱启动各阶段次秒级耗时分布（秒），按 stage（assets_prepare/workspace_snapshots/provision_total）、provider 与 result 区分",
};

const PROCESS_GAUGE_HELP: Record<string, string> = {
  deepsonar_shared_assets_orphan_volumes: "启动对账快照：对应 Job 已非活跃状态的受管共享资产卷数量（已核验可回收、无回执、回执冲突三类合计）；运行期积压看 deepsonar_cleanup_*",
  deepsonar_shared_assets_orphan_volume_age_seconds: "启动对账快照：经本库归属核验可自动回收的孤儿卷最大年龄秒数（不含无回执历史卷与回执冲突卷）；只在启动时刷新，不是运行期实时值",
  deepsonar_shared_assets_orphan_volumes_reclaimable: "启动对账快照：经本库归属核验（本库 Job 仍在或本库分配回执匹配）可自动回收的孤儿卷数量",
  deepsonar_shared_assets_orphan_volumes_untracked: "启动对账快照：Job 已不存在且缺少本库分配回执、只能人工核对的孤儿卷数量",
  deepsonar_shared_assets_orphan_untracked_age_seconds: "启动对账快照：Job 已不存在且缺少本库分配回执的孤儿卷最大年龄秒数；刻意保留的历史卷会顶住这个数，不参与回收告警",
  deepsonar_shared_assets_orphan_volumes_conflict: "携带分配回执标签但与本库 audit_logs 不匹配或查不到的孤儿卷数量（归属冲突，清理入口拒绝删除）",
  deepsonar_shared_assets_orphan_conflict_age_seconds: "携带回执标签但本库核验冲突的孤儿卷最大年龄秒数；不参与已核验回收告警",
  deepsonar_cleanup_residual_containers: "Desired-state cleanup 后残留的非活跃受管容器数量",
  deepsonar_cleanup_residual_volumes: "Desired-state cleanup 后残留的非活跃受管卷数量",
  deepsonar_cleanup_skipped_volumes: "最近一轮因活跃执行、归属/回执冲突或生命周期检查跳过的受管卷数量",
  deepsonar_cleanup_untracked_volumes: "最近一轮因 Job 已不存在且缺少本库分配回执而保留的受管卷数量（历史存量卷或异库卷）",
  deepsonar_cleanup_consecutive_failures: "Desired-state cleanup 连续失败轮次",
  deepsonar_runtime_image_gc_candidates: "最近一次安全 GC 判定的可删除 runtime image 版本数量",
  deepsonar_runtime_image_gc_retained_in_use: "最近一次安全 GC 因容器引用而保留的版本数量",
  deepsonar_host_disk_used_percent: "Scheduler 监控的宿主文件系统已用百分比",
  deepsonar_host_disk_pressure: "宿主文件系统水位：0=ok, 1=warning, 2=error/unknown",
  deepsonar_opensandbox_management_claims_paused: "调度器因 OpenSandbox 管理面不可用暂停领取新任务时为 1，否则为 0",
  deepsonar_opensandbox_upload_circuit_open: "OpenSandbox upload circuit state: 0=closed, 1=half_open, 2=open",
  deepsonar_reaper_consecutive_failures: "Reaper 连续出现步骤失败的轮次数（成功一轮归零，#1508）",
  deepsonar_reaper_last_success_timestamp_seconds: "最近一次全部核心步骤成功的 Reaper 轮次 Unix 秒时间戳（尚未成功为 0，#1508）",
  deepsonar_reaper_last_tick_timestamp_seconds: "最近一次结束的 Reaper 轮次 Unix 秒时间戳（尚未运行为 0，#1508）",
  deepsonar_reaper_in_flight: "Reaper 当前是否有轮次正在执行：1=执行中，0=空闲（#1508）",
  deepsonar_reaper_execution_timeout_last_success_timestamp_seconds: "Reaper 执行截止扫描最近一次成功（含空批）的 Unix 秒时间戳（#1508）",
  deepsonar_reaper_lease_orphans_last_success_timestamp_seconds: "Reaper 租约孤儿扫描最近一次成功（含空批）的 Unix 秒时间戳（#1508）",
  deepsonar_reaper_stalled_execution_last_success_timestamp_seconds: "Reaper 语义停摆扫描最近一次成功（含空批）的 Unix 秒时间戳（#1508）",
  deepsonar_reaper_provision_timeout_last_success_timestamp_seconds: "Reaper provision 超时扫描最近一次成功（含空批）的 Unix 秒时间戳（#1508）",
};

/** Prometheus text exposition */
export async function renderMetrics(): Promise<string> {
  const out: string[] = [];
  for (const [name, help] of Object.entries(HELP)) {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`);
    for (const [k, v] of counters) {
      if (k === name || k.startsWith(`${name}{`)) out.push(`${k} ${v}`);
    }
  }
  for (const [name, g] of Object.entries(GAUGES)) {
    out.push(`# HELP ${name} ${g.help}`, `# TYPE ${name} gauge`);
    try {
      out.push(`${name} ${await g.query()}`);
    } catch {
      out.push(`${name} 0`);
    }
  }
  for (const [name, g] of Object.entries(LABELED_GAUGES)) {
    out.push(`# HELP ${name} ${g.help}`, `# TYPE ${name} gauge`);
    try {
      for (const sample of await g.query()) {
        // Prometheus exposition uses +Inf, not JavaScript's "Infinity".
        out.push(`${key(name, sample.labels)} ${sample.value === Infinity ? "+Inf" : sample.value}`);
      }
    } catch {
      // Scrape failure must not invent zero-age samples; no enabled sources also legitimately yields no samples.
    }
  }
  for (const [name, help] of Object.entries(OBSERVE_HELP)) {
    const samples = [...observes.values()].filter((entry) => entry.name === name);
    if (samples.length === 0) continue; // 无观测即不输出，避免虚构 0 样本
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} histogram`);
    for (const { labels, sample } of samples) {
      OBSERVE_BUCKETS.forEach((bound, index) => {
        out.push(`${key(`${name}_bucket`, { ...labels, le: String(bound) })} ${sample.counts[index]}`);
      });
      out.push(`${key(`${name}_bucket`, { ...labels, le: "+Inf" })} ${sample.count}`);
      out.push(`${key(`${name}_sum`, labels)} ${sample.sum}`);
      out.push(`${key(`${name}_count`, labels)} ${sample.count}`);
    }
  }
  for (const [name, help] of Object.entries(PROCESS_GAUGE_HELP)) {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    out.push(`${name} ${processGauges.get(name) ?? 0}`);
  }
  return out.join("\n") + "\n";
}
