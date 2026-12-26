import { Library, Lock, RotateCw, TriangleAlert } from "kubai-icons-react";
import { useCallback, useEffect, useState } from "react";
import {
  SkillObservabilityHttpError,
  projectKnowledgeApi,
  type JobSkillObservabilitySummary,
  type SkillObservabilityCountOrUnknown,
  type SkillObservabilityQuery,
  type SkillObservabilityReadability,
  type SkillObservabilitySummary,
} from "../../ProjectKnowledgeApi";

export type SkillObservabilityLoadState =
  | { kind: "idle" | "loading" }
  | { kind: "ready"; requestKey: string; projectId: string; data: SkillObservabilitySummary }
  | { kind: "forbidden"; requestKey: string; message: string }
  | { kind: "unavailable"; requestKey: string; message: string };

function formatReadability(value: SkillObservabilityReadability): string {
  if (value === true) return "可读";
  if (value === false) return "不可读";
  return "未知";
}

function formatCountOrUnknown(value: SkillObservabilityCountOrUnknown): string {
  return value === "unknown" ? "未知" : String(value);
}

function formatRatio(numerator: number, denominator: number, rate: number | null): string {
  if (denominator <= 0 || rate === null) return `${numerator} / ${denominator}（无样本）`;
  return `${numerator} / ${denominator}（${(rate * 100).toFixed(3)}%）`;
}

function isValidNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 观察组占比分子严格 fail-closed 校验：
 * 缺失/非整数/越界时直接展示「未知」且隐藏组内外拆分，绝不沿用旧 observed_group_pull_rate。
 */
function resolveCohortStats(jobCounts: SkillObservabilitySummary["job_counts"]): {
  ratioText: string;
  splitHint: string | undefined;
} {
  const cohortPulled = jobCounts.observed_group_pulled_jobs;
  const cohortTotal = jobCounts.observed_group_jobs;
  const totalPulled = jobCounts.business_skill_pulled_jobs;
  const validCounts =
    isValidNonNegativeInt(cohortPulled) &&
    isValidNonNegativeInt(cohortTotal) &&
    isValidNonNegativeInt(totalPulled) &&
    cohortPulled <= totalPulled &&
    cohortPulled <= cohortTotal;
  if (!validCounts) {
    return { ratioText: "未知", splitHint: undefined };
  }
  const rate = cohortTotal > 0 ? cohortPulled / cohortTotal : null;
  return {
    ratioText: formatRatio(cohortPulled, cohortTotal, rate),
    splitHint: totalPulled !== cohortPulled
      ? `组内 ${cohortPulled} / 组外 ${totalPulled - cohortPulled}`
      : undefined,
  };
}

function formatQueryStatus(status: JobSkillObservabilitySummary["query_status"]): string {
  if (status === "matched") return "已匹配";
  if (status === "no_match") return "查询无匹配";
  return "未知";
}

function formatPullStatus(status: JobSkillObservabilitySummary["pull_status"]): string {
  if (status === "server_returned") return "服务端有记录";
  if (status === "denied") return "请求被拒";
  if (status === "failed") return "传输失败";
  return "未知";
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: string }).name === "AbortError");
}

function StatCell({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px]" style={{ color: "var(--muted)" }}>{label}</div>
      <div className="mt-0.5 text-[14px] font-medium tabular-nums" style={{ color: "var(--text)" }}>
        {value}
      </div>
      {hint && (
        <div className="mt-0.5 text-[11px]" style={{ color: "var(--muted)" }}>{hint}</div>
      )}
    </div>
  );
}

export interface SkillObservabilityPanelProps {
  projectId: string;
  query?: SkillObservabilityQuery;
  refreshKey?: number;
  /** 仅用于测试或外层预注入，默认通过只读 API 加载。 */
  loadFn?: (projectId: string, query: SkillObservabilityQuery, signal: AbortSignal) => Promise<SkillObservabilitySummary>;
}

/**
 * #1850 项目级业务 Skill 只读可观测面板：
 * - 分列项目 Skill / 可信外部来源目录（快照与当前实时可读性分离）/ project-memory / 内置控制说明；
 * - 观察组分母与归档覆盖分母独立显示；
 * - 401/403 立即清空旧状态，绝不保留失权数据；
 * - 5xx/网络错误明确展示「统计不可用（未知）」，绝不回填 0。
 */
export function SkillObservabilityPanel({
  projectId,
  query,
  refreshKey = 0,
  loadFn = projectKnowledgeApi.skillObservability,
}: SkillObservabilityPanelProps) {
  const [state, setState] = useState<SkillObservabilityLoadState>({ kind: "loading" });
  const [expanded, setExpanded] = useState(false);
  const [localRefresh, setLocalRefresh] = useState(0);

  const since = query?.since;
  const until = query?.until;
  const version = query?.version;
  const jobType = query?.job_type;
  const requestKey = `${projectId}\0${since ?? ""}\0${until ?? ""}\0${version ?? ""}\0${jobType ?? ""}\0${refreshKey}\0${localRefresh}`;

  const reload = useCallback(() => {
    setLocalRefresh((value) => value + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setState({ kind: "loading" });
    loadFn(projectId, { since, until, version, job_type: jobType }, controller.signal)
      .then((data) => {
        if (!active || controller.signal.aborted) return;
        if (data.project_id !== projectId) {
          setState({ kind: "unavailable", requestKey, message: "统计不可用（未知），不影响原任务状态" });
          return;
        }
        setState({ kind: "ready", requestKey, projectId, data });
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted || isAbortError(error)) return;
        const status = error instanceof SkillObservabilityHttpError ? error.status : null;
        if (status === 401 || status === 403) {
          // 权限撤销时立即丢弃一切旧数据，严禁继续展示。
          setState({ kind: "forbidden", requestKey, message: "无权查看项目技能观测统计（权限已撤销或未授权）" });
          return;
        }
        // 服务不可用时显式标未知，绝不回填 0。
        setState({ kind: "unavailable", requestKey, message: "统计不可用（未知），不影响原任务状态" });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [projectId, since, until, version, jobType, refreshKey, localRefresh, requestKey, loadFn]);

  // 渲染当帧即按 projectId + requestKey 门控，防止切换项目或刷新当帧闪现旧项目数据。
  const visibleState: SkillObservabilityLoadState =
    state.kind === "ready"
      ? state.projectId === projectId && state.data.project_id === projectId && state.requestKey === requestKey
        ? state
        : { kind: "loading" }
      : state.kind === "forbidden" || state.kind === "unavailable"
        ? state.requestKey === requestKey
          ? state
          : { kind: "loading" }
        : state;

  return (
    <section
      aria-label="业务 Skill 加载只读观测"
      className="ds-surface shrink-0 rounded-2xl px-4 py-3"
      style={{ borderColor: "var(--border)" }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Library size={15} trigger="none" />
          <h3 className="text-[13px] font-medium" style={{ color: "var(--text)" }}>
            Skill 目录与加载观测（只读）
          </h3>
          {visibleState.kind === "ready" && (
            <span className="text-[11px]" style={{ color: "var(--muted)" }}>
              采样：{visibleState.data.sampling_snapshot_at}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {visibleState.kind === "ready" && (
            <button
              type="button"
              className="kb-btn is-compact"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              <span>{expanded ? "收起环节明细" : "查看环节明细"}</span>
            </button>
          )}
          <button type="button" className="kb-btn is-compact" onClick={reload}>
            <RotateCw size={13} trigger="auto" />
            <span>刷新统计</span>
          </button>
        </div>
      </div>

      {visibleState.kind === "loading" && (
        <p className="mt-2 text-[12px]" style={{ color: "var(--muted)" }}>
          正在读取只读统计…
        </p>
      )}

      {visibleState.kind === "forbidden" && (
        <div
          role="alert"
          className="mt-2 flex items-center gap-2 text-[12px]"
          style={{ color: "var(--text)" }}
        >
          <Lock size={14} trigger="none" />
          <span>{visibleState.message}</span>
        </div>
      )}

      {visibleState.kind === "unavailable" && (
        <div
          role="status"
          className="mt-2 flex items-center gap-2 text-[12px]"
          style={{ color: "var(--muted)" }}
        >
          <TriangleAlert size={14} trigger="none" />
          <span>{visibleState.message}</span>
        </div>
      )}

      {visibleState.kind === "ready" && (() => {
        const cohortStats = resolveCohortStats(visibleState.data.job_counts);
        return (
        <div className="mt-3 space-y-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
            <StatCell
              label="项目 Skill"
              value={String(visibleState.data.catalog_scope.project_skill_count)}
              hint={`全局目录：${visibleState.data.catalog_scope.global_catalog_empty === false ? "非空" : visibleState.data.catalog_scope.global_catalog_empty === true ? "为空" : "未知"}`}
            />
            <StatCell
              label="外部可信来源"
              value={`${visibleState.data.catalog_scope.external_source_count} 源 / ${visibleState.data.catalog_scope.external_module_count} 条`}
              hint={`当前实时：${formatReadability(visibleState.data.catalog_scope.live_readable)}`}
            />
            <StatCell
              label="观察组有拉取记录占比"
              value={cohortStats.ratioText}
              hint="仅统计观察组内，非失败率"
            />
            <StatCell
              label="归档覆盖（独立分母）"
              value={formatRatio(
                visibleState.data.job_counts.archive_covered_jobs,
                visibleState.data.job_counts.total_jobs,
                visibleState.data.job_counts.archive_coverage_rate,
              )}
              hint={`缺失归档：${visibleState.data.job_counts.archive_missing_jobs}（非未读）`}
            />
            <StatCell
              label="业务 Skill 记录 / 请求"
              value={`${visibleState.data.usage_counts.business_skill_dedup_records} 条 / ${
                visibleState.data.usage_counts.business_skill_request_count === null
                  ? "未知"
                  : `${visibleState.data.usage_counts.business_skill_request_count} 次`
              }`}
              hint="去重记录不等同请求次数"
            />
            <StatCell
              label="Memory / 内置说明"
              value={`${visibleState.data.usage_counts.project_memory_records} / ${formatCountOrUnknown(visibleState.data.usage_counts.builtin_instruction_reads)}`}
              hint="与业务 Skill 独立分列"
            />
          </div>

          {expanded && (
            <div
              className="grid grid-cols-2 gap-3 border-t pt-3 sm:grid-cols-4"
              style={{ borderColor: "var(--border)" }}
            >
              <StatCell
                label="服务端有记录 Job"
                value={String(visibleState.data.stage_breakdown.server_recorded_jobs)}
                hint={cohortStats.splitHint}
              />
              <StatCell
                label="获授权无使用记录"
                value={String(visibleState.data.stage_breakdown.authorized_without_usage_jobs)}
                hint={`证据不足：${visibleState.data.stage_breakdown.evidence_insufficient_jobs}`}
              />
              <StatCell label="查询无匹配 Job" value={formatCountOrUnknown(visibleState.data.stage_breakdown.query_no_match_jobs)} />
              <StatCell
                label="请求被拒 / 传输失败"
                value={`${formatCountOrUnknown(visibleState.data.stage_breakdown.pull_denied_jobs)} / ${formatCountOrUnknown(visibleState.data.stage_breakdown.pull_failed_jobs)}`}
              />
              <StatCell
                label="客户端读取已确认 / 未知"
                value={`${formatCountOrUnknown(visibleState.data.stage_breakdown.client_read_confirmed_jobs)} / ${visibleState.data.stage_breakdown.client_read_unknown_jobs}`}
              />
              <StatCell
                label="反馈已记录 / 未知"
                value={`${visibleState.data.usage_counts.business_skill_feedback_recorded} / ${visibleState.data.usage_counts.business_skill_feedback_unknown}`}
                hint="缺反馈记为未知，非未采用"
              />
              <StatCell
                label="显式确认采用"
                value={String(visibleState.data.usage_counts.business_skill_adopted_confirmed)}
              />
              <StatCell
                label="总 Job / 获授权"
                value={`${visibleState.data.job_counts.total_jobs} / ${visibleState.data.job_counts.authorized_jobs}`}
              />
            </div>
          )}

          {expanded && visibleState.data.data_notes.length > 0 && (
            <ul className="space-y-1 text-[11px]" style={{ color: "var(--muted)" }}>
              {visibleState.data.data_notes.map((note) => (
                <li key={note}>• {note}</li>
              ))}
            </ul>
          )}
        </div>
        );
      })()}
    </section>
  );
}

/** Job 详情只读业务 Skill 加载环节摘要（无项目读取权限时字段省略，组件不渲染）。 */
export function JobSkillObservabilitySection({
  summary,
}: {
  summary: JobSkillObservabilitySummary | null | undefined;
}) {
  if (summary === undefined) {
    return null;
  }
  if (summary === null) {
    return (
      <section className="theme-surface rounded-2xl p-4 ring-1" aria-label="Skill 加载观测">
        <div className="mb-1 text-[11px] font-medium" style={{ color: "var(--muted)" }}>
          Skill 加载观测（只读）
        </div>
        <p className="text-[12px]" style={{ color: "var(--muted)" }}>
          统计不可用（未知）。不影响原任务状态。
        </p>
      </section>
    );
  }

  return (
    <section className="theme-surface rounded-2xl p-4 ring-1" aria-label="Skill 加载观测">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="text-[11px] font-medium" style={{ color: "var(--muted)" }}>
          Skill 加载观测（只读）
        </div>
        <span className="text-[11px]" style={{ color: "var(--text)" }}>
          结论：{summary.evidence_label} · 是否采用：{summary.adoption_label}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCell label="工具授权" value={summary.authorized ? "已授权" : "未授权"} />
        <StatCell
          label="冻结目录范围"
          value={`项目 ${summary.catalog_scope.project_skill_count} / 外部 ${summary.catalog_scope.external_source_count} 源 ${summary.catalog_scope.external_module_count} 条`}
          hint={`当前实时：${formatReadability(summary.catalog_scope.live_readable)}`}
        />
        <StatCell label="查询状态" value={formatQueryStatus(summary.query_status)} />
        <StatCell label="拉取状态" value={formatPullStatus(summary.pull_status)} />
        <StatCell
          label="客户端读取证据"
          value={summary.client_read_evidence === "confirmed" ? "已确认" : "未知"}
          hint={summary.archive_present ? "会话归档存在" : "缺少会话归档（非未读）"}
        />
        <StatCell
          label="采用反馈状态"
          value={summary.feedback_status === "recorded" ? "已记录" : "未知"}
          hint="缺反馈不计作未采用"
        />
        <StatCell
          label="业务 Skill 记录 / 请求"
          value={`${summary.business_skill_dedup_records} 条 / ${
            summary.business_skill_request_count === null
              ? "未知"
              : `${summary.business_skill_request_count} 次`
          }`}
        />
        <StatCell
          label="Memory / 内置说明"
          value={`${summary.project_memory_records} / ${formatCountOrUnknown(summary.builtin_instruction_reads)}`}
        />
      </div>
    </section>
  );
}
