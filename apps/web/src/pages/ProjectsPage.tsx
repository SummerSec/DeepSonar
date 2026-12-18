import { Project as ProjectIcon } from "../components/BusinessIcons";
import {
  AirplaneTakeoff,
  Archive,
  ArrowCounterClockwise,
  ArrowUpRight,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  X,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type Project } from "../api";
import { dismissToast, showToast } from "../toast";
import { useOperationFeedback } from "../use-operation-feedback";
import { FeedbackNotice } from "../FeedbackNotice";
import { FilterBar } from "../components/FilterBar";
import { SearchableMultiSelect } from "../SearchableSelect";
import { IntentLaunchRail } from "../components/IntentLaunchRail";
import { NewProjectForm } from "../components/NewProjectForm";
import {
  hasNewProjectIntent,
  hasQuickStartRailIntent,
  newProjectIntentSearch,
  quickStartRailIntentSearch,
  shouldShowNewProjectForm,
  shouldShowQuickStartRail,
} from "../dashboard-quick-start";
import {
  EmptyState,
  PageHeader,
  PageSkeleton,
  PrimaryButton,
  SecondaryButton,
  formatTime,
} from "../ui";

const inputCls =
  "w-full border bg-transparent px-3 py-2.5 text-[13px] text-zinc-200 outline-none placeholder:text-zinc-700";

type StatusFilter = "active" | "archived";

export function ProjectsPage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const { message: msg, kind, flash, clear } = useOperationFeedback();
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter[]>(["active"]);
  const [editing, setEditing] = useState<string | null>(null);
  const editName = useRef<HTMLInputElement>(null);
  useEffect(() => { if (editing) editName.current?.focus(); }, [editing]);
  const [editForm, setEditForm] = useState({ name: "", description: "" });
  // #967: the sticky failure toast is tied to this page's own recovery path, so
  // it must disappear when the list recovers (inline retry, background reload)
  // or when the page unmounts. Without this the fixed toast outlives the error
  // banner and keeps offering a retry for a problem that is already resolved.
  const loadErrorToast = useRef<number | null>(null);
  // #967 review P2: cleanup alone only removed a toast that already existed. A
  // request still in flight when the page unmounted would later reject and
  // re-create the sticky toast on top of whatever page the user moved to, with a
  // retry button bound to an unmounted component. A request generation makes
  // late results inert, and `disposed` makes them inert after unmount.
  const requestGeneration = useRef(0);
  const disposed = useRef(false);

  const clearLoadErrorToast = () => {
    if (loadErrorToast.current === null) return;
    dismissToast(loadErrorToast.current);
    loadErrorToast.current = null;
  };

  const reload = () => {
    const generation = ++requestGeneration.current;
    const stillCurrent = () => !disposed.current && generation === requestGeneration.current;
    return api
      .projects()
      .then((list) => {
        if (!stillCurrent()) return;
        setProjects(list);
        setError(null);
        setLoading(false);
        clearLoadErrorToast();
      })
      .catch((e) => {
        if (!stillCurrent()) return;
        const detail = String(e);
        setError(detail);
        setLoading(false);
        // #967: the inline banner sits at the top of the page content. A
        // viewport-fixed copy with a retry action keeps a failure discoverable
        // when the user is scrolled down or the list is long.
        clearLoadErrorToast();
        loadErrorToast.current = showToast("项目列表加载失败", "error", {
          detail,
          sticky: true,
          action: { label: "重试", onClick: () => { void reload(); } },
        });
      });
  };

  // #967 review P2: setup and cleanup must be symmetric. `disposed` was only
  // ever set in cleanup, so React's development StrictMode replay
  // (setup -> cleanup -> setup) left it true and every later result was dropped,
  // pinning the page on its loading state. Resetting it in setup keeps the guard
  // honest, while `requestGeneration` still discards the previous setup's late
  // results.
  useEffect(() => {
    disposed.current = false;
    void reload();
    return () => {
      disposed.current = true;
      clearLoadErrorToast();
    };
  }, []);



  const archivedCount = projects.filter((p) => p.status === "archived").length;
  const activeCount = projects.filter((p) => p.status === "active").length;
  const explicitNewProject = hasNewProjectIntent(searchParams);
  const explicitQuickStart = hasQuickStartRailIntent(searchParams);
  const showNewProjectForm = shouldShowNewProjectForm({
    projects,
    loaded: !loading,
    loadError: error,
    forced: explicitNewProject,
  }) && !explicitQuickStart;
  const showIntentRail = shouldShowQuickStartRail({
    projects,
    loaded: !loading,
    loadError: error,
    forced: explicitQuickStart,
  });

  // Promote a successful cold-start into the same URL-backed intent used by
  // the explicit 「新建项目」 button. Quick-start remains an optional overlay.
  useEffect(() => {
    if (loading || error || explicitNewProject || explicitQuickStart || activeCount > 0) return;
    setSearchParams(newProjectIntentSearch(searchParams, true), { replace: true });
  }, [activeCount, error, explicitNewProject, explicitQuickStart, loading, searchParams, setSearchParams]);

  const openNewProjectIntent = () => {
    setSearchParams(newProjectIntentSearch(searchParams, true));
  };

  const openQuickStartIntent = () => {
    setSearchParams(quickStartRailIntentSearch(searchParams, true));
  };

  const cancelWorkspaceIntent = () => {
    if (!activeCount) return;
    setSearchParams(newProjectIntentSearch(searchParams, false), { replace: true });
  };

  const handleProjectCreated = (project: Project) => {
    setProjects((before) => before.some((item) => item.id === project.id)
      ? before.map((item) => item.id === project.id ? project : item)
      : [project, ...before]);
  };

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return projects.filter((project) => {
      if (statusFilter.length > 0 && !statusFilter.includes(project.status)) return false;
      if (!needle) return true;
      const haystack = `${project.name} ${project.description ?? ""}`.toLowerCase();
      return haystack.includes(needle);
    });
  }, [projects, query, statusFilter]);

  if (loading) return <PageSkeleton rows={3} />;
  const defaultFilter = !query && statusFilter.length === 1 && statusFilter[0] === "active";
  const emptyTitle = defaultFilter ? "没有进行中的项目" : "没有匹配的项目";

  return (
    <div className="page-scroll">
      <PageHeader
        title="项目空间"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <SecondaryButton type="button" onClick={openQuickStartIntent}>
              <AirplaneTakeoff size={15} weight="bold" />
              从一句目标开始
            </SecondaryButton>
            <PrimaryButton onClick={openNewProjectIntent}>
              <Plus size={15} weight="bold" />
              新建项目
            </PrimaryButton>
          </div>
        }
      />

      {showNewProjectForm && (
        <NewProjectForm
          canCancel={activeCount > 0}
          onCancel={cancelWorkspaceIntent}
          onProjectCreated={handleProjectCreated}
        />
      )}
      {showIntentRail && (
        <IntentLaunchRail
          projects={projects}
          forcedNewProject={false}
          canCancel={activeCount > 0}
          onCancel={cancelWorkspaceIntent}
          onProjectCreated={handleProjectCreated}
        />
      )}

      {projects.length > 0 && (
        <>
          <div className="mb-4 flex flex-wrap gap-2">
            {[
              { label: "进行中", value: activeCount },
              { label: "已归档", value: archivedCount },
              { label: "全部", value: projects.length },
            ].map((item) => (
              <div
                key={item.label}
                className="theme-surface rounded-full px-3 py-1.5 font-mono text-[11px] text-[var(--text-muted)] ring-1"
              >
                <strong className="mr-1.5 tabular-nums text-[var(--text-strong)]">{item.value}</strong>
                {item.label}
              </div>
            ))}
          </div>

          <FilterBar label="项目筛选" summary={!error && `显示 ${filtered.length} / ${projects.length} 个项目`}
            onClear={query || statusFilter.length ? () => { setQuery(""); setStatusFilter([]); } : undefined}>
            <div className="filter-control project-search">
              <span>搜索项目</span>
              <MagnifyingGlass size={16} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="border"
                placeholder="搜索项目名称或说明"
                aria-label="搜索项目"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="mr-1 rounded p-1 text-zinc-600 hover:text-zinc-300"
                  aria-label="清除搜索"
                >
                  <X size={12} />
                </button>
              )}
            </div>
              <SearchableMultiSelect
                label="项目状态"
                value={statusFilter}
                onChange={(value) => setStatusFilter(value as StatusFilter[])}
                placeholder="全部状态"
                options={[
                  { value: "active", label: "进行中" },
                  { value: "archived", label: "已归档" },
                ]}
              />
          </FilterBar>
        </>
      )}

      {error && (
        <div
          role="alert"
          className="mb-4 flex items-start gap-3 rounded-2xl bg-red-950/20 px-4 py-3 text-[12px] text-red-300 ring-1 ring-red-500/20"
        >
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button
            type="button"
            className="shrink-0 rounded-md px-2 py-1 font-mono text-[11px] ring-1 ring-red-400/30 hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
            onClick={() => { void reload(); }}
          >
            重试
          </button>
        </div>
      )}
      <FeedbackNotice message={msg} kind={kind} onDismiss={clear} />

      {filtered.length === 0 && !error ? (
        projects.length > 0 ? (
          <EmptyState
            title={emptyTitle}
            hint="调整搜索关键词或状态筛选。"
          />
        ) : null
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {filtered.map((project, index) => (
            <article
              key={project.id}
              className={`surface-shell deepsonar-reveal ${
                project.status === "archived" ? "opacity-60" : ""
              }`}
              style={{ animationDelay: `${Math.min(index, 12) * 40}ms` }}
            >
              <div className="surface-core flex h-full flex-col p-4">
                {editing === project.id ? (
                  <form
                    className="flex flex-col gap-2"
                    onSubmit={async (e) => {
                      e.preventDefault();
                      try {
                        await api.updateProject(project.id, {
                          name: editForm.name.trim() || undefined,
                          description: editForm.description,
                        });
                        setEditing(null);
                        flash("项目资料已保存");
                        reload();
                      } catch (err) {
                        flash(`保存失败：${err instanceof Error ? err.message : err}`, "error");
                      }
                    }}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-[9px] tracking-[.14em] text-acc-300">
                        EDIT
                      </span>
                      <button
                        type="button"
                        onClick={() => setEditing(null)}
                        className="rounded p-1 text-zinc-600 hover:text-zinc-200"
                        aria-label="取消编辑"
                      >
                        <X size={14} />
                      </button>
                    </div>
                    <input
                      ref={editName}
                      aria-label="项目名称"
                      value={editForm.name}
                      onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                      className={inputCls}
                    />
                    <textarea
                      value={editForm.description}
                      onChange={(e) => setEditForm({ ...editForm, description: e.target.value })}
                      className={`${inputCls} min-h-16 resize-y`}
                      placeholder="项目说明"
                    />
                    <div className="flex justify-end gap-2">
                      <SecondaryButton type="button" onClick={() => setEditing(null)}>
                        取消
                      </SecondaryButton>
                      <PrimaryButton type="submit">保存</PrimaryButton>
                    </div>
                  </form>
                ) : (
                  <>
                    <div className="flex items-start gap-3">
                      <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-[rgb(var(--accent-rgb)/.10)] text-[var(--accent)] ring-1 ring-[rgb(var(--accent-rgb)/.16)]">
                        <ProjectIcon size={21} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <Link
                            to={`/projects/${project.id}/tasks`}
                            className="truncate text-[15px] font-semibold leading-snug text-[var(--text-strong)] transition-colors hover:text-[var(--accent)]"
                            title={project.name}
                          >
                            {project.name}
                          </Link>
                          {project.status === "archived" && (
                            <span className="theme-chip shrink-0 rounded-full px-2 py-0.5 text-[11px] text-[var(--text-muted)]">
                              归档
                            </span>
                          )}
                        </div>
                        <p
                          className="mt-1 line-clamp-1 text-[13px] leading-5 text-[var(--text-muted)]"
                          title={project.description || undefined}
                        >
                          {project.description || "暂无说明"}
                        </p>
                      </div>
                    </div>

                    <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[var(--line)] pt-3">
                      <span
                        className="font-mono text-[11.5px] tabular-nums text-[var(--text-muted)]"
                        title={formatTime(project.created_at)}
                      >
                        {formatTime(project.created_at)}
                      </span>
                      {typeof project.active_jobs === "number" && project.max_concurrent_jobs !== undefined && (
                        <span
                          className="font-mono text-[11.5px] tabular-nums text-[var(--text-muted)]"
                          title={project.max_concurrent_jobs_source === "project" ? "项目设置" : "继承全局"}
                        >
                          Job {project.active_jobs}/{project.max_concurrent_jobs ?? "不限"}
                          {project.max_concurrent_jobs_source === "global" ? " · 继承全局" : ""}
                        </span>
                      )}
                      <div className="ml-auto flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setEditing(project.id);
                            setEditForm({
                              name: project.name,
                              description: project.description ?? "",
                            });
                          }}
                          className="grid size-8 place-items-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-strong)]"
                          title="编辑"
                        >
                          <PencilSimple size={15} weight="regular" />
                        </button>
                        {project.status === "active" ? (
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await api.archiveProject(project.id);
                                flash("项目已归档");
                                reload();
                              } catch (error) { flash(`归档失败：${error instanceof Error ? error.message : error}`, "error"); }
                            }}
                            className="grid size-8 place-items-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-red-500/[.09] hover:text-[var(--badge-failed)]"
                            title="归档"
                          >
                            <Archive size={15} weight="regular" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await api.updateProject(project.id, { status: "active" });
                                flash("项目已恢复");
                                reload();
                              } catch (error) { flash(`恢复失败：${error instanceof Error ? error.message : error}`, "error"); }
                            }}
                            className="grid size-8 place-items-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-selected)] hover:text-[var(--accent)]"
                            title="恢复"
                          >
                            <ArrowCounterClockwise size={15} weight="regular" />
                          </button>
                        )}
                        <Link
                          to={`/projects/${project.id}/tasks`}
                          className="group ml-0.5 inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--glass-input-bg,var(--surface-tint-strong))] px-3 text-[12px] font-medium text-[var(--text-strong)] ring-1 ring-[var(--line)] transition-all hover:bg-[var(--surface-selected)] hover:text-[var(--accent)] hover:ring-[rgb(var(--accent-rgb)/.35)]"
                        >
                          进入
                          <ArrowUpRight
                            size={13}
                            className="transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                          />
                        </Link>
                      </div>
                    </div>
                  </>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
