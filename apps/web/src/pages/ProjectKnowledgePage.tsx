import { useEffect, useLayoutEffect, useMemo, useState, useRef } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { api, type Project } from "../api";
import { useAuth } from "../auth";
import { canAccessAnyScope } from "../permissions";
import { SearchableSelect } from "../SearchableSelect";
import { CitationChip } from "../components/interactions/CitationChip";
import { SplitPane } from "../components/interactions/SplitPane";
import { UndoBar } from "../components/interactions/UndoBar";
import { useProjectKnowledgeMaintenance } from "./useProjectKnowledgeMaintenance";
import { KNOWLEDGE_STATUS_OPTIONS, feedbackLine, knowledgeKindLabel, knowledgeStatusLabel, usageLine } from "../project-knowledge-card.js";
import {
  projectKnowledgeApi,
  type KnowledgeDetail,
  type KnowledgeGrant,
  type KnowledgeItem,
  type KnowledgeVersion,
  type KnowledgeVersionDetail,
} from "../ProjectKnowledgeApi";

const field = "theme-input-surface ds-input text-sm";
const button = "ds-chip-btn rounded-lg";

const card = "ds-surface p-4";


const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
function feedbackText(state: { status: string; counts: Parameters<typeof feedbackLine>[0] } | null): string {
  if (state?.status === "loading") return "评价加载中";
  if (state?.status === "error") return "评价暂时无法读取";
  return feedbackLine(state?.counts ?? null);
}

function statSegmentTone(segment: string): "is-info" | "is-ok" | "is-warn" | "is-danger" | "is-muted" {
  const numMatch = /\d+/.exec(segment);
  const count = numMatch ? Number(numMatch[0]) : null;
  if (segment.includes("暂不可用") || segment.includes("无法读取")) return "is-warn";
  if (segment.startsWith("有用")) return count && count > 0 ? "is-ok" : "is-muted";
  if (segment.startsWith("不适用")) return count && count > 0 ? "is-warn" : "is-muted";
  if (segment.startsWith("无用")) return count && count > 0 ? "is-danger" : "is-muted";
  if (segment.startsWith("确认采纳")) return count && count > 0 ? "is-ok" : "is-muted";
  if (segment.startsWith("读取") || segment.startsWith("搜索命中") || segment.startsWith("检索命中")) return count && count > 0 ? "is-info" : "is-muted";
  return "is-muted";
}

function splitStatSegments(usageText: string, feedbackSummary: string): string[] {
  return [usageText, feedbackSummary]
    .filter(Boolean)
    .flatMap((part) => part.split(" · "))
    .map((segment) => segment.trim())
    .filter(Boolean);
}

const versionAuthor = (value: KnowledgeVersion): string => {
  if (value.created_by_type !== "human") return "Job";
  const name = value.created_by && !UUID_LIKE.test(value.created_by) ? value.created_by : null;
  return name ? `人工维护 ${name}` : "人工维护";
};
const versionLabel = (value: KnowledgeVersion): string => `作者：${versionAuthor(value)}`;

const date = (value: string | null | undefined) => value ? new Date(value).toLocaleString("zh-CN") : "—";
const short = (value: string | null | undefined) => value ? `${value.slice(0, 8)}…` : "—";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ErrorBox({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div role="alert" className="ds-inline-alert justify-between">
    <span>{message}</span><button type="button" onClick={onRetry} className="shrink-0 underline">重试</button>
  </div>;
}

function VersionContent({ value }: { value: KnowledgeVersionDetail }) {
  return <section className={card}>
    <div className="mb-2 flex items-center justify-between gap-3">
      <h3 className="text-sm font-medium text-[var(--text)]">版本内容</h3>
      <span className="font-mono text-[11px] text-[var(--muted)]">SHA-256 {short(value.content_sha256)}</span>
    </div>
    {value.candidate.kind === "memory"
      ? <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs leading-6 text-[var(--text)]">{value.candidate.content}</pre>
      : Object.entries(value.candidate.files ?? {}).map(([path, content]) =>
        <details key={path} className="mb-2 rounded-lg border border-[var(--line)] p-3">
          <summary className="cursor-pointer font-mono text-xs text-[var(--text)]">{path}</summary>
          <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs leading-6 text-[var(--muted)]">{content}</pre>
        </details>)}
    <div className="mt-4 border-t border-[var(--line)] pt-3">
      <h4 className="mb-2 text-xs font-medium text-[var(--text)]">来源引用</h4>
      {value.sources_json?.length ? (
        <div className="flex flex-wrap gap-2">
          {value.sources_json.map((source, index) => (
            <CitationChip
              key={`${source.ref}-${index}`}
              indexLabel={`[${index + 1}]`}
              kindLabel={source.kind}
              title={source.ref}
              meta={source.content_hash ? `sha ${short(source.content_hash)}` : undefined}
              permissionNote="引用仅用于追溯；查看来源证据仍受原项目权限控制。"
            />
          ))}
        </div>
      ) : (
        <p className="text-xs text-[var(--muted)]">没有来源引用</p>
      )}
      <p className="mt-2 text-[11px] text-[var(--muted)]">引用仅用于追溯；查看来源证据仍受原项目权限控制。</p>
    </div>
  </section>;
}

export function ProjectKnowledgePage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [params, setParams] = useSearchParams();
  const { me } = useAuth();
  const canRead = canAccessAnyScope(me, ["projects:read"]);
  const canWrite = canAccessAnyScope(me, ["projects:write"]) && me?.actor?.role !== "viewer";
  const selectedId = params.get("item");
  const [items, setItems] = useState<KnowledgeItem[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [offset, setOffset] = useState(0);
  const [pageSize, setPageSize] = useState(20);
  const [seenId, setSeenId] = useState<string | null>(null);
  const seenRow = useRef<HTMLButtonElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const catalogScroll = useRef(0);
  const [kind, setKind] = useState("");
  const [status, setStatus] = useState("");
  const [query, setQuery] = useState("");
  const [listError, setListError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [detail, setDetail] = useState<KnowledgeDetail | null>(null);
  const [versions, setVersions] = useState<KnowledgeVersion[]>([]);
  const [nextVersionOffset, setNextVersionOffset] = useState<number | null>(null);
  const [versionId, setVersionId] = useState<string | null>(null);
  // 评价三态：加载中 / 有数据（含零条）/ 读取失败。只有「成功返回零条」才写「暂无评价」。
  const [versionFeedbackState, setVersionFeedbackState] = useState<{
    versionId: string; status: "loading" | "ready" | "error";
    counts: { total: number; success: number; failure: number; inapplicable: number; unrated: number } | null;
  }>({ versionId: "", status: "loading", counts: null });
  // 版本统计缓存：刷新会重载第一页，但用户正在看的旧版正文仍在，统计不该跟着消失。
  const [usageIndex, setUsageIndex] = useState<Record<string, { available: boolean; reads: number | null; adoptions: number | null }>>({});
  const versionIdRef = useRef<string | null>(null);
  versionIdRef.current = versionId;
  const [version, setVersion] = useState<KnowledgeVersionDetail | null>(null);
  const [grants, setGrants] = useState<KnowledgeGrant[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [granteeId, setGranteeId] = useState("");
  const [revokeReason, setRevokeReason] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId || !canRead) return;
    let active = true;
    setListError(null);
    setListLoading(true);
    projectKnowledgeApi.list(projectId, { kind: kind || undefined, status: status || undefined, query: query || undefined, offset, limit: pageSize })
      .then((result) => { if (active) { setItems(result.items); setNextOffset(result.next_offset); setListLoading(false); } })
      .catch((error) => { if (active) { setListError(error instanceof Error ? error.message : String(error)); setListLoading(false); } });
    return () => { active = false; };
  }, [projectId, canRead, kind, status, query, offset, pageSize, refresh]);

  useEffect(() => {
    if (!projectId || !selectedId || !canRead) { setDetail(null); return; }
    let active = true;
    setDetailError(null);
    setDetailLoading(true);
    setVersion(null);
    setVersions([]);
    projectKnowledgeApi.detail(projectId, selectedId)
      .then(async (result) => {
        if (!active) return;
        setDetail(result);
        setVersions(result.versions);
        rememberUsage(result.versions);
        setNextVersionOffset(result.versions_next_offset);
        setDetailLoading(false);
        const fallback = result.active_version_id ?? result.versions[0]?.id ?? null;
        const wanted = versionIdRef.current;
        if (!wanted) { setVersionId(fallback); return; }
        // 刷新时保留用户正在看的历史版本与编辑基准：按「精确版本仍可读」判定，
        // 不能用第一页是否包含它来判断（历史版本可能在分页第二页）。
        try {
          await projectKnowledgeApi.version(projectId, selectedId, wanted);
          setVersionId(wanted);
        } catch {
          setVersionId(fallback);
        }
      })
      .catch((error) => { if (active) { setDetail(null); setDetailError(error instanceof Error ? error.message : String(error)); setDetailLoading(false); } });
    return () => { active = false; };
  }, [projectId, selectedId, canRead, refresh]);

  useEffect(() => {
    if (!projectId || !selectedId || !versionId || !canRead) { setVersion(null); setGrants([]); return; }
    let active = true;
    setDetailError(null);
    Promise.all([
      projectKnowledgeApi.version(projectId, selectedId, versionId),
      projectKnowledgeApi.grants(projectId, selectedId, versionId),
    ]).then(([detailVersion, versionGrants]) => {
      if (active) { setVersion(detailVersion); setGrants(versionGrants); }
    }).catch((error) => { if (active) setDetailError(error instanceof Error ? error.message : String(error)); });
    return () => { active = false; };
  }, [projectId, selectedId, versionId, canRead, refresh]);

  // 评价明细单独加载：它慢不能拖住正文，且迟到的旧版本回复不得覆盖当前版本。
  useEffect(() => {
    if (!projectId || !selectedId || !versionId || !canRead) { setVersionFeedbackState({ versionId: "", status: "loading", counts: null }); return; }
    const wanted = versionId;
    let active = true;
    setVersionFeedbackState({ versionId: wanted, status: "loading", counts: null });
    projectKnowledgeApi.versionFeedback(projectId, selectedId, wanted)
      .then((result) => { if (active) setVersionFeedbackState({ versionId: wanted, status: "ready", counts: result.counts }); })
      .catch(() => { if (active) setVersionFeedbackState({ versionId: wanted, status: "error", counts: null }); });
    return () => { active = false; };
  }, [projectId, selectedId, versionId, canRead, refresh]);

  useEffect(() => {
    if (!canWrite) return;
    api.projects().then(setProjects).catch(() => setProjects([]));
  }, [canWrite]);

  // 统计只认已授权的版本列表（条目详情 versions[] 与分页版本列表）；
  // 精确版本详情端点不返回 usage，不能拿它显示数字（评审 r1）。
  const selectedVersionUsage = version
    ? versions.find((entry) => entry.id === version.id)?.usage ?? usageIndex[version.id] ?? null
    : null;
  const currentFeedbackState = version && versionFeedbackState.versionId === version.id ? versionFeedbackState : null;

  const maintenance = useProjectKnowledgeMaintenance({
    projectId: projectId ?? "", selectedId, versionId, refreshKey: refresh,
    onSelectVersion: (next) => setVersionId(next),
    onSelectItem: (itemId) => setParams((current) => { const next = new URLSearchParams(current); next.set("item", itemId); return next; }),
    onRefresh: () => setRefresh((value) => value + 1),
  });
  const {
    createOpen, setCreateOpen, draftTitle, setDraftTitle, draftContent, setDraftContent, draftKey,
    createBusy, createNotice, createError, submitCreate,
    editDraft, setEditDraft, editActive, editBusy, editNotice, editError, submitEdit, openEdit,
    canUndoArchive, dismissUndoBar, activeUndoTarget,
    undoBusy, itemActionNotice, itemActionError, archiveItem, undoArchive,
  } = maintenance;

  const granteeOptions = useMemo(() => projects.filter((p) => p.id !== projectId)
    .map((p) => ({ value: p.id, label: p.name, hint: p.id })), [projects, projectId]);

  async function act(action: () => Promise<unknown>) {
    setBusy(true);
    setActionError(null);
    try { await action(); setRefresh((value) => value + 1); }
    catch (error) { setActionError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  const rememberUsage = (rows: readonly KnowledgeVersion[]) => {
    setUsageIndex((current) => {
      const next = { ...current };
      let changed = false;
      for (const row of rows) if (row.usage) { next[row.id] = row.usage; changed = true; }
      return changed ? next : current;
    });
  };

  useEffect(() => {
    if (selectedId) setSeenId(selectedId);
  }, [selectedId]);

  // 从正文返回目录只恢复一次：同一条目留在刷新结果里时，后续列表更新不得再把焦点抢回条目。
  const returnIntent = useRef(false);
  useLayoutEffect(() => {
    if (selectedId) {
      if (!returnIntent.current && scrollerRef.current) {
        scrollerRef.current.scrollTop = 0;
      }
      returnIntent.current = true;
      return;
    }
    if (!returnIntent.current || !seenId) return;
    const row = seenRow.current;
    if (!row) { if (!listLoading) returnIntent.current = false; return; }
    const node = scrollerRef.current;
    if (node) node.scrollTop = catalogScroll.current;
    const tag = document.activeElement?.tagName;
    const typing = tag === "INPUT" || tag === "TEXTAREA";
    if (!typing) row.focus({ preventScroll: true });
    if (node) node.scrollTop = catalogScroll.current;
    returnIntent.current = false;
  }, [selectedId, seenId, items, listLoading]);

  async function loadMoreVersions() {
    if (!projectId || !selectedId || nextVersionOffset === null) return;
    try {
      const page = await projectKnowledgeApi.versions(projectId, selectedId, nextVersionOffset);
      rememberUsage(page.items);
      setVersions((current) => [...current, ...page.items.filter((item) => !current.some((prior) => prior.id === item.id))]);
      setNextVersionOffset(page.next_offset);
    } catch (error) { setDetailError(error instanceof Error ? error.message : String(error)); }
  }

  if (!projectId) return null;
  if (!canRead) return <div className="p-8 text-sm text-zinc-400">没有项目知识读取权限。</div>;
  const openItem = (itemId: string) => {
    catalogScroll.current = scrollerRef.current?.scrollTop ?? 0;
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("item", itemId);
      return next;
    });
  };
  const closeItem = () => setParams((current) => {
    const next = new URLSearchParams(current);
    next.delete("item");
    return next;
  });
  const showPager = offset > 0 || nextOffset !== null;
  const catalogSection = (
    <section aria-label="知识目录" className="ds-surface overflow-hidden">
      {listError && <div className="p-3"><ErrorBox message={listError} onRetry={() => setRefresh((value) => value + 1)} /></div>}
      {listLoading && <p className="px-4 py-6 text-sm text-[var(--muted)]">正在加载知识目录…</p>}
      {!listLoading && !listError && items.length === 0 && <p className="px-4 py-6 text-sm text-[var(--muted)]">当前筛选条件下没有项目知识。</p>}
      {items.map((item) => <button key={item.id} type="button" onClick={() => openItem(item.id)}
        ref={item.id === seenId ? seenRow : undefined}
        aria-current={item.id === selectedId || item.id === seenId ? "true" : undefined}
        className={`block w-full border-b border-[var(--line)] px-4 py-4 text-left transition-colors last:border-b-0 hover:bg-[var(--surface-hover)] ${
          item.id === selectedId || item.id === seenId ? "bg-[var(--surface-selected)]" : ""
        }`}>
        <span className="flex items-baseline justify-between gap-4">
          <strong className="min-w-0 text-[15px] font-medium text-[var(--text)]">{item.title}</strong>
          <span className="shrink-0 text-[12px] text-[var(--muted)]">{knowledgeKindLabel(item.kind)} · {knowledgeStatusLabel(item.status)} · v{item.version ?? "—"}</span>
        </span>
        {item.summary ? <span className="mt-1.5 block text-[13px] leading-6 text-[var(--muted)]">{item.summary}</span> : null}
      </button>)}
      {showPager && <div className="flex justify-between gap-2 border-t border-[var(--line)] px-4 py-3">
        <button type="button" className={button} disabled={offset === 0}
          onClick={() => setOffset(Math.max(0, offset - pageSize))}>上一页</button>
        <button type="button" className={button} disabled={nextOffset === null}
          onClick={() => setOffset(nextOffset ?? offset)}>下一页</button>
      </div>}
    </section>
  );

  const detailSection = selectedId ? (
    <section aria-label="知识详情" className="space-y-3">
        {detailLoading && <p className="text-sm text-[var(--muted)]">正在加载知识详情…</p>}
        {detailError && <ErrorBox message={detailError} onRetry={() => setRefresh((value) => value + 1)} />}
        {detail && <>
          <div>
            <h1 className="text-xl font-medium text-[var(--text)]">{detail.title}</h1>
            <p className="mt-1 text-[12px] text-[var(--muted)]">
              {knowledgeKindLabel(detail.kind)} · {knowledgeStatusLabel(detail.status)} · 世代 {detail.generation}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {versions.map((entry) => <button key={entry.id} type="button"
                onClick={() => setVersionId(entry.id)}
                className={`${button} ${versionId === entry.id ? "border-[var(--accent)] text-[var(--accent)]" : ""}`}>
                v{entry.version} · {versionAuthor(entry)}{entry.revoked_at ? " · 已撤销" : ""}
              </button>)}
              {nextVersionOffset !== null && <button type="button" className={button} onClick={loadMoreVersions}>加载更多版本</button>}
              {canWrite && detail.status === "active" && version && version.id === detail.active_version_id
                && version.candidate.kind === "memory" && (!editActive || editDraft?.versionId !== version.id) &&
                <button type="button" className={button} onClick={() => openEdit({
                  itemId: detail.id, versionId: version.id, expectedVersion: version.version,
                  title: version.item.title, content: version.candidate.content ?? "",
                })}>编辑正文（基于 v{version.version}）</button>}
              {version && detail.active_version_id && version.id !== detail.active_version_id &&
                <button type="button" className={button} onClick={() => setVersionId(detail.active_version_id)}>切到当前版本</button>}
              {canWrite && editActive && <button type="button" className={button} onClick={() => setEditDraft(null)}>取消编辑</button>}
              {canWrite && detail.status !== "retired" && detail.status !== "revoked" && !canUndoArchive(detail.id) &&
                <button type="button" className={button} disabled={undoBusy} onClick={() => void archiveItem(detail.id, detail.title).catch(() => {})}>下架知识</button>}
              {canWrite && canUndoArchive(detail.id) &&
                <button type="button" className={button} disabled={undoBusy} onClick={() => void undoArchive(detail.id).catch(() => {})}>撤销下架</button>}
              {canWrite && !canUndoArchive(detail.id) && detail.status === "retired" && detail.retirement?.restorable !== false &&
                <button type="button" className={button} disabled={undoBusy} onClick={() => void undoArchive(detail.id).catch(() => {})}>恢复生效</button>}
            </div>
            {version && detail.active_version_id && version.id !== detail.active_version_id &&
              <p className="mt-2 text-[12px] text-[var(--muted)]">正在查看历史版本 v{version.version}（编辑仅基于当前生效版本）。</p>}
            {editNotice && <p role="status" className="ds-inline-success mt-3">{editNotice}</p>}
            {editError && <p role="alert" className="ds-inline-alert mt-3">{editError}</p>}
            {itemActionNotice && <p role="status" className="ds-inline-success mt-3">{itemActionNotice}</p>}
            {itemActionError && <p role="alert" className="ds-inline-alert mt-3">{itemActionError}</p>}
            {createError && !createOpen && <p role="alert" className="ds-inline-alert mt-3">{createError}</p>}
            {canWrite && editActive && editDraft && <div className="ds-surface mt-3 space-y-2.5 p-4">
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
            </div>}
          </div>
          {version && <p className="text-[12px] text-[var(--muted)]">
            {versionLabel(version)} · {date(version.created_at)}
            {version.revision_reason ? ` · 修订原因：${version.revision_reason}` : ""}
          </p>}
          {version && (() => {
            const segments = splitStatSegments(usageLine(selectedVersionUsage), feedbackText(currentFeedbackState));
            return (
              <p className="ds-stat-strip">
                <span>本版本：</span>
                {segments.map((segment, index) => (
                  <span key={`${segment}-${index}`} className="inline-flex items-center">
                    {index > 0 && <span className="sr-only"> · </span>}
                    <span className={`ds-stat-pill ${statSegmentTone(segment)}`}>{segment}</span>
                  </span>
                ))}
              </p>
            );
          })()}
          {version && <VersionContent value={version} />}
          <details className={card}>
            <summary className="cursor-pointer text-sm font-medium text-[var(--text)]">提案与审查</summary>
            {detail.proposals.length === 0 && <p className="mt-3 text-xs text-[var(--muted)]">暂无提案记录</p>}
            {detail.proposals.map((entry) => <div key={entry.id} className="mt-3 border-t border-[var(--line)] pt-3 text-xs text-[var(--text)]">
              <div>{entry.action} · {entry.state} · 第 {entry.revision} 轮</div>
              <div className="mt-1 text-[var(--muted)]">{entry.reason}</div>
              <div className="mt-1 text-[var(--muted-soft)]">{date(entry.created_at)}</div>
            </div>)}
            {detail.evaluations.map((entry) => <div key={entry.id} className="mt-3 border-t border-[var(--line)] pt-3 text-xs text-[var(--text)]">
              <div>评测 / 审查 · {entry.kind} · {date(entry.created_at)}</div>
            </div>)}
          </details>
          <details className={card}>
            <summary className="cursor-pointer text-sm font-medium text-[var(--text)]">使用反馈</summary>
            {detail.usages.length === 0 && <p className="mt-3 text-xs text-[var(--muted)]">暂无使用记录</p>}
            {detail.usages.map((entry) => <div key={entry.id} className="mt-3 border-t border-[var(--line)] pt-3 text-xs text-[var(--text)]">
              <div>{entry.selector} · Job {short(entry.job_id)}</div>
              <div className="mt-1 text-[var(--muted)]">{entry.feedback_json ? "已记录反馈" : "尚无反馈"}</div>
              <div className="mt-1 text-[var(--muted-soft)]">{date(entry.created_at)}</div>
            </div>)}
          </details>
          {version && detail.kind === "skill" && <details className={card}>
            <summary className="cursor-pointer text-sm font-medium text-[var(--text)]">精确版本授权</summary>
            {grants.length === 0 && <p className="mt-3 text-xs text-[var(--muted)]">此版本没有跨项目授权；默认仅来源项目可见。</p>}
            {grants.map((entry) => <div key={entry.id} className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-3 text-xs text-[var(--text)]">
              <span className="break-all">{entry.grantee_project_id} · {entry.revoked_at ? "已撤销" : "有效"}</span>
              {canWrite && !entry.revoked_at && <button type="button" disabled={busy} className={button}
                onClick={() => act(() => projectKnowledgeApi.revokeGrant(projectId, entry.id))}>撤销授权</button>}
            </div>)}
            {canWrite && !version.revoked_at && <div className="mt-4 flex flex-wrap items-end gap-2">
              <div className="min-w-56 flex-1"><SearchableSelect ariaLabel="授权项目" value={granteeId}
                onChange={setGranteeId} placeholder="选择受权项目" options={granteeOptions} />
                <input aria-label="受权项目 UUID" value={granteeId} onChange={(event) => setGranteeId(event.target.value.trim())}
                  placeholder="或输入受权项目 UUID" className={`${field} mt-2 w-full`} />
              </div>
              <button type="button" disabled={busy || !uuid.test(granteeId)} className={button}
                onClick={() => act(() => projectKnowledgeApi.grant(projectId, detail.id, version.id, granteeId))}>授权此版本</button>
            </div>}
            {canWrite && !version.revoked_at && <div className="mt-4 flex flex-wrap gap-2 border-t border-[var(--line)] pt-3">
              <input aria-label="版本撤销原因" value={revokeReason} onChange={(event) => setRevokeReason(event.target.value)}
                placeholder="撤销此版本的原因" className={`${field} min-w-56 flex-1`} />
              <button type="button" disabled={busy || !revokeReason.trim()} className={button}
                onClick={() => act(() => projectKnowledgeApi.revokeVersion(projectId, detail.id, version.id, revokeReason.trim()))}>撤销版本</button>
            </div>}
            {actionError && <p role="alert" className="ds-field-error mt-3">{actionError}</p>}
          </details>}
        </>}
    </section>
  ) : null;

  return <div ref={scrollerRef} data-knowledge-scroller="true" className="h-full overflow-y-auto">
    <div className={`mx-auto flex w-full flex-col gap-4 px-5 py-5 ${selectedId ? "max-w-6xl" : "max-w-3xl"}`}>
    <div className="flex flex-wrap items-center gap-2">
      {selectedId && <button type="button" className={`${button} shrink-0`} onClick={closeItem}>返回目录</button>}
      <input aria-label="搜索知识" value={query} onChange={(event) => { setQuery(event.target.value); setOffset(0); }}
        placeholder="搜索标题" className={`${field} basis-full py-1.5 sm:basis-48 sm:flex-1`} />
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
      <button type="button" className={`${button} shrink-0`} onClick={() => setRefresh((value) => value + 1)}>刷新</button>
      {canWrite && <button type="button" className={`${button} shrink-0`} aria-expanded={createOpen}
        onClick={() => setCreateOpen(!createOpen)}>新建知识</button>}
    </div>
    {canWrite && createOpen && <div className="ds-surface shrink-0 space-y-2.5 p-4">
      <input aria-label="知识标题" value={draftTitle} onChange={(event) => setDraftTitle(event.target.value)}
        placeholder="标题" className={`${field} w-full`} />
      <p className="ds-field-hint">逻辑键由系统生成：{draftKey}</p>
      <textarea aria-label="知识正文" value={draftContent} rows={4}
        onChange={(event) => setDraftContent(event.target.value)}
        placeholder="正文（≤12288 字节）" className={`${field} ds-input-mono w-full text-xs`} />
      <button type="button" className="ds-primary-btn" disabled={createBusy || !draftTitle.trim()} onClick={() => submitCreate()}>
        {createBusy ? "提交中…" : "提交新建"}
      </button>
      {createError && <p role="alert" className="ds-field-error">{createError}</p>}
    </div>}
    {createNotice && <p role="status" className="ds-inline-success shrink-0">{createNotice}</p>}
      <SplitPane
        storageKey="deepsonar:knowledge-split"
        defaultRatio={38}
        minDesktopWidth={980}
        dividerLabel="调整知识目录与详情比例"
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
  </div>;
}
