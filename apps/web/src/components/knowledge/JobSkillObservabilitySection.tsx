import { Activity, Ban, CircleCheck, Library, Terminal } from "kubai-icons-react";
import { useState } from "react";
import {
  platformOpLabel,
  SOURCE_KIND_META,
} from "./skill-observability-format";
import type {
  JobPlatformApiCall,
  JobSkillObservabilitySummary,
  JobSkillRecord,
  PlatformApiOperationSummary,
} from "../../ProjectKnowledgeApi";

export function toolDisplayName(operation: string): string {
  return platformOpLabel(operation);
}

function formatShortTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const JOB_SKILL_STATUS_META: Record<
  JobSkillRecord["status"],
  { label: string; tone: "ok" | "info" | "warn" | "danger" }
> = {
  adopted: { label: "已采用", tone: "ok" },
  pulled: { label: "已拉取", tone: "info" },
  searched_only: { label: "搜中未用", tone: "warn" },
  denied: { label: "被拒", tone: "danger" },
  failed: { label: "失败", tone: "danger" },
};

/**
 * Job 详情页「Skill 使用与平台 API 明细」：
 * - 直接列出本次运行使用了哪些 Skill、搜中未用哪些、调用了哪些平台 API；
 * - 无任何记录且无异常时保持极简一行状态，不发出警告样式。
 */
export function JobSkillObservabilitySection({
  summary,
}: {
  summary: JobSkillObservabilitySummary | null | undefined;
}) {
  const [showAllCalls, setShowAllCalls] = useState(false);

  if (summary === undefined) {
    return null;
  }
  if (summary === null) {
    return (
      <section className="theme-surface rounded-2xl p-4 ring-1" aria-label="Skill 使用与平台 API 明细">
        <div className="mb-1 text-[11px] font-medium" style={{ color: "var(--muted)" }}>
          Skill 使用与平台 API 明细
        </div>
        <p className="text-[12px]" style={{ color: "var(--muted)" }}>
          统计暂不可用（未知）。
        </p>
      </section>
    );
  }

  const skillRecords: JobSkillRecord[] = summary.skill_records ?? [];
  const apiCalls: JobPlatformApiCall[] = summary.platform_api_calls ?? [];
  const apiSummary: PlatformApiOperationSummary[] = summary.platform_api_summary ?? [];
  const dataNotes: string[] = summary.data_notes ?? [];

  const usedCount = skillRecords.length > 0
    ? skillRecords.filter((r) => r.pulled).length
    : summary.business_skill_dedup_records;
  const searchedOnlyCount = skillRecords.filter((r) => r.status === "searched_only").length;
  const totalApiCalls = apiSummary.reduce((acc, row) => acc + row.total_calls, 0) || apiCalls.length;
  const visibleCalls = showAllCalls ? apiCalls : apiCalls.slice(0, 8);
  const nothingHappened =
    skillRecords.length === 0 &&
    apiCalls.length === 0 &&
    apiSummary.length === 0 &&
    dataNotes.length === 0 &&
    summary.business_skill_dedup_records === 0 &&
    summary.pull_status !== "denied" &&
    summary.pull_status !== "failed";

  return (
    <section className="theme-surface rounded-2xl p-4 ring-1" aria-label="Skill 使用与平台 API 明细">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity size={14} trigger="none" />
          <span className="text-[12px] font-semibold" style={{ color: "var(--text)" }}>
            Skill 使用与平台 API 明细
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
          <span className="so-count-pill">使用 {usedCount} 个 Skill</span>
          {searchedOnlyCount > 0 && (
            <span className="so-count-pill is-warn">搜中未用 {searchedOnlyCount} 个</span>
          )}
          <span className={`so-count-pill${totalApiCalls === 0 && dataNotes.length > 0 ? " is-warn" : ""}`}>
            {totalApiCalls > 0
              ? `已记录 API ${totalApiCalls} 次`
              : dataNotes.length > 0
                ? "API 证据不完整"
                : "暂无 API 记录"}
          </span>
        </div>
      </div>

      {dataNotes.length > 0 && (
        <div
          className="mb-3 rounded-xl px-3 py-2 text-[11px] leading-relaxed"
          style={{ color: "var(--warn, var(--text))", backgroundColor: "color-mix(in srgb, var(--warn, #d97706) 10%, transparent)" }}
        >
          {dataNotes.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </div>
      )}

      {nothingHappened ? (
        <p className="text-[12px]" style={{ color: "var(--muted)" }}>
          暂无 Skill 或平台 API 审计记录。
        </p>
      ) : (
        <div className="space-y-3">
          {/* 区块 1：本次运行 Skill 明细 */}
          <div className="so-job-block">
            <div className="so-job-block-title">
              <Library size={13} trigger="none" />
              <span>Skill 调用记录</span>
            </div>
            {skillRecords.length > 0 ? (
              <div className="so-job-skill-list">
                {skillRecords.map((rec) => {
                  const meta = JOB_SKILL_STATUS_META[rec.status];
                  return (
                    <div key={rec.selector} className="so-job-skill-row">
                      <div className="min-w-0 flex-1">
                        <div className="so-skill-cell">
                          <code className="so-skill-name">{rec.selector}</code>
                          <span className={`so-src-tag ${SOURCE_KIND_META[rec.source_kind].className}`}>
                            {SOURCE_KIND_META[rec.source_kind].label}
                          </span>
                        </div>
                        <div className="so-skill-sub">
                          <span>搜中 {rec.search_hits}</span>
                          <span>拉取 {rec.pull_requests > 0 ? rec.pull_requests : rec.pulled ? 1 : 0}</span>
                          {rec.pull_denied > 0 && <span className="is-danger">被拒 {rec.pull_denied}</span>}
                          {rec.pull_failed > 0 && <span className="is-danger">失败 {rec.pull_failed}</span>}
                          {rec.feedback_outcome && <span>反馈：{rec.feedback_outcome}</span>}
                        </div>
                      </div>
                      <span className={`so-status-badge is-${meta.tone}`}>
                        {rec.status === "adopted" && <CircleCheck size={12} trigger="none" />}
                        {(rec.status === "denied" || rec.status === "failed") && <Ban size={12} trigger="none" />}
                        <span>{meta.label}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="so-job-fallback-row">
                <span>结论：{summary.evidence_label}</span>
                <span>采用：{summary.adoption_label}</span>
                <span>
                  记录：{summary.business_skill_dedup_records} 条 / 请求：
                  {summary.business_skill_request_count === null
                    ? "未知"
                    : `${summary.business_skill_request_count} 次`}
                </span>
                <span>Memory：{summary.project_memory_records}</span>
              </div>
            )}
          </div>

          {/* 区块 2：本次运行平台 API 调用明细 */}
          <div className="so-job-block">
            <div className="so-job-block-title">
              <Terminal size={13} trigger="none" />
              <span>平台 API 调用明细</span>
            </div>
            {apiSummary.length === 0 && apiCalls.length === 0 ? (
              <p className="text-[12px]" style={{ color: "var(--muted)" }}>
                {dataNotes.length > 0
                  ? "部分历史审计详情格式异常，当前证据不完整；未显示调用时无法确认实际调用情况。"
                  : "本次运行暂无平台 API 调用审计记录。"}
              </p>
            ) : (
              <div className="space-y-2.5">
                {apiSummary.length > 0 && (
                  <div className="so-api-pills">
                    {apiSummary.map((row) => {
                      const hasIssue = row.denied_calls + row.error_calls > 0;
                      return (
                        <span
                          key={row.operation}
                          className={`so-api-pill${hasIssue ? " has-issue" : ""}`}
                          title={row.operation}
                        >
                          <span>{toolDisplayName(row.operation)}</span>
                          <strong className="tabular-nums">×{row.total_calls}</strong>
                          {hasIssue && (
                            <span className="so-api-pill-err">
                              {row.denied_calls + row.error_calls} 异常
                            </span>
                          )}
                        </span>
                      );
                    })}
                  </div>
                )}

                {apiCalls.length > 0 && (
                  <div className="so-call-list">
                    {visibleCalls.map((call, idx) => (
                      <div key={`${call.at}-${call.operation}-${idx}`} className="so-call-row">
                        <span className="so-call-time tabular-nums">{formatShortTime(call.at)}</span>
                        <div className="so-call-op" title={call.operation}>
                          <span>{toolDisplayName(call.operation)}</span>
                        </div>
                        <span className={`so-call-status is-${call.status} tabular-nums`}>
                          {call.status_code ?? call.status}
                          {call.error_code ? ` · ${call.error_code}` : ""}
                        </span>
                        <span className="so-call-dur tabular-nums">
                          {call.duration_ms !== null ? `${call.duration_ms}ms` : "—"}
                        </span>
                      </div>
                    ))}
                    {apiCalls.length > 8 && (
                      <button
                        type="button"
                        className="so-expand-btn"
                        onClick={() => setShowAllCalls((prev) => !prev)}
                      >
                        {showAllCalls ? "收起调用明细" : `展开全部 ${apiCalls.length} 条调用`}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
