import {
  api,
  type FactSummary,
  type PageEnvelope,
  type ProjectReportAggregation,
  type TaskReport,
} from "./api";
import { ApiRequestError } from "./login-error";
import { startSequentialPolling } from "./polling";

/** 工作台报告摘要、事实列表与独立报告面板共用的串行轮询间隔。 */
export const WORKBENCH_POLL_INTERVAL_MS = 5000;

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { name?: unknown }).name === "AbortError";
}

export function isAccessDeniedError(error: unknown): boolean {
  if (error instanceof ApiRequestError) return error.status === 401 || error.status === 403;
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403;
}

export function accessDeniedMessage(kind: "report" | "facts"): string {
  return kind === "report"
    ? "当前会话无权查看任务报告，已清除缓存数据并停止自动刷新。"
    : "当前会话无权查看事实证据，已清除缓存数据并停止自动刷新。";
}

export function reportPollScopeKey(projectId: string, canvasId: string, authScopeKey = ""): string {
  return JSON.stringify([projectId, canvasId, authScopeKey]);
}

function createAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

interface SharedReportInFlight {
  controller: AbortController;
  promise: Promise<ProjectReportAggregation>;
  waiters: number;
  settled: boolean;
}

interface SharedReportScopeEntry {
  refCount: number;
  inFlight: SharedReportInFlight | null;
  accessDeniedListeners: Set<(error: unknown) => void>;
}

const sharedReportScopes = new Map<string, SharedReportScopeEntry>();

function cleanupScopeIfIdle(scopeKey: string, entry: SharedReportScopeEntry): void {
  if (entry.refCount <= 0 && !entry.inFlight && sharedReportScopes.get(scopeKey) === entry) {
    sharedReportScopes.delete(scopeKey);
  }
}

/**
 * 登记当前挂载的报告范围消费者。最后一个消费者释放时立即中止在途请求并清理范围条目，
 * 确保项目/画布/权限切换或卸载后不保留任何跨范围状态。
 */
export function registerProjectReportConsumer(
  scopeKey: string,
  onAccessDenied: (error: unknown) => void,
): () => void {
  let entry = sharedReportScopes.get(scopeKey);
  if (!entry) {
    entry = { refCount: 0, inFlight: null, accessDeniedListeners: new Set() };
    sharedReportScopes.set(scopeKey, entry);
  }
  entry.refCount += 1;
  entry.accessDeniedListeners.add(onAccessDenied);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = sharedReportScopes.get(scopeKey);
    if (!current || current !== entry) return;
    current.refCount -= 1;
    current.accessDeniedListeners.delete(onAccessDenied);
    if (current.refCount <= 0) {
      const pending = current.inFlight;
      current.inFlight = null;
      pending?.controller.abort();
      sharedReportScopes.delete(scopeKey);
    }
  };
}

/**
 * 向同一 `(projectId, canvasId, authScopeKey)` 范围的全部活跃消费者广播 401/403，
 * 避免单个子请求（例如 `canvasReport`）失权时另一处仍保留旧报告展示。
 */
export function notifyProjectReportAccessDenied(scopeKey: string, error: unknown): void {
  const entry = sharedReportScopes.get(scopeKey);
  if (!entry) return;
  const listeners = Array.from(entry.accessDeniedListeners);
  for (const listener of listeners) {
    listener(error);
  }
}

/**
 * 共享同一 `(projectId, canvasId, authScopeKey)` 范围的在途 `projectReports` 查询。
 * 多个消费者并发等待时只发 1 个 HTTP 请求；单个消费者取消只脱离自己，全部取消时才中止底层请求。
 */
export function fetchSharedProjectReports(opts: {
  projectId: string;
  canvasId: string;
  authScopeKey?: string;
  signal: AbortSignal;
  fetcher?: (signal: AbortSignal) => Promise<ProjectReportAggregation>;
}): Promise<ProjectReportAggregation> {
  const { projectId, canvasId, authScopeKey = "", signal } = opts;
  const fetcher = opts.fetcher ?? ((sharedSignal) => api.projectReports(projectId, { canvas_id: canvasId }, sharedSignal));
  if (signal.aborted) return Promise.reject(createAbortError());

  const scopeKey = reportPollScopeKey(projectId, canvasId, authScopeKey);
  let entry = sharedReportScopes.get(scopeKey);
  if (!entry) {
    entry = { refCount: 0, inFlight: null, accessDeniedListeners: new Set() };
    sharedReportScopes.set(scopeKey, entry);
  }

  let target = entry.inFlight;
  if (!target || target.settled || target.controller.signal.aborted) {
    const controller = new AbortController();
    const created: SharedReportInFlight = {
      controller,
      promise: null as unknown as Promise<ProjectReportAggregation>,
      waiters: 0,
      settled: false,
    };
    created.promise = Promise.resolve()
      .then(() => fetcher(controller.signal))
      .then((value) => {
        created.settled = true;
        if (entry!.inFlight === created) entry!.inFlight = null;
        cleanupScopeIfIdle(scopeKey, entry!);
        return value;
      })
      .catch((error) => {
        created.settled = true;
        if (entry!.inFlight === created) entry!.inFlight = null;
        const shouldBroadcast = isAccessDeniedError(error) && !controller.signal.aborted;
        if (shouldBroadcast) {
          notifyProjectReportAccessDenied(scopeKey, error);
        }
        cleanupScopeIfIdle(scopeKey, entry!);
        throw error;
      });
    target = created;
    entry.inFlight = created;
  }

  const activeTarget = target;
  const activeEntry = entry;
  activeTarget.waiters += 1;

  return new Promise<ProjectReportAggregation>((resolve, reject) => {
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      signal.removeEventListener("abort", onAbort);
      activeTarget.waiters -= 1;
      if (activeTarget.waiters <= 0 && !activeTarget.settled) {
        if (activeEntry.inFlight === activeTarget) activeEntry.inFlight = null;
        activeTarget.controller.abort();
        cleanupScopeIfIdle(scopeKey, activeEntry);
      }
    };
    const onAbort = () => {
      detach();
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    activeTarget.promise.then(
      (value) => {
        if (detached) return;
        detach();
        resolve(value);
      },
      (error) => {
        if (detached) return;
        detach();
        reject(error);
      },
    );
  });
}

export function startWorkbenchReportSummaryPolling(opts: {
  projectId: string;
  canvasId: string;
  authScopeKey: string;
  onReport: (report: TaskReport | null) => void;
  onError: (message: string | null) => void;
  onAccessDenied: (message: string) => void;
  intervalMs?: number;
}): () => void {
  const { projectId, canvasId, authScopeKey, onReport, onError, onAccessDenied, intervalMs = WORKBENCH_POLL_INTERVAL_MS } = opts;
  const scopeKey = reportPollScopeKey(projectId, canvasId, authScopeKey);
  let stopped = false;
  let denied = false;
  let activeController: AbortController | null = null;
  let stopPolling = () => {};

  const stopAll = () => {
    if (stopped) return;
    stopped = true;
    stopPolling();
    activeController?.abort();
    activeController = null;
  };

  const handleDenied = () => {
    if (denied || stopped) return;
    denied = true;
    stopAll();
    onAccessDenied(accessDeniedMessage("report"));
  };

  const releaseScope = registerProjectReportConsumer(scopeKey, handleDenied);

  stopPolling = startSequentialPolling(async () => {
    if (stopped) return;
    const controller = new AbortController();
    activeController = controller;
    try {
      const aggregation = await fetchSharedProjectReports({
        projectId,
        canvasId,
        authScopeKey,
        signal: controller.signal,
      });
      if (stopped || controller.signal.aborted) return;
      onReport(aggregation.tasks[0]?.task_reports[0] ?? null);
      onError(null);
    } catch (cause) {
      if (stopped || controller.signal.aborted || isAbortError(cause)) return;
      if (isAccessDeniedError(cause)) {
        handleDenied();
        return;
      }
      onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (activeController === controller) activeController = null;
    }
  }, intervalMs);

  return () => {
    stopAll();
    releaseScope();
  };
}

export function startWorkbenchFactsPolling(opts: {
  canvasId: string;
  query: Parameters<typeof api.factsPage>[1];
  onPage: (page: PageEnvelope<FactSummary>) => void;
  onError: (message: string) => void;
  onAccessDenied: (message: string) => void;
  intervalMs?: number;
}): () => void {
  const { canvasId, query, onPage, onError, onAccessDenied, intervalMs = WORKBENCH_POLL_INTERVAL_MS } = opts;
  let stopped = false;
  let activeController: AbortController | null = null;
  let stopPolling = () => {};

  const stopAll = () => {
    if (stopped) return;
    stopped = true;
    stopPolling();
    activeController?.abort();
    activeController = null;
  };

  stopPolling = startSequentialPolling(async () => {
    if (stopped) return;
    const controller = new AbortController();
    activeController = controller;
    try {
      const page = await api.factsPage(canvasId, query, controller.signal);
      if (stopped || controller.signal.aborted) return;
      onPage(page);
    } catch (cause) {
      if (stopped || controller.signal.aborted || isAbortError(cause)) return;
      if (isAccessDeniedError(cause)) {
        stopAll();
        onAccessDenied(accessDeniedMessage("facts"));
        return;
      }
      onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (activeController === controller) activeController = null;
    }
  }, intervalMs);

  return stopAll;
}
