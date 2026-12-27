import { ArrowRight, Search } from "kubai-icons-react";
import { useMemo, useState } from "react";
import type {
  SkillObservabilityProjectSummary,
  SkillObservabilityPullRateBuckets,
} from "../../ProjectKnowledgeApi";
import { formatPct, isLowSample } from "./skill-observability-format";

type BucketKey = keyof SkillObservabilityPullRateBuckets;
type SortKey = "drag" | "rate_asc" | "volume";

const BUCKET_META: ReadonlyArray<{ key: BucketKey; label: string; range: string; cls: string }> = [
  { key: "high", label: "高", range: "≥50%", cls: "is-high" },
  { key: "medium", label: "中", range: "10–50%", cls: "is-medium" },
  { key: "low", label: "低", range: "<10%", cls: "is-low" },
  { key: "zero", label: "零拉取", range: "0%", cls: "is-zero" },
];

function bucketOf(project: SkillObservabilityProjectSummary): BucketKey | null {
  if (project.observed_group_jobs <= 0) return null;
  const rate = project.observed_group_pull_rate ?? 0;
  if (project.observed_group_pulled_jobs === 0 || rate <= 0) return "zero";
  if (rate >= 0.5) return "high";
  if (rate >= 0.1) return "medium";
  return "low";
}

export function SkillObservabilityMultiProjectSection({
  totalProjects,
  activeProjects,
  pulledProjects,
  buckets,
  projects,
  onSelectProject,
}: {
  totalProjects: number;
  activeProjects: number;
  pulledProjects: number;
  buckets: SkillObservabilityPullRateBuckets;
  projects: readonly SkillObservabilityProjectSummary[];
  onSelectProject?: (projectId: string) => void;
}) {
  const [bucketFilter, setBucketFilter] = useState<BucketKey | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>("drag");
  const [showAll, setShowAll] = useState(false);
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = projects.filter((p) => {
      if (bucketFilter && bucketOf(p) !== bucketFilter) return false;
      if (q && !p.project_name.toLowerCase().includes(q)) return false;
      return true;
    });
    return [...list].sort((a, b) => {
      if (sortKey === "rate_asc") {
        const ra = a.observed_group_jobs > 0 ? (a.observed_group_pull_rate ?? 0) : 2;
        const rb = b.observed_group_jobs > 0 ? (b.observed_group_pull_rate ?? 0) : 2;
        return ra - rb || b.observed_group_jobs - a.observed_group_jobs || a.project_name.localeCompare(b.project_name);
      }
      if (sortKey === "volume") {
        return b.observed_group_jobs - a.observed_group_jobs || a.project_name.localeCompare(b.project_name);
      }
      return (
        b.unpulled_authorized_jobs - a.unpulled_authorized_jobs
        || b.observed_group_jobs - a.observed_group_jobs
        || a.project_name.localeCompare(b.project_name)
      );
    });
  }, [projects, bucketFilter, sortKey, query]);

  if (totalProjects === 0) return null;

  const visible = showAll || bucketFilter !== null || query.trim() ? filtered : filtered.slice(0, 5);
  const hiddenCount = Math.max(0, filtered.length - visible.length);
  const bucketTotal = Math.max(1, buckets.high + buckets.medium + buckets.low + buckets.zero);

  return (
    <section className="so-section" aria-label="项目拉取率分布与重点项目">
      <div className="so-section-head">
        <div className="so-section-title">
          <span>项目拉取率分布</span>
          <span className="so-count-pill tabular-nums">
            活跃 {activeProjects} / {totalProjects} · 已拉取 {pulledProjects}
          </span>
        </div>
        {bucketFilter && (
          <button
            type="button"
            className="so-link-btn"
            onClick={() => setBucketFilter(null)}
          >
            清除分档筛选
          </button>
        )}
      </div>

      <div className="so-buckets" role="group" aria-label="项目拉取率四档分布">
        <div className="so-bucket-track">
          {BUCKET_META.map((item) => {
            const count = buckets[item.key];
            if (count <= 0) return null;
            const widthPct = (count / bucketTotal) * 100;
            const active = bucketFilter === item.key;
            return (
              <button
                key={item.key}
                type="button"
                className={`so-bucket-seg ${item.cls}${active ? " is-active" : ""}`}
                style={{ width: `${widthPct}%` }}
                aria-pressed={active}
                title={`${item.label}（${item.range}）：${count} 个项目`}
                onClick={() => setBucketFilter((prev) => (prev === item.key ? null : item.key))}
              />
            );
          })}
        </div>
        <div className="so-bucket-legend">
          {BUCKET_META.map((item) => {
            const count = buckets[item.key];
            const active = bucketFilter === item.key;
            return (
              <button
                key={item.key}
                type="button"
                className={`so-bucket-chip${active ? " is-active" : ""}`}
                aria-pressed={active}
                onClick={() => setBucketFilter((prev) => (prev === item.key ? null : item.key))}
              >
                <span className={`so-bucket-dot ${item.cls}`} aria-hidden="true" />
                <span>{item.label} {item.range}</span>
                <strong className="tabular-nums">{count}</strong>
              </button>
            );
          })}
        </div>
      </div>

      <div className="so-proj-head">
        <span className="so-proj-subtitle">
          重点关注项目
          <span className="so-inline-muted tabular-nums">
            {hiddenCount > 0 ? `展示 ${visible.length} / ${filtered.length} 个项目` : `${filtered.length} 个项目`}
          </span>
        </span>
        <div className="so-toolbar">
          <div className="so-seg" role="group" aria-label="项目排序">
            <button
              type="button"
              className={`so-seg-btn${sortKey === "drag" ? " is-active" : ""}`}
              onClick={() => setSortKey("drag")}
            >
              未拉取最多
            </button>
            <button
              type="button"
              className={`so-seg-btn${sortKey === "rate_asc" ? " is-active" : ""}`}
              onClick={() => setSortKey("rate_asc")}
            >
              拉取率最低
            </button>
            <button
              type="button"
              className={`so-seg-btn${sortKey === "volume" ? " is-active" : ""}`}
              onClick={() => setSortKey("volume")}
            >
              任务量最高
            </button>
          </div>
          {(showAll || projects.length > 5) && (
            <label className="so-search">
              <Search size={13} trigger="none" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选项目"
                aria-label="筛选项目"
              />
            </label>
          )}
        </div>
      </div>

      {visible.length === 0 ? (
        <div className="so-empty">当前筛选下无匹配项目</div>
      ) : (
        <div className="so-proj-list">
          {visible.map((proj) => {
            const low = isLowSample(proj.observed_group_jobs);
            const rateTone = low
              ? "is-muted"
              : (proj.observed_group_pull_rate ?? 0) >= 0.5
                ? "is-ok"
                : (proj.observed_group_pull_rate ?? 0) >= 0.1
                  ? "is-warn"
                  : "is-danger";
            return (
              <div key={proj.project_id} className="so-proj-row">
                <div className="so-proj-name-col">
                  {onSelectProject ? (
                    <button
                      type="button"
                      className="so-proj-link"
                      onClick={() => onSelectProject(proj.project_id)}
                    >
                      <span>{proj.project_name}</span>
                      <ArrowRight size={12} trigger="none" />
                    </button>
                  ) : (
                    <span className="so-proj-name">{proj.project_name}</span>
                  )}
                  <span className="so-proj-sub tabular-nums">
                    未拉取 {proj.unpulled_authorized_jobs} 任务 · 去重拉取 {proj.business_skill_dedup_records} 条
                    {proj.pull_error_count > 0 ? ` · 异常 ${proj.pull_error_count}` : ""}
                  </span>
                </div>
                <div className="so-proj-metrics tabular-nums">
                  <span className="so-proj-ratio">
                    {proj.observed_group_pulled_jobs} / {proj.observed_group_jobs}
                  </span>
                  <span className={`so-proj-rate ${rateTone}`}>
                    {formatPct(proj.observed_group_pull_rate)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {(hiddenCount > 0 || (showAll && projects.length > 5 && bucketFilter === null && !query.trim())) && (
        <button
          type="button"
          className="so-expand-btn"
          onClick={() => setShowAll((prev) => !prev)}
        >
          {showAll ? "收起至 Top 5" : `查看全部项目（剩余 ${hiddenCount} 个）`}
        </button>
      )}
    </section>
  );
}
