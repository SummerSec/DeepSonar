import { SkillBundleEditor, SkillDrafts, useForgetSkillDrafts } from "./knowledge/SkillBundleEditor";
import { KnowledgeVersionContent } from "./knowledge/KnowledgeVersionContent";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "../auth";
import { useInfiniteScrollTrigger } from "../hooks/useInfiniteScrollTrigger";
import { canAccessAnyScope } from "../permissions";
import { SearchableSelect } from "../SearchableSelect";
import { UndoBar } from "./interactions/UndoBar";
import { generatedLogicalKey } from "../pages/useProjectKnowledgeMaintenance";
import { formatKnowledgeError, knowledgeKindLabel, knowledgeStatusLabel } from "../project-knowledge-card.js";
import {
  projectKnowledgeApi,
  type KnowledgeDetail,
  type KnowledgeVersionDetail,
  type TaskKnowledgeItem,
} from "../ProjectKnowledgeApi";

const field = "theme-input-surface ds-input text-sm";
const button = "ds-chip-btn rounded-lg";

const RELATION_LABEL: Record<string, string> = {
  created: "本轮新增",
  revised: "本轮修订",
  used: "本轮使用",
};

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: string }).name === "AbortError");
}

function isAccessLost(error: unknown): boolean {
  return error instanceof Error && "status" in error && (error.status === 403 || error.status === 404);
}

function taskKnowledgeKey(row: TaskKnowledgeItem) {
  return `${row.id}:${row.pinned_version_id}`;
}

function mergeTaskKnowledgeItems(
  current: readonly TaskKnowledgeItem[],
  incoming: readonly TaskKnowledgeItem[],
): TaskKnowledgeItem[] {
  const seen = new Set(current.map(taskKnowledgeKey));
  const merged = [...current];
  for (const row of incoming) {
    const key = taskKnowledgeKey(row);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(row);
    }
  }
  return merged;
}

/**
 * #1609 P2-8 / #1257：任务视角关联知识分区（嵌入任务报告页，不增加第 9 个顶层 Tab）。
 *
 * - 默认展示该任务实际创建/修订/使用的固定历史版本（pinned_version_id）；
 * - 就地编辑始终作用于知识条目的当前生效版本，绝不改写任务固定的历史版本；
 * - 就地新建自动归属当前任务所在项目；下架后通过可关闭/可重试 UndoBar 与页内恢复入口管理。
 */
export function TaskKnowledgeSection({ projectId, canvasId }: { projectId: string; canvasId: string }) {
  const { me } = useAuth();
  if (!canAccessAnyScope(me, ["projects:read"])) return null;
  const canWrite = canAccessAnyScope(me, ["projects:write"]) && me?.actor?.role !== "viewer";
  return <SkillDrafts key={`${projectId}:${canvasId}`}>
    <TaskKnowledgeList projectId={projectId} canvasId={canvasId} canWrite={canWrite} />
  </SkillDrafts>;
}

function TaskKnowledgeList({ projectId, canvasId, canWrite }: { projectId: string; canvasId: string; canWrite: boolean }) {

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [kind, setKind] = useState("");
  const [items, setItems] = useState<TaskKnowledgeItem[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const forget = useForgetSkillDrafts();
  const [createSkill, setCreateSkill] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const listEpochRef = useRef(0);
  const loadMoreControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (query === "") {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(query), 220);
    return () => window.clearTimeout(timer);
  }, [query]);

  const [selected, setSelected] = useState<TaskKnowledgeItem | null>(null);
  const [searchIncomplete, setSearchIncomplete] = useState(false);
  const [pinnedVersion, setPinnedVersion] = useState<KnowledgeVersionDetail | null>(null);
  const [detail, setDetail] = useState<KnowledgeDetail | null>(null);
  const [activeVersion, setActiveVersion] = useState<KnowledgeVersionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [pinnedError, setPinnedError] = useState<string | null>(null);
  const [currentError, setCurrentError] = useState<string | null>(null);

  const [editOpen, setEditOpen] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editContent, setEditContent] = useState("");
  const [editReason, setEditReason] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const [editNotice, setEditNotice] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createTitle, setCreateTitle] = useState("");
  const [createContent, setCreateContent] = useState("");
  const [createSuffix, setCreateSuffix] = useState(() => Math.random().toString(36).slice(2, 8));
  const [createBusy, setCreateBusy] = useState(false);
  const [createNotice, setCreateNotice] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);

  const [actionBusy, setActionBusy] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const archiveSeqRef = useRef(0);
  const [undoReceipts, setUndoReceipts] = useState<Record<string, { receiptId: string; itemId: string; title: string }>>({});
  const [dismissedReceipts, setDismissedReceipts] = useState<Record<string, string>>({});
  const [latestUndoItemId, setLatestUndoItemId] = useState<string | null>(null);

  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const lastOpenedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!canvasId) return;
    const controller = new AbortController();
    let active = true;
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    const epoch = listEpochRef.current + 1;
    listEpochRef.current = epoch;
    setLoading(true);
    setSelected(null);
    setItems([]);
    setNextOffset(null);
    setEditOpen(false);
    setSearchIncomplete(false);
    setLoadingMore(false);
    setError(null);
    setLoadMoreError(null);
    projectKnowledgeApi.listCanvas(
      canvasId,
      { query: debouncedQuery || undefined, kind: kind || undefined, limit: 20, offset: 0 },
      controller.signal,
    )
      .then((res) => {
        if (!active || controller.signal.aborted || listEpochRef.current !== epoch) return;
        setItems(res.items);
        setNextOffset(res.next_offset);
        setSearchIncomplete(res.search_incomplete === true);
        setLoading(false);
        // 筛选或分页未命中也无法确认旧记录的授权，只按标识重新选择本次返回的行。
        const key = lastOpenedKeyRef.current;
        if (key) {
          const row = res.items.find(item => taskKnowledgeKey(item) === key);
          if (row) setSelected(row);
          else lastOpenedKeyRef.current = null;
        }
      })
      .catch((err) => {
        if (!active || controller.signal.aborted || isAbortError(err) || listEpochRef.current !== epoch) return;
        forget?.(projectId, err);
        setError(isAccessLost(err) ? "任务关联知识已不可用" : "任务关联知识加载失败，请刷新重试");
        lastOpenedKeyRef.current = null;
        setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
      loadMoreControllerRef.current?.abort();
    };
  }, [canvasId, debouncedQuery, kind, refresh]);

  const loadMore = useCallback(() => {
    if (!canvasId || nextOffset === null || loading || loadingMore) return;
    const epoch = listEpochRef.current;
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    setLoadingMore(true);
    setLoadMoreError(null);
    projectKnowledgeApi.listCanvas(
      canvasId,
      { query: debouncedQuery || undefined, kind: kind || undefined, limit: 20, offset: nextOffset },
      controller.signal,
    )
      .then((res) => {
        if (controller.signal.aborted || listEpochRef.current !== epoch) return;
        setItems((current) => mergeTaskKnowledgeItems(current, res.items));
        setNextOffset(res.items.length > 0 ? res.next_offset : null);
      })
      .catch((err) => {
        if (controller.signal.aborted || isAbortError(err) || listEpochRef.current !== epoch) return;
        if (isAccessLost(err)) {
          setItems([]);
          setSelected(null);
          lastOpenedKeyRef.current = null;
          setNextOffset(null);
          setError("任务关联知识已不可用");
          return;
        }
        setLoadMoreError(formatKnowledgeError(err));
      })
      .finally(() => {
        if (loadMoreControllerRef.current === controller) loadMoreControllerRef.current = null;
        if (!controller.signal.aborted && listEpochRef.current === epoch) setLoadingMore(false);
      });
  }, [canvasId, debouncedQuery, kind, loading, loadingMore, nextOffset]);

  const loadMoreSentinelRef = useInfiniteScrollTrigger({
    enabled: Boolean(nextOffset !== null && !loading && !loadingMore && !loadMoreError),
    onLoadMore: loadMore,
  });

  useEffect(() => {
    setPinnedVersion(null);
    setDetail(null);
    setActiveVersion(null);
    setPinnedError(null);
    setCurrentError(null);
    if (!selected) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { project_id, id, pinned_version_id } = selected;
    setDetailLoading(true);

    // 目录与打开详情之间可能发生撤权。仅移除被拒绝的一侧，另一侧独立显示。
    const failed = (side: "pinned" | "current", error: unknown) => {
      if (signal.aborted || isAbortError(error)) return;
      const denied = isAccessLost(error);
      if (side === "current") forget?.(projectId, error);
      if (side === "pinned") {
        setPinnedError(denied ? "历史原文已不可用" : "历史原文加载失败，请刷新重试");
        if (denied) setItems(rows => rows.filter(row => row.pinned_version_id !== pinned_version_id));
      } else {
        setCurrentError(denied ? "当前版本已不可用" : "当前版本加载失败，请刷新重试");
        if (denied) {
          setDetail(null);
          setItems(rows => rows.map(row => row.id === id ? {
            ...row, current_title: null, current_status: null, current_active_version_id: null,
            current_version: null, generation: null, updated_at: null,
          } : row));
        }
      }
    };
    const pinned = selected.pinned_content_missing
      ? Promise.resolve(null)
      : projectKnowledgeApi.version(project_id, id, pinned_version_id, signal);
    const loadPinned = pinned.then(version => {
      if (!signal.aborted) setPinnedVersion(version);
    }).catch(error => failed("pinned", error));

    const loadCurrent = async () => {
      if (!selected.current_active_version_id) return;
      const current = await projectKnowledgeApi.detail(project_id, id, signal);
      if (signal.aborted) return;
      setDetail(current);
      if (!current.active_version_id) return;
      const version = current.active_version_id === pinned_version_id
        ? await pinned
        : await projectKnowledgeApi.version(project_id, id, current.active_version_id, signal);
      if (!signal.aborted) setActiveVersion(version);
    };
    void Promise.allSettled([loadPinned, loadCurrent().catch(error => failed("current", error))]).then(() => {
      if (!signal.aborted) setDetailLoading(false);
    });
    return () => controller.abort();
  }, [selected]);

  const openTaskItem = (item: TaskKnowledgeItem) => {
    lastOpenedKeyRef.current = taskKnowledgeKey(item);
    setSelected(item);
    setEditOpen(false);
    setEditNotice(null);
    setEditError(null);
    setActionNotice(null);
    setActionError(null);
  };

  const closeDetail = () => {
    setSelected(null);
    setEditOpen(false);
    const key = lastOpenedKeyRef.current;
    lastOpenedKeyRef.current = null;
    if (key) {
      queueMicrotask(() => { rowRefs.current.get(key)?.focus({ preventScroll: true }); });
    }
  };

  const openEditCurrent = () => {
    if (!detail || !activeVersion || detail.status !== "active") return;
    setEditTitle(detail.title);
    setEditContent(activeVersion.candidate.content ?? "");
    setEditReason("");
    setEditError(null);
    setEditNotice(null);
    setEditOpen(true);
  };

  const submitEditCurrent = async () => {
    if (!detail || !activeVersion || editBusy) return;
    setEditBusy(true);
    setEditError(null);
    try {
      const res = await projectKnowledgeApi.revise(detail.project_id, detail.id, {
        expected_version: activeVersion.version,
        title: editTitle.trim(),
        content: editContent,
        ...(editReason.trim() ? { reason: editReason.trim() } : {}),
      });
      setEditOpen(false);
      setEditNotice(`已生成当前版本 v${res.version}（任务固定版本 v${selected?.pinned_version ?? "—"} 保持不变）`);
      setRefresh((v) => v + 1);
    } catch (err) {
      setEditError(formatKnowledgeError(err));
    } finally {
      setEditBusy(false);
    }
  };

  const submitTaskCreate = async () => {
    if (!createTitle.trim() || createBusy) return;
    setCreateBusy(true);
    setCreateError(null);
    setCreateNotice(null);
    try {
      const logicalKey = generatedLogicalKey(createTitle, createSuffix);
      const res = await projectKnowledgeApi.create(projectId, {
        kind: "memory",
        logical_key: logicalKey,
        title: createTitle.trim(),
        content: createContent,
      });
      setCreateTitle("");
      setCreateContent("");
      setCreateSuffix(Math.random().toString(36).slice(2, 8));
      setCreateOpen(false);
      setCreateNotice(`已在本项目新建知识（v${res.version}）`);
      setRefresh((v) => v + 1);
    } catch (err) {
      setCreateError(formatKnowledgeError(err));
    } finally {
      setCreateBusy(false);
    }
  };

  const archiveSelected = async (target: KnowledgeDetail) => {
    setActionBusy(true);
    setActionNotice(null);
    setActionError(null);
    try {
      await projectKnowledgeApi.archive(target.project_id, target.id);
      const receiptId = `${target.id}:${Date.now()}:${++archiveSeqRef.current}`;
      setUndoReceipts((map) => ({ ...map, [target.id]: { receiptId, itemId: target.id, title: target.title } }));
      setDismissedReceipts((map) => {
        if (!(target.id in map)) return map;
        const next = { ...map };
        delete next[target.id];
        return next;
      });
      setLatestUndoItemId(target.id);
      setEditOpen(false);
      setActionNotice("已下架该条目，可随时恢复生效。");
      setRefresh((v) => v + 1);
    } catch (err) {
      setActionError(formatKnowledgeError(err));
    } finally {
      setActionBusy(false);
    }
  };

  const restoreById = async (itemId: string) => {
    setActionBusy(true);
    setActionNotice(null);
    setActionError(null);
    try {
      await projectKnowledgeApi.restore(projectId, itemId);
      setUndoReceipts((map) => { const next = { ...map }; delete next[itemId]; return next; });
      setDismissedReceipts((map) => {
        if (!(itemId in map)) return map;
        const next = { ...map };
        delete next[itemId];
        return next;
      });
      setLatestUndoItemId((cur) => (cur === itemId ? null : cur));
      setActionNotice("已恢复生效。");
      setRefresh((v) => v + 1);
    } catch (err) {
      const msg = formatKnowledgeError(err);
      setActionError(msg);
      throw new Error(msg);
    } finally {
      setActionBusy(false);
    }
  };

  const activeUndo = (() => {
    const id = selected?.id ?? latestUndoItemId;
    if (!id || !items.some(item => item.id === id && item.current_active_version_id)) return null;
    const receipt = undoReceipts[id];
    if (!receipt || dismissedReceipts[id] === receipt.receiptId) return null;
    return receipt;
  })();

  const hasUndoReceipt = (itemId: string) => Boolean(undoReceipts[itemId]);

  return (
    <section className="min-w-0 space-y-3" aria-label="本任务关联知识">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[15px] font-medium text-[var(--text)]">本任务关联知识</h2>
        <div className="flex flex-wrap items-center gap-2">
          {selected && <button type="button" className={button} onClick={closeDetail}>收起详情</button>}
          <button type="button" className={button} onClick={() => setRefresh((v) => v + 1)}>刷新知识</button>
          {canWrite && (
            <button type="button" className={button} aria-expanded={createOpen}
              onClick={() => setCreateOpen(!createOpen)}>新建知识</button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label="筛选任务知识"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="筛选本任务关联知识"
          className={`${field} min-w-48 flex-1 py-1.5`}
        />
        <div className="shrink-0">
          <SearchableSelect
            ariaLabel="任务知识类型"
            searchable={false}
            value={kind}
            onChange={setKind}
            placeholder="全部类型"
            options={[{ value: "memory", label: "记忆" }, { value: "skill", label: "Skill" }]}
          />
        </div>
      </div>

      {canWrite && createOpen && (
        <div className="ds-surface space-y-2.5 p-4">
          <button type="button" className={button} disabled={createBusy} onClick={() => setCreateSkill(v => !v)}>
            {createSkill ? "改为记忆" : "改为 Skill"}
          </button>
          {createSkill ? <SkillBundleEditor projectId={projectId} onSaved={result => {
            setCreateOpen(false);
            setCreateNotice(`已在本项目新建 Skill（v${result.version}），任务固定版本保持不变`);
            setRefresh(v => v + 1);
          }} /> : <>
          <p className="ds-field-hint">自动归属当前任务所在项目（逻辑键：{generatedLogicalKey(createTitle, createSuffix)}）</p>
          <input aria-label="任务知识标题" value={createTitle} onChange={(e) => setCreateTitle(e.target.value)}
            placeholder="标题" className={`${field} w-full`} />
          <textarea aria-label="任务知识正文" value={createContent} rows={4} onChange={(e) => setCreateContent(e.target.value)}
            placeholder="正文（≤12288 字节）" className={`${field} ds-input-mono w-full text-xs`} />
          <button type="button" className="ds-primary-btn" disabled={createBusy || !createTitle.trim()} onClick={submitTaskCreate}>
            {createBusy ? "提交中…" : "提交新建"}
          </button>
          {createError && <p role="alert" className="ds-field-error">{createError}</p>}
          </>}
        </div>
      )}
      {createNotice && <p role="status" className="ds-inline-success">{createNotice}</p>}

      {error && <div role="alert" className="ds-inline-alert">{error}</div>}
      {loading && <p className="text-sm text-[var(--muted)]">正在加载任务关联知识…</p>}
      {!loading && !error && !selected && items.length === 0 && (
        <p className="ds-surface px-4 py-4 text-xs text-[var(--muted)]">
          {searchIncomplete ? "未找到匹配项，部分历史原文不可读。" : "本任务当前筛选下没有关联知识记录。"}
        </p>
      )}
      {items.length > 0 && (
        <div className="ds-surface overflow-hidden">
          {items.map((item) => {
            const key = taskKnowledgeKey(item);
            const isSelected = selected && taskKnowledgeKey(selected) === key;
            return (
              <button
                key={key}
                type="button"
                ref={(node) => {
                  if (node) rowRefs.current.set(key, node);
                  else rowRefs.current.delete(key);
                }}
                onClick={() => openTaskItem(item)}
                aria-current={isSelected ? "true" : undefined}
                className={`block w-full border-b border-[var(--line)] px-4 py-3 text-left transition-colors last:border-b-0 hover:bg-[var(--surface-hover)] ${
                  isSelected ? "bg-[var(--surface-selected)]" : ""
                }`}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <strong className="min-w-0 text-sm font-medium text-[var(--text)] [overflow-wrap:anywhere]">
                    {item.pinned_content_missing ? `历史原文缺失或不可读 · ${item.logical_key}` : item.pinned_title}
                  </strong>
                  <span className="text-[12px] text-[var(--muted)]">
                    {item.relations.map((r) => RELATION_LABEL[r] ?? r).join(" / ")}
                    {item.adopted ? " · 已采纳" : ""}
                    {` · 任务固定 v${item.pinned_version}`}
                    {item.current_version && item.current_version !== item.pinned_version ? ` · 当前 v${item.current_version}` : ""}
                    {` · ${knowledgeKindLabel(item.kind)} · ${item.current_status ? knowledgeStatusLabel(item.current_status) : "当前版本不可用"}`}
                  </span>
                </div>
                {item.pinned_summary && (
                  <p className="mt-1 text-xs text-[var(--muted)]">{item.pinned_summary}</p>
                )}
              </button>
            );
          })}
        </div>
      )}
      {loadMoreError && (
        <div role="alert" className="ds-inline-alert flex items-center justify-between gap-2">
          <span>加载更多关联知识失败：{loadMoreError}</span>
          <button type="button" className={button} onClick={loadMore}>重试</button>
        </div>
      )}
      {nextOffset !== null && items.length > 0 && (
        <div ref={loadMoreSentinelRef} data-infinite-sentinel="task-knowledge" className="flex justify-center">
          <button type="button" className={button} disabled={loadingMore} onClick={loadMore}>
            {loadingMore ? "加载中…" : `加载更多（已载 ${items.length} 条）`}
          </button>
        </div>
      )}

      {selected && (
        <div aria-label="任务知识详情" className="ds-surface space-y-3 p-4">
          {detailLoading && <p className="text-xs text-[var(--muted)]">正在加载固定版本与当前状态…</p>}
          {pinnedError && <p role="alert" className="ds-inline-alert">{pinnedError}</p>}
          {selected.pinned_content_missing && (
            <p className="text-sm text-[var(--muted)]">任务固定版本（v{selected.pinned_version}）：历史原文缺失或不可读</p>
          )}
          {pinnedVersion?.id === selected.pinned_version_id && !selected.pinned_content_missing && (
            <div className="space-y-2 rounded-lg border border-[var(--line)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium text-[var(--text)]">
                  任务固定版本（v{pinnedVersion.version}）：{pinnedVersion.item.title ?? "历史标题缺失"}
                </h3>
                <span className="text-[11px] text-[var(--muted)]">历史版本不可修改</span>
              </div>
              {pinnedVersion.candidate.kind === "skill" && <KnowledgeVersionContent key={pinnedVersion.id} value={pinnedVersion} />}
              {pinnedVersion.candidate.kind === "memory" && (
                <pre data-task-pinned-content="true" className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-xs leading-6 text-[var(--text)]">
                  {pinnedVersion.candidate.content}
                </pre>
              )}
            </div>
          )}

          {currentError && <p role="alert" className="ds-inline-alert">{currentError}</p>}
          {selected.current_active_version_id && detail?.id === selected.id && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-[var(--muted)]">
                  当前知识状态：{detail.title} · {knowledgeStatusLabel(detail.status)} · 当前 v{detail.version ?? "—"}
                </span>
                <div className="flex flex-wrap gap-2">
                  {canWrite && detail.status === "active" && activeVersion && activeVersion.candidate.kind === "memory" && !editOpen && (
                    <button type="button" className={button} onClick={openEditCurrent}>
                      编辑当前版本（基于 v{activeVersion.version}）
                    </button>
                  )}
                  {canWrite && editOpen && (
                    <button type="button" className={button} onClick={() => setEditOpen(false)}>取消编辑</button>
                  )}
                  {canWrite && detail.status !== "retired" && detail.status !== "revoked" && !hasUndoReceipt(detail.id) && (
                    <button type="button" className={button} disabled={actionBusy}
                      onClick={() => void archiveSelected(detail)}>下架知识</button>
                  )}
                  {canWrite && hasUndoReceipt(detail.id) && (
                    <button type="button" className={button} disabled={actionBusy}
                      onClick={() => void restoreById(detail.id).catch(() => {})}>撤销下架</button>
                  )}
                  {canWrite && !hasUndoReceipt(detail.id) && detail.status === "retired" && detail.retirement?.restorable !== false && (
                    <button type="button" className={button} disabled={actionBusy}
                      onClick={() => void restoreById(detail.id).catch(() => {})}>恢复生效</button>
                  )}
                </div>
              </div>
              {activeVersion && activeVersion.id === detail.active_version_id && activeVersion.candidate.kind === "skill" && <>
                {activeVersion.id !== selected.pinned_version_id && <KnowledgeVersionContent key={activeVersion.id} value={activeVersion} />}
                {canWrite && detail.status === "active" && !activeVersion.revoked_at && activeVersion.candidate.files && (
                  <details key={activeVersion.id + "-edit"}>
                    <summary className="cursor-pointer">修订当前 Skill（任务固定版本保持不变）</summary>
                    <SkillBundleEditor projectId={detail.project_id} onReadLost={() => setRefresh(v => v + 1)}
                      current={{ id: detail.id, versionId: activeVersion.id, version: activeVersion.version, title: detail.title, files: activeVersion.candidate.files }}
                      onSaved={result => {
                        setEditNotice(`已生成当前版本 v${result.version}，任务固定版本保持不变`);
                        setRefresh(v => v + 1);
                      }} />
                  </details>
                )}
              </>}
              {activeVersion && activeVersion.id !== selected.pinned_version_id && activeVersion.candidate.kind === "memory" && (
                <div className="rounded-lg border border-[var(--line)] p-3">
                  <p className="mb-1 text-xs font-medium text-[var(--muted)]">当前生效版本（v{activeVersion.version}）正文</p>
                  <pre data-task-current-content="true" className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs leading-6 text-[var(--text)]">
                    {activeVersion.candidate.content}
                  </pre>
                </div>
              )}
              {editNotice && <p role="status" className="ds-inline-success">{editNotice}</p>}
              {editError && <p role="alert" className="ds-inline-alert">{editError}</p>}
              {actionNotice && <p role="status" className="ds-inline-success">{actionNotice}</p>}
              {actionError && <p role="alert" className="ds-inline-alert">{actionError}</p>}
              {canWrite && editOpen && activeVersion && (
                <div className="space-y-2 rounded-lg border border-[var(--line)] p-3">
                  <p className="ds-field-hint">正在编辑当前版本 v{activeVersion.version}；保存后生成新版本，任务历史固定版本保持不变。</p>
                  <input aria-label="编辑当前标题" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} className={`${field} w-full`} />
                  <textarea aria-label="编辑当前正文" value={editContent} rows={5}
                    onChange={(e) => setEditContent(e.target.value)} className={`${field} ds-input-mono w-full text-xs`} />
                  <input aria-label="修订原因" value={editReason} onChange={(e) => setEditReason(e.target.value)}
                    placeholder="修订原因（可选）" className={`${field} w-full`} />
                  <button type="button" className="ds-primary-btn" disabled={editBusy || !editTitle.trim()} onClick={submitEditCurrent}>
                    {editBusy ? "保存中…" : `保存为新版本（v${activeVersion.version + 1}）`}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {canWrite && activeUndo && (
        <UndoBar
          open={Boolean(activeUndo)}
          receiptKey={activeUndo.receiptId}
          message={`已下架知识「${activeUndo.title}」`}
          undoLabel="撤销下架"
          durationMs={8000}
          onUndo={() => restoreById(activeUndo.itemId)}
          onDismiss={() => setDismissedReceipts((map) => ({ ...map, [activeUndo.itemId]: activeUndo.receiptId }))}
        />
      )}
    </section>
  );
}
