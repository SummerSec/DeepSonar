import type { RuntimeImagePullItem, RuntimeImagePullTask, RuntimeImageStatusEntry } from "./api";

export function pullPurposeLabel(purpose?: string): string {
  if (!purpose) return "镜像准备";
  if (purpose.startsWith("project_binding:")) return "项目启用";
  if (purpose.startsWith("registry_channel:")) return "仓库通道切换";
  if (purpose === "admin_bulk") return "注册表预热";
  if (purpose === "admin_targeted") return "定向恢复";
  return purpose;
}

export function pullItemStatusLabel(status: RuntimeImagePullItem["status"] | RuntimeImagePullTask["status"]): string {
  if (status === "queued") return "排队";
  if (status === "running") return "拉取中";
  if (status === "succeeded") return "成功";
  if (status === "failed") return "失败";
  if (status === "interrupted") return "已中断";
  return "空闲";
}

export function pullCounts(task: Pick<RuntimeImagePullTask, "total" | "completed" | "succeeded" | "failed" | "items">): {
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
} {
  const succeeded = task.succeeded ?? task.items.filter((item) => item.status === "succeeded").length;
  const failed = task.failed ?? task.items.filter((item) => item.status === "failed").length;
  return {
    total: task.total,
    completed: task.completed,
    succeeded,
    failed,
  };
}

export function pullHeadline(task: RuntimeImagePullTask): string {
  const counts = pullCounts(task);
  if (task.status === "succeeded") return `拉取完成（${counts.succeeded}/${counts.total} 成功），可再次启用`;
  if (task.status === "failed") {
    return `拉取完成：成功 ${counts.succeeded} / 失败 ${counts.failed} / 共 ${counts.total}`;
  }
  if (task.status === "interrupted") return "拉取被 Scheduler 重启中断，可重新拉取";
  if (task.status === "queued" || task.status === "running") {
    return `拉取进度 ${counts.completed}/${counts.total}（成功 ${counts.succeeded} · 失败 ${counts.failed}）`;
  }
  return "暂无拉取任务";
}

export function readinessLabel(readiness: string | undefined): string {
  if (readiness === "ready") return "就绪";
  if (readiness === "preparing") return "准备中";
  if (readiness === "unavailable") return "未就绪";
  if (readiness === "error") return "失败";
  return "未知";
}

export function shortImageRef(ref: string): string {
  const match = ref.match(/@sha256:([a-fA-F0-9]+)/);
  if (match) return `sha256:${match[1].slice(0, 12)}`;
  return ref.length > 52 ? `${ref.slice(0, 28)}…${ref.slice(-12)}` : ref;
}

export function formatPullElapsed(startedAt: string | null, finishedAt: string | null, nowMs = Date.now()): string | null {
  if (!startedAt) return null;
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return null;
  const end = finishedAt ? Date.parse(finishedAt) : nowMs;
  if (!Number.isFinite(end)) return null;
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

export function isRuntimeImagePullBusyError(message: string): boolean {
  return /runtime_image_preparation_busy|already running/i.test(message);
}

export function preferredPullItem<T extends { image_key: string; status: string }>(
  items: readonly T[],
  imageKey: string,
): T | undefined {
  const matches = items.filter((row) => row.image_key === imageKey);
  return matches.find((row) => row.status !== "failed") ?? matches[0];
}

export function shouldKeepPollingPullStatus(
  status: RuntimeImagePullTask["status"] | undefined,
  pendingCount: number,
): boolean {
  if (status === "queued" || status === "running") return true;
  return pendingCount > 0;
}

export function projectBindingDeferredNotice(imageName: string): string {
  return `已加入拉取队列：${imageName}；绑定尚未保存，该项就绪后会自动启用`;
}

export function projectBindingQueuedNotice(imageName: string, task: RuntimeImagePullTask | null): string {
  if (!task || task.status === "idle") return `已加入拉取队列：${imageName}`;
  return `已加入拉取队列：${imageName}（${task.completed}/${task.total}）`;
}

export function registryChannelDeferredNotice(channelLabel: string, total: number): string {
  return `正在后台准备 ${channelLabel} 的 ${total} 个镜像；当前通道未切换，完成后会自动保存`;
}

export function registryChannelBusyNotice(task: RuntimeImagePullTask | null): string {
  if (!task || task.status === "idle") {
    return "当前已有镜像拉取任务在运行，完成后会自动切换通道";
  }
  return `当前拉取任务未完成（${pullPurposeLabel(task.purpose)} ${task.completed}/${task.total}），完成后会自动切换通道`;
}

export function registryChannelSelectValue(
  pendingChannel: string | null | undefined,
  selectedChannel: string | null | undefined,
): string {
  return pendingChannel || selectedChannel || "";
}

export function isRegistryChannelSwitchLocked(
  pendingChannel: string | null | undefined,
  pullStatus: Pick<RuntimeImagePullTask, "status"> | null | undefined,
  busy: string | null | undefined,
): boolean {
  if (busy === "registry-channel") return true;
  if (!pendingChannel) return false;
  return pullStatus?.status === "queued" || pullStatus?.status === "running";
}

function extractImmutableDigest(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const match = ref.match(/(sha256:[a-fA-F0-9]{64})/);
  return match ? match[1].toLowerCase() : null;
}

export interface PullTaskCatalogAlignment {
  /** 历史终态拉取记录中至少有一项摘要落后于当前目录最新摘要。 */
  isStaleForCurrentCatalog: boolean;
  /** 摘要已落后于当前目录的条目数。 */
  outdatedItemCount: number;
  /** 当前目录仍处于未就绪（unavailable）的镜像数。 */
  unpulledCurrentCount: number;
  /** 已落后于当前目录摘要的 image_key 集合。 */
  outdatedByKey: ReadonlySet<string>;
}

export function evaluatePullTaskCatalogAlignment(
  task: Pick<RuntimeImagePullTask, "status" | "items"> | null | undefined,
  imageStatus: readonly Pick<RuntimeImageStatusEntry, "image_key" | "immutable_ref" | "readiness">[] | undefined,
): PullTaskCatalogAlignment {
  const outdatedByKey = new Set<string>();
  if (!task || !imageStatus || imageStatus.length === 0) {
    return { isStaleForCurrentCatalog: false, outdatedItemCount: 0, unpulledCurrentCount: 0, outdatedByKey };
  }
  const currentByKey = new Map<string, Pick<RuntimeImageStatusEntry, "image_key" | "immutable_ref" | "readiness">>();
  let unpulledCurrentCount = 0;
  for (const entry of imageStatus) {
    currentByKey.set(entry.image_key, entry);
    if (entry.readiness === "unavailable") unpulledCurrentCount += 1;
  }
  const terminal = task.status === "succeeded" || task.status === "failed" || task.status === "interrupted";
  if (!terminal) {
    return { isStaleForCurrentCatalog: false, outdatedItemCount: 0, unpulledCurrentCount, outdatedByKey };
  }
  let outdatedItemCount = 0;
  for (const item of task.items) {
    const current = currentByKey.get(item.image_key);
    const currentDigest = extractImmutableDigest(current?.immutable_ref);
    const itemDigest = extractImmutableDigest(item.target_digest ?? item.image_ref);
    if (currentDigest && itemDigest && currentDigest !== itemDigest) {
      outdatedItemCount += 1;
      outdatedByKey.add(item.image_key);
    }
  }
  return {
    isStaleForCurrentCatalog: outdatedItemCount > 0,
    outdatedItemCount,
    unpulledCurrentCount,
    outdatedByKey,
  };
}

export function shouldRefreshRegistryAfterPullUpdate(
  previous: { taskId: string | null; status: RuntimeImagePullTask["status"] | undefined; completed: number },
  current: Pick<RuntimeImagePullTask, "task_id" | "status" | "completed"> | null | undefined,
): boolean {
  if (!current) return false;
  const wasActive = previous.status === "queued" || previous.status === "running";
  if (!wasActive) return false;
  const sameTask = previous.taskId === current.task_id;
  const isNowTerminal = current.status === "succeeded" || current.status === "failed" || current.status === "interrupted";
  if (isNowTerminal) return true;
  return sameTask && current.completed > previous.completed;
}
