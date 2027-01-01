import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { CanvasNode, FindingSummary } from "../api";
import { useOptionalAuth } from "../auth";
import { ComposeChainToolbar } from "../components/ComposeChainToolbar";
import { FilterBar } from "../components/FilterBar";
import {
  canLaunchComposeChain,
  composeChainTaskUrl,
  isComposeSeedCandidate,
  MAX_COMPOSE_CHAIN_SEEDS,
} from "../composeTaskModel";
import { FINDING_VERIFY_LABELS, FINDING_VERIFY_OPTIONS } from "../finding-verification";
import { HumanFactCard } from "../HumanFactCard";
import { SearchableMultiSelect } from "../SearchableSelect";
import { taskWorkbenchListPaneClass } from "../task-workbench-layers";
import { DataTable, DISPOSITION_OPTIONS, EmptyState, SeverityBadge, StatusBadge, formatTime, relativeTime, tdCls, thCls } from "../ui";
import { TaskFindingMobileCards } from "./TaskWorkbenchMobileCards";

export interface TaskFindingsTabProps {
  projectId: string | undefined;
  canvasId: string;
  profiles: string[];
  severities: string[];
  verifyStatuses: string[];
  dispositions: string[];
  profileOptions: Array<{ value: string; label: string }>;
  visibleFindings: readonly FindingSummary[];
  humanFacts: readonly CanvasNode[];
  loading: boolean;
  error: string | null;
  hasCursor: boolean;
  nextCursor: string | null;
  onSetMultiQuery: (key: "profile" | "severity" | "verify" | "disposition", values: string[]) => void;
  onClearFilters: () => void;
  onOpenFinding: (findingId: string) => void;
  onPageFirst: () => void;
  onPageNext: (cursor: string) => void;
  onFlash: (message: string, kind?: "ok" | "warn" | "error") => void;
}

/**
 * 任务工作台「任务发现」视图：
 * - 复用 FilterBar、服务端分页与待人工处理事实；
 * - 对同时具备 tasks:write 与 findings:read 权限的用户，提供 2–8 条显式勾选与「发起串链组合任务」入口。
 */
export function TaskFindingsTab({
  projectId,
  canvasId,
  profiles,
  severities,
  verifyStatuses,
  dispositions,
  profileOptions,
  visibleFindings,
  humanFacts,
  loading,
  error,
  hasCursor,
  nextCursor,
  onSetMultiQuery,
  onClearFilters,
  onOpenFinding,
  onPageFirst,
  onPageNext,
  onFlash,
}: TaskFindingsTabProps) {
  const navigate = useNavigate();
  const auth = useOptionalAuth();
  const canLaunchChain = Boolean(projectId) && (auth ? canLaunchComposeChain(auth.me, projectId) : false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const selectableCandidates = visibleFindings.filter(isComposeSeedCandidate);
  const selectableCap = selectableCandidates.slice(0, MAX_COMPOSE_CHAIN_SEEDS);
  const selectedCandidates = visibleFindings.filter(
    (finding) => selectedIds.has(finding.id) && isComposeSeedCandidate(finding),
  );
  const allSelectableChecked = selectableCap.length > 0 && selectableCap.every((finding) => selectedIds.has(finding.id));

  useEffect(() => {
    setSelectedIds((current) => {
      if (current.size === 0) return current;
      const retained = [...current].filter((id) =>
        visibleFindings.some((finding) => finding.id === id && isComposeSeedCandidate(finding)),
      );
      return retained.length === current.size ? current : new Set(retained);
    });
  }, [visibleFindings]);

  const toggleSelected = (id: string) => setSelectedIds((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else if (next.size < MAX_COMPOSE_CHAIN_SEEDS) next.add(id);
    return next;
  });

  const toggleAllSelectable = () => setSelectedIds((current) => {
    const next = new Set(current);
    const allChecked = selectableCap.length > 0 && selectableCap.every((finding) => next.has(finding.id));
    if (allChecked) selectableCap.forEach((finding) => next.delete(finding.id));
    else {
      for (const finding of selectableCap) {
        if (next.size >= MAX_COMPOSE_CHAIN_SEEDS) break;
        next.add(finding.id);
      }
    }
    return next;
  });

  return (
    <div className={`${taskWorkbenchListPaneClass()} overflow-y-auto p-4 sm:p-6`}>
      <FilterBar
        label="任务发现筛选"
        summary={!loading && !error && `当前页 ${visibleFindings.length} 条`}
        onClear={profiles.length || severities.length || verifyStatuses.length || dispositions.length ? onClearFilters : undefined}
      >
        <SearchableMultiSelect
          label="审计方向"
          value={profiles}
          onChange={(values) => onSetMultiQuery("profile", values)}
          placeholder="全部方向"
          options={profileOptions}
        />
        <SearchableMultiSelect
          label="风险等级"
          value={severities}
          onChange={(values) => onSetMultiQuery("severity", values)}
          placeholder="全部等级"
          options={["critical", "high", "medium", "low", "info"].map((value) => ({ value, label: value }))}
        />
        <SearchableMultiSelect
          label="验证状态"
          value={verifyStatuses}
          onChange={(values) => onSetMultiQuery("verify", values)}
          placeholder="全部验证状态"
          options={FINDING_VERIFY_OPTIONS}
        />
        <SearchableMultiSelect
          label="人工处置"
          value={dispositions}
          onChange={(values) => onSetMultiQuery("disposition", values)}
          placeholder="全部处置"
          options={DISPOSITION_OPTIONS}
        />
      </FilterBar>

      {canLaunchChain && !loading && !error && visibleFindings.length > 0 && (
        <ComposeChainToolbar
          selectedCount={selectedCandidates.length}
          selectableCount={selectableCap.length}
          allSelectableChecked={allSelectableChecked}
          onToggleAll={toggleAllSelectable}
          onClear={() => setSelectedIds(new Set())}
          onLaunchChain={() => {
            if (!projectId) return;
            navigate(composeChainTaskUrl(projectId, selectedCandidates.map((finding) => finding.id)));
          }}
        />
      )}

      {/* 待人工处理事实：hub 无法自动裁决的 fact，人工确认/排除后才会推进报告 */}
      {humanFacts.length > 0 && (
        <div className="mb-4">
          <div className="mb-2 font-mono text-[9px] uppercase tracking-[0.16em] text-amber-300">
            待人工处理事实（{humanFacts.length}）
          </div>
          <div className="flex max-w-3xl flex-col gap-2">
            {humanFacts.map((n) => (
              <HumanFactCard
                key={n.id}
                canvasId={canvasId}
                node={n}
                onDone={onFlash}
              />
            ))}
          </div>
        </div>
      )}

      {error ? (
        <p role="alert" className="text-[13px] text-red-300">发现加载失败：{error}</p>
      ) : loading ? (
        <p role="status" className="text-[13px] text-[var(--muted)]">正在加载发现…</p>
      ) : visibleFindings.length === 0 ? (
        <EmptyState title="当前筛选暂无发现" hint="可以清空筛选或返回第一页，查看本任务的其他发现。" />
      ) : (
        <>
          <div className="hidden min-w-0 md:block">
            <DataTable>
              <table className="w-full min-w-[780px] table-fixed">
                <thead>
                  <tr>
                    {canLaunchChain && <th className={`${thCls} w-10`}><span className="sr-only">选择</span></th>}
                    <th className={`${thCls} w-[136px] whitespace-nowrap`}>风险等级</th>
                    <th className={thCls}>标题</th>
                    <th className={`${thCls} w-[22%] whitespace-nowrap`}>位置</th>
                    <th className={`${thCls} w-[104px] whitespace-nowrap`}>验证</th>
                    <th className={`${thCls} w-[108px] whitespace-nowrap`}>时间</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleFindings.map((f) => {
                    const checked = selectedIds.has(f.id);
                    const eligible = isComposeSeedCandidate(f);
                    const atLimit = !checked && selectedIds.size >= MAX_COMPOSE_CHAIN_SEEDS;
                    return (
                      <tr
                        key={f.id}
                        onClick={() => onOpenFinding(f.id)}
                        className="cursor-pointer transition-colors hover:bg-ink-850/80"
                      >
                        {canLaunchChain && (
                          <td className={`${tdCls} align-top`}>
                            <input
                              type="checkbox"
                              aria-label={`选择 ${f.title}`}
                              checked={checked}
                              disabled={!eligible || atLimit}
                              onClick={(event) => event.stopPropagation()}
                              onChange={() => toggleSelected(f.id)}
                              className="accent-[var(--accent)] disabled:opacity-30"
                            />
                          </td>
                        )}
                        <td className={`${tdCls} align-top whitespace-nowrap`}><SeverityBadge severity={f.severity} /></td>
                        <td className={`${tdCls} align-top min-w-0`}>
                          <button type="button" title={f.title} className="block w-full text-left font-medium leading-snug text-[var(--text)] hover:text-[var(--accent)]">
                            <span className="line-clamp-2 break-words [overflow-wrap:anywhere]">{f.title}</span>
                          </button>
                          {f.summary && <div className="mt-1 line-clamp-2 break-words [overflow-wrap:anywhere] text-[12px] leading-5 text-[var(--muted)]">{f.summary}</div>}
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[11px] text-[var(--muted)]">
                            <span className="max-w-full truncate" title={f.profile}>{f.profile}</span>
                            <span>
                              {f.scoring_json?.base_score == null
                                ? "未评分"
                                : `${String(f.scoring_json.standard)} ${String(f.scoring_json.version)} · ${String(f.scoring_json.base_score)} · ${String(f.scoring_json.exploitability_label ?? "难度未知")}`}
                            </span>
                          </div>
                        </td>
                        <td className={`${tdCls} align-top truncate font-mono text-[12px] text-[var(--muted)]`} title={f.location || undefined}>{f.location || "—"}</td>
                        <td className={`${tdCls} align-top whitespace-nowrap`}>
                          <StatusBadge status={f.verify_status} label={FINDING_VERIFY_LABELS[f.verify_status] ?? f.verify_status} live={false} />
                        </td>
                        <td className={`${tdCls} align-top whitespace-nowrap font-mono text-[12px] text-[var(--muted)]`} title={formatTime(f.created_at)}>{relativeTime(f.created_at)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </DataTable>
          </div>
          <TaskFindingMobileCards
            findings={visibleFindings}
            onOpenFinding={onOpenFinding}
            selectable={canLaunchChain}
            selectedIds={selectedIds}
            maxSelect={MAX_COMPOSE_CHAIN_SEEDS}
            isSelectable={isComposeSeedCandidate}
            onToggleSelect={toggleSelected}
          />
        </>
      )}
      <nav aria-label="任务发现分页" className="mt-3 flex gap-2">
        {hasCursor && (
          <button
            type="button"
            disabled={loading}
            onClick={onPageFirst}
            className="rounded-full px-3 py-1.5 text-[12px] text-[var(--accent)] disabled:opacity-50"
          >
            返回第一页
          </button>
        )}
        {nextCursor && (
          <button
            type="button"
            disabled={loading}
            onClick={() => onPageNext(nextCursor)}
            className="rounded-full px-3 py-1.5 text-[12px] text-[var(--accent)] disabled:opacity-50"
          >
            下一页发现
          </button>
        )}
      </nav>
    </div>
  );
}
