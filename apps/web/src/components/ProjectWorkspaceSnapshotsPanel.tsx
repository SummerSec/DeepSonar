import type {
  WorkspaceSnapshotKind,
  WorkspaceSnapshotStatus,
} from "@deepsonar/shared-types";
import {
  Archive,
  Ban,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  RotateCw,
} from "kubai-icons-react";
import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../auth";
import { canAccessAnyScope } from "../permissions";
import { SearchableSelect } from "../SearchableSelect";
import { EmptyState, PageSkeleton, SecondaryButton, formatTime } from "../ui";
import {
  WORKSPACE_SNAPSHOT_KIND_LABEL,
  WORKSPACE_SNAPSHOT_ORIGIN_LABEL,
  WORKSPACE_SNAPSHOT_STATUS_LABEL,
  WorkspaceSnapshotHttpError,
  formatSnapshotBytes,
  snapshotArchivePrompt,
  snapshotRetentionLabel,
  workspaceSnapshotsApi,
  type ProjectWorkspaceSnapshotItem,
} from "../workspace-snapshots-api";
import { useConfirmDialog } from "./ConfirmDialog";
import { FilterBar } from "./FilterBar";

const PAGE_LIMIT = 20;

const KIND_OPTIONS = [
  { value: "source_baseline", label: WORKSPACE_SNAPSHOT_KIND_LABEL.source_baseline },
  { value: "build_and_index_cache", label: WORKSPACE_SNAPSHOT_KIND_LABEL.build_and_index_cache },
  { value: "analysis_context", label: WORKSPACE_SNAPSHOT_KIND_LABEL.analysis_context },
] as const;

const STATUS_OPTIONS = [
  { value: "active", label: WORKSPACE_SNAPSHOT_STATUS_LABEL.active },
  { value: "archived", label: WORKSPACE_SNAPSHOT_STATUS_LABEL.archived },
  { value: "revoked", label: WORKSPACE_SNAPSHOT_STATUS_LABEL.revoked },
] as const;

function snapshotStatusBadgeStyle(status: WorkspaceSnapshotStatus): CSSProperties {
  if (status === "active") {
    return {
      color: "var(--badge-success)",
      background: "color-mix(in srgb, var(--badge-success) 14%, transparent)",
      borderColor: "color-mix(in srgb, var(--badge-success) 32%, transparent)",
    };
  }
  if (status === "revoked") {
    return {
      color: "var(--badge-failed)",
      background: "color-mix(in srgb, var(--badge-failed) 14%, transparent)",
      borderColor: "color-mix(in srgb, var(--badge-failed) 32%, transparent)",
    };
  }
  return {
    color: "var(--muted)",
    background: "var(--surface-hover)",
    borderColor: "var(--line)",
  };
}

function isAccessDeniedError(error: unknown): boolean {
  if (error instanceof WorkspaceSnapshotHttpError) {
    return error.status === 401 || error.status === 403;
  }
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return false;
}

export interface ProjectWorkspaceSnapshotsPanelProps {
  projectId: string;
}

export function ProjectWorkspaceSnapshotsPanel({ projectId }: ProjectWorkspaceSnapshotsPanelProps) {
  const { me } = useAuth();
  const confirm = useConfirmDialog();
  const canWrite = canAccessAnyScope(me, ["assets:write"]) && me?.actor?.role !== "viewer";

  const [kindFilter, setKindFilter] = useState<"" | WorkspaceSnapshotKind>("");
  const [statusFilter, setStatusFilter] = useState<"" | WorkspaceSnapshotStatus>("");
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<ProjectWorkspaceSnapshotItem[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loadedQueryKey, setLoadedQueryKey] = useState<string | null>(null);
  const [loadedOffset, setLoadedOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ProjectWorkspaceSnapshotItem | null>(null);
  const [revokeReason, setRevokeReason] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);

  const hasFilters = Boolean(kindFilter || statusFilter);
  const currentQueryKey = JSON.stringify({ projectId, kindFilter, statusFilter, offset });
  const isStaleQuery = loadedQueryKey !== currentQueryKey;
  const hasCurrentData = hasLoaded && !isStaleQuery;

  const reload = useCallback(() => setRefreshTick((v) => v + 1), []);

  const clearFilters = useCallback(() => {
    setKindFilter("");
    setStatusFilter("");
    setOffset(0);
  }, []);

  useEffect(() => {
    if (!canWrite) {
      setRevokeTarget(null);
      setRevokeReason("");
    }
  }, [canWrite, projectId]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    workspaceSnapshotsApi
      .listByProject(
        projectId,
        {
          kind: kindFilter || undefined,
          status: statusFilter || undefined,
          limit: PAGE_LIMIT,
          offset,
        },
        controller.signal,
      )
      .then((res) => {
        if (controller.signal.aborted) return;
        if (res.total > 0 && res.items.length === 0 && offset > 0) {
          const lastOffset = Math.max(0, Math.floor((res.total - 1) / PAGE_LIMIT) * PAGE_LIMIT);
          if (lastOffset !== offset) {
            setOffset(lastOffset);
            return;
          }
        }
        setAccessDenied(false);
        setItems(res.items);
        setTotal(res.total);
        setHasMore(res.has_more);
        setHasLoaded(true);
        setLoadedQueryKey(currentQueryKey);
        setLoadedOffset(offset);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (isAccessDeniedError(err)) {
          setAccessDenied(true);
          setItems([]);
          setTotal(0);
          setHasMore(false);
          setHasLoaded(false);
          setLoadedQueryKey(null);
          setLoadedOffset(0);
          setError(null);
          return;
        }
        setAccessDenied(false);
        setError(err instanceof Error ? err.message : "工作区快照列表加载失败");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [projectId, kindFilter, statusFilter, offset, refreshTick, currentQueryKey]);

  async function handleDownload(item: ProjectWorkspaceSnapshotItem) {
    setBusyId(item.id);
    setFeedback(null);
    try {
      await workspaceSnapshotsApi.downloadArchive(projectId, item.canvas_id, item);
      setFeedback({ tone: "ok", text: `已开始下载 v${item.snapshot_version} 归档` });
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : "归档下载失败" });
    } finally {
      setBusyId(null);
    }
  }

  async function handleArchive(item: ProjectWorkspaceSnapshotItem) {
    if (!await confirm(snapshotArchivePrompt(item))) return;
    setBusyId(item.id);
    setFeedback(null);
    try {
      await workspaceSnapshotsApi.archive(projectId, item.canvas_id, item.id);
      if (revokeTarget?.id === item.id) {
        setRevokeTarget(null);
        setRevokeReason("");
      }
      setFeedback({ tone: "ok", text: `已归档 v${item.snapshot_version}，${snapshotRetentionLabel(item)}。` });
      reload();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : "归档失败" });
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmRevoke() {
    if (!revokeTarget || !canWrite) return;
    setBusyId(revokeTarget.id);
    setFeedback(null);
    try {
      await workspaceSnapshotsApi.revoke(
        projectId,
        revokeTarget.canvas_id,
        revokeTarget.id,
        revokeReason,
      );
      setFeedback({ tone: "ok", text: `已撤销 v${revokeTarget.snapshot_version}` });
      setRevokeTarget(null);
      setRevokeReason("");
      reload();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : "撤销失败" });
    } finally {
      setBusyId(null);
    }
  }

  if (accessDenied) {
    return (
      <EmptyState
        title="无权查看工作区快照"
        hint="需要 assets:read 权限。"
      />
    );
  }

  const filterSummary = !hasCurrentData
    ? (error ? "加载失败" : "正在加载…")
    : `共 ${total} 个快照`;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1">
          <FilterBar
            label="筛选工作区快照"
            summary={<span>{filterSummary}</span>}
            onClear={hasFilters ? clearFilters : undefined}
          >
            <label className="filter-control">
              <span>快照类别</span>
              <SearchableSelect
                ariaLabel="快照类别"
                placeholder="全部类别"
                value={kindFilter}
                onChange={(v) => {
                  setKindFilter(v as "" | WorkspaceSnapshotKind);
                  setOffset(0);
                }}
                options={[...KIND_OPTIONS]}
                searchable={false}
                clearable
              />
            </label>
            <label className="filter-control">
              <span>快照状态</span>
              <SearchableSelect
                ariaLabel="快照状态"
                placeholder="全部状态"
                value={statusFilter}
                onChange={(v) => {
                  setStatusFilter(v as "" | WorkspaceSnapshotStatus);
                  setOffset(0);
                }}
                options={[...STATUS_OPTIONS]}
                searchable={false}
                clearable
              />
            </label>
          </FilterBar>
        </div>
        <div className="mb-4 shrink-0">
          <SecondaryButton type="button" className="min-h-[44px]" onClick={reload} disabled={loading}>
            <RotateCw size={14} trigger="auto" />
            刷新
          </SecondaryButton>
        </div>
      </div>

      {feedback && (
        <div
          role={feedback.tone === "err" ? "alert" : "status"}
          className="rounded-xl border px-3 py-2 text-[12px]"
          style={
            feedback.tone === "err"
              ? {
                background: "var(--toast-error-bg)",
                color: "var(--toast-error-fg)",
                borderColor: "var(--toast-error-border)",
              }
              : {
                background: "var(--toast-ok-bg)",
                color: "var(--toast-ok-fg)",
                borderColor: "var(--toast-ok-border)",
              }
          }
        >
          {feedback.text}
        </div>
      )}

      {hasCurrentData && error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[12px]"
          style={{
            background: "var(--toast-error-bg)",
            color: "var(--toast-error-fg)",
            borderColor: "var(--toast-error-border)",
          }}
        >
          <span>刷新失败：{error}</span>
          <SecondaryButton type="button" onClick={reload}>
            重试
          </SecondaryButton>
        </div>
      )}

      {canWrite && revokeTarget && (
        <div className="ds-surface p-4">
          <div className="space-y-3">
            <div>
              <div className="text-[13px] font-medium text-[var(--text-strong)]">
                撤销快照 v{revokeTarget.snapshot_version}（{WORKSPACE_SNAPSHOT_KIND_LABEL[revokeTarget.kind]}）
              </div>
              <p className="mt-1 text-[12px] text-[var(--muted)]">
                撤销操作不可恢复，将立即停止新任务挂载与归档下载，已运行的任务继续至结束。
              </p>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex min-w-[220px] flex-1 flex-col gap-1 text-[12px] text-[var(--muted)]">
                <span>撤销原因（可选）</span>
                <input
                  type="text"
                  aria-label="撤销原因"
                  value={revokeReason}
                  onChange={(e) => setRevokeReason(e.target.value)}
                  placeholder="输入撤销原因"
                  className="min-h-[44px] w-full rounded-lg bg-[var(--surface-control)] px-3 text-[13px] text-[var(--text-strong)] ring-1 ring-[var(--line)] outline-none focus:ring-[var(--accent)]"
                />
              </label>
              <SecondaryButton
                type="button"
                className="min-h-[44px]"
                onClick={handleConfirmRevoke}
                disabled={busyId === revokeTarget.id}
              >
                确认撤销
              </SecondaryButton>
              <SecondaryButton
                type="button"
                className="min-h-[44px]"
                onClick={() => {
                  setRevokeTarget(null);
                  setRevokeReason("");
                }}
              >
                取消
              </SecondaryButton>
            </div>
          </div>
        </div>
      )}

      {(!hasLoaded && loading) || (isStaleQuery && loading) ? (
        <PageSkeleton rows={4} />
      ) : (!hasCurrentData && error) ? (
        <EmptyState
          title="工作区快照加载失败"
          hint={error}
          action={
            <SecondaryButton type="button" onClick={reload}>
              重试
            </SecondaryButton>
          }
        />
      ) : items.length === 0 ? (
        <EmptyState
          title={hasFilters ? "当前筛选无匹配快照" : "暂无工作区快照"}
          action={
            hasFilters ? (
              <SecondaryButton type="button" onClick={clearFilters}>
                清空筛选
              </SecondaryButton>
            ) : undefined
          }
        />
      ) : (
        <div className="ds-surface">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] border-collapse text-left">
            <thead>
              <tr className="border-b border-[var(--line)] text-[11px] font-medium text-[var(--muted)]">
                <th className="px-4 py-3">快照</th>
                <th className="px-4 py-3">来源任务</th>
                <th className="px-4 py-3">状态</th>
                <th className="px-4 py-3">体积 / 文件</th>
                <th className="px-4 py-3">引用</th>
                <th className="px-4 py-3">创建时间</th>
                <th className="px-4 py-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--line)] text-[13px] text-[var(--text)]">
              {items.map((item) => {
                const isBusy = busyId === item.id;
                const active = item.status === "active";
                return (
                  <tr key={item.id} className="transition-colors hover:bg-[var(--surface-hover)]">
                    <td className="px-4 py-3 align-top">
                      <div className="font-medium text-[var(--text-strong)]">
                        {WORKSPACE_SNAPSHOT_KIND_LABEL[item.kind]} · v{item.snapshot_version}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-[var(--muted)]">
                        {item.content_sha256.slice(0, 12)} · {WORKSPACE_SNAPSHOT_ORIGIN_LABEL[item.origin]}
                      </div>
                    </td>
                    <td className="px-4 py-3 align-top">
                      <Link
                        to={`/projects/${projectId}/tasks/${encodeURIComponent(item.canvas_id)}`}
                        className="inline-flex items-center gap-1 text-[var(--text)] hover:text-[var(--accent)] hover:underline"
                      >
                        <span className="max-w-[200px] truncate">
                          {item.canvas_title?.trim() || item.canvas_id}
                        </span>
                        <ExternalLink size={12} trigger="auto" />
                      </Link>
                    </td>
                    <td className="px-4 py-3 align-top">
                      <span
                        className="inline-flex rounded-full border px-2 py-0.5 text-[11px]"
                        style={snapshotStatusBadgeStyle(item.status)}
                      >
                        {WORKSPACE_SNAPSHOT_STATUS_LABEL[item.status]}
                      </span>
                    </td>
                    <td className="px-4 py-3 align-top text-[12px] text-[var(--muted)]">
                      <div>{formatSnapshotBytes(item.archive_bytes)}</div>
                      <div>{item.file_count} 个文件</div>
                    </td>
                    <td className="px-4 py-3 align-top text-[12px] text-[var(--muted)]">
                      <div>活跃 {item.active_ref_count}</div>
                      <div>累计 {item.total_ref_count}</div>
                    </td>
                    <td className="px-4 py-3 align-top text-[12px] text-[var(--muted)]">
                      {formatTime(item.created_at)}
                    </td>
                    <td className="px-4 py-3 align-top">
                      <div className="flex items-center justify-end gap-1.5">
                        {active && (
                          <button
                            type="button"
                            onClick={() => handleDownload(item)}
                            disabled={isBusy}
                            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-[var(--text)] ring-1 ring-[var(--line)] transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
                          >
                            <Download size={13} trigger="auto" />
                            下载
                          </button>
                        )}
                        {!active && <span className="text-[12px] text-[var(--muted)]">{snapshotRetentionLabel(item)}</span>}
                        {canWrite && active && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleArchive(item)}
                              disabled={isBusy || item.active_ref_count > 0}
                              title={item.active_ref_count > 0 ? "有作业正在使用，暂时无法归档" : undefined}
                              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-[var(--text)] ring-1 ring-[var(--line)] transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
                            >
                              <Archive size={13} trigger="auto" />
                              归档
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setRevokeTarget(item);
                                setRevokeReason("");
                              }}
                              disabled={isBusy}
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--toast-error-border)] px-2 py-1 text-[12px] text-[var(--badge-failed)] transition-colors hover:bg-[var(--toast-error-bg)] disabled:opacity-50"
                            >
                              <Ban size={13} trigger="auto" />
                              撤销
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {hasCurrentData && total > PAGE_LIMIT && (
        <div className="flex items-center justify-between text-[12px] text-[var(--muted)]">
          <span>
            第 {loadedOffset + 1}–{Math.min(loadedOffset + items.length, total)} 条 / 共 {total} 条
          </span>
          <div className="flex items-center gap-2">
            <SecondaryButton
              type="button"
              onClick={() => setOffset((v) => Math.max(0, v - PAGE_LIMIT))}
              disabled={offset === 0 || loading || isStaleQuery}
            >
              <ChevronLeft size={13} trigger="auto" />
              上一页
            </SecondaryButton>
            <SecondaryButton
              type="button"
              onClick={() => setOffset((v) => v + PAGE_LIMIT)}
              disabled={!hasMore || loading || isStaleQuery}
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
