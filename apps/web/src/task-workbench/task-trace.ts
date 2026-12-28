import type { TaskTraceEntry, TaskTraceKind } from "./types";

export type TraceJob = {
  id: string;
  type?: string | null;
  status?: string | null;
  role_name?: string | null;
  created_at?: string | null;
  started_at?: string | null;
};

export type TraceFact = {
  id: string;
  verification_status?: string | null;
  created_at?: string | null;
};

export type TraceFinding = {
  id: string;
  verify_status?: string | null;
  created_at?: string | null;
};

export type TraceReport = {
  id?: string;
  version: number;
  status: string;
  created_at?: string;
  updated_at?: string;
  generated_at?: string | null;
};

export type TaskTraceInput = {
  objective: string;
  createdAt: string;
  jobs?: readonly TraceJob[];
  targetJson?: Record<string, unknown> | null;
  facts?: readonly TraceFact[];
  findings?: readonly TraceFinding[];
  report?: TraceReport | null;
  lifecycleLabel?: string | null;
  lifecycleReason?: string | null;
};

const TRACE_ORDER: TaskTraceKind[] = [
  "intent",
  "plan",
  "capability",
  "run",
  "evidence",
  "decision",
  "report",
];

/** Browser-safe digest for UI projection; not a security hash. */
export function taskTraceDigest(sourceRefs: readonly string[], stamp: string): string {
  const text = `${sourceRefs.join("|")}@${stamp}`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function stampOf(value: string | null | undefined, fallback: string): string {
  if (!value) return fallback;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function entry(
  kind: TaskTraceKind,
  title: string,
  status: string,
  reason: string | null,
  sourceRefs: string[],
  createdAt: string,
): TaskTraceEntry {
  return {
    id: `trace:${kind}`,
    kind,
    title,
    status,
    reason,
    source_refs: sourceRefs,
    digest: sourceRefs.length ? taskTraceDigest(sourceRefs, createdAt) : null,
    created_at: createdAt,
  };
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const PLAN_STOP_REASON_LABELS: Record<string, string> = {
  missing_output: "前置子任务缺少留存输出",
  budget_exhausted: "执行预算已耗尽",
  dependency_failed: "前置依赖未成功",
  upstream_failed: "前置依赖未成功",
  attestation_failed: "结果核验未通过",
  no_progress: "连续无新进展",
  unknown_effect: "存在未确认外部操作",
  cancelled: "子任务已取消",
  timeout: "子任务超时",
  failed: "子任务执行失败",
};

export function formatPlanStopReasonLabel(stopReason: string): string {
  const key = stopReason.trim().toLowerCase();
  return PLAN_STOP_REASON_LABELS[key] ?? "执行计划已停止";
}

function projectPlanTraceEntry(
  targetJson: Record<string, unknown> | null | undefined,
  hub: TraceJob | undefined,
  createdAt: string,
): TaskTraceEntry {
  const objective = readRecord(targetJson?.plan_objective);
  const execution = readRecord(targetJson?.plan_execution);
  if (objective || execution) {
    const origin = objective?.origin === "user"
      ? "用户目标"
      : objective?.origin === "scheduler_default"
        ? "Hub 自主 DAG"
        : "Plan v2";
    const attestation = objective?.require_operator_attestation === true ? " · 需人工验签" : "";
    const route = typeof execution?.route_revision === "string" ? ` · 路线 r${execution.route_revision}` : "";
    const budget = readRecord(objective?.budget);
    const maxTasks = typeof budget?.max_tasks === "number" ? budget.max_tasks : null;
    const dispatched = typeof execution?.lifetime_tasks_dispatched === "number" ? execution.lifetime_tasks_dispatched : null;
    const progress = dispatched !== null
      ? maxTasks !== null
        ? ` · 派发 ${dispatched}/${maxTasks}`
        : ` · 派发 ${dispatched}`
      : "";
    const rawStatus = typeof objective?.status === "string" ? objective.status : null;
    const stopReason = typeof execution?.stop_reason === "string" ? execution.stop_reason : null;
    const status = rawStatus === "completed" || stopReason === "complete"
      ? "succeeded"
      : rawStatus === "stopped" || (stopReason && stopReason !== "complete")
        ? "failed"
        : execution
          ? "running"
          : hub?.status ?? "pending";
    const reason = stopReason && stopReason !== "complete"
      ? `停止原因：${formatPlanStopReasonLabel(stopReason)}`
      : rawStatus === "completed"
        ? objective?.require_operator_attestation === true
          ? "DAG 留存输出已完成，等待操作员判据签收"
          : "DAG 留存输出已完成，进入常规验证与收口门"
        : execution
          ? "Scheduler 按依赖与留存输出自动推进子任务"
          : "目标已就绪，等待 Hub 提交 Plan v2 路线";
    const refs = [
      ...(typeof execution?.plan_job_id === "string" ? [`job:${execution.plan_job_id}`] : hub ? [`job:${hub.id}`] : []),
      ...(typeof objective?.objective_id === "string" ? [`plan_objective:${objective.objective_id}`] : []),
    ];
    const stamp = stampOf(
      (typeof execution?.stopped_at === "string" ? execution.stopped_at : null)
        ?? (typeof execution?.last_progress_at === "string" ? execution.last_progress_at : null)
        ?? (typeof objective?.updated_at === "string" ? objective.updated_at : null)
        ?? hub?.created_at,
      createdAt,
    );
    return entry("plan", `Plan v2（${origin}${attestation}${route}${progress}）`, status, reason, refs, stamp);
  }
  return entry(
    "plan",
    hub ? "Hub 已根据当前证据选择下一步" : "计划尚未投影到可查询结构",
    hub?.status ?? "pending",
    hub ? null : "Hub 可按任务复杂度选择单轮决策或 Plan v2 DAG",
    hub ? [`job:${hub.id}`] : [],
    stampOf(hub?.created_at, createdAt),
  );
}

export function projectTaskTrace(input: TaskTraceInput): TaskTraceEntry[] {
  const createdAt = stampOf(input.createdAt, new Date().toISOString());
  const jobs = input.jobs ?? [];
  const facts = input.facts ?? [];
  const findings = input.findings ?? [];
  const hub = jobs.find((job) => (job.type ?? "").toLowerCase() === "hub_reason") ?? jobs[0];
  const roles = [...new Set(jobs.map((job) => job.role_name || job.type).filter((value): value is string => Boolean(value)))];
  const latestJobStamp = jobs.reduce((best, job) => stampOf(job.started_at ?? job.created_at, best), createdAt);
  const evidenceStamp = [...facts, ...findings].reduce(
    (best, row) => stampOf(row.created_at, best),
    createdAt,
  );
  const reportStamp = stampOf(
    input.report?.generated_at ?? input.report?.updated_at ?? input.report?.created_at,
    createdAt,
  );

  const rows: TaskTraceEntry[] = [
    entry("intent", input.objective.trim() || "任务目标", "ready", null, [], createdAt),
    projectPlanTraceEntry(input.targetJson, hub, createdAt),
    entry(
      "capability",
      roles.length ? `已使用：${roles.slice(0, 4).join("、")}` : "尚未选择能力包",
      roles.length ? "active" : "pending",
      "Capability Pack 契约未落地前，只投影已冻结角色",
      roles.slice(0, 8).map((role, index) => `role:${role}:${index}`),
      latestJobStamp,
    ),
    entry(
      "run",
      jobs.length ? `${jobs.length} 次运行` : "还没有运行记录",
      jobs.some((job) => ["pending", "claimed", "provisioning", "running", "waiting_human"].includes(job.status ?? ""))
        ? "running"
        : jobs.length ? "idle" : "pending",
      null,
      jobs.slice(0, 8).map((job) => `job:${job.id}`),
      latestJobStamp,
    ),
    entry(
      "evidence",
      `${facts.length} 条事实 · ${findings.length} 条发现`,
      facts.length || findings.length ? "ready" : "pending",
      null,
      [...facts.slice(0, 4).map((fact) => `fact:${fact.id}`), ...findings.slice(0, 4).map((finding) => `finding:${finding.id}`)],
      evidenceStamp,
    ),
    entry(
      "decision",
      input.lifecycleLabel ?? "尚未形成判断",
      "projected",
      input.lifecycleReason ?? null,
      findings.slice(0, 6).map((finding) => `finding:${finding.id}`),
      evidenceStamp,
    ),
    entry(
      "report",
      input.report ? `报告 v${input.report.version}` : "报告尚未生成",
      input.report?.status ?? "none",
      input.report ? null : "执行结束、证据成立和报告生成是三条独立状态",
      input.report?.id ? [`report:${input.report.id}`] : [],
      reportStamp,
    ),
  ];

  return TRACE_ORDER.map((kind) => rows.find((row) => row.kind === kind)!);
}
