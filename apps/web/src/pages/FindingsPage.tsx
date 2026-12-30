import { X } from "@phosphor-icons/react";
import { GitMerge, Search } from "kubai-icons-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, type FindingSummary, type Project, type ProjectFindingsSummary } from "../api";
import { useOptionalAuth } from "../auth";
import { FindingDetailPanel } from "../FindingDetailPanel";
import { ComposeChainToolbar } from "../components/ComposeChainToolbar";
import { ProjectDateFilter } from "../components/ProjectDateFilter";
import { FilterBar } from "../components/FilterBar";
import { BulkSelectBar } from "../components/interactions/BulkSelectBar";
import {
  ColumnToggleMenu,
  RowDensityToggle,
  SavedViewPresetTabs,
  type TableColumnToggleOption,
  type TableDensity,
} from "../components/interactions/TableViewControls";
import { UndoBar } from "../components/interactions/UndoBar";

const FINDING_COLUMNS: readonly TableColumnToggleOption[] = [
  { key: "severity", label: "风险等级", required: true },
  { key: "title", label: "标题", required: true },
  { key: "source", label: "来源" },
  { key: "location", label: "位置" },
  { key: "state", label: "验证与处置" },
  { key: "updated_at", label: "更新时间" },
];
export const DEFAULT_HIDDEN_FINDING_COLUMNS = ["source", "location"] as const;
import { SearchableMultiSelect } from "../SearchableSelect";
import { readMultiSearchParam } from "../searchable-select-model";
import {
  canLaunchComposeChain,
  composeChainTaskUrl,
  composeSeedTaskUrl,
  isComposeChainSelectionValid,
  isComposeSeedCandidate,
  MAX_COMPOSE_SEEDS,
} from "../composeTaskModel";
import {
  dispositionBadgeTone,
  PROJECT_DELIVERY_TITLE,
  researchDedupeLabel,
  researchPriorityLabel,
} from "../findings-risk-desk";
import { clearFindingQuery, findingQueryFilters, updateFindingQuery } from "../finding-query-state";
import { useFindingsQuery } from "../useFindingsQuery";
import { FINDING_VERIFY_OPTIONS as VERIFY_OPTIONS, FINDING_VERIFY_LABELS as VERIFY_LABELS } from "../finding-verification";
import {
  DataTable,
  DISPOSITION_OPTIONS,
  EmptyState,
  PageHeader,
  PageSkeleton,
  SeverityBadge,
  formatTime,
  relativeTime,
  tableRowClass,
  tdCls,
  thCls,
} from "../ui";

const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
const DISPOSITION_LABELS = Object.fromEntries(DISPOSITION_OPTIONS.map((option) => [option.value, option.label]));

function FindingStateBadges({ finding }: { finding: FindingSummary }) {
  const verifyStatus = finding.verify_status || "pending";
  const disposition = finding.disposition || "open";
  const verifyTone = verifyStatus === "confirmed"
    ? "border-emerald-400/25 bg-emerald-400/[.08] text-emerald-300"
    : verifyStatus === "needs_human"
      ? "border-amber-400/25 bg-amber-400/[.08] text-amber-300"
      : "border-sky-400/20 bg-sky-400/[.06] text-sky-300";
  const dispositionTone = dispositionBadgeTone(disposition);
  return (
    <div className="flex flex-wrap gap-1.5">
      <span className={`rounded-full border px-2 py-0.5 font-mono text-[9px] ${verifyTone}`} title={`技术验证状态：${VERIFY_LABELS[verifyStatus] ?? verifyStatus}`}>
        技术 · {VERIFY_LABELS[verifyStatus] ?? verifyStatus}
      </span>
      <span className={`rounded-full border px-2 py-0.5 font-mono text-[9px] ${dispositionTone}`} title={`人工处置状态：${DISPOSITION_LABELS[disposition] ?? disposition}`}>
        处置 · {DISPOSITION_LABELS[disposition] ?? disposition}
      </span>
      {researchDedupeLabel(finding) && (
        <span
          className="rounded-full border border-violet-400/25 bg-violet-400/[.08] px-2 py-0.5 font-mono text-[9px] text-violet-300"
          title={finding.dedupe_reason ?? "语义重复关系，不改变验证状态"}
        >
          研究 · {researchDedupeLabel(finding)}
        </span>
      )}
      {researchPriorityLabel(finding.priority_score) && (
        <span
          className="rounded-full border border-sky-400/20 bg-sky-400/[.06] px-2 py-0.5 font-mono text-[9px] text-sky-300"
          title={finding.priority_reason ?? "相对优先级，不是严重度"}
        >
          研究 · {researchPriorityLabel(finding.priority_score)}
        </span>
      )}
    </div>
  );
}

/** 全局或项目级发现清单 */
export function FindingsPage({ scope, hidePageChrome = false }: { scope: "global" | "project"; hidePageChrome?: boolean }) {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const auth = useOptionalAuth();
  const canLaunchCompose = scope === "project" && Boolean(projectId) && (auth ? canLaunchComposeChain(auth.me, projectId) : true);
  const [searchParams, setSearchParams] = useSearchParams();
  const severities = readMultiSearchParam(searchParams, "severity");
  const profiles = readMultiSearchParam(searchParams, "profile");
  const verifyStatuses = readMultiSearchParam(searchParams, "verify");
  const dispositions = readMultiSearchParam(searchParams, "disposition");
  const projectFilters = readMultiSearchParam(searchParams, "project");
  const canvasFilters = readMultiSearchParam(searchParams, "canvas");
  const q = searchParams.get("q") ?? "";
  const selectedFinding = searchParams.get("finding");

  const cursor = searchParams.get("cursor");
  const filters = findingQueryFilters(searchParams, scope, projectId);
  const { rows, summary, facets, nextCursor, error, loading } = useFindingsQuery(
    scope, projectId, filters, cursor, true,
    () => setSearchParams((prev) => updateFindingQuery(prev, "cursor", null), { replace: true }),
  );
  const [projects, setProjects] = useState<Project[]>([]);
  const [searchDraft, setSearchDraft] = useState(q);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [density, setDensity] = useState<TableDensity>("comfortable");
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(() => new Set(DEFAULT_HIDDEN_FINDING_COLUMNS));
  const [undoSearch, setUndoSearch] = useState<string | null>(null);

  useEffect(() => {
    setSearchDraft(q);
  }, [q]);

  useEffect(() => {
    if (scope !== "global") return;
    const controller = new AbortController();
    api
      .projects(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setProjects(list);
      })
      .catch(() => { /* best-effort: fallback project options derive from loaded rows */ });
    return () => controller.abort();
  }, [scope]);

  const setParam = (key: "q", value: string) => {
    setSearchParams(updateFindingQuery(searchParams, key, value), { replace: true });
  };

  const setMultiParam = (key: "severity" | "profile" | "verify" | "disposition" | "project" | "canvas", values: string[]) => {
    setSearchParams(updateFindingQuery(searchParams, key, values), { replace: true });
  };

  const openFinding = (id: string | null) => {
    setSearchParams(updateFindingQuery(searchParams, "finding", id), { replace: true });
  };

  const changePage = (nextCursor: string | null) => {
    setSearchParams(updateFindingQuery(searchParams, "cursor", nextCursor));
  };

  const projectOptions = useMemo(() => {
    if (projects.length) {
      return projects
        .map((p) => ({ id: p.id, name: p.name }))
        .sort((a, b) => a.name.localeCompare(b.name, "zh"));
    }
    // 回退：从当前结果集里抽项目
    const map = new Map<string, string>();
    for (const f of rows) {
      if (f.project_id) map.set(f.project_id, f.project_name ?? f.project_id.slice(0, 8));
    }
    return [...map.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh"));
  }, [projects, rows]);

  const canvasOptions = (facets?.canvases ?? []).map((canvas) => ({ id: canvas.id, name: canvas.title }));
  const profileOptions = [...new Set([
    ...(facets?.profiles ?? []).map((profile) => profile.key),
    ...profiles,
    ...(scope === "global" ? rows.map((finding) => finding.profile) : []),
  ])].sort().map((value) => ({ value, label: value }));
  const visible = rows;

  const filterActive = Boolean(
    filters.time_from || severities.length || profiles.length || verifyStatuses.length || dispositions.length || q.trim()
      || (scope === "global" && projectFilters.length)
      || (scope === "project" && canvasFilters.length),
  );
  const totalCount = summary?.project_total ?? rows.length;
  const filteredCount = summary?.total ?? rows.length;
  const filterSummary = scope === "project"
    ? (filterActive ? `筛选 ${filteredCount} / ${totalCount} 条` : `共 ${totalCount} 条发现`)
    : `当前页 ${rows.length} 条 · 服务端筛选`;

  const clearFilters = () => {
    if (filterActive) setUndoSearch(searchParams.toString());
    setSearchDraft("");
    setSearchParams(clearFindingQuery(searchParams), { replace: true });
  };

  const activePreset = (() => {
    if (severities.includes("critical") && severities.includes("high") && verifyStatuses.includes("needs_human")) return "high_human";
    if (verifyStatuses.length === 1 && verifyStatuses[0] === "confirmed") return "confirmed";
    if (dispositions.length === 1 && dispositions[0] === "open") return "open";
    return "all";
  })();

  const applyPreset = (presetId: string) => {
    const next = clearFindingQuery(searchParams);
    if (filters.time_from) next.set("risk_date", searchParams.get("risk_date")!);
    if (presetId === "high_human") {
      next.append("severity", "critical");
      next.append("severity", "high");
      next.append("verify", "needs_human");
    } else if (presetId === "confirmed") {
      next.append("verify", "confirmed");
    } else if (presetId === "open") {
      next.append("disposition", "open");
    }
    setSearchDraft("");
    setSearchParams(next, { replace: true });
  };

  const toggleCol = (key: string) => setHiddenCols((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const showCol = (key: string) => !hiddenCols.has(key);
  const visibleColCount = (canLaunchCompose ? 1 : 0) + (FINDING_COLUMNS.length - hiddenCols.size);

  const commitSearch = () => {
    setParam("q", searchDraft.trim());
  };
  const visibleCandidates = visible.filter(isComposeSeedCandidate);
  const visibleSelectableCandidates = visibleCandidates.slice(0, MAX_COMPOSE_SEEDS);
  const selectedCandidates = rows.filter((finding) => selectedIds.has(finding.id) && isComposeSeedCandidate(finding));
  const toggleSelected = (id: string) => setSelectedIds((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else if (next.size < MAX_COMPOSE_SEEDS) next.add(id);
    return next;
  });
  useEffect(() => {
    setSelectedIds((current) => {
      const retained = [...current].filter((id) => rows.some((finding) => finding.id === id && isComposeSeedCandidate(finding)));
      return retained.length === current.size ? current : new Set(retained);
    });
  }, [rows]);

  const body = (
    <>
      {!hidePageChrome && (
        <PageHeader
          title={scope === "global" ? "发现" : PROJECT_DELIVERY_TITLE}
        />
      )}

      {scope === "project" && <ProjectDateFilter dateKey="risk_date" />}
      {scope === "project" && summary && (
        <ProjectRiskSummary
          summary={summary}
          severities={severities}
          verifyStatuses={verifyStatuses}
          dispositions={dispositions}
          onSeverity={(values) => setMultiParam("severity", values)}
          onVerify={(values) => setMultiParam("verify", values)}
          onDisposition={(values) => setMultiParam("disposition", values)}
        />
      )}

      <FilterBar
        label="发现筛选"
        summary={!loading && !error && filterSummary}
        onClear={filterActive ? clearFilters : undefined}
      >
        <div className="filter-control project-search">
          <span>搜索</span>
          <Search size={15} trigger="none" />
          <input
            maxLength={200}
            value={searchDraft}
            onChange={(e) => setSearchDraft(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && commitSearch()}
            onBlur={commitSearch}
            placeholder="标题、位置、指纹…"
            aria-label="搜索发现"
          />
          {(searchDraft || q) && (
            <button
              type="button"
              onClick={() => {
                setSearchDraft("");
                setParam("q", "");
              }}
              aria-label="清除搜索"
            >
              <X size={12} />
            </button>
          )}
        </div>
        <SearchableMultiSelect
          label="风险等级"
          value={severities}
          onChange={(values) => setMultiParam("severity", values)}
          options={SEVERITIES.map((value) => ({ value, label: value }))}
          placeholder="全部风险"
          ariaLabel="按风险等级筛选"
        />
        <SearchableMultiSelect
          label="审计方向"
          value={profiles}
          onChange={(values) => setMultiParam("profile", values)}
          options={profileOptions}
          placeholder="全部 profile"
          ariaLabel="按 Finding profile 筛选"
        />
        {scope === "global" ? (
          <SearchableMultiSelect
            label="项目"
            value={projectFilters}
            onChange={(values) => setMultiParam("project", values)}
            options={projectOptions.map((project) => ({ value: project.id, label: project.name }))}
            placeholder="全部项目"
            ariaLabel="按项目筛选"
          />
        ) : (
          <SearchableMultiSelect
            label="来源任务"
            value={canvasFilters}
            onChange={(values) => setMultiParam("canvas", values)}
            options={canvasOptions.map((canvas) => ({ value: canvas.id, label: canvas.name }))}
            placeholder="全部任务"
            ariaLabel="按来源任务筛选"
          />
        )}
        <SearchableMultiSelect
          label="验证状态"
          value={verifyStatuses}
          onChange={(values) => setMultiParam("verify", values)}
          options={VERIFY_OPTIONS}
          placeholder="全部验证"
          ariaLabel="按验证状态筛选"
        />
        <SearchableMultiSelect
          label="处置状态"
          value={dispositions}
          onChange={(values) => setMultiParam("disposition", values)}
          options={DISPOSITION_OPTIONS}
          placeholder="全部处置"
          ariaLabel="按处置状态筛选"
        />
      </FilterBar>

      {loading ? <PageSkeleton rows={5} /> : <>
      <div className="mb-3 ds-table-toolbar">
        <SavedViewPresetTabs
          layoutId={`findings-preset-${scope}`}
          activeId={activePreset}
          onSelect={applyPreset}
          ariaLabel="发现视图预设"
          presets={[
            { id: "all", label: "全部发现", count: filters.time_from ? undefined : totalCount },
            { id: "high_human", label: "高危待人工" },
            { id: "confirmed", label: "已技术验证" },
            { id: "open", label: "待人工处置" },
          ]}
        />
        <div className="flex flex-wrap items-center gap-2">
          <RowDensityToggle density={density} onChange={setDensity} />
          <ColumnToggleMenu
            columns={filters.time_from ? FINDING_COLUMNS.map(column =>
              column.key === "updated_at" ? { ...column, label: "首次发现时间" } : column,
            ) : FINDING_COLUMNS}
            hiddenKeys={hiddenCols}
            onToggle={toggleCol}
            onReset={() => setHiddenCols(new Set())}
          />
        </div>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-3 font-mono text-[11px] text-zinc-500" aria-label="发现分页">
        <span>当前页 {rows.length} 条{scope === "global" ? " · 服务端筛选" : ""}</span>
        <button type="button" disabled={!cursor} onClick={() => changePage(null)} className="hover:text-zinc-200 disabled:opacity-40">回到首页</button>
        <button type="button" disabled={!nextCursor || Boolean(error)} onClick={() => changePage(nextCursor)} className="hover:text-zinc-200 disabled:opacity-40">下一页</button>
      </div>

      {canLaunchCompose && (
        <ComposeChainToolbar
          selectedCount={selectedCandidates.length}
          selectableCount={visibleSelectableCandidates.length}
          allSelectableChecked={visibleSelectableCandidates.length > 0 && visibleSelectableCandidates.every((finding) => selectedIds.has(finding.id))}
          selectAllLabel={`选择当前可代入结果（最多 ${MAX_COMPOSE_SEEDS} 条，含未确认）`}
          onToggleAll={() => setSelectedIds((current) => {
            const next = new Set(current);
            const allSelected = visibleSelectableCandidates.length > 0 && visibleSelectableCandidates.every((finding) => next.has(finding.id));
            if (allSelected) visibleSelectableCandidates.forEach((finding) => next.delete(finding.id));
            else for (const finding of visibleSelectableCandidates) { if (next.size < MAX_COMPOSE_SEEDS) next.add(finding.id); }
            return next;
          })}
          onClear={() => setSelectedIds(new Set())}
          onLaunchCompose={() => projectId && navigate(composeSeedTaskUrl(projectId, selectedCandidates.map((finding) => finding.id)))}
          onLaunchChain={() => projectId && navigate(composeChainTaskUrl(projectId, selectedCandidates.map((finding) => finding.id)))}
          disabled={!projectId}
        />
      )}

      {error && (
        <div className="mb-4 rounded-[10px] border border-red-900/60 bg-red-950/40 px-4 py-3 text-[15px] text-red-300">
          {error}
        </div>
      )}

      {/* 桌面与平板：表头纯列标题，筛选统一在上方 FilterBar，窄桌面可横向滚动不裁切 */}
      <div className={`hidden min-w-0 md:block${density === "compact" ? " ds-density-compact" : ""}`}>
        <DataTable>
          <table className={`w-full ${showCol("source") || showCol("location") ? "min-w-[780px]" : "min-w-[600px]"}`}>
            <thead>
              <tr>
                {canLaunchCompose && <th className={`${thCls} w-10`}><span className="sr-only">选择</span></th>}
                <th className={`${thCls} whitespace-nowrap`}>风险等级</th>
                <th className={`${thCls} min-w-[220px]`}>标题</th>
                {showCol("source") && scope === "global" && <th className={`${thCls} whitespace-nowrap`}>项目</th>}
                {showCol("source") && scope === "project" && <th className={`${thCls} whitespace-nowrap`}>来源任务</th>}
                {showCol("location") && <th className={`${thCls} whitespace-nowrap`}>位置</th>}
                {showCol("state") && <th className={`${thCls} whitespace-nowrap`}>验证与处置</th>}
                {showCol("updated_at") && <th className={`${thCls} whitespace-nowrap`}>{filters.time_from ? "首次发现时间" : "更新时间"}</th>}
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 ? (
                <tr>
                  <td
                    colSpan={visibleColCount}
                    className="px-4 py-12 text-center text-[13px] text-zinc-600"
                  >
                    {error
                      ? error
                      : cursor ? "本页暂无发现，可回到首页" : filters.time_from ? "当前时间范围内没有匹配的风险" : filterActive ? "没有匹配当前筛选的发现，可调整或清空上方条件" : "暂无发现 · 审计产出 finding 后会汇总到这里"}
                  </td>
                </tr>
              ) : (
                visible.map((f) => (
                  <tr
                    key={f.id}
                    className={tableRowClass(selectedFinding === f.id)}
                    aria-selected={selectedFinding === f.id}
                    onClick={() => openFinding(f.id)}
                  >
                    {canLaunchCompose && (
                      <td className={`${tdCls} align-top`}>
                        <input
                          type="checkbox"
                          aria-label={`选择 ${f.title}`}
                          checked={selectedIds.has(f.id)}
                          disabled={!isComposeSeedCandidate(f) || (!selectedIds.has(f.id) && selectedIds.size >= MAX_COMPOSE_SEEDS)}
                          onClick={(event) => event.stopPropagation()}
                          onChange={() => toggleSelected(f.id)}
                          className="accent-[var(--accent)] disabled:opacity-30"
                        />
                      </td>
                    )}
                    <td className={`${tdCls} align-top whitespace-nowrap`}>
                      <SeverityBadge severity={f.severity} />
                    </td>
                    <td className={`${tdCls} align-top min-w-[260px]`}>
                      <button
                        type="button"
                        title={f.title}
                        onClick={(e) => {
                          e.stopPropagation();
                          openFinding(f.id);
                        }}
                        className="block w-full text-left font-medium leading-snug text-zinc-100 hover:text-acc-400"
                      >
                        <span className="line-clamp-2 break-words [overflow-wrap:anywhere]">{f.title}</span>
                      </button>
                      {f.summary && (
                        <div className="mt-1 line-clamp-2 break-words [overflow-wrap:anywhere] text-[12px] leading-5 text-zinc-500">
                          {f.summary}
                        </div>
                      )}
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[11px] text-zinc-500">
                        <span className="text-zinc-400">{f.profile}</span>
                        {f.category && <span>{f.category}</span>}
                        <span>
                          {f.scoring_json?.base_score == null
                            ? "未评分"
                            : `${String(f.scoring_json.standard)} ${String(f.scoring_json.version)} · ${String(f.scoring_json.base_score)} · ${String(f.scoring_json.exploitability_label ?? "难度未知")}`}
                        </span>
                      </div>
                    </td>
                    {showCol("source") && scope === "global" && (
                      <td className={`${tdCls} align-top max-w-[180px] 2xl:max-w-[260px] truncate font-mono text-[12px] text-zinc-500`}>
                        <Link
                          to={`/projects/${f.project_id}/findings`}
                          className="hover:text-acc-400"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {f.project_name}
                        </Link>
                      </td>
                    )}
                    {showCol("source") && scope === "project" && (
                      <td className={`${tdCls} align-top max-w-[200px] 2xl:max-w-[280px] truncate font-mono text-[12px] text-zinc-500`}>
                        {f.canvas_id ? <Link to={`/projects/${f.project_id}/tasks/${f.canvas_id}`} onClick={(event) => event.stopPropagation()} className="hover:text-acc-400">{f.canvas_title || f.canvas_id.slice(0, 8)}</Link> : "—"}
                      </td>
                    )}
                    {showCol("location") && (
                      <td className={`${tdCls} align-top max-w-[220px] 2xl:max-w-[400px] truncate font-mono text-[12px] text-zinc-500`} title={f.location || undefined}>
                        {f.location || "—"}
                      </td>
                    )}
                    {showCol("state") && <td className={`${tdCls} align-top`}><FindingStateBadges finding={f} /></td>}
                    {showCol("updated_at") && (
                      <td
                        className={`${tdCls} align-top whitespace-nowrap font-mono text-[12px] text-zinc-500`}
                        title={formatTime(filters.time_from ? f.created_at : f.updated_at ?? f.created_at)}
                      >
                        {filters.time_from ? formatTime(f.created_at) : relativeTime(f.updated_at ?? f.created_at)}
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </DataTable>
      </div>

      {/* 移动端：卡片列表，与上方 FilterBar 共用筛选条件 */}
      <div className="md:hidden">
        {visible.length === 0 ? (
          <EmptyState
            title={error ? "发现读取失败" : cursor ? "本页暂无发现" : filters.time_from ? "当前时间范围内没有匹配的风险" : filterActive ? "没有匹配当前筛选的发现" : "暂无发现"}
            hint={error ? "请重试；当前不展示缓存结果" : cursor ? "可回到首页重新查看" : filterActive ? "调整上方筛选条件，或清除筛选" : "审计产出 finding 后会汇总到这里"}
          />
        ) : (
          <div className="grid grid-cols-1 gap-3">
            {visible.map((finding) => (
              <article key={finding.id} className={`surface-shell min-w-0 text-left${selectedFinding === finding.id ? " is-selected" : ""}`}>
                <div className="surface-core p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      {canLaunchCompose && (
                        <input
                          type="checkbox"
                          aria-label={`选择 ${finding.title}`}
                          checked={selectedIds.has(finding.id)}
                          disabled={!isComposeSeedCandidate(finding) || (!selectedIds.has(finding.id) && selectedIds.size >= MAX_COMPOSE_SEEDS)}
                          onChange={() => toggleSelected(finding.id)}
                          className="accent-[var(--accent)] disabled:opacity-30"
                        />
                      )}
                      <SeverityBadge severity={finding.severity} />
                    </div>
                    <span className="shrink-0 font-mono text-[9px] text-zinc-600">{filters.time_from ? `首次发现 ${formatTime(finding.created_at)}` : `更新 ${relativeTime(finding.updated_at ?? finding.created_at)}`}</span>
                  </div>
                  <button type="button" onClick={() => openFinding(finding.id)} className="mt-3 block max-w-full break-words text-left text-[14px] font-medium leading-6 text-zinc-100 hover:text-acc-300">
                    {finding.title}
                  </button>
                  <div className="mt-1 flex flex-wrap gap-2 font-mono text-[10px] text-zinc-500">
                    <span>{finding.profile}</span>
                    <span>{finding.scoring_json?.base_score == null ? "未评分" : `${String(finding.scoring_json.standard)} ${String(finding.scoring_json.version)} · ${String(finding.scoring_json.base_score)} · ${String(finding.scoring_json.exploitability_label ?? "难度未知")}`}</span>
                  </div>
                  {finding.summary && <p className="mt-1 line-clamp-2 break-words text-[12px] leading-5 text-zinc-600">{finding.summary}</p>}
                  <div className="mt-3 flex flex-col gap-2 border-t border-white/[.045] pt-3 text-[10px] text-zinc-600">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate">{scope === "project" && finding.canvas_id ? <Link to={`/projects/${finding.project_id}/tasks/${finding.canvas_id}`} className="hover:text-acc-400">{finding.canvas_title || finding.canvas_id.slice(0, 8)}</Link> : finding.project_name}</span>
                      <span className="shrink-0">·</span>
                      <span className="min-w-0 truncate font-mono">{finding.location || "无位置"}</span>
                    </div>
                    <FindingStateBadges finding={finding} />
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
      </>}
      {selectedFinding && !error && !loading && (
        <FindingDetailPanel findingId={selectedFinding} onClose={() => openFinding(null)} />
      )}
      {canLaunchCompose && (
        <BulkSelectBar
          count={selectedCandidates.length}
          max={MAX_COMPOSE_SEEDS}
          unit="条发现"
          onClear={() => setSelectedIds(new Set())}
          actions={(
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!projectId || selectedCandidates.length === 0}
                onClick={() => projectId && navigate(composeSeedTaskUrl(projectId, selectedCandidates.map((finding) => finding.id)))}
                className="theme-surface inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] font-medium text-[var(--text)] ring-1 hover:opacity-90 disabled:opacity-40"
              >
                <GitMerge size={14} trigger="auto" />
                用这些开组合任务
              </button>
              <button
                type="button"
                disabled={!projectId || !isComposeChainSelectionValid(selectedCandidates.length)}
                onClick={() => projectId && navigate(composeChainTaskUrl(projectId, selectedCandidates.map((finding) => finding.id)))}
                className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent)] px-3 py-1.5 text-[11px] font-medium text-[var(--bg)] hover:opacity-90 disabled:opacity-40"
              >
                <GitMerge size={14} trigger="auto" />
                发起串链组合任务
              </button>
            </div>
          )}
        />
      )}
      <UndoBar
        open={undoSearch !== null}
        message="已清空发现筛选条件"
        onUndo={() => {
          if (undoSearch !== null) setSearchParams(new URLSearchParams(undoSearch), { replace: true });
        }}
        onDismiss={() => setUndoSearch(null)}
      />
    </>
  );

  if (hidePageChrome) return body;
  return <div className="page-scroll">{body}</div>;
}

function toggleChip(current: readonly string[], value: string): string[] {
  return current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
}

function ProjectRiskSummary({
  summary,
  severities,
  verifyStatuses,
  dispositions,
  onSeverity,
  onVerify,
  onDisposition,
}: {
  summary: ProjectFindingsSummary;
  severities: readonly string[];
  verifyStatuses: readonly string[];
  dispositions: readonly string[];
  onSeverity: (values: string[]) => void;
  onVerify: (values: string[]) => void;
  onDisposition: (values: string[]) => void;
}) {
  return (
    <section className="findings-risk-summary mb-4 rounded-2xl bg-white/[.035] px-3.5 py-3 ring-1 ring-white/[.08] sm:px-5 sm:py-3.5" aria-label="项目风险汇总">
      <div className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-500">
        当前筛选 {summary.total} 条 · 全项目 {summary.project_total} 条
      </div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <SummaryChipRow
          label="严重度"
          items={summary.severity}
          labels={Object.fromEntries(SEVERITIES.map((value) => [value, value]))}
          selected={severities}
          onToggle={(value) => onSeverity(toggleChip(severities, value))}
        />
        <SummaryChipRow
          label="验证"
          items={summary.verify_status}
          labels={VERIFY_LABELS}
          selected={verifyStatuses}
          onToggle={(value) => onVerify(toggleChip(verifyStatuses, value))}
        />
        <SummaryChipRow
          label="处置"
          items={summary.disposition}
          labels={DISPOSITION_LABELS}
          selected={dispositions}
          onToggle={(value) => onDisposition(toggleChip(dispositions, value))}
        />
      </div>
    </section>
  );
}

function SummaryChipRow({
  label,
  items,
  labels,
  selected,
  onToggle,
}: {
  label: string;
  items: Array<{ key: string; count: number }>;
  labels: Record<string, string>;
  selected: readonly string[];
  onToggle: (value: string) => void;
}) {
  return (
    <div>
      <div className="mb-1.5 font-mono text-[10px] text-zinc-500">{label}</div>
      <div className="flex flex-wrap gap-1.5">
        {items.filter((item) => item.count > 0 || selected.includes(item.key)).map((item) => {
          const active = selected.includes(item.key);
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => onToggle(item.key)}
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${
                active
                  ? "border-acc-400/40 bg-acc-500/[.12] text-acc-200"
                  : "border-white/[.08] bg-white/[.03] text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {labels[item.key] ?? (item.key === "unset" ? "未评级" : item.key)} {item.count}
            </button>
          );
        })}
        {items.every((item) => item.count === 0) && (
          <span className="font-mono text-[10px] text-zinc-600">无</span>
        )}
      </div>
    </div>
  );
}
