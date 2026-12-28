import { ArrowRight } from "kubai-icons-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  projectKnowledgeApi,
  SkillObservabilityHttpError,
  type GlobalSkillObservabilitySummary,
  type SkillObservabilityQuery,
} from "../../ProjectKnowledgeApi";
import {
  ATTENTION_SIGNALS,
  formatPct,
  isLowSample,
  sinceIsoForWindow,
} from "../knowledge/skill-observability-format";

const BUCKET_SEGMENTS = [
  { key: "high", label: "高 ≥50%", cls: "is-high" },
  { key: "medium", label: "中 10–50%", cls: "is-medium" },
  { key: "low", label: "低 <10%", cls: "is-low" },
  { key: "zero", label: "零拉取", cls: "is-zero" },
] as const;

const SKELETON_KPI_LABELS = ["可调用任务", "已拉取任务", "已拉取项目", "需关注 Skill"] as const;

export function DashboardSkillSummaryCard({
  loadGlobalFn,
}: {
  loadGlobalFn?: (
    query: SkillObservabilityQuery,
    signal: AbortSignal,
  ) => Promise<GlobalSkillObservabilitySummary>;
}) {
  const [data, setData] = useState<GlobalSkillObservabilitySummary | null>(null);
  const [hidden, setHidden] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;
    setData(null);
    setHidden(false);
    setUnavailable(false);
    const loader = loadGlobalFn ?? projectKnowledgeApi.globalSkillObservability;
    const since = sinceIsoForWindow("30d");
    const query: SkillObservabilityQuery = since ? { since, section: "summary" } : { section: "summary" };
    loader(query, controller.signal)
      .then((res) => {
        if (seq !== seqRef.current || controller.signal.aborted) return;
        setData(res);
      })
      .catch((err) => {
        if (seq !== seqRef.current || controller.signal.aborted) return;
        if (err instanceof SkillObservabilityHttpError && (err.status === 401 || err.status === 403)) {
          setData(null);
          setHidden(true);
          return;
        }
        setData(null);
        setUnavailable(true);
      });
  }, [loadGlobalFn]);

  useEffect(() => {
    load();
    return () => {
      abortRef.current?.abort();
    };
  }, [load]);

  if (hidden) return null;

  if (unavailable) {
    return (
      <section className="theme-surface ds-skill-card" aria-label="全局 Skill 态势">
        <div className="ds-skill-card-head">
          <h2 className="ds-skill-card-title">全局 Skill 态势</h2>
          <Link to="/agents?tab=observability" className="ds-sb-inline-link group">
            <span>查看明细</span>
            <ArrowRight size={13} trigger="auto" className="transition-transform group-hover:translate-x-0.5" />
          </Link>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="ds-skill-card-empty" role="status">暂不可用（未知）</p>
          <button type="button" className="so-refresh-btn" onClick={load}>
            重试
          </button>
        </div>
      </section>
    );
  }

  if (!data) {
    return (
      <section className="theme-surface ds-skill-card" aria-label="全局 Skill 态势" aria-busy="true">
        <div className="ds-skill-card-head">
          <div className="ds-skill-card-title-row">
            <h2 className="ds-skill-card-title">全局 Skill 态势</h2>
            <span className="so-count-pill tabular-nums">近 30 天</span>
          </div>
          <Link to="/agents?tab=observability" className="ds-sb-inline-link group">
            <span>查看明细</span>
            <ArrowRight size={13} trigger="auto" className="transition-transform group-hover:translate-x-0.5" />
          </Link>
        </div>
        <div className="ds-skill-kpis tabular-nums" role="status" aria-label="正在加载全局 Skill 态势">
          {SKELETON_KPI_LABELS.map((label) => (
            <div key={label} className="ds-skill-kpi">
              <span className="ds-skill-kpi-label">{label}</span>
              <span className="ds-skill-kpi-val">—</span>
              <span className="ds-skill-kpi-pct is-muted">加载中</span>
            </div>
          ))}
        </div>
      </section>
    );
  }

  const { project_scope_summary: scope, job_counts: jobs, project_summaries: projects, skill_items: skills } = data;
  const obsJobs = jobs.observed_group_jobs;
  const obsPulled = jobs.observed_group_pulled_jobs;
  const attentionCount: number | null = typeof data.skill_counts?.attention_count === "number"
    ? data.skill_counts.attention_count
    : data.loaded_sections?.skill_items === false
      ? null
      : (skills ?? []).filter((s) => ATTENTION_SIGNALS.has(s.optimization_signal)).length;
  const topDragProject = projects.find((p) => p.unpulled_authorized_jobs > 0) ?? null;
  const buckets = scope.pull_rate_buckets;
  const bucketTotal = Math.max(1, buckets.high + buckets.medium + buckets.low + buckets.zero);
  const lowSample = isLowSample(obsJobs);

  return (
    <section className="theme-surface ds-skill-card" aria-label="全局 Skill 态势">
      <div className="ds-skill-card-head">
        <div className="ds-skill-card-title-row">
          <h2 className="ds-skill-card-title">全局 Skill 态势</h2>
          <span className="so-count-pill tabular-nums">近 30 天</span>
        </div>
        <Link to="/agents?tab=observability" className="ds-sb-inline-link group">
          <span>查看明细</span>
          <ArrowRight size={13} trigger="auto" className="transition-transform group-hover:translate-x-0.5" />
        </Link>
      </div>

      <div className="ds-skill-kpis tabular-nums">
        <div className="ds-skill-kpi">
          <span className="ds-skill-kpi-label">可调用任务</span>
          <span className="ds-skill-kpi-val">{obsJobs}</span>
        </div>
        <div className="ds-skill-kpi">
          <span className="ds-skill-kpi-label">已拉取任务</span>
          <div className="ds-skill-kpi-row">
            <span className="ds-skill-kpi-val">{obsPulled}</span>
            <span className={`ds-skill-kpi-pct${lowSample ? " is-muted" : ""}`}>
              {formatPct(jobs.observed_group_pull_rate)}
            </span>
          </div>
        </div>
        <div className="ds-skill-kpi">
          <span className="ds-skill-kpi-label">已拉取项目</span>
          <span className="ds-skill-kpi-val">
            {scope.pulled_projects} / {scope.active_projects}
          </span>
        </div>
        <div className="ds-skill-kpi">
          <span className="ds-skill-kpi-label">需关注 Skill</span>
          <span className={`ds-skill-kpi-val${attentionCount !== null && attentionCount > 0 ? " is-warn" : ""}`}>
            {attentionCount === null ? "未知" : attentionCount}
          </span>
        </div>
      </div>

      {scope.active_projects === 0 && obsJobs === 0 && (
        <p className="ds-skill-card-empty">近 30 天暂无可调用任务记录</p>
      )}

      {scope.active_projects > 0 && (
        <div className="ds-skill-dist">
          <div className="so-bucket-track is-compact" role="img" aria-label="项目拉取率分布">
            {BUCKET_SEGMENTS.map((seg) => {
              const count = buckets[seg.key];
              if (count <= 0) return null;
              return (
                <span
                  key={seg.key}
                  className={`so-bucket-seg ${seg.cls}`}
                  style={{ width: `${(count / bucketTotal) * 100}%` }}
                  title={`${seg.label}：${count} 个项目`}
                />
              );
            })}
          </div>
          <div className="ds-skill-dist-legend tabular-nums">
            {BUCKET_SEGMENTS.map((seg) => (
              <span key={seg.key} className="ds-skill-dist-item">
                <span className={`so-bucket-dot ${seg.cls}`} aria-hidden="true" />
                <span>{seg.label}</span>
                <strong>{buckets[seg.key]}</strong>
              </span>
            ))}
          </div>
        </div>
      )}

      {(topDragProject || (attentionCount !== null && attentionCount > 0)) && (
        <div className="ds-skill-actions">
          {topDragProject && (
            <Link
              to={`/agents?tab=observability&project_id=${encodeURIComponent(topDragProject.project_id)}`}
              className="ds-skill-action-link"
            >
              <span className="ds-skill-action-label">最大未拉取项目</span>
              <span className="ds-skill-action-val tabular-nums">
                {topDragProject.project_name}（{topDragProject.unpulled_authorized_jobs} 任务）
              </span>
              <ArrowRight size={12} trigger="none" />
            </Link>
          )}
          {attentionCount !== null && attentionCount > 0 && (
            <Link
              to="/agents?tab=observability&signal=attention"
              className="ds-skill-action-link"
            >
              <span className="ds-skill-action-label">需关注 Skill</span>
              <span className="ds-skill-action-val tabular-nums">{attentionCount} 项</span>
              <ArrowRight size={12} trigger="none" />
            </Link>
          )}
        </div>
      )}
    </section>
  );
}
