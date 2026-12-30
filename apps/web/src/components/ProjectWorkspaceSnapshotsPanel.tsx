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
import { useCallback, useEffect, useState } from "react";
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
  workspaceSnapshotsApi,
  type ProjectWorkspaceSnapshotItem,
} from "../workspace-snapshots-api";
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

function snapshotStatusBadgeClass(status: WorkspaceSnapshotStatus): string {
  if (status === "active") return "text-emerald-600 dark:text-emerald-300 bg-emerald-500/10 ring-1 ring-emerald-500/25";
  if (status === "revoked") return "text-red-600 dark:text-red-300 bg-red-500/10 ring-1 ring-red-500/25";
  return "text-[var(--muted)] bg-[var(--surface-hover)] ring-1 ring-[var(--line)]";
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
  const canWrite = canAccessAnyScope(me, ["assets:write"]) && me?.actor?.role !== "viewer";

  const [kindFilter, setKindFilter] = useState<"" | WorkspaceSnapshotKind>("");
  const [statusFilter, setStatusFilter] = useState<"" | WorkspaceSnapshotStatus>("");
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<ProjectWorkspaceSnapshotItem[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ProjectWorkspaceSnapshotItem | null>(null);
  const [revokeReason, setRevokeReason] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);

  const hasFilters = Boolean(kindFilter || statusFilter);

  const reload = useCallback(() => setRefreshTick((v) => v + 1), []);

  const clearFilters = useCallback(() => {
    setKindFilter("");
    setStatusFilter("");
    setOffset(0);
  }, []);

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
        setAccessDenied(false);
        setItems(res.items);
        setTotal(res.total);
        setHasMore(res.has_more);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (isAccessDeniedError(err)) {
          setAccessDenied(true);
          setItems([]);
          setTotal(0);
          setHasMore(false);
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
  }, [projectId, kindFilter, statusFilter, offset, refreshTick]);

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
    setBusyId(item.id);
    setFeedback(null);
    try {
      await workspaceSnapshotsApi.archive(projectId, item.canvas_id, item.id);
      setFeedback({ tone: "ok", text: `已归档 v${item.snapshot_version}` });
      reload();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : "归档失败" });
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmRevoke() {
    if (!revokeTarget) return;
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

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <FilterBar
            label="筛选工作区快照"
            summary={<span>共 {total} 个快照</span>}
            onClear={hasFilters ? clearFilters : undefined}
          >
            <div className="w-44">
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
            </div>
            <div className="w-36">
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
            </div>
          </FilterBar>
        </div>
        <SecondaryButton type="button" onClick={reload} disabled={loading}>
          <RotateCw size={14} trigger="auto" />
          刷新
        </SecondaryButton>
      </div>

      {feedback && (
        <div
          role={feedback.tone === "err" ? "alert" : "status"}
          className={`rounded-xl px-3 py-2 text-[12px] ring-1 ${
            feedback.tone === "err"
              ? "bg-red-500/10 text-red-600 ring-red-500/25 dark:text-red-300"
              : "bg-emerald-500/10 text-emerald-700 ring-emerald-500/25 dark:text-emerald-300"
          }`}
        >
          {feedback.text}
        </div>
      )}

      {revokeTarget && (
        <div className="rounded-xl bg-[var(--surface)] p-4 ring-1 ring-[var(--line)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[13px] font-medium text-[var(--text-strong)]">
              撤销快照 v{revokeTarget.snapshot_version}（{WORKSPACE_SNAPSHOT_KIND_LABEL[revokeTarget.kind]}）
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={revokeReason}
                onChange={(e) => setRevokeReason(e.target.value)}
                placeholder="撤销原因（可选）"
                className="w-56 rounded-lg bg-[var(--bg)] px-2.5 py-1.5 text-[12px] text-[var(--text)] ring-1 ring-[var(--line)] outline-none focus:ring-[var(--accent)]"
              />
              <SecondaryButton
                type="button"
                onClick={handleConfirmRevoke}
                disabled={busyId === revokeTarget.id}
              >
                确认撤销
              </SecondaryButton>
              <SecondaryButton
                type="button"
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

      {loading ? (
        <PageSkeleton rows={4} />
      ) : error ? (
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
        <div className="overflow-x-auto rounded-2xl bg-[var(--surface)] ring-1 ring-[var(--line)]">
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
                        className={`inline-flex rounded-full px-2 py-0.5 text-[11px] ${snapshotStatusBadgeClass(item.status)}`}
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
                        {canWrite && active && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleArchive(item)}
                              disabled={isBusy}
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
                              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-red-600 ring-1 ring-red-500/30 transition-colors hover:bg-red-500/10 disabled:opacity-50 dark:text-red-300"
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
      )}

      {!loading && !error && total > PAGE_LIMIT && (
        <div className="flex items-center justify-between text-[12px] text-[var(--muted)]">
          <span>
            第 {offset + 1}–{Math.min(offset + items.length, total)} 条 / 共 {total} 条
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
