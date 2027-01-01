import { SkillDrafts, useForgetSkillDrafts } from "./SkillBundleEditor";
import { BookOpen, BookPlus, RotateCw } from "kubai-icons-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, type Project } from "../../api";
import { useAuth } from "../../auth";
import { canAccessAnyScope } from "../../permissions";
import { SplitPane } from "../interactions/SplitPane";
import { UndoBar } from "../interactions/UndoBar";
import { useProjectKnowledgeMaintenance } from "../../pages/useProjectKnowledgeMaintenance";
import {
  formatKnowledgeError,
  isKnowledgeListOrder,
  isKnowledgeListSort,
} from "../../project-knowledge-card.js";
import {
  DEFAULT_KNOWLEDGE_LIST_ORDER,
  DEFAULT_KNOWLEDGE_LIST_SORT,
  projectKnowledgeApi,
  type KnowledgeHumanReviewSummary,
  type KnowledgeListOrder,
  type KnowledgeListSort,
} from "../../ProjectKnowledgeApi";
import { KnowledgeCatalogList, type KnowledgeCatalogItem } from "./KnowledgeCatalogList";
import { KnowledgeDetailPane } from "./KnowledgeDetailPane";
import { KnowledgeFilterBar } from "./KnowledgeFilterBar";
import { KnowledgeCreateForm } from "./KnowledgeForms";
import { useKnowledgeHumanReviews } from "./useKnowledgeHumanReviews";
import { useKnowledgeWorkbenchDetail } from "./useKnowledgeWorkbenchDetail";

export interface KnowledgeWorkbenchProps {
  scope: "project" | "global";
  projectId?: string;
}

function shortRef(value: string | null | undefined): string {
  return value ? `${value.slice(0, 8)}…` : "—";
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: string }).name === "AbortError");
}

function mergeCatalogItems(
  scope: "project" | "global",
  current: readonly KnowledgeCatalogItem[],
  incoming: readonly KnowledgeCatalogItem[],
): KnowledgeCatalogItem[] {
  const keyOf = (row: KnowledgeCatalogItem) => (scope === "global" ? `${row.project_id}:${row.id}` : row.id);
  const seen = new Set(current.map(keyOf));
  const merged = [...current];
  for (const row of incoming) {
    const key = keyOf(row);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(row);
    }
  }
  return merged;
}

export function KnowledgeWorkbench(props: KnowledgeWorkbenchProps) {
  return <SkillDrafts><KnowledgeWorkspace {...props} /></SkillDrafts>;
}

function KnowledgeWorkspace({ scope, projectId }: KnowledgeWorkbenchProps) {
  const [params, setParams] = useSearchParams();
  const { me } = useAuth();
  const forget = useForgetSkillDrafts();
  const canRead = canAccessAnyScope(me, ["projects:read"]);
  const canWrite = canAccessAnyScope(me, ["projects:write"]) && me?.actor?.role !== "viewer";
  const actorProjectId = me?.actor?.project_id ?? "";

  const selectedProjectId = scope === "project" ? (projectId ?? null) : params.get("project");
  const selectedItemId = params.get("item");
  const selectedKey = scope === "global"
    ? (selectedProjectId && selectedItemId ? `${selectedProjectId}:${selectedItemId}` : null)
    : selectedItemId;

  const rawSort = params.get("sort");
  const sort: KnowledgeListSort = isKnowledgeListSort(rawSort) ? rawSort : DEFAULT_KNOWLEDGE_LIST_SORT;
  const rawOrder = params.get("order");
  const order: KnowledgeListOrder = isKnowledgeListOrder(rawOrder) ? rawOrder : DEFAULT_KNOWLEDGE_LIST_ORDER;

  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
    return window.matchMedia("(min-width: 980px)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 980px)");
    const sync = () => setIsDesktop(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  const [projects, setProjects] = useState<Project[]>([]);
  const [projectFilter, setProjectFilter] = useState(actorProjectId);
  const [createProjectId, setCreateProjectId] = useState(actorProjectId);
  const [createFormError, setCreateFormError] = useState<string | null>(null);
  const [kind, setKind] = useState("");
  const [status, setStatus] = useState("");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [pageSize, setPageSize] = useState(20);

  const [items, setItems] = useState<KnowledgeCatalogItem[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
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

  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [listRefresh, setListRefresh] = useState(0);

  const [seenKey, setSeenKey] = useState<string | null>(null);
  const seenRowRef = useRef<HTMLButtonElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const catalogScroll = useRef(0);
  const returnIntent = useRef(false);

  const {
    detail,
    setDetail,
    detailLoading,
    detailError,
    versions,
    nextVersionOffset,
    versionId,
    setVersionId,
    version,
    selectedVersionUsage,
    currentFeedbackState,
    feedbackOutcome,
    setFeedbackOutcome,
    grants,
    loadMoreVersions,
    loadMoreFeedback,
  } = useKnowledgeWorkbenchDetail({
    selectedProjectId,
    selectedItemId,
    canRead,
    refresh,
  });

  useEffect(() => {
    if (scope === "global" && actorProjectId) {
      setProjectFilter(actorProjectId);
      setCreateProjectId(actorProjectId);
    }
  }, [scope, actorProjectId]);

  useEffect(() => {
    if (scope === "global" ? !canRead : !canWrite) return;
    const controller = new AbortController();
    api
      .projects(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setProjects(list);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProjects([]);
      });
    return () => controller.abort();
  }, [scope, canRead, canWrite]);

  useEffect(() => {
    if (!canRead) return;
    if (scope === "project" && !projectId) return;
    const controller = new AbortController();
    let active = true;
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    const epoch = listEpochRef.current + 1;
    listEpochRef.current = epoch;
    setListLoading(true);
    setLoadingMore(false);
    setListError(null);
    setLoadMoreError(null);
    const req = scope === "global"
      ? projectKnowledgeApi.listGlobal({
          project_id: projectFilter || undefined,
          kind: kind || undefined,
          status: status || undefined,
          query: debouncedQuery || undefined,
          sort,
          order,
          offset: 0,
          limit: pageSize,
        }, controller.signal)
      : projectKnowledgeApi.list(projectId!, {
          kind: kind || undefined,
          status: status || undefined,
          query: debouncedQuery || undefined,
          sort,
          order,
          offset: 0,
          limit: pageSize,
        }, controller.signal);
    req
      .then((result) => {
        if (!active || controller.signal.aborted || listEpochRef.current !== epoch) return;
        setItems(result.items);
        setNextOffset(result.next_offset);
        setListLoading(false);
      })
      .catch((error) => {
        if (!active || controller.signal.aborted || isAbortError(error) || listEpochRef.current !== epoch) return;
        forget?.(projectId || projectFilter || "", error);
        setListError(formatKnowledgeError(error));
        setListLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [scope, projectId, canRead, projectFilter, kind, status, debouncedQuery, sort, order, pageSize, refresh, listRefresh]);

  const loadMoreItems = useCallback(() => {
    if (!canRead || nextOffset === null || listLoading || loadingMore) return;
    if (scope === "project" && !projectId) return;
    const epoch = listEpochRef.current;
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    setLoadingMore(true);
    setLoadMoreError(null);
    const req = scope === "global"
      ? projectKnowledgeApi.listGlobal({
          project_id: projectFilter || undefined,
          kind: kind || undefined,
          status: status || undefined,
          query: debouncedQuery || undefined,
          sort,
          order,
          offset: nextOffset,
          limit: pageSize,
        }, controller.signal)
      : projectKnowledgeApi.list(projectId!, {
          kind: kind || undefined,
          status: status || undefined,
          query: debouncedQuery || undefined,
          sort,
          order,
          offset: nextOffset,
          limit: pageSize,
        }, controller.signal);
    req
      .then((result) => {
        if (controller.signal.aborted || listEpochRef.current !== epoch) return;
        setItems((current) => mergeCatalogItems(scope, current, result.items));
        setNextOffset(result.items.length > 0 ? result.next_offset : null);
      })
      .catch((error) => {
        if (controller.signal.aborted || isAbortError(error) || listEpochRef.current !== epoch) return;
        setLoadMoreError(formatKnowledgeError(error));
      })
      .finally(() => {
        if (loadMoreControllerRef.current === controller) loadMoreControllerRef.current = null;
        if (!controller.signal.aborted && listEpochRef.current === epoch) setLoadingMore(false);
      });
  }, [canRead, debouncedQuery, kind, listLoading, loadingMore, nextOffset, order, pageSize, projectFilter, projectId, scope, sort, status]);

  const syncHumanReviewSummary = useCallback((pid: string, iid: string, summary: KnowledgeHumanReviewSummary) => {
    setItems((current) => current.map((row) => (
      row.project_id === pid && row.id === iid ? { ...row, human_reviews: summary } : row
    )));
    setDetail((current) => (
      current && current.project_id === pid && current.id === iid ? { ...current, human_reviews: summary } : current
    ));
    if (sort === "human_up" || sort === "human_down") setListRefresh((value) => value + 1);
  }, [sort]);

  const selectedInitialHumanSummary = useMemo(() => {
    if (!selectedProjectId || !selectedItemId) return null;
    if (detail && detail.project_id === selectedProjectId && detail.id === selectedItemId) {
      return detail.human_reviews ?? null;
    }
    const listed = items.find((row) => row.project_id === selectedProjectId && row.id === selectedItemId);
    return listed?.human_reviews ?? null;
  }, [selectedProjectId, selectedItemId, detail, items]);

  const humanReviews = useKnowledgeHumanReviews({
    projectId: selectedProjectId,
    itemId: selectedItemId,
    initialSummary: selectedInitialHumanSummary,
    canRead,
    refreshKey: refresh,
    onSummarySynced: syncHumanReviewSummary,
  });

  const effectiveCreateProject = scope === "project"
    ? (projectId ?? "")
    : (actorProjectId || projectFilter || createProjectId);
  const maintenanceProjectId = scope === "project" ? (projectId ?? "") : (selectedProjectId ?? "");

  const maintenance = useProjectKnowledgeMaintenance({
    projectId: maintenanceProjectId,
    selectedId: selectedItemId,
    versionId,
    refreshKey: refresh,
    onSelectVersion: (next) => setVersionId(next),
    onSelectItem: (itemId, createdProjectId) => {
      if (scope === "global") {
        const targetProject = createdProjectId || effectiveCreateProject;
        if (!targetProject) return;
        setVersionId(null);
        setParams((current) => {
          const next = new URLSearchParams(current);
          next.set("project", targetProject);
          next.set("item", itemId);
          return next;
        });
        return;
      }
      setParams((current) => {
        const next = new URLSearchParams(current);
        next.set("item", itemId);
        return next;
      });
    },
    onRefresh: () => setRefresh((value) => value + 1),
  });

  const {
    createOpen, setCreateOpen, draftTitle, setDraftTitle, draftContent, setDraftContent,
    draftKeywords, setDraftKeywords, draftKey,
    createBusy, createNotice, createError, submitCreate,
    editDraft, setEditDraft, editActive, editBusy, editNotice, editError, submitEdit, openEdit,
    canUndoArchive, dismissUndoBar, activeUndoTarget,
    undoBusy, itemActionNotice, itemActionError, archiveItem, undoArchive,
  } = maintenance;

  const projectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    for (const item of items) {
      if (item.project_name) map.set(item.project_id, item.project_name);
    }
    return map;
  }, [projects, items]);

  const projectOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const p of projects) {
      if (p.status !== "archived") seen.set(p.id, p.name);
    }
    for (const item of items) {
      if (item.project_name && !seen.has(item.project_id)) seen.set(item.project_id, item.project_name);
    }
    return [...seen.entries()].map(([id, name]) => ({ value: id, label: name, hint: id.slice(0, 8) }));
  }, [projects, items]);

  const granteeOptions = useMemo(
    () => projects
      .filter((p) => p.id !== selectedProjectId && p.status !== "archived")
      .map((p) => ({ value: p.id, label: p.name, hint: p.id })),
    [projects, selectedProjectId],
  );

  useEffect(() => {
    if (selectedKey) setSeenKey(selectedKey);
  }, [selectedKey]);

  useLayoutEffect(() => {
    if (selectedKey) {
      returnIntent.current = true;
      return;
    }
    if (!returnIntent.current || !seenKey) return;
    const row = seenRowRef.current;
    if (!row) {
      if (!listLoading) returnIntent.current = false;
      return;
    }
    const node = scrollerRef.current;
    if (node) node.scrollTop = catalogScroll.current;
    const tag = document.activeElement?.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA") row.focus({ preventScroll: true });
    if (node) node.scrollTop = catalogScroll.current;
    returnIntent.current = false;
  }, [selectedKey, seenKey, items, listLoading]);

  if (scope === "project" && !projectId) return null;
  if (!canRead) {
    return (
      <div className="p-8 text-sm text-[var(--muted)]">
        {scope === "global" ? "没有跨项目知识读取权限。" : "没有项目知识读取权限。"}
      </div>
    );
  }

  const setSort = (nextSort: KnowledgeListSort) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (nextSort === DEFAULT_KNOWLEDGE_LIST_SORT) next.delete("sort");
      else next.set("sort", nextSort);
      return next;
    });
  };

  const toggleOrder = () => {
    const nextOrder: KnowledgeListOrder = order === "desc" ? "asc" : "desc";
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (nextOrder === DEFAULT_KNOWLEDGE_LIST_ORDER) next.delete("order");
      else next.set("order", nextOrder);
      return next;
    });
  };

  const hasActiveFilters = Boolean(
    query.trim()
    || kind
    || status
    || sort !== DEFAULT_KNOWLEDGE_LIST_SORT
    || order !== DEFAULT_KNOWLEDGE_LIST_ORDER
    || (scope === "global" && !actorProjectId && projectFilter),
  );

  const clearFilters = () => {
    setQuery("");
    setDebouncedQuery("");
    setKind("");
    setStatus("");
    if (scope === "global" && !actorProjectId) setProjectFilter("");
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.delete("sort");
      next.delete("order");
      return next;
    });
  };

  const openItem = (item: KnowledgeCatalogItem) => {
    catalogScroll.current = scrollerRef.current?.scrollTop ?? 0;
    if (scope === "global") setVersionId(null);
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (scope === "global") next.set("project", item.project_id);
      next.set("item", item.id);
      return next;
    });
  };

  const closeItem = () => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (scope === "global") next.delete("project");
      next.delete("item");
      return next;
    });
  };

  const handleSubmitCreate = () => {
    if (scope === "global" && !effectiveCreateProject) {
      setCreateFormError("请先选择归属项目后再新建知识。");
      return;
    }
    setCreateFormError(null);
    if (scope === "global") submitCreate(effectiveCreateProject);
    else submitCreate();
  };

  async function act(action: () => Promise<unknown>) {
    setActionBusy(true);
    setActionError(null);
    try {
      await action();
      setRefresh((value) => value + 1);
    } catch (error) {
      setActionError(formatKnowledgeError(error));
    } finally {
      setActionBusy(false);
    }
  }

  const filterSummary = (() => {
    if (listLoading && items.length === 0) return "正在加载…";
    if (listError) return "读取失败";
    if (items.length === 0) return "当前显示 0 条";
    if (nextOffset !== null) {
      return `已载 ${items.length} 条（滚动加载更多）`;
    }
    return `共 ${items.length} 条`;
  })();

  const catalogSection = (
    <KnowledgeCatalogList
      scope={scope}
      items={items}
      selectedKey={selectedKey}
      seenKey={seenKey}
      seenRowRef={seenRowRef}
      scrollerRef={scrollerRef}
      sort={sort}
      order={order}
      onToggleOrder={toggleOrder}
      loading={listLoading}
      loadingMore={loadingMore}
      error={listError}
      loadMoreError={loadMoreError}
      nextOffset={nextOffset}
      hasActiveFilters={hasActiveFilters}
      onOpenItem={openItem}
      onLoadMore={loadMoreItems}
      onRetry={() => setRefresh((value) => value + 1)}
      onClearFilters={hasActiveFilters ? clearFilters : undefined}
    />
  );

  const emptyReaderSection = (
    <section aria-label="知识阅读区" className="ds-surface kb-empty-reader">
      <div className="kb-empty-reader-icon">
        <BookOpen size={24} trigger="none" />
      </div>
      <h3>从左侧选择一条知识开始阅读</h3>
      <p>
        选择左侧条目查看正文、历史版本与评价明细。
      </p>
      {canWrite && !createOpen && (
        <button type="button" className="kb-btn is-accent" onClick={() => setCreateOpen(true)}>
          <BookPlus size={15} trigger="auto" />
          <span>新建一条记忆</span>
        </button>
      )}
    </section>
  );

  const detailSection = selectedKey ? (
    <KnowledgeDetailPane
      scope={scope}
      projectName={detail ? (projectNameMap.get(detail.project_id) ?? shortRef(detail.project_id)) : null}
      detail={detail}
      detailLoading={detailLoading}
      detailError={detailError}
      versions={versions}
      nextVersionOffset={nextVersionOffset}
      versionId={versionId}
      version={version}
      selectedVersionUsage={selectedVersionUsage}
      feedbackState={currentFeedbackState}
      feedbackOutcome={feedbackOutcome}
      onChangeFeedbackOutcome={setFeedbackOutcome}
      onLoadMoreFeedback={() => { void loadMoreFeedback(); }}
      humanReviewsState={humanReviews.state}
      onToggleHumanVote={(vote) => { void humanReviews.toggleVote(vote); }}
      onSaveHumanReview={(vote, comment) => humanReviews.saveReview(vote, comment)}
      onRetractHumanReview={() => { void humanReviews.retractReview(); }}
      onLoadMoreHumanReviews={() => { void humanReviews.loadMore(); }}
      grants={grants}
      granteeOptions={granteeOptions}
      canWrite={canWrite}
      editDraft={editDraft}
      editActive={editActive}
      editBusy={editBusy}
      editNotice={editNotice}
      editError={editError}
      createError={createError}
      createOpen={createOpen}
      canUndoCurrent={detail ? canUndoArchive(detail.id, detail.project_id) : false}
      undoBusy={undoBusy}
      itemActionNotice={itemActionNotice}
      itemActionError={itemActionError}
      actionBusy={actionBusy}
      actionError={actionError}
      onCloseItem={closeItem}
      onRetry={() => setRefresh((value) => value + 1)}
      onSelectVersion={setVersionId}
      onLoadMoreVersions={() => { void loadMoreVersions(); }}
      onOpenEdit={openEdit}
      onChangeEditDraft={setEditDraft}
      onSubmitEdit={submitEdit}
      onArchive={(id, title) => { void archiveItem(id, title).catch(() => {}); }}
      onRestore={(id, pid) => { void undoArchive(id, pid).catch(() => {}); }}
      onGrant={(grantee) => {
        if (!selectedProjectId || !detail || !version) return;
        void act(() => projectKnowledgeApi.grant(selectedProjectId, detail.id, version.id, grantee));
      }}
      onRevokeGrant={(grantId) => {
        if (!selectedProjectId) return;
        void act(() => projectKnowledgeApi.revokeGrant(selectedProjectId, grantId));
      }}
      onRevokeVersion={(reason) => {
        if (!selectedProjectId || !detail || !version) return;
        void act(() => projectKnowledgeApi.revokeVersion(selectedProjectId, detail.id, version.id, reason));
      }}
    />
  ) : (isDesktop ? emptyReaderSection : null);

  return (
    <div className="kb-shell">
      <div className="kb-container">
        <header className="kb-header">
          <div className="kb-header-copy">
            {scope === "global" ? (
              <h1 className="kb-header-title">跨项目知识</h1>
            ) : (
              <h2 className="kb-header-title is-project">项目知识</h2>
            )}
          </div>
          <div className="kb-header-actions">
            <button type="button" className="kb-btn" onClick={() => setRefresh((value) => value + 1)}>
              <RotateCw size={14} trigger="auto" />
              <span>刷新</span>
            </button>
            {canWrite && (
              <button
                type="button"
                className="ds-primary-btn"
                aria-expanded={createOpen}
                onClick={() => setCreateOpen(!createOpen)}
              >
                <BookPlus size={15} trigger="auto" />
                <span>新建知识</span>
              </button>
            )}
          </div>
        </header>

        <KnowledgeFilterBar
          scope={scope}
          showProjectFilter={scope === "global" && !actorProjectId}
          projectOptions={projectOptions}
          projectFilter={projectFilter}
          onChangeProjectFilter={(value) => setProjectFilter(value)}
          query={query}
          onChangeQuery={(value) => setQuery(value)}
          kind={kind}
          onChangeKind={(value) => setKind(value)}
          status={status}
          onChangeStatus={(value) => setStatus(value)}
          sort={sort}
          onChangeSort={setSort}
          order={order}
          onToggleOrder={toggleOrder}
          pageSize={pageSize}
          onChangePageSize={(value) => setPageSize(value)}
          summary={filterSummary}
          onClear={hasActiveFilters ? clearFilters : undefined}
        />

        {canWrite && createOpen && (
          <KnowledgeCreateForm
            scope={scope}
            boundProjectName={projectNameMap.get(actorProjectId || projectFilter) ?? shortRef(actorProjectId || projectFilter)}
            showProjectPicker={scope === "global" && !(actorProjectId || projectFilter)}
            createProjectId={effectiveCreateProject}
            onSkillSaved={itemId => {
              setCreateOpen(false);
              setVersionId(null);
              setParams(current => {
                const next = new URLSearchParams(current);
                if (scope === "global") next.set("project", effectiveCreateProject);
                next.set("item", itemId);
                return next;
              });
              setRefresh(v => v + 1);
            }}
            projectOptions={projectOptions}
            onChangeCreateProject={(value) => { setCreateProjectId(value); setCreateFormError(null); }}
            draftTitle={draftTitle}
            onChangeTitle={setDraftTitle}
            draftKeywords={draftKeywords}
            onChangeKeywords={setDraftKeywords}
            draftContent={draftContent}
            onChangeContent={setDraftContent}
            draftKey={draftKey}
            busy={createBusy}
            formError={createFormError}
            submitError={createError}
            onSubmit={handleSubmitCreate}
            onCancel={() => setCreateOpen(false)}
          />
        )}

        {createNotice && <p role="status" className="ds-inline-success shrink-0">{createNotice}</p>}

        <div className={`kb-stage ${selectedKey ? "has-selection" : ""}`}>
          <SplitPane
            storageKey={scope === "global" ? "deepsonar:global-knowledge-split" : "deepsonar:knowledge-split"}
            defaultRatio={40}
            minDesktopWidth={980}
            dividerLabel={scope === "global" ? "调整全局知识目录与详情比例" : "调整知识目录与详情比例"}
            primary={catalogSection}
            secondary={detailSection}
          />
        </div>

        {canWrite && activeUndoTarget && (
          <UndoBar
            open={Boolean(activeUndoTarget)}
            receiptKey={activeUndoTarget.receiptId}
            message={`已下架知识「${activeUndoTarget.title || detail?.title || activeUndoTarget.itemId}」`}
            undoLabel="撤销下架"
            durationMs={8000}
            onUndo={() => undoArchive(activeUndoTarget.itemId, activeUndoTarget.projectId)}
            onDismiss={() => dismissUndoBar(activeUndoTarget.itemId, activeUndoTarget.projectId)}
          />
        )}
      </div>
    </div>
  );
}
