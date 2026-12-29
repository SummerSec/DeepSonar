import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  api,
  type DashboardSummaryAudit,
  type SummaryAuditIntegrityCategory,
  type SummaryAuditIntegrityFlag,
  type SummaryAuditProviderUsage,
  type SummaryAuditRun,
  type SummarySectionKey,
  type UsagePeriod,
} from "../../api";
import { formatTrendDay } from "../../dashboard-overview";
import { ApiRequestError } from "../../login-error";
import { formatTokenCount } from "../../session-viewer/parseAgentSession";
import { shanghaiYmd } from "../../usage-ledger";

const SECTION_LABELS: Record<SummarySectionKey, string> = {
  canvases: "画布列表",
  waiting_human_tasks: "等待人工任务",
  goal_messages: "目标补充消息",
  findings_summary: "发现统计摘要",
  recent_confirmed_findings: "近期已确认发现",
  active_shared_assets: "活跃共享资产",
  recent_decisions: "近期调度决策",
};

const CATEGORY_LABELS: Record<SummaryAuditIntegrityCategory, string> = {
  truncated: "存在截断",
  omitted: "存在遗漏",
  stale: "数据陈旧",
  failed: "获取或执行失败",
};

const INTEGRITY_CODE_LABELS: Record<string, string> = {
  summary_findings_truncated: "发现摘要已截断",
  summary_canvases_truncated: "画布列表已截断",
  summary_waiting_human_truncated: "等待人工列表已截断",
  summary_message_body_truncated: "消息正文达长度上限",
  summary_decision_detail_truncated: "决策说明达长度上限",
  runtime_context_truncated: "运行时上下文已截断",
  summary_missing: "摘要记录缺失",
  request_input_missing: "请求输入缺失",
  usage_not_reported: "提供方未上报用量",
  usage_unknown: "提供方用量未知",
  usage_ledger_missing: "模型请求缺少账本行",
  stale_state_fingerprint: "状态指纹已陈旧",
  stale_goal_revision: "目标修订已陈旧",
  autopilot_state_changed: "目标驱动状态已变更",
  job_failed: "调度作业执行失败",
  decision_failed: "决策预检或执行失败",
  gateway_error: "网关返回错误",
};

const OUTCOME_LABELS: Record<string, string> = {
  dispatched: "已派发任务",
  slept: "进入休眠",
  suspended_platform: "平台阻塞暂停",
  skipped_no_change: "状态无变化跳过",
  rejected_preflight: "预检拒绝",
  failed: "决策失败",
};

const JOB_STATUS_LABELS: Record<string, string> = {
  pending: "排队中",
  claimed: "已领取",
  provisioning: "准备中",
  running: "运行中",
  waiting_human: "等待人工",
  succeeded: "已完成",
  failed: "失败",
  timeout: "超时",
  cancelled: "已取消",
  orphan: "失联",
};

const UNAVAILABLE_LABEL = "不可取得";

export function formatBytesOrUnavailable(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return UNAVAILABLE_LABEL;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatProviderInputUsage(usage: SummaryAuditProviderUsage): string {
  if (usage.status === "unavailable") return UNAVAILABLE_LABEL;
  if (usage.status === "unknown" || usage.input_tokens === null) return "用量未知";
  if (usage.status === "partial") return `${formatTokenCount(usage.input_tokens)}（部分已确认）`;
  return formatTokenCount(usage.input_tokens);
}

function formatRunIntegrityBadge(run: SummaryAuditRun): { label: string; toneClass: string } {
  if (run.integrity.status === "failed") return { label: "获取或执行失败", toneClass: "is-bad" };
  if (run.integrity.status === "stale") return { label: "数据陈旧", toneClass: "is-warn" };
  if (run.integrity.status === "incomplete") return { label: "记录不完整", toneClass: "is-warn" };
  return { label: "记录完整", toneClass: "is-ok" };
}

function formatFlagLabel(flag: SummaryAuditIntegrityFlag): string {
  return INTEGRITY_CODE_LABELS[flag.code] ?? CATEGORY_LABELS[flag.category];
}

function isAccessDeniedError(cause: unknown): boolean {
  if (cause instanceof ApiRequestError) return cause.status === 401 || cause.status === 403;
  if (typeof cause === "object" && cause !== null && "status" in cause) {
    const status = (cause as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}

function formatRecordedTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return UNAVAILABLE_LABEL;
  const ymd = shanghaiYmd(date);
  const hm = new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(11, 16);
  return `${ymd} ${hm}`;
}

export interface ProjectSummaryAuditPanelProps {
  scope: "global" | "project";
  projectId?: string;
  period: UsagePeriod;
  customFrom: string;
  customTo: string;
  invalidCustom: boolean;
  canReadTasks: boolean;
}

export function ProjectSummaryAuditPanel({
  scope,
  projectId,
  period,
  customFrom,
  customTo,
  invalidCustom,
  canReadTasks,
}: ProjectSummaryAuditPanelProps) {
  const [audit, setAudit] = useState<DashboardSummaryAudit | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const fetchedSignatureRef = useRef<string | null>(null);

  const queryKey = JSON.stringify([period, period === "custom" ? customFrom : "", period === "custom" ? customTo : "", projectId ?? ""]);
  const requestSignature = `${queryKey}#${retryNonce}`;

  useEffect(() => {
    if (invalidCustom) {
      fetchedSignatureRef.current = null;
      setAudit(null);
      setAccessDenied(false);
      setError(customFrom && customTo ? "开始日期不能晚于结束日期" : "请选择开始与结束日期");
      setLoading(false);
      return;
    }
    if (fetchedSignatureRef.current === requestSignature) {
      setLoading(false);
      return;
    }
    let stop = false;
    setAudit(null);
    setError(null);
    setAccessDenied(false);
    setLoading(true);
    const query = period === "custom"
      ? { period, from: customFrom, to: customTo, project_id: projectId }
      : { period, project_id: projectId };
    api.dashboardSummaryAudit(query)
      .then((res) => {
        if (stop) return;
        fetchedSignatureRef.current = requestSignature;
        setAudit(res);
        setError(null);
        setAccessDenied(false);
        setLoading(false);
      })
      .catch((cause) => {
        if (stop) return;
        fetchedSignatureRef.current = null;
        setAudit(null);
        if (isAccessDeniedError(cause)) {
          setAccessDenied(true);
          setError("无权查看该范围的状态摘要审计。");
        } else {
          setAccessDenied(false);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
        setLoading(false);
      });
    return () => { stop = true; };
  }, [invalidCustom, requestSignature, period, customFrom, customTo, projectId]);

  if (accessDenied) {
    return <p className="usage-ledger__note">无权查看该范围的状态摘要审计。</p>;
  }

  if (error) {
    return (
      <div className="usage-ledger__error flex flex-wrap items-center gap-3" role="alert">
        <span>{error}</span>
        {!invalidCustom && (
          <button
            type="button"
            className="usage-ledger__toggle"
            onClick={() => setRetryNonce((prev) => prev + 1)}
          >
            重试
          </button>
        )}
      </div>
    );
  }

  if (loading && !audit) {
    return <p className="usage-ledger__note">正在加载状态摘要审计…</p>;
  }

  if (!audit) return null;

  const { totals } = audit;
  const maxSummaryBytesInSeries = Math.max(
    0,
    ...audit.series.map((day) => day.summary_size.max_bytes ?? 0),
  );
  const peakSummaryBytes = Math.max(1, maxSummaryBytesInSeries);
  const hasAnyAnomaly =
    totals.integrity_counts.truncated_runs > 0
    || totals.integrity_counts.omitted_runs > 0
    || totals.integrity_counts.stale_runs > 0
    || totals.integrity_counts.failed_runs > 0;

  return (
    <div className="space-y-4">
      <dl className="usage-ledger__totals" aria-label="状态摘要审计汇总">
        <AuditStat label="评估记录" value={String(totals.runs)} />
        <AuditStat
          label="持久化提示词最大"
          value={formatBytesOrUnavailable(totals.request_input.max_bytes)}
          title={totals.request_input.total_bytes === null ? "未记录持久化提示词" : `持久化提示词合计 ${formatBytesOrUnavailable(totals.request_input.total_bytes)}`}
        />
        <AuditStat
          label="摘要序列化最大"
          value={formatBytesOrUnavailable(totals.summary_size.max_bytes)}
          title={totals.summary_size.total_bytes === null ? "未记录持久化摘要" : `持久化摘要重序列化合计 ${formatBytesOrUnavailable(totals.summary_size.total_bytes)}`}
        />
        <AuditStat
          label="提供方输入用量"
          value={
            totals.provider_usage.status === "partial" && totals.provider_usage.input_tokens !== null
              ? formatTokenCount(totals.provider_usage.input_tokens)
              : formatProviderInputUsage(totals.provider_usage)
          }
          sub={totals.provider_usage.status === "partial" ? "部分已确认" : undefined}
          title={
            totals.provider_usage.status === "complete" || totals.provider_usage.status === "partial"
              ? `已结算 ${totals.provider_usage.settled} / 请求 ${totals.provider_usage.requests} · 未知 ${totals.provider_usage.unknown} · 未上报 ${totals.provider_usage.not_reported}`
              : "未取得提供方已结算用量"
          }
        />
        <AuditStat label="提供方费用" value={UNAVAILABLE_LABEL} title="模型提供方费用未记录" />
        <AuditStat
          label="存在截断"
          value={String(totals.integrity_counts.truncated_runs)}
          sub={audit.integrity_scope === "visible_sections_only" ? "按可见分段" : undefined}
        />
        <AuditStat label="存在遗漏" value={String(totals.integrity_counts.omitted_runs)} />
        <AuditStat label="数据陈旧" value={String(totals.integrity_counts.stale_runs)} />
        <AuditStat label="获取或执行失败" value={String(totals.integrity_counts.failed_runs)} />
      </dl>

      <p className="usage-ledger__note">
        {audit.range.days[0]} → {audit.range.days.at(-1)} · 北京时间 · 只读查询，不改写历史记录
        {audit.integrity_scope === "visible_sections_only" ? " · 按当前可见分段统计" : ""}
      </p>

      {totals.runs === 0 ? (
        <p className="usage-ledger__empty">该时间范围内没有状态摘要审计记录。</p>
      ) : (
        <>
          <div className="usage-ledger__series-box">
            <div className="usage-ledger__series-head">
              <span>按日摘要序列化峰值</span>
              <small>峰值 {formatBytesOrUnavailable(maxSummaryBytesInSeries > 0 ? maxSummaryBytesInSeries : null)}</small>
            </div>
            <div
              className={`usage-ledger__series is-audit${audit.series.length > 14 ? " is-dense" : ""}`}
              aria-label="按日摘要规模"
            >
              {audit.series.map((day) => {
                const maxBytes = day.summary_size.max_bytes;
                const pct = maxBytes !== null && maxBytes > 0
                  ? Math.max(6, Math.round((maxBytes / peakSummaryBytes) * 100))
                  : 3;
                const dayAnomalies =
                  day.integrity_counts.truncated_runs
                  + day.integrity_counts.omitted_runs
                  + day.integrity_counts.stale_runs
                  + day.integrity_counts.failed_runs;
                return (
                  <div
                    key={day.date}
                    className="usage-ledger__col"
                    title={`${day.date} · 记录 ${day.runs} · 持久化提示词最大 ${formatBytesOrUnavailable(day.request_input.max_bytes)} · 摘要序列化最大 ${formatBytesOrUnavailable(day.summary_size.max_bytes)} · 提供方输入 ${formatProviderInputUsage(day.provider_usage)} · 异常 ${dayAnomalies}`}
                  >
                    {audit.series.length <= 14 && (
                      <span className="usage-ledger__val">
                        {day.runs === 0 ? "—" : maxBytes !== null ? formatBytesOrUnavailable(maxBytes) : UNAVAILABLE_LABEL}
                      </span>
                    )}
                    <div className="usage-ledger__bar">
                      <span style={{ height: `${pct}%` }} />
                    </div>
                    <small>{formatTrendDay(day.date)}</small>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="usage-ledger__tables is-audit">
          <section>
            <h3>按日期历史</h3>
            <div className="usage-ledger__table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>日期</th>
                    <th>记录</th>
                    <th>持久化提示词最大</th>
                    <th>摘要序列化最大</th>
                    <th>提供方输入用量</th>
                    <th>提供方费用</th>
                    <th>完整性状态</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.series.filter((day) => day.runs > 0).map((day) => {
                    const anomalies = [
                      day.integrity_counts.truncated_runs > 0 ? `截断 ${day.integrity_counts.truncated_runs}` : null,
                      day.integrity_counts.omitted_runs > 0 ? `遗漏 ${day.integrity_counts.omitted_runs}` : null,
                      day.integrity_counts.stale_runs > 0 ? `陈旧 ${day.integrity_counts.stale_runs}` : null,
                      day.integrity_counts.failed_runs > 0 ? `失败 ${day.integrity_counts.failed_runs}` : null,
                    ].filter(Boolean);
                    return (
                      <tr key={day.date}>
                        <td>{day.date}</td>
                        <td>{day.runs}</td>
                        <td>{formatBytesOrUnavailable(day.request_input.max_bytes)}</td>
                        <td>{formatBytesOrUnavailable(day.summary_size.max_bytes)}</td>
                        <td>{formatProviderInputUsage(day.provider_usage)}</td>
                        <td title="模型提供方费用未记录">{UNAVAILABLE_LABEL}</td>
                        <td>{anomalies.length > 0 ? anomalies.join(" · ") : "记录完整"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {scope === "global" && audit.projects.length > 0 && (
            <section>
              <h3>按项目汇总</h3>
              <div className="usage-ledger__table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>项目</th>
                      <th>记录</th>
                      <th>持久化提示词最大</th>
                      <th>摘要序列化最大</th>
                      <th>提供方输入用量</th>
                      <th>提供方费用</th>
                      <th>异常计数</th>
                    </tr>
                  </thead>
                  <tbody>
                    {audit.projects.map((proj) => {
                      const anomalies = [
                        proj.integrity_counts.truncated_runs > 0 ? `截断 ${proj.integrity_counts.truncated_runs}` : null,
                        proj.integrity_counts.omitted_runs > 0 ? `遗漏 ${proj.integrity_counts.omitted_runs}` : null,
                        proj.integrity_counts.stale_runs > 0 ? `陈旧 ${proj.integrity_counts.stale_runs}` : null,
                        proj.integrity_counts.failed_runs > 0 ? `失败 ${proj.integrity_counts.failed_runs}` : null,
                      ].filter(Boolean);
                      return (
                        <tr key={proj.id}>
                          <td>
                            <Link to={`/projects/${proj.id}/usage?view=summary-audit`}>{proj.name}</Link>
                            <small>最近 {formatRecordedTime(proj.latest_recorded_at)}</small>
                          </td>
                          <td>{proj.runs}</td>
                          <td>{formatBytesOrUnavailable(proj.request_input.max_bytes)}</td>
                          <td>{formatBytesOrUnavailable(proj.summary_size.max_bytes)}</td>
                          <td>{formatProviderInputUsage(proj.provider_usage)}</td>
                          <td title="模型提供方费用未记录">{UNAVAILABLE_LABEL}</td>
                          <td>{anomalies.length > 0 ? anomalies.join(" · ") : "记录完整"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {canReadTasks && audit.run_details_visible ? (
            <section>
              <h3>评估记录明细{hasAnyAnomaly ? "（含异常标识）" : ""}</h3>
              <div className="usage-ledger__table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>时间 / 轮次</th>
                      {scope === "global" && <th>项目</th>}
                      <th>持久化提示词字节</th>
                      <th className="is-audit-details">摘要序列化字节</th>
                      <th>提供方输入用量</th>
                      <th>提供方费用</th>
                      <th className="is-audit-details">状态与完整性</th>
                    </tr>
                  </thead>
                  <tbody>
                    {audit.runs.map((run) => {
                      const badge = formatRunIntegrityBadge(run);
                      const jobLabel = JOB_STATUS_LABELS[run.job_status] ?? run.job_status;
                      const outcomeLabel = run.decision_outcome
                        ? (OUTCOME_LABELS[run.decision_outcome] ?? run.decision_outcome)
                        : null;
                      return (
                        <tr key={run.job_id}>
                          <td>
                            <span>{formatRecordedTime(run.recorded_at)}</span>
                            <small>
                              {run.goal_round_number ? `第 ${run.goal_round_number} 轮` : "轮次未记录"}
                              {run.goal_revision ? ` · v${run.goal_revision}` : ""}
                            </small>
                          </td>
                          {scope === "global" && <td>{run.project_name}</td>}
                          <td>
                            <span>{formatBytesOrUnavailable(run.request_input.bytes)}</span>
                            {run.request_input.chars !== null && <small>{run.request_input.chars} 字符</small>}
                          </td>
                          <td className="is-audit-details">
                            <span>{formatBytesOrUnavailable(run.summary_size.bytes)}</span>
                            {run.summary_size.sections.length > 0 && (
                              <details className="mt-1">
                                <summary className="cursor-pointer text-[11px] text-zinc-400">分段序列化字节</summary>
                                <ul className="mt-1 space-y-0.5 text-[11px] font-mono text-zinc-400">
                                  {run.summary_size.sections.map((section) => (
                                    <li key={section.key}>
                                      {SECTION_LABELS[section.key]}：
                                      {formatBytesOrUnavailable(section.bytes)}
                                      {section.count !== null ? `（${section.count} 项）` : ""}
                                    </li>
                                  ))}
                                </ul>
                              </details>
                            )}
                          </td>
                          <td>
                            <span>{formatProviderInputUsage(run.provider_usage)}</span>
                            {run.provider_usage.requests > 0 && (
                              <small>
                                请求 {run.provider_usage.requests} · 已结算 {run.provider_usage.settled}
                                {run.provider_usage.unknown > 0 ? ` · 未知 ${run.provider_usage.unknown}` : ""}
                                {run.provider_usage.not_reported > 0 ? ` · 未上报 ${run.provider_usage.not_reported}` : ""}
                              </small>
                            )}
                          </td>
                          <td title="模型提供方费用未记录">{UNAVAILABLE_LABEL}</td>
                          <td className="is-audit-details">
                            <span className={`font-medium ${badge.toneClass === "is-bad" ? "text-rose-400" : badge.toneClass === "is-warn" ? "text-amber-300" : "text-emerald-400"}`}>
                              {badge.label}
                            </span>
                            <small>{outcomeLabel ? `${jobLabel} · ${outcomeLabel}` : jobLabel}</small>
                            {run.integrity.flags.length > 0 && (
                              <details className="mt-1">
                                <summary className="cursor-pointer text-[11px] text-zinc-400">
                                  详情（{run.integrity.flags.length} 项）
                                </summary>
                                <ul className="mt-1 space-y-0.5 text-[11px] text-zinc-400">
                                  {run.integrity.flags.map((flag) => (
                                    <li key={flag.code}>
                                      {CATEGORY_LABELS[flag.category]}：{formatFlagLabel(flag)}
                                    </li>
                                  ))}
                                </ul>
                              </details>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          ) : (
            <p className="usage-ledger__note">仅展示项目与按日汇总。</p>
          )}
          </div>
        </>
      )}
    </div>
  );
}

function AuditStat({ label, value, sub, title }: { label: string; value: string; sub?: string; title?: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd title={title}>
        {value}
        {sub && <small>{sub}</small>}
      </dd>
    </div>
  );
}
