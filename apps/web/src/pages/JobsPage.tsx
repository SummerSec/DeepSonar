import { useOptionalAuth } from "../auth";
import { getAuthGeneration } from "../auth-session";
import { useJobRerun, CredentialRepairNotice } from "../useJobRerun";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type JobSummary, type Project } from "../api";
import { ApiRequestError } from "../login-error";
import { startSequentialPolling } from "../polling";
import { JobDetailPanel } from "../JobDetailPanel";
import { FilterBar } from "../components/FilterBar";
import { SearchableMultiSelect } from "../SearchableSelect";
import { readMultiSearchParam, writeMultiSearchParam } from "../searchable-select-model";
import { RunActions } from "../components/RunActions";
import { CliBadge, CliIcon, cliLabel } from "../components/CliBadge";
import { useConfirmDialog } from "../components/ConfirmDialog";
import {
  DataTable,
  EmptyState,
  PageHeader,
  StatusBadge,
  formatTime,
  relativeTime,
  tableRowClass,
  tdCls,
  thCls,
} from "../ui";

const STATUSES = [
  "pending",
  "claimed",
  "provisioning",
  "running",
  "waiting_human",
  "succeeded",
  "failed",
  "timeout",
  "orphan",
  "cancelled",
] as const;

const CANCELLABLE = new Set([
  "pending",
  "claimed",
  "provisioning",
  "running",
  "waiting_human",
]);
const RESUMABLE = new Set(["waiting_human", "orphan", "failed", "timeout"]);

const JOBS_PAGE_SIZE = 30;

function isJobsAccessDenied(err: unknown): boolean {
  if (err instanceof ApiRequestError) return err.status === 401 || err.status === 403;
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}

export function JobsPage() {
  const [params] = useSearchParams();
  const filters = new URLSearchParams();
  for (const key of ["status", "project", "canvas", "type", "cli", "model"]) {
    writeMultiSearchParam(filters, key, readMultiSearchParam(params, key));
  }
  const actor = useOptionalAuth()?.me?.actor;
  const scope = [getAuthGeneration(), actor?.type, actor?.name, actor?.role, actor?.project_id, actor?.scopes];
  return <JobDirectory key={JSON.stringify(scope)} queryKey={filters.toString()} />;
}

type OptionRow = Pick<JobSummary, "id" | "project_id" | "project_name" | "canvas_id" | "canvas_title" | "type" | "agent_cli" | "model">;

function JobDirectory({ queryKey }: { queryKey: string }) {
  const [directory, setDirectory] = useState<{ scope?: string | null; choices: OptionRow[] }>({ choices: [] });
  const remember = useCallback((items: JobSummary[] | null, scope?: string | null) => {
    setDirectory(before => {
      if (!items) return { choices: [] };
      const retained = scope !== undefined && before.scope === scope ? before.choices : [];
      const byId = new Map(retained.map(row => [row.id, row]));
      for (const { id, project_id, project_name, canvas_id, canvas_title, type, agent_cli, model } of items) {
        byId.delete(id);
        byId.set(id, { id, project_id, project_name, canvas_id, canvas_title, type, agent_cli, model });
      }
      return { scope, choices: [...byId.values()].slice(-4000) };
    });
  }, []);
  return <JobQueue queryKey={queryKey} choices={directory.choices} projectScope={directory.scope} remember={remember} />;
}

function JobQueue({ queryKey, choices: allChoices, projectScope, remember }: {
  queryKey: string;
  choices: OptionRow[];
  projectScope?: string | null;
  remember: (rows: JobSummary[] | null, scope?: string | null) => void;
}) {
  const confirm = useConfirmDialog();
  const [searchParams, setSearchParams] = useSearchParams();
  const statusFilter = readMultiSearchParam(searchParams, "status");
  const typeFilter = readMultiSearchParam(searchParams, "type");
  const projectFilter = readMultiSearchParam(searchParams, "project");
  const choices = projectFilter.length ? allChoices.filter(row => projectFilter.includes(row.project_id)) : allChoices;
  const canvasFilter = readMultiSearchParam(searchParams, "canvas");
  const cliFilter = readMultiSearchParam(searchParams, "cli");
  const modelFilter = readMultiSearchParam(searchParams, "model");
  const selectedJob = searchParams.get("job");
  const [rows, setRows] = useState<JobSummary[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(JOBS_PAGE_SIZE);
  const [history, setHistory] = useState<string[]>([]);
  const rerunAction = useJobRerun(JSON.stringify([queryKey, history.at(-1)]));
  const [loading, setLoading] = useState(true);
  const jobsRequestSeqRef = useRef(0);
  const jobsControllerRef = useRef<AbortController | null>(null);
  const stopPollingRef = useRef<(() => void) | null>(null);

  const [next, setNext] = useState<string | null>(null);
  // Reset the page before rendering a different filter, without remounting the selectors or detail panel.
  const [currentFilters, setCurrentFilters] = useState(queryKey);
  if (currentFilters !== queryKey) {
    setCurrentFilters(queryKey);
    setAccessDenied(false);
    setHistory([]);
    setRows([]);
    setVisibleLimit(JOBS_PAGE_SIZE);
    setNext(null);
    setLoading(true);
    setError(null);
  }
  const query = useMemo(() => {
    const filters = new URLSearchParams(queryKey);
    const join = (key: string) => readMultiSearchParam(filters, key).join(",") || undefined;
    const projects = readMultiSearchParam(filters, "project");
    const canvases = readMultiSearchParam(filters, "canvas");
    return {
      project_id: projects.length === 1 ? projects[0] : undefined,
      project_ids: projects.length > 1 ? projects.join(",") : undefined,
      canvas_id: canvases.length === 1 ? canvases[0] : undefined,
      canvas_ids: canvases.length > 1 ? canvases.join(",") : undefined,
      status: join("status"), type: join("type"), agent_cli: join("cli"), model: join("model"),
      after: history.at(-1), limit: 50,
    };
  }, [queryKey, history]);
  const changePage = (cursors: string[]) => {
    jobsControllerRef.current?.abort();
    setHistory(cursors);
    setRows([]);
    setVisibleLimit(JOBS_PAGE_SIZE);
    setNext(null);
    setLoading(true);
    setError(null);
  };

  const reload = useCallback(() => {
    jobsControllerRef.current?.abort();
    const controller = new AbortController();
    jobsControllerRef.current = controller;
    const seq = ++jobsRequestSeqRef.current;
    return api
      .jobsPage(query, controller.signal)
      .then((page) => {
        if (controller.signal.aborted || seq !== jobsRequestSeqRef.current) return;
        setAccessDenied(false);
        remember(page.items, page.actor_project_id);
        setRows(page.items);
        setNext(page.has_more ? page.next_cursor : null);
        setError(null);
        setLoading(false);
      })
      .catch((e) => {
        if (controller.signal.aborted || seq !== jobsRequestSeqRef.current) return;
        if (isJobsAccessDenied(e)) {
          stopPollingRef.current?.();
          stopPollingRef.current = null;
          jobsRequestSeqRef.current += 1;
          setRows([]);
          setNext(null);
          remember(null);
          setAccessDenied(true);
          setError("无权查看调度队列");
          setLoading(false);
          return;
        }
        setAccessDenied(false);
        setError(String(e));
        setLoading(false);
      });
  }, [query, remember]);

  useEffect(() => {
    const controller = new AbortController();
    api
      .projects(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setProjects(list);
      })
      .catch(() => { /* best-effort: fallback project labels come from job rows */ });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const stopPolling = startSequentialPolling(reload, 5000);
    stopPollingRef.current = stopPolling;
    return () => {
      stopPollingRef.current?.();
      stopPollingRef.current = null;
      jobsRequestSeqRef.current += 1;
      jobsControllerRef.current?.abort();
    };
  }, [reload]);

  const setParam = (key: "status" | "type" | "project" | "canvas" | "cli" | "model", values: string[]) => {
    const next = new URLSearchParams(searchParams);
    writeMultiSearchParam(next, key, values);
    // 切换项目时清空画布筛选，避免跨项目残留
    if (key === "project") writeMultiSearchParam(next, "canvas", []);
    setSearchParams(next, { replace: true });
  };

  const typeOptions = useMemo(() => {
    const set = new Set<string>(typeFilter);
    for (const j of choices) if (j.type) set.add(j.type);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [choices, typeFilter]);

  const cliOptions = useMemo(() => {
    const set = new Set<string>(cliFilter);
    for (const j of choices) if (j.agent_cli) set.add(j.agent_cli);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [choices, cliFilter]);

  const cliFilterOptions = cliOptions.map(value => ({ value, label: cliLabel(value), hint: value }));

  const modelOptions = useMemo(() => {
    const set = new Set<string>(modelFilter);
    for (const j of choices) if (j.model) set.add(j.model);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [choices, modelFilter]);

  const projectOptions = useMemo(() => {
    if (projects.length && projectScope !== undefined) {
      return projects.filter(p => projectScope === null || p.id === projectScope)
        .map((p) => ({ id: p.id, name: p.name }))
        .sort((a, b) => a.name.localeCompare(b.name, "zh"));
    }
    const map = new Map(projectFilter.map(id => [id, id]));
    for (const j of allChoices) {
      if (j.project_id) map.set(j.project_id, j.project_name ?? j.project_id.slice(0, 8));
    }
    return [...map.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh"));
  }, [projects, allChoices, projectFilter, projectScope]);

  const canvasOptions = useMemo(() => {
    const map = new Map(canvasFilter.map(id => [id, id]));
    for (const j of choices) {
      if (!j.canvas_id) continue;
      if (projectFilter.length && !projectFilter.includes(j.project_id)) continue;
      map.set(j.canvas_id, j.canvas_title ?? j.canvas_id.slice(0, 8));
    }
    return [...map.entries()]
      .map(([id, title]) => ({ id, title }))
      .sort((a, b) => a.title.localeCompare(b.title, "zh"));
  }, [choices, projectFilter, canvasFilter]);

  const filterActive = Boolean(
    statusFilter.length || typeFilter.length || projectFilter.length || canvasFilter.length || cliFilter.length || modelFilter.length,
  );
  const filteredCount = rows.length;
  const displayedJobs = rows.slice(0, visibleLimit);
  const hasMoreJobs = filteredCount > visibleLimit;

  const clearFilters = () => {
    const next = new URLSearchParams(searchParams);
    next.delete("status");
    next.delete("type");
    next.delete("project");
    next.delete("canvas");
    next.delete("cli");
    next.delete("model");
    setSearchParams(next, { replace: true });
  };

  const runActions = (j: JobSummary) => <RunActions>
                        {CANCELLABLE.has(j.status) && (
                          <button type="button"
                            disabled={busy === j.id || rerunAction.busy !== null}
                            onClick={() => act(j.id, "cancel")}
                            title="强制退出：取消 Job 并回收沙箱"
                            className="run-action-item is-danger"
                          >
                            强制退出
                          </button>
                        )}
                        {RESUMABLE.has(j.status) && (
                          <>
                            <button type="button"
                              disabled={busy === j.id || rerunAction.busy !== null}
                              onClick={() => act(j.id, "resume")}
                              title="使用该 Job 创建时的旧冻结快照重新执行"
                              className="run-action-item"
                            >
                              旧快照重跑
                            </button>
                            <button type="button"
                              disabled={busy === j.id || rerunAction.busy !== null}
                              onClick={() => act(j.id, "rerun-current")}
                              title="按当前 RoleConfig、凭据与运行镜像重冻后重新执行"
                              className="run-action-item"
                            >
                              当前配置重跑
                            </button>
                          </>
                        )}
  </RunActions>;

  const act = async (id: string, kind: "cancel" | "resume" | "rerun-current") => {
    if (kind === "cancel" && !await confirm({
      title: "强制退出该 Job？",
      description: "将立即取消调度并回收沙箱，当前执行不可恢复。",
      confirmLabel: "强制退出",
      tone: "danger",
    })) return;
    if (kind !== "cancel") {
      const job = rows.find((row) => row.id === id);
      if (!job || busy) return;
      return rerunAction.run({ jobId: id, projectId: job.project_id, mode: kind === "resume" ? "resume" : "current",
        onSuccess: async (isCurrent) => {
          if (isCurrent()) await reload();
        },
      });
    }
    setBusy(id);
    try {
      await api.cancelJob(id, { force: true, reason: "强制退出" });
      await reload();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const openJob = (id: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (id) next.set("job", id);
    else next.delete("job");
    setSearchParams(next, { replace: true });
  };

  return (
    <div className="page-scroll">
      <PageHeader
        title="调度队列"
      />

      <FilterBar
        label="调度队列筛选"
        summary={
          accessDenied
            ? "无权查看调度队列"
            : loading && rows.length === 0
              ? "正在加载运行记录…"
              : error
                ? "读取失败"
                : `第 ${history.length + 1} 页 · 本页 ${filteredCount} 条运行`
        }
        onClear={filterActive ? clearFilters : undefined}
      >
        <SearchableMultiSelect
          label="状态"
          value={statusFilter}
          onChange={(values) => setParam("status", values)}
          options={STATUSES.map((value) => ({ value, label: value }))}
          placeholder="全部状态"
          ariaLabel="按状态筛选"
        />
        <SearchableMultiSelect
          label="类型"
          value={typeFilter}
          onChange={(values) => setParam("type", values)}
          options={typeOptions.map((value) => ({ value, label: value }))}
          placeholder="全部类型"
          ariaLabel="按类型筛选"
          emptyText={loading ? "正在读取候选项…" : "已浏览的运行中无匹配，可清除筛选后翻页补充"}
        />
        <SearchableMultiSelect
          label="CLI 工具"
          value={cliFilter}
          onChange={(values) => setParam("cli", values)}
          options={cliFilterOptions}
          placeholder="全部 CLI"
          ariaLabel="按 CLI 工具筛选"
          emptyText={loading ? "正在读取候选项…" : "已浏览的运行中无匹配，可清除筛选后翻页补充"}
          optionIcon={value => <CliIcon cli={value} />}
        />
        <SearchableMultiSelect
          label="模型"
          value={modelFilter}
          onChange={(values) => setParam("model", values)}
          options={modelOptions.map((value) => ({ value, label: value }))}
          placeholder="全部模型"
          ariaLabel="按模型筛选"
          emptyText={loading ? "正在读取候选项…" : "已浏览的运行中无匹配，可清除筛选后翻页补充"}
        />
        <SearchableMultiSelect
          label="项目"
          value={projectFilter}
          onChange={(values) => setParam("project", values)}
          options={projectOptions.map((project) => ({ value: project.id, label: project.name }))}
          placeholder="全部项目"
          ariaLabel="按项目筛选"
        />
        <SearchableMultiSelect
          label="任务画布"
          value={canvasFilter}
          onChange={(values) => setParam("canvas", values)}
          options={canvasOptions.map((canvas) => ({ value: canvas.id, label: canvas.title }))}
          placeholder="全部画布"
          ariaLabel="按任务画布筛选"
          emptyText={loading ? "正在读取候选项…" : "已浏览的运行中无匹配，可清除筛选后翻页补充"}
        />
      </FilterBar>

      <CredentialRepairNotice message={rerunAction.message} repair={rerunAction.repair} />
      {error && (
        <div className="mb-4 rounded-[10px] border border-red-900/60 bg-red-950/40 px-4 py-3 text-[15px] text-red-300">
          {error}
        </div>
      )}

      {/* 桌面与平板：纯列标题 + 自适应列宽，窄桌面可横向滚动，避免 CLI 名称与角色被截断 */}
      <div className="hidden min-w-0 md:block">
        <DataTable>
          <table className="w-full min-w-[960px]">
            <thead>
              <tr>
                <th className={`${thCls} whitespace-nowrap`}>状态</th>
                <th className={`${thCls} whitespace-nowrap`}>类型</th>
                <th className={`${thCls} whitespace-nowrap`}>CLI 工具</th>
                <th className={`${thCls} whitespace-nowrap`}>模型</th>
                <th className={`${thCls} whitespace-nowrap`}>镜像</th>
                <th className={`${thCls} whitespace-nowrap`}>项目</th>
                <th className={`${thCls} min-w-[180px] whitespace-nowrap`}>任务画布</th>
                <th className={`${thCls} whitespace-nowrap`}>开始</th>
                <th className={`${thCls} whitespace-nowrap`}>创建</th>
                <th className={`${thCls} whitespace-nowrap`}>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={10} className="px-4 py-12 text-center text-[13px] text-zinc-600">
                    {accessDenied
                      ? "无权查看调度队列"
                      : loading && rows.length === 0
                        ? "正在加载运行记录…"
                        : error && rows.length === 0
                          ? "运行记录读取失败"
                          : filterActive || history.length
                            ? "当前页没有匹配的运行"
                            : "队列为空 · 没有匹配的 Job"}
                  </td>
                </tr>
              ) : (
                displayedJobs.map((j) => (
                  <tr
                    key={j.id}
                    className={tableRowClass(selectedJob === j.id)}
                    aria-selected={selectedJob === j.id}
                    onClick={event => {
                      if (!(event.target instanceof Element) || !event.target.closest(".run-actions")) openJob(j.id);
                    }}
                  >
                    <td className={`${tdCls} whitespace-nowrap`}>
                      <StatusBadge status={j.status} />
                      {j.error && (
                        <div
                          className="mt-0.5 max-w-[180px] truncate font-mono text-[12px] text-red-400"
                          title={j.error}
                        >
                          {j.error}
                        </div>
                      )}
                    </td>
                    <td className={`${tdCls} whitespace-nowrap font-mono text-[13px]`}>
                      <button type="button" className="text-left hover:text-acc-400" onClick={(event) => { event.stopPropagation(); openJob(j.id); }}>
                        <span className="block">{j.type}</span>
                        {j.role_name && j.role_name !== j.type && (
                          <span className="mt-0.5 block truncate font-mono text-[11px] text-zinc-600" title={j.role_name}>
                            {j.role_name}
                          </span>
                        )}
                      </button>
                    </td>
                    <td className={`${tdCls} whitespace-nowrap font-mono text-[12px] text-zinc-300`}>
                      <CliBadge cli={j.agent_cli} />
                    </td>
                    <td className={`${tdCls} max-w-[190px] font-mono text-[12px] text-zinc-300`}>
                      {j.model ? (
                        <span className="block truncate" title={j.model}>
                          {j.model}
                        </span>
                      ) : (
                        <span className="text-zinc-600">—</span>
                      )}
                      {j.upstream_model && j.upstream_model !== j.model && (
                        <div className="mt-0.5 truncate text-[10px] text-zinc-500" title={j.upstream_model}>
                          上游 {j.upstream_model}
                        </div>
                      )}
                      {j.credential_provider && (
                        <div className="mt-0.5 truncate text-[10px] text-zinc-600" title={j.credential_provider}>
                          via {j.credential_provider}
                        </div>
                      )}
                    </td>
                    <td className={`${tdCls} max-w-[170px] truncate font-mono text-[12px] text-zinc-400`} title={j.runtime_image_key ?? undefined}>
                      {j.runtime_image_key ?? "—"}
                    </td>
                    <td className={`${tdCls} max-w-[140px] truncate`}>
                      <Link
                        to={`/projects/${j.project_id}/tasks`}
                        className="text-zinc-300 hover:text-acc-400"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {j.project_name ?? j.project_id.slice(0, 8)}
                      </Link>
                    </td>
                    <td className={`${tdCls} min-w-[180px] max-w-[260px]`}>
                      {j.canvas_id ? (
                        <Link
                          to={`/projects/${j.project_id}/tasks/${j.canvas_id}`}
                          className="block truncate text-zinc-300 hover:text-acc-400"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {j.canvas_title ?? j.canvas_id.slice(0, 8)}
                        </Link>
                      ) : (
                        <span className="text-zinc-600">—</span>
                      )}
                    </td>
                    <td className={`${tdCls} whitespace-nowrap font-mono text-[12px] text-zinc-500`}>
                      {formatTime(j.started_at)}
                    </td>
                    <td
                      className={`${tdCls} whitespace-nowrap font-mono text-[12px] text-zinc-500`}
                      title={formatTime(j.created_at)}
                    >
                      {relativeTime(j.created_at)}
                    </td>
                    <td className={`${tdCls} whitespace-nowrap`}>
                      {runActions(j)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </DataTable>
      </div>

      {/* 移动端：单列卡片，避免 grid auto-column 撑宽视口 */}
      <div className="md:hidden">
        {rows.length === 0 ? (
          accessDenied ? (
            <EmptyState title="无权查看调度队列" />
          ) : loading && rows.length === 0 ? (
            <EmptyState title="正在加载运行记录…" />
          ) : error && rows.length === 0 ? (
            <EmptyState title="运行记录读取失败" />
          ) : (
            <EmptyState
              title={filterActive || history.length ? "当前页没有匹配的运行" : "队列为空"}
              hint={filterActive ? "调整上方筛选条件，或清除筛选查看全量" : "没有 Job"}
            />
          )
        ) : (
          <div className="grid grid-cols-1 gap-3">
            {displayedJobs.map((j) => (
              <article key={j.id} className={`surface-shell min-w-0${selectedJob === j.id ? " is-selected" : ""}`}>
                <div className="surface-core p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-[10px] uppercase tracking-[.12em] text-zinc-600">
                        {j.type}
                        {j.role_name && j.role_name !== j.type ? ` · ${j.role_name}` : ""}
                      </span>
                      <button
                        type="button"
                        onClick={() => openJob(j.id)}
                        className="mt-1.5 block max-w-full break-words text-left text-[14px] font-medium leading-6 text-zinc-100 hover:text-acc-400"
                      >
                        {j.canvas_title ?? j.project_name ?? j.id.slice(0, 8)}
                      </button>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-zinc-500">
                        <CliBadge cli={j.agent_cli} />
                        <span className="min-w-0 truncate">{j.model ?? "模型未冻结"}</span>
                        {j.runtime_image_key && <span className="min-w-0 truncate text-zinc-400">{j.runtime_image_key}</span>}
                      </div>
                      <p className="mt-1 truncate text-[11px] text-zinc-600">
                        {j.project_name} · {relativeTime(j.created_at)}
                      </p>
                    </div>
                    <div className="shrink-0"><StatusBadge status={j.status} /></div>
                  </div>
                  {j.error && (
                    <p className="mt-3 line-clamp-2 break-words rounded-xl bg-red-400/[.05] px-3 py-2 font-mono text-[10px] leading-4 text-red-300">
                      {j.error}
                    </p>
                  )}
                  <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-white/[.045] pt-3">
                    <button
                      type="button"
                      onClick={() => openJob(j.id)}
                      className="secondary-button min-h-8 px-3 py-1 text-[11px]"
                    >
                      详情
                    </button>
                    {runActions(j)}
                    <span className="ml-auto font-mono text-[10px] text-zinc-600">
                      {formatTime(j.started_at)}
                    </span>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>

      {hasMoreJobs && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="secondary-button px-3 py-1.5 text-[12px]"
            onClick={() => setVisibleLimit((prev) => prev + JOBS_PAGE_SIZE)}
          >
            加载更多（已显示 {displayedJobs.length} / {filteredCount} 条）
          </button>
          <button
            type="button"
            className="secondary-button px-3 py-1.5 text-[12px]"
            onClick={() => setVisibleLimit(filteredCount)}
          >
            显示本页全部 {filteredCount} 条
          </button>
        </div>
      )}

      {!accessDenied && (history.length > 0 || next) && (
        <nav aria-label="运行记录翻页" className="mt-4 flex items-center gap-3">
          <button className="secondary-button" disabled={!history.length} onClick={() => changePage(history.slice(0, -1))}>上一页</button>
          <span>第 {history.length + 1} 页</span>
          <button className="secondary-button" disabled={!next} onClick={() => next && changePage([...history, next])}>下一页</button>
        </nav>
      )}
      {selectedJob && <JobDetailPanel jobId={selectedJob} onClose={() => openJob(null)} />}
    </div>
  );
}
