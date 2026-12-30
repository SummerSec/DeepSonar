import type { CoverageItemStatus, CoverageSurfaceKind } from "@deepsonar/shared-types";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  RotateCw,
  Search,
} from "kubai-icons-react";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  api,
  type ProjectCoverageCounts,
  type ProjectCoverageDedupeHint,
  type ProjectCoverageItem,
} from "../api";
import { SearchableSelect } from "../SearchableSelect";
import { EmptyState, PageSkeleton, SecondaryButton, formatTime } from "../ui";
import { FilterBar } from "./FilterBar";

const PAGE_LIMIT = 50;

const STATUS_LABELS: Record<CoverageItemStatus, string> = {
  untested: "未测试",
  in_progress: "测试中",
  tested: "已测试",
  blocked: "已阻塞",
  ruled_out: "已排除",
};

const SURFACE_KIND_LABELS: Record<CoverageSurfaceKind, string> = {
  endpoint: "接口",
  module: "模块",
  boundary: "边界",
  role_matrix: "角色矩阵",
  asset: "资产",
  other: "其他",
};

const STATUS_OPTIONS = (Object.entries(STATUS_LABELS) as [CoverageItemStatus, string][]).map(
  ([value, label]) => ({ value, label }),
);

const SURFACE_KIND_OPTIONS = (
  Object.entries(SURFACE_KIND_LABELS) as [CoverageSurfaceKind, string][]
).map(([value, label]) => ({ value, label }));

function statusBadgeClass(status: CoverageItemStatus): string {
  switch (status) {
    case "tested":
      return "bg-emerald-500/10 text-emerald-700 ring-1 ring-emerald-500/25 dark:text-emerald-300";
    case "in_progress":
      return "bg-sky-500/10 text-sky-700 ring-1 ring-sky-500/25 dark:text-sky-300";
    case "blocked":
      return "bg-amber-500/10 text-amber-700 ring-1 ring-amber-500/25 dark:text-amber-300";
    case "ruled_out":
      return "bg-[var(--surface-hover)] text-[var(--muted)] ring-1 ring-[var(--line)]";
    case "untested":
      return "bg-rose-500/10 text-rose-700 ring-1 ring-rose-500/25 dark:text-rose-300";
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function isAccessDeniedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403;
}

const EMPTY_SUMMARY: ProjectCoverageCounts = {
  untested: 0,
  in_progress: 0,
  tested: 0,
  blocked: 0,
  ruled_out: 0,
  total: 0,
};

export interface ProjectCoveragePanelProps {
  projectId: string;
}

export function ProjectCoveragePanel({ projectId }: ProjectCoveragePanelProps) {
  const [statusFilter, setStatusFilter] = useState<"" | CoverageItemStatus>("");
  const [surfaceKindFilter, setSurfaceKindFilter] = useState<"" | CoverageSurfaceKind>("");
  const [queryInput, setQueryInput] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [offset, setOffset] = useState(0);

  const [items, setItems] = useState<ProjectCoverageItem[]>([]);
  const [summary, setSummary] = useState<ProjectCoverageCounts>(EMPTY_SUMMARY);
  const [dedupeHints, setDedupeHints] = useState<ProjectCoverageDedupeHint[]>([]);
  const [filteredTotal, setFilteredTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const hasFilters = Boolean(statusFilter || surfaceKindFilter || appliedQuery.trim());

  const reload = useCallback(() => setRefreshTick((v) => v + 1), []);

  const clearFilters = useCallback(() => {
    setStatusFilter("");
    setSurfaceKindFilter("");
    setQueryInput("");
    setAppliedQuery("");
    setOffset(0);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    api
      .projectCoverage(
        projectId,
        {
          status: statusFilter || undefined,
          surface_kind: surfaceKindFilter || undefined,
          q: appliedQuery.trim() || undefined,
          limit: PAGE_LIMIT,
          offset,
        },
        controller.signal,
      )
      .then((res) => {
        if (controller.signal.aborted) return;
        setAccessDenied(false);
        setItems(res.items);
        setSummary(res.summary);
        setDedupeHints(res.dedupe_hints);
        setFilteredTotal(res.filtered_total);
        setHasMore(res.has_more);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (isAccessDeniedError(err)) {
          setAccessDenied(true);
          setItems([]);
          setSummary(EMPTY_SUMMARY);
          setDedupeHints([]);
          setFilteredTotal(0);
          setHasMore(false);
          setError(null);
          return;
        }
        setAccessDenied(false);
        setError(err instanceof Error ? err.message : "项目覆盖面加载失败");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [projectId, statusFilter, surfaceKindFilter, appliedQuery, offset, refreshTick]);

  if (accessDenied) {
    return (
      <EmptyState
        title="无权查看项目覆盖面"
        hint="需要 tasks:read 权限。"
      />
    );
  }

  const statItems: Array<{ key: CoverageItemStatus; label: string; value: number }> = [
    { key: "in_progress", label: STATUS_LABELS.in_progress, value: summary.in_progress },
    { key: "untested", label: STATUS_LABELS.untested, value: summary.untested },
    { key: "blocked", label: STATUS_LABELS.blocked, value: summary.blocked },
    { key: "tested", label: STATUS_LABELS.tested, value: summary.tested },
    { key: "ruled_out", label: STATUS_LABELS.ruled_out, value: summary.ruled_out },
  ];

  return (
    <div className="space-y-4">
      <div className="rounded-2xl bg-[var(--surface)] p-4 ring-1 ring-[var(--line)]">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="text-[12px] font-medium text-[var(--text-strong)]">
            全项目覆盖汇总（共 {summary.total} 项）
          </div>
          <div className="text-[12px] text-[var(--muted)]">
            当前筛选：{filteredTotal} 项
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
          {statItems.map((stat) => (
            <div
              key={stat.key}
              className="rounded-xl bg-[var(--bg)] px-3 py-2.5 ring-1 ring-[var(--line)]"
            >
              <div className="text-[11px] text-[var(--muted)]">{stat.label}</div>
              <div className="mt-1 text-[18px] font-semibold tabular-nums text-[var(--text-strong)]">
                {stat.value}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <FilterBar
            label="筛选覆盖条目"
            summary={
              <span>
                当前筛选 {filteredTotal} / 全项目 {summary.total}
              </span>
            }
            onClear={hasFilters ? clearFilters : undefined}
          >
            <div className="w-36">
              <SearchableSelect
                ariaLabel="覆盖状态"
                placeholder="全部状态"
                value={statusFilter}
                onChange={(v) => {
                  setStatusFilter(v as "" | CoverageItemStatus);
                  setOffset(0);
                }}
                options={STATUS_OPTIONS}
                searchable={false}
                clearable
              />
            </div>
            <div className="w-36">
              <SearchableSelect
                ariaLabel="暴露面类型"
                placeholder="全部类型"
                value={surfaceKindFilter}
                onChange={(v) => {
                  setSurfaceKindFilter(v as "" | CoverageSurfaceKind);
                  setOffset(0);
                }}
                options={SURFACE_KIND_OPTIONS}
                searchable={false}
                clearable
              />
            </div>
            <form
              className="flex items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                setAppliedQuery(queryInput);
                setOffset(0);
              }}
            >
              <div className="relative">
                <Search
                  size={13}
                  trigger="none"
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--muted)]"
                />
                <input
                  type="search"
                  aria-label="搜索覆盖键或标题"
                  value={queryInput}
                  onChange={(e) => setQueryInput(e.target.value)}
                  placeholder="搜索键名或标题"
                  className="w-52 rounded-lg bg-[var(--bg)] py-1.5 pl-8 pr-2.5 text-[12px] text-[var(--text)] ring-1 ring-[var(--line)] outline-none focus:ring-[var(--accent)]"
                />
              </div>
              <SecondaryButton type="submit">搜索</SecondaryButton>
            </form>
          </FilterBar>
        </div>
        <SecondaryButton type="button" onClick={reload} disabled={loading}>
          <RotateCw size={14} trigger="auto" />
          刷新
        </SecondaryButton>
      </div>

      {loading ? (
        <PageSkeleton rows={4} />
      ) : error ? (
        <EmptyState
          title="项目覆盖面加载失败"
          hint={error}
          action={
            <SecondaryButton type="button" onClick={reload}>
              重试
            </SecondaryButton>
          }
        />
      ) : summary.total === 0 ? (
        <EmptyState title="项目暂无覆盖记录" />
      ) : filteredTotal === 0 ? (
        <EmptyState
          title="当前筛选无匹配记录"
          hint={`全项目共有 ${summary.total} 项覆盖记录。`}
          action={
            <SecondaryButton type="button" onClick={clearFilters}>
              清空筛选
            </SecondaryButton>
          }
        />
      ) : (
        <div className="overflow-x-auto rounded-2xl bg-[var(--surface)] ring-1 ring-[var(--line)]">
          <table className="w-full min-w-[720px] border-collapse text-left">
            <thead>
              <tr className="border-b border-[var(--line)] text-[11px] font-medium text-[var(--muted)]">
                <th className="px-4 py-3">覆盖项</th>
                <th className="px-4 py-3">类型</th>
                <th className="px-4 py-3">状态</th>
                <th className="px-4 py-3">来源任务</th>
                <th className="px-4 py-3">更新时间</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--line)] text-[13px] text-[var(--text)]">
              {items.map((item) => (
                <tr key={item.id} className="transition-colors hover:bg-[var(--surface-hover)]">
                  <td className="px-4 py-3 align-top">
                    <div className="font-medium text-[var(--text-strong)]">
                      {item.title || item.item_key}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-[var(--muted)]">
                      {item.item_key}
                    </div>
                  </td>
                  <td className="px-4 py-3 align-top text-[12px] text-[var(--muted)]">
                    {SURFACE_KIND_LABELS[item.surface_kind]}
                  </td>
                  <td className="px-4 py-3 align-top">
                    <span
                      className={`inline-flex rounded-full px-2 py-0.5 text-[11px] ${statusBadgeClass(item.status)}`}
                    >
                      {STATUS_LABELS[item.status]}
                    </span>
                  </td>
                  <td className="px-4 py-3 align-top">
                    <Link
                      to={`/projects/${projectId}/tasks/${encodeURIComponent(item.canvas_id)}`}
                      className="inline-flex items-center gap-1 font-mono text-[12px] text-[var(--text)] hover:text-[var(--accent)] hover:underline"
                    >
                      <span>{item.canvas_id.slice(0, 12)}</span>
                      <ExternalLink size={12} trigger="auto" />
                    </Link>
                  </td>
                  <td className="px-4 py-3 align-top text-[12px] text-[var(--muted)]">
                    {formatTime(item.updated_at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && !error && dedupeHints.length > 0 && (
        <section className="rounded-2xl bg-[var(--surface)] p-4 ring-1 ring-[var(--line)]">
          <h3 className="text-[13px] font-medium text-[var(--text-strong)]">
            跨任务重合提示（{dedupeHints.length}）
          </h3>
          <div className="mt-3 divide-y divide-[var(--line)]">
            {dedupeHints.map((hint) => (
              <div
                key={hint.item_key}
                className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-[12px]"
              >
                <div className="min-w-0">
                  <div className="font-mono text-[var(--text-strong)]">{hint.item_key}</div>
                  <div className="mt-0.5 text-[var(--muted)]">
                    {SURFACE_KIND_LABELS[hint.surface_kind]} · {hint.canvas_count} 个任务 · 已测试{" "}
                    {hint.status_counts.tested} · 已排除 {hint.status_counts.ruled_out}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {hint.canvas_ids.map((cid) => (
                    <Link
                      key={cid}
                      to={`/projects/${projectId}/tasks/${encodeURIComponent(cid)}`}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg)] px-2 py-1 font-mono text-[11px] text-[var(--text)] ring-1 ring-[var(--line)] hover:text-[var(--accent)]"
                    >
                      {cid.slice(0, 10)}
                      <ExternalLink size={11} trigger="auto" />
                    </Link>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {!loading && !error && filteredTotal > PAGE_LIMIT && (
        <div className="flex items-center justify-between text-[12px] text-[var(--muted)]">
          <span>
            第 {offset + 1}–{Math.min(offset + items.length, filteredTotal)} 条 / 共 {filteredTotal} 条
          </span>
          <div className="flex items-center gap-2">
            <SecondaryButton
              type="button"
              onClick={() => setOffset((v) => Math.max(0, v - PAGE_LIMIT))}
              disabled={offset === 0}
            >
              <ChevronLeft size={13} trigger="auto" />
              上一页
            </SecondaryButton>
            <SecondaryButton
              type="button"
              onClick={() => setOffset((v) => v + PAGE_LIMIT)}
              disabled={!hasMore}
            >
              下一页
              <ChevronRight size={13} trigger="auto" />
            </SecondaryButton>
          </div>
        </div>
      )}
    </div>
  );
}
