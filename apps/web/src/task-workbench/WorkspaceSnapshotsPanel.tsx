import type { WorkspaceSnapshotKind } from "@deepsonar/shared-types";
import { useCallback, useEffect, useState } from "react";
import { DataTable, EmptyState, formatTime, relativeTime, tdCls, thCls } from "../ui";
import {
  WORKSPACE_SNAPSHOT_KIND_LABEL,
  WORKSPACE_SNAPSHOT_ORIGIN_LABEL,
  WORKSPACE_SNAPSHOT_STATUS_LABEL,
  formatSnapshotBytes,
  snapshotArchivePrompt,
  snapshotRetentionLabel,
  workspaceSnapshotsApi,
  type WorkspaceSnapshotItem,
} from "../workspace-snapshots-api";
import { useConfirmDialog } from "../components/ConfirmDialog";

const KIND_FILTERS: ReadonlyArray<{ key: "all" | WorkspaceSnapshotKind; label: string }> = [
  { key: "all", label: "全部类别" },
  { key: "source_baseline", label: WORKSPACE_SNAPSHOT_KIND_LABEL.source_baseline },
  { key: "build_and_index_cache", label: WORKSPACE_SNAPSHOT_KIND_LABEL.build_and_index_cache },
  { key: "analysis_context", label: WORKSPACE_SNAPSHOT_KIND_LABEL.analysis_context },
];

function statusTone(status: WorkspaceSnapshotItem["status"]): string {
  if (status === "active") return "bg-emerald-500/15 text-emerald-300 ring-emerald-400/30";
  if (status === "revoked") return "bg-red-500/15 text-red-300 ring-red-400/30";
  return "bg-zinc-500/15 text-zinc-400 ring-zinc-500/30";
}

export interface TaskJobsSubTabsProps {
  active: "runs" | "snapshots";
  onChange: (next: "runs" | "snapshots") => void;
}

export function TaskJobsSubTabs({ active, onChange }: TaskJobsSubTabsProps) {
  return (
    <div className="mb-4 flex items-center gap-2">
      <button
        type="button"
        onClick={() => onChange("runs")}
        className={`rounded-full px-3 py-1 text-[11px] ${active === "runs" ? "theme-chip text-zinc-100" : "text-zinc-500 hover:text-zinc-300"}`}
      >
        运行记录
      </button>
      <button
        type="button"
        onClick={() => onChange("snapshots")}
        className={`rounded-full px-3 py-1 text-[11px] ${active === "snapshots" ? "theme-chip text-zinc-100" : "text-zinc-500 hover:text-zinc-300"}`}
      >
        工作区快照
      </button>
    </div>
  );
}

export interface WorkspaceSnapshotsPanelProps {
  projectId: string;
  canvasId: string;
  onOpenJob?: (jobId: string) => void;
}

export function WorkspaceSnapshotsPanel({ projectId, canvasId, onOpenJob }: WorkspaceSnapshotsPanelProps) {
  const [kindFilter, setKindFilter] = useState<"all" | WorkspaceSnapshotKind>("all");
  const [includeInactive, setIncludeInactive] = useState(true);
  const confirm = useConfirmDialog();
  const [items, setItems] = useState<WorkspaceSnapshotItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<WorkspaceSnapshotItem | null>(null);
  const [revokeReason, setRevokeReason] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);

  const reload = useCallback(() => setRefreshTick((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    workspaceSnapshotsApi
      .list(
        projectId,
        canvasId,
        {
          kind: kindFilter === "all" ? undefined : kindFilter,
          includeInactive,
          limit: 100,
        },
        controller.signal,
      )
      .then((response) => {
        if (!controller.signal.aborted) {
          setItems(response.items);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "工作区快照加载失败");
        setLoading(false);
      });
    return () => controller.abort();
  }, [projectId, canvasId, kindFilter, includeInactive, refreshTick]);

  const handleArchive = async (item: WorkspaceSnapshotItem) => {
    if (!await confirm(snapshotArchivePrompt(item))) return;
    setBusyId(item.id);
    setFeedback(null);
    try {
      await workspaceSnapshotsApi.archive(projectId, canvasId, item.id);
      setFeedback({
        tone: "ok",
        text: `已归档 ${WORKSPACE_SNAPSHOT_KIND_LABEL[item.kind]} v${item.snapshot_version}，${snapshotRetentionLabel(item)}。`,
      });
      reload();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : "归档失败" });
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget) return;
    setBusyId(revokeTarget.id);
    setFeedback(null);
    try {
      const result = await workspaceSnapshotsApi.revoke(projectId, canvasId, revokeTarget.id, revokeReason);
      setFeedback({
        tone: "ok",
        text:
          `已撤销 ${WORKSPACE_SNAPSHOT_KIND_LABEL[revokeTarget.kind]} v${revokeTarget.snapshot_version}：` +
          `新冻结、待启动挂载与归档下载已阻断；当前活跃引用 ${result.active_ref_count} 个（已运行 Job 读入副本不可收回）。`,
      });
      setRevokeTarget(null);
      setRevokeReason("");
      reload();
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : "撤销失败" });
    } finally {
      setBusyId(null);
    }
  };

  const handleDownload = async (item: WorkspaceSnapshotItem) => {
    setBusyId(item.id);
    setFeedback(null);
    try {
      await workspaceSnapshotsApi.downloadArchive(projectId, canvasId, item);
    } catch (err) {
      setFeedback({ tone: "err", text: err instanceof Error ? err.message : "下载失败" });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="工作区快照类别筛选">
          {KIND_FILTERS.map((entry) => (
            <button
              key={entry.key}
              type="button"
              onClick={() => setKindFilter(entry.key)}
              className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                kindFilter === entry.key
                  ? "theme-chip text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-300"
              }`}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-3">
          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-zinc-400">
            <input
              type="checkbox"
              checked={includeInactive}
              onChange={(event) => setIncludeInactive(event.target.checked)}
              className="accent-acc-400"
            />
            显示归档与撤销记录
          </label>
          <button
            type="button"
            onClick={reload}
            className="rounded-md bg-white/[.05] px-2.5 py-1 text-[11px] text-zinc-300 ring-1 ring-white/[.08] hover:bg-white/[.08]"
          >
            刷新
          </button>
        </div>
      </div>

      {feedback && (
        <div
          role="status"
          className={`rounded-lg px-3 py-2 text-[12px] ring-1 ${
            feedback.tone === "ok"
              ? "bg-emerald-500/10 text-emerald-200 ring-emerald-400/25"
              : "bg-red-500/10 text-red-200 ring-red-400/25"
          }`}
        >
          {feedback.text}
        </div>
      )}

      {revokeTarget && (
        <div
          role="region"
          aria-label="撤销工作区快照确认"
          className="rounded-xl border border-red-500/30 bg-red-950/20 p-4 text-[12px] text-zinc-200"
        >
          <div className="font-medium text-red-200">
            确认撤销 {WORKSPACE_SNAPSHOT_KIND_LABEL[revokeTarget.kind]} v{revokeTarget.snapshot_version}？
          </div>
          <p className="mt-1 text-[11px] leading-5 text-zinc-400">
            撤销后不可恢复：将立即阻断新 Job 冻结、待启动沙箱挂载与归档正文下载。若仍有运行中 Job 已挂载该快照（当前活跃引用 {revokeTarget.active_ref_count} 个），平台无法收回其已读副本。
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={revokeReason}
              onChange={(event) => setRevokeReason(event.target.value)}
              placeholder="撤销原因（选填，例如：凭据排查或基线作废）"
              className="theme-input-surface min-w-[240px] flex-1 border px-3 py-1.5 text-[12px] text-zinc-200 outline-none placeholder:text-zinc-600"
            />
            <button
              type="button"
              disabled={busyId === revokeTarget.id}
              onClick={() => void handleConfirmRevoke()}
              className="rounded-md bg-red-500/20 px-3 py-1.5 text-[11px] font-medium text-red-200 ring-1 ring-red-400/40 hover:bg-red-500/30 disabled:opacity-50"
            >
              {busyId === revokeTarget.id ? "撤销中…" : "确认撤销"}
            </button>
            <button
              type="button"
              disabled={busyId === revokeTarget.id}
              onClick={() => {
                setRevokeTarget(null);
                setRevokeReason("");
              }}
              className="rounded-md bg-white/[.05] px-3 py-1.5 text-[11px] text-zinc-300 ring-1 ring-white/[.08] hover:bg-white/[.1]"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {error ? (
        <EmptyState
          title="工作区快照加载失败"
          hint={error}
          action={
            <button
              type="button"
              onClick={reload}
              className="rounded-md bg-white/[.06] px-3 py-1.5 text-[11px] text-zinc-300 ring-1 ring-white/[.1]"
            >
              重新加载
            </button>
          }
        />
      ) : loading ? (
        <div className="p-8 text-center font-mono text-[12px] text-zinc-600">正在加载工作区快照…</div>
      ) : items.length === 0 ? (
        <EmptyState
          title="本任务暂无工作区快照"
          hint="前置 Worker 发布只读快照或人工上传基线后，将在这里展示版本、摘要与下游引用。"
        />
      ) : (
        <DataTable>
          <table className="w-full min-w-[880px]">
            <thead>
              <tr>
                <th className={thCls}>类别与版本</th>
                <th className={thCls}>状态</th>
                <th className={thCls}>体积 / 文件</th>
                <th className={thCls}>摘要与挂载路径</th>
                <th className={thCls}>来源</th>
                <th className={thCls}>下游引用</th>
                <th className={thCls}>时间</th>
                <th className={thCls}>操作</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const isBusy = busyId === item.id;
                const canArchive = item.status === "active" && item.active_ref_count === 0;
                return (
                  <tr key={item.id} className="transition-colors hover:bg-ink-850/60">
                    <td className={tdCls}>
                      <div className="font-medium text-zinc-100">
                        {WORKSPACE_SNAPSHOT_KIND_LABEL[item.kind]} · v{item.snapshot_version}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-zinc-500">{item.kind}</div>
                    </td>
                    <td className={tdCls}>
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 text-[11px] ring-1 ${statusTone(item.status)}`}
                      >
                        {WORKSPACE_SNAPSHOT_STATUS_LABEL[item.status]}
                      </span>
                      {item.revoked_reason && (
                        <div className="mt-1 max-w-[160px] truncate text-[11px] text-red-300/80" title={item.revoked_reason}>
                          {item.revoked_reason}
                        </div>
                      )}
                    </td>
                    <td className={`${tdCls} font-mono text-[12px] text-zinc-300`}>
                      <div>归档 {formatSnapshotBytes(item.archive_bytes)}</div>
                      <div className="text-[11px] text-zinc-500">
                        解压 {formatSnapshotBytes(item.unpacked_bytes)} · {item.file_count} 文件
                      </div>
                    </td>
                    <td className={`${tdCls} font-mono text-[11px] text-zinc-400`}>
                      <div title={item.content_sha256}>sha256:{item.content_sha256.slice(0, 12)}</div>
                      <div className="mt-0.5 max-w-[240px] truncate text-zinc-500" title={item.mount_path}>
                        {item.mount_path}
                      </div>
                    </td>
                    <td className={`${tdCls} text-[12px] text-zinc-300`}>
                      <div>{WORKSPACE_SNAPSHOT_ORIGIN_LABEL[item.origin]}</div>
                      <div className="mt-0.5 font-mono text-[11px] text-zinc-500">
                        {item.created_by_job_id && onOpenJob ? (
                          <button
                            type="button"
                            onClick={() => onOpenJob(item.created_by_job_id!)}
                            className="text-acc-300 hover:underline"
                          >
                            Job {item.created_by_job_id.slice(0, 8)}
                          </button>
                        ) : (
                          item.created_by
                        )}
                      </div>
                    </td>
                    <td className={`${tdCls} font-mono text-[12px] text-zinc-300`}>
                      <div>活跃 {item.active_ref_count}</div>
                      <div className="text-[11px] text-zinc-500">累计 {item.total_ref_count} Job</div>
                    </td>
                    <td className={`${tdCls} font-mono text-[12px] text-zinc-500`} title={formatTime(item.created_at)}>
                      {relativeTime(item.created_at)}
                    </td>
                    <td className={tdCls}>
                      {item.status === "active" ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDownload(item)}
                            className="rounded-md bg-white/[.05] px-2 py-1 text-[11px] text-zinc-300 ring-1 ring-white/[.08] hover:bg-white/[.1] disabled:opacity-50"
                          >
                            下载
                          </button>
                          <button
                            type="button"
                            disabled={isBusy || !canArchive}
                            title={canArchive ? "归档此快照" : "有作业正在使用，暂时无法归档"}
                            onClick={() => void handleArchive(item)}
                            className="rounded-md bg-white/[.05] px-2 py-1 text-[11px] text-zinc-300 ring-1 ring-white/[.08] hover:bg-white/[.1] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            归档
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setRevokeTarget(item);
                              setRevokeReason("");
                            }}
                            className="rounded-md bg-red-500/15 px-2 py-1 text-[11px] text-red-300 ring-1 ring-red-400/30 hover:bg-red-500/25 disabled:opacity-50"
                          >
                            撤销
                          </button>
                        </div>
                      ) : (
                        <span className="text-[11px] text-[var(--muted)]">{snapshotRetentionLabel(item)}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </DataTable>
      )}
    </div>
  );
}
