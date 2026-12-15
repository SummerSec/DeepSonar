import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, type Project } from "../api";
import { useAuth } from "../auth";
import { canAccessAnyScope } from "../permissions";
import { SearchableSelect } from "../SearchableSelect";
import { SplitPane } from "../components/interactions/SplitPane";
import { UndoBar } from "../components/interactions/UndoBar";
import { useProjectKnowledgeMaintenance } from "./useProjectKnowledgeMaintenance";
import {
  KNOWLEDGE_STATUS_OPTIONS,
  formatKnowledgeError,
  knowledgeKindLabel,
  knowledgeStatusLabel,
} from "../project-knowledge-card.js";
import {
  projectKnowledgeApi,
  type GlobalKnowledgeItem,
  type KnowledgeDetail,
  type KnowledgeVersion,
  type KnowledgeVersionDetail,
} from "../ProjectKnowledgeApi";

const field = "theme-input-surface ds-input text-sm";
const button = "ds-chip-btn rounded-lg";
const card = "ds-surface p-4";
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const versionAuthor = (value: KnowledgeVersion): string => {
  if (value.created_by_type !== "human") return "Job";
  const name = value.created_by && !UUID_LIKE.test(value.created_by) ? value.created_by : null;
  return name ? `人工维护 ${name}` : "人工维护";
};
const date = (value: string | null | undefined) => (value ? new Date(value).toLocaleString("zh-CN") : "—");
const short = (value: string | null | undefined) => (value ? `${value.slice(0, 8)}…` : "—");

function ErrorBox({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="ds-inline-alert justify-between">
      <span>{message}</span>
      <button type="button" onClick={onRetry} className="shrink-0 underline">重试</button>
    </div>
  );
}

/**
 * #1609 P2-8 / #1257：全局跨项目知识视角。
 *
 * 支持跨授权项目搜索、按项目/类型/状态筛选、就地新建（自动沿用当前项目筛选或明确选归属项目）、
 * 就地编辑当前版本、下架与可关闭/可重试 UndoBar，且返回目录后保留筛选、滚动与焦点。
 */
export function GlobalKnowledgePage() {
  const [params, setParams] = useSearchParams();
  const { me } = useAuth();
  const canRead = canAccessAnyScope(me, ["projects:read"]);
  const canWrite = canAccessAnyScope(me, ["projects:write"]) && me?.actor?.role !== "viewer";
  const actorProjectId = me?.actor?.project_id ?? "";

  const selectedProjectId = params.get("project");
  const selectedItemId = params.get("item");
  const selectedKey = selectedProjectId && selectedItemId ? `${selectedProjectId}:${selectedItemId}` : null;

  const [projects, setProjects] = useState<Project[]>([]);
  const [projectFilter, setProjectFilter] = useState(actorProjectId);
  const [createProjectId, setCreateProjectId] = useState(actorProjectId);
  const [kind, setKind] = useState("");
  const [status, setStatus] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [pageSize, setPageSize] = useState(20);

  const [items, setItems] = useState<GlobalKnowledgeItem[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [detail, setDetail] = useState<KnowledgeDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [versions, setVersions] = useState<KnowledgeVersion[]>([]);
  const [versionId, setVersionId] = useState<string | null>(null);
  const versionIdRef = useRef<string | null>(null);
  versionIdRef.current = versionId;
  const [version, setVersion] = useState<KnowledgeVersionDetail | null>(null);
  const [refresh, setRefresh] = useState(0);

  const [seenKey, setSeenKey] = useState<string | null>(null);
  const seenRow = useRef<HTMLButtonElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const catalogScroll = useRef(0);
  const returnIntent = useRef(false);

  const [createFormError, setCreateFormError] = useState<string | null>(null);

  useEffect(() => {
    if (actorProjectId) {
      setProjectFilter(actorProjectId);
      setCreateProjectId(actorProjectId);
    }
  }, [actorProjectId]);

  useEffect(() => {
    if (!canRead) return;
    api.projects().then(setProjects).catch(() => setProjects([]));
  }, [canRead]);

  useEffect(() => {
    if (!canRead) return;
    let active = true;
    setListLoading(true);
    setListError(null);
    projectKnowledgeApi.listGlobal({
      project_id: projectFilter || undefined,
      kind: kind || undefined,
      status: status || undefined,
      query: query || undefined,
      offset,
      limit: pageSize,
    })
      .then((result) => {
        if (!active) return;
        setItems(result.items);
        setNextOffset(result.next_offset);
        setListLoading(false);
      })
      .catch((error) => {
        if (!active) return;
        setListError(formatKnowledgeError(error));
        setListLoading(false);
      });
    return () => { active = false; };
  }, [canRead, projectFilter, kind, status, query, offset, pageSize, refresh]);

  useEffect(() => {
    if (!canRead || !selectedProjectId || !selectedItemId) {
      setDetail(null);
      setVersions([]);
      setVersion(null);
      return;
    }
    let active = true;
    setDetailLoading(true);
    setDetailError(null);
    setVersion(null);
    projectKnowledgeApi.detail(selectedProjectId, selectedItemId)
      .then(async (result) => {
        if (!active) return;
        setDetail(result);
        setVersions(result.versions);
        setDetailLoading(false);
        const fallback = result.active_version_id ?? result.versions[0]?.id ?? null;
        const wanted = versionIdRef.current;
        if (!wanted) { setVersionId(fallback); return; }
        try {
          await projectKnowledgeApi.version(selectedProjectId, selectedItemId, wanted);
          setVersionId(wanted);
        } catch {
          setVersionId(fallback);
        }
      })
      .catch((error) => {
        if (!active) return;
        setDetail(null);
        setDetailError(formatKnowledgeError(error));
        setDetailLoading(false);
      });
    return () => { active = false; };
  }, [canRead, selectedProjectId, selectedItemId, refresh]);

  useEffect(() => {
    if (!canRead || !selectedProjectId || !selectedItemId || !versionId) {
      setVersion(null);
      return;
    }
    let active = true;
    setDetailError(null);
    projectKnowledgeApi.version(selectedProjectId, selectedItemId, versionId)
      .then((result) => { if (active) setVersion(result); })
      .catch((error) => { if (active) setDetailError(formatKnowledgeError(error)); });
    return () => { active = false; };
  }, [canRead, selectedProjectId, selectedItemId, versionId, refresh]);

  const effectiveCreateProject = actorProjectId || projectFilter || createProjectId;
  const maintenanceProjectId = selectedProjectId ?? "";
  const maintenance = useProjectKnowledgeMaintenance({
    projectId: maintenanceProjectId,
    selectedId: selectedItemId,
    versionId,
    refreshKey: refresh,
    onSelectVersion: (next) => setVersionId(next),
    onSelectItem: (itemId, createdProjectId) => {
      const targetProject = createdProjectId || effectiveCreateProject;
      if (!targetProject) return;
      setVersionId(null);
      setParams((current) => {
        const next = new URLSearchParams(current);
        next.set("project", targetProject);
        next.set("item", itemId);
        return next;
      });
    },
    onRefresh: () => setRefresh((v) => v + 1),
  });

  const {
    createOpen, setCreateOpen, draftTitle, setDraftTitle, draftContent, setDraftContent, draftKey,
    createBusy, createNotice, createError, submitCreate,
    editDraft, setEditDraft, editActive, editBusy, editNotice, editError, submitEdit, openEdit,
    canUndoArchive, dismissUndoBar, activeUndoTarget,
    undoBusy, itemActionNotice, itemActionError, archiveItem, undoArchive,
  } = maintenance;

  const projectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    for (const item of items) map.set(item.project_id, item.project_name);
    return map;
  }, [projects, items]);

  const projectOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const p of projects) {
      if (p.status !== "archived") seen.set(p.id, p.name);
    }
    for (const item of items) {
      if (!seen.has(item.project_id)) seen.set(item.project_id, item.project_name);
    }
    return [...seen.entries()].map(([id, name]) => ({ value: id, label: name, hint: id.slice(0, 8) }));
  }, [projects, items]);

  useEffect(() => {
    if (selectedKey) setSeenKey(selectedKey);
  }, [selectedKey]);

  useLayoutEffect(() => {
    if (selectedKey) {
      if (!returnIntent.current && scrollerRef.current) scrollerRef.current.scrollTop = 0;
      returnIntent.current = true;
      return;
    }
    if (!returnIntent.current || !seenKey) return;
    const row = seenRow.current;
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

  if (!canRead) return <div className="p-8 text-sm text-zinc-400">没有跨项目知识读取权限。</div>;

  const openItem = (item: GlobalKnowledgeItem) => {
    catalogScroll.current = scrollerRef.current?.scrollTop ?? 0;
    setVersionId(null);
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("project", item.project_id);
      next.set("item", item.id);
      return next;
    });
  };
  const closeItem = () => setParams((current) => {
    const next = new URLSearchParams(current);
    next.delete("project");
    next.delete("item");
    return next;
  });

  const handleSubmitCreate = () => {
    if (!effectiveCreateProject) {
      setCreateFormError("请先选择归属项目后再新建知识。");
      return;
    }
    setCreateFormError(null);
    submitCreate(effectiveCreateProject);
  };

  const showPager = offset > 0 || nextOffset !== null;
  const catalogSection = (
    <section aria-label="全局知识目录" className="ds-surface overflow-hidden">
      {listError && <div className="p-3"><ErrorBox message={listError} onRetry={() => setRefresh((v) => v + 1)} /></div>}
      {listLoading && <p className="px-4 py-6 text-sm text-[var(--muted)]">正在加载跨项目知识…</p>}
      {!listLoading && !listError && items.length === 0 && (
        <p className="px-4 py-6 text-sm text-[var(--muted)]">当前筛选条件下没有跨项目知识。</p>
      )}
      {items.map((item) => {
        const key = `${item.project_id}:${item.id}`;
        const active = key === selectedKey || key === seenKey;
        return (
          <button
            key={key}
            type="button"
            onClick={() => openItem(item)}
            ref={key === seenKey ? seenRow : undefined}
            aria-current={active ? "true" : undefined}
            className={`block w-full border-b border-[var(--line)] px-4 py-4 text-left transition-colors last:border-b-0 hover:bg-[var(--surface-hover)] ${
              active ? "bg-[var(--surface-selected)]" : ""
            }`}
          >
            <span className="flex flex-wrap items-baseline justify-between gap-2">
              <strong className="min-w-0 text-[15px] font-medium text-[var(--text)]">{item.title}</strong>
              <span className="shrink-0 text-[12px] text-[var(--muted)]">
                {item.project_name} · {knowledgeKindLabel(item.kind)} · {knowledgeStatusLabel(item.status)} · v{item.version ?? "—"}
              </span>
            </span>
            {item.summary ? <span className="mt-1.5 block text-[13px] leading-6 text-[var(--muted)]">{item.summary}</span> : null}
          </button>
        );
      })}
      {showPager && (
        <div className="flex justify-between gap-2 border-t border-[var(--line)] px-4 py-3">
          <button type="button" className={button} disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - pageSize))}>上一页</button>
          <button type="button" className={button} disabled={nextOffset === null}
            onClick={() => setOffset(nextOffset ?? offset)}>下一页</button>
        </div>
      )}
    </section>
  );

  const detailSection = selectedKey ? (
    <section aria-label="知识详情" className="space-y-3">
      {detailLoading && <p className="text-sm text-[var(--muted)]">正在加载知识详情…</p>}
      {detailError && <ErrorBox message={detailError} onRetry={() => setRefresh((v) => v + 1)} />}
      {detail && (
        <>
          <div>
            <h1 className="text-xl font-medium text-[var(--text)]">{detail.title}</h1>
            <p className="mt-1 text-[12px] text-[var(--muted)]">
              项目：{projectNameMap.get(detail.project_id) ?? short(detail.project_id)} · {knowledgeKindLabel(detail.kind)} · {knowledgeStatusLabel(detail.status)} · 世代 {detail.generation}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {versions.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => setVersionId(entry.id)}
                  className={`${button} ${versionId === entry.id ? "border-[var(--accent)] text-[var(--accent)]" : ""}`}
                >
                  v{entry.version} · {versionAuthor(entry)}{entry.revoked_at ? " · 已撤销" : ""}
                </button>
              ))}
              {canWrite && detail.status === "active" && version && version.id === detail.active_version_id
                && version.candidate.kind === "memory" && (!editActive || editDraft?.versionId !== version.id) && (
                  <button
                    type="button"
                    className={button}
                    onClick={() => openEdit({
                      itemId: detail.id,
                      versionId: version.id,
                      expectedVersion: version.version,
                      title: version.item.title,
                      content: version.candidate.content ?? "",
                    })}
                  >
                    编辑正文（基于 v{version.version}）
                  </button>
                )}
              {version && detail.active_version_id && version.id !== detail.active_version_id && (
                <button type="button" className={button} onClick={() => setVersionId(detail.active_version_id)}>切到当前版本</button>
              )}
              {canWrite && editActive && (
                <button type="button" className={button} onClick={() => setEditDraft(null)}>取消编辑</button>
              )}
              {canWrite && detail.status !== "retired" && detail.status !== "revoked" && !canUndoArchive(detail.id, detail.project_id) && (
                <button type="button" className={button} disabled={undoBusy}
                  onClick={() => void archiveItem(detail.id, detail.title).catch(() => {})}>下架知识</button>
              )}
              {canWrite && canUndoArchive(detail.id, detail.project_id) && (
                <button type="button" className={button} disabled={undoBusy}
                  onClick={() => void undoArchive(detail.id, detail.project_id).catch(() => {})}>撤销下架</button>
              )}
              {canWrite && !canUndoArchive(detail.id, detail.project_id) && detail.status === "retired"
                && detail.retirement?.restorable !== false && (
                  <button type="button" className={button} disabled={undoBusy}
                    onClick={() => void undoArchive(detail.id, detail.project_id).catch(() => {})}>恢复生效</button>
                )}
            </div>
            {version && detail.active_version_id && version.id !== detail.active_version_id && (
              <p className="mt-2 text-[12px] text-[var(--muted)]">正在查看历史版本 v{version.version}（编辑仅基于当前生效版本）。</p>
            )}
            {editNotice && <p role="status" className="ds-inline-success mt-3">{editNotice}</p>}
            {editError && <p role="alert" className="ds-inline-alert mt-3">{editError}</p>}
            {itemActionNotice && <p role="status" className="ds-inline-success mt-3">{itemActionNotice}</p>}
            {itemActionError && <p role="alert" className="ds-inline-alert mt-3">{itemActionError}</p>}
            {canWrite && editActive && editDraft && (
              <div className="ds-surface mt-3 space-y-2.5 p-4">
                <p className="ds-field-hint">正在编辑 v{editDraft.expectedVersion} 的草稿；切换到其他条目或版本会作废这份草稿。</p>
                <input aria-label="编辑标题" value={editDraft.title}
                  onChange={(event) => setEditDraft({ ...editDraft, title: event.target.value })} className={`${field} w-full`} />
                <textarea aria-label="编辑正文" value={editDraft.content} rows={6}
                  onChange={(event) => setEditDraft({ ...editDraft, content: event.target.value })}
                  className={`${field} ds-input-mono w-full text-xs`} />
                <input aria-label="修订原因" value={editDraft.reason ?? ""} placeholder="修订原因（可选）"
                  onChange={(event) => setEditDraft({ ...editDraft, reason: event.target.value })}
                  className={`${field} w-full`} />
                <button type="button" className="ds-primary-btn" disabled={editBusy || !editDraft.title.trim()} onClick={submitEdit}>
                  {editBusy ? "保存中…" : `保存为新版本（v${editDraft.expectedVersion + 1}）`}
                </button>
              </div>
            )}
          </div>
          {version && (
            <section className={card}>
              <div className="mb-2 flex items-center justify-between gap-3">
                <h3 className="text-sm font-medium text-[var(--text)]">版本内容（v{version.version}）</h3>
                <span className="font-mono text-[11px] text-[var(--muted)]">{date(version.created_at)} · SHA-256 {short(version.content_sha256)}</span>
              </div>
              {version.candidate.kind === "memory"
                ? <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs leading-6 text-[var(--text)]">{version.candidate.content}</pre>
                : Object.entries(version.candidate.files ?? {}).map(([filePath, content]) => (
                  <details key={filePath} className="mb-2 rounded-lg border border-[var(--line)] p-3">
                    <summary className="cursor-pointer font-mono text-xs text-[var(--text)]">{filePath}</summary>
                    <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs leading-6 text-[var(--muted)]">{content}</pre>
                  </details>
                ))}
            </section>
          )}
        </>
      )}
    </section>
  ) : null;

  return (
    <div ref={scrollerRef} data-knowledge-scroller="true" className="h-full overflow-y-auto">
      <div className={`mx-auto flex w-full flex-col gap-4 px-5 py-5 ${selectedKey ? "max-w-6xl" : "max-w-4xl"}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-lg font-medium text-[var(--text)]">跨项目知识</h1>
            <p className="text-xs text-[var(--muted)]">在已授权项目范围内检索、修订与管理记忆和 Skill，保留原始筛选与上下文。</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {selectedKey && <button type="button" className={`${button} shrink-0`} onClick={closeItem}>返回目录</button>}
          <input
            aria-label="搜索全局知识"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setOffset(0); }}
            placeholder="搜索标题、标识或项目名"
            className={`${field} basis-full py-1.5 sm:basis-48 sm:flex-1`}
          />
          {!actorProjectId && (
            <div className="shrink-0">
              <SearchableSelect
                ariaLabel="筛选项目"
                value={projectFilter}
                onChange={(value) => { setProjectFilter(value); setOffset(0); }}
                placeholder="全部项目"
                options={projectOptions}
              />
            </div>
          )}
          <div className="shrink-0">
            <SearchableSelect ariaLabel="知识类型" searchable={false} value={kind} onChange={(value) => { setKind(value); setOffset(0); }}
              placeholder="全部类型" options={[{ value: "memory", label: "记忆" }, { value: "skill", label: "Skill" }]} />
          </div>
          <div className="shrink-0">
            <SearchableSelect ariaLabel="知识状态" searchable={false} value={status} onChange={(value) => { setStatus(value); setOffset(0); }}
              placeholder="全部状态" options={[...KNOWLEDGE_STATUS_OPTIONS]} />
          </div>
          <div className="shrink-0">
            <SearchableSelect ariaLabel="每页条数" searchable={false} clearable={false} value={String(pageSize)}
              onChange={(value) => { setPageSize(Number(value)); setOffset(0); }}
              placeholder="每页 20 条" options={[{ value: "10", label: "每页 10 条" }, { value: "20", label: "每页 20 条" }]} />
          </div>
          <button type="button" className={`${button} shrink-0`} onClick={() => setRefresh((v) => v + 1)}>刷新</button>
          {canWrite && (
            <button type="button" className={`${button} shrink-0`} aria-expanded={createOpen}
              onClick={() => setCreateOpen(!createOpen)}>新建知识</button>
          )}
        </div>
        {canWrite && createOpen && (
          <div className="ds-surface shrink-0 space-y-2.5 p-4">
            {actorProjectId || projectFilter ? (
              <p className="ds-field-hint">
                归属项目：{projectNameMap.get(actorProjectId || projectFilter) ?? short(actorProjectId || projectFilter)}（已按当前筛选自动绑定）
              </p>
            ) : (
              <div>
                <SearchableSelect
                  ariaLabel="归属项目"
                  value={createProjectId}
                  onChange={(value) => { setCreateProjectId(value); setCreateFormError(null); }}
                  placeholder="选择归属项目"
                  options={projectOptions}
                />
              </div>
            )}
            <input aria-label="知识标题" value={draftTitle} onChange={(event) => setDraftTitle(event.target.value)}
              placeholder="标题" className={`${field} w-full`} />
            <p className="ds-field-hint">逻辑键由系统生成：{draftKey}</p>
            <textarea aria-label="知识正文" value={draftContent} rows={4}
              onChange={(event) => setDraftContent(event.target.value)}
              placeholder="正文（≤12288 字节）" className={`${field} ds-input-mono w-full text-xs`} />
            <button type="button" className="ds-primary-btn" disabled={createBusy || !draftTitle.trim()} onClick={handleSubmitCreate}>
              {createBusy ? "提交中…" : "提交新建"}
            </button>
            {createFormError && <p role="alert" className="ds-field-error">{createFormError}</p>}
            {createError && <p role="alert" className="ds-field-error">{createError}</p>}
          </div>
        )}
        {createNotice && <p role="status" className="ds-inline-success shrink-0">{createNotice}</p>}
        <SplitPane
          storageKey="deepsonar:global-knowledge-split"
          defaultRatio={38}
          minDesktopWidth={980}
          dividerLabel="调整全局知识目录与详情比例"
          primary={catalogSection}
          secondary={detailSection}
        />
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
