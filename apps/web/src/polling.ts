export interface SequentialPollingOptions {
  /** Whether to run the first poll immediately on start. Defaults to `true`. */
  immediate?: boolean;
  /** Pause scheduling while `document.hidden === true`, and trigger single-flight refresh on return. */
  pauseWhenHidden?: boolean;
  /** Optional dynamic predicate evaluated before running each tick. Returning `false` skips the request and schedules cooldown. */
  shouldRun?: () => boolean;
}

export interface SequentialPollingTriggerOptions {
  /** Abort the current in-flight run and start a fresh run immediately (post-mutation refresh only). */
  preempt?: boolean;
}

export type SequentialPollingHandle = (() => void) & {
  stop: () => void;
  trigger: (options?: SequentialPollingTriggerOptions) => void;
};

/**
 * 判断错误是否源于主动中止（卸载、切目标或 `stop()`）。
 * 调用方应忽略中止错误，避免在切换目标或卸载前闪现错误或清空旧数据。
 */
export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
}

function isDocumentHidden(): boolean {
  if (typeof document === "undefined") return false;
  if (typeof document.visibilityState === "string") {
    return document.visibilityState === "hidden";
  }
  return document.hidden === true;
}

/**
 * 串行非重叠轮询：可选立即执行首轮，每次 Promise 结束（成功或失败）后再等待 intervalMs 调度下一轮。
 *
 * - 严格单飞：单次请求耗时超过 intervalMs 时不会叠发并发请求或形成自中止活锁。
 * - 每轮分配独立 `AbortSignal`：`stop()` 会中止当前在途请求、清除定时器并移除监听。
 * - 终态自停：当 `task(signal)` resolve 为 `false` 时自动停止后续轮询。
 * - `trigger()` 合并补刷：若当前已有在途请求，则记一次待补刷，结算后零等待紧接执行。
 * - `pauseWhenHidden`：后台暂停调度，切回可见时按单飞约束触发补刷。
 */
export function startSequentialPolling(
  task: (signal: AbortSignal) => Promise<unknown> | unknown,
  intervalMs: number,
  options: SequentialPollingOptions = {},
): SequentialPollingHandle {
  const { immediate = true, pauseWhenHidden = false, shouldRun } = options;
  let stopped = false;
  let inFlight = false;
  let pendingTrigger = false;
  let pendingVisibilityRefresh = false;
  let runToken = 0;
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let activeController: AbortController | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      globalThis.clearTimeout(timer);
      timer = null;
    }
  };

  const onVisibilityChange = () => {
    if (stopped) return;
    if (isDocumentHidden()) {
      clearTimer();
      pendingVisibilityRefresh = false;
      return;
    }
    if (inFlight) {
      pendingVisibilityRefresh = true;
      return;
    }
    clearTimer();
    run();
  };

  const cleanupVisibility = () => {
    if (pauseWhenHidden && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    pendingTrigger = false;
    pendingVisibilityRefresh = false;
    runToken += 1;
    clearTimer();
    cleanupVisibility();
    activeController?.abort();
    activeController = null;
  };

  const scheduleNext = () => {
    if (stopped) return;
    if (pauseWhenHidden && isDocumentHidden()) return;
    clearTimer();
    timer = globalThis.setTimeout(() => {
      timer = null;
      run();
    }, intervalMs);
  };

  const run = () => {
    if (stopped || inFlight) return;
    if (shouldRun && !shouldRun()) {
      scheduleNext();
      return;
    }
    inFlight = true;
    const token = ++runToken;
    let keepPolling = true;
    let controller: AbortController | null = null;
    Promise.resolve()
      .then(() => {
        if (stopped || token !== runToken) return;
        if (shouldRun && !shouldRun()) return;
        controller = new AbortController();
        activeController = controller;
        return task(controller.signal);
      })
      .then((result) => {
        if (token === runToken && result === false) keepPolling = false;
      })
      .catch(() => {
        /* 由调用方自行处理错误；轮询循环不因单次失败中断 */
      })
      .finally(() => {
        if (controller && activeController === controller) activeController = null;
        if (token !== runToken) return;
        inFlight = false;
        if (!keepPolling) {
          stop();
          return;
        }
        if (stopped) return;
        if (pendingTrigger) {
          pendingTrigger = false;
          pendingVisibilityRefresh = false;
          run();
          return;
        }
        if (pendingVisibilityRefresh) {
          pendingVisibilityRefresh = false;
          if (pauseWhenHidden && isDocumentHidden()) {
            return;
          }
          run();
          return;
        }
        scheduleNext();
      });
  };

  const trigger = (triggerOptions?: SequentialPollingTriggerOptions) => {
    if (stopped) return;
    if (inFlight && triggerOptions?.preempt) {
      pendingTrigger = false;
      pendingVisibilityRefresh = false;
      clearTimer();
      runToken += 1;
      const staleController = activeController;
      activeController = null;
      inFlight = false;
      staleController?.abort();
      run();
      return;
    }
    if (inFlight) {
      pendingTrigger = true;
      return;
    }
    clearTimer();
    run();
  };

  if (pauseWhenHidden && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  if (immediate) {
    run();
  } else {
    scheduleNext();
  }

  const handle = (() => stop()) as SequentialPollingHandle;
  handle.stop = stop;
  handle.trigger = trigger;
  return handle;
}

/**
 * 纯 UI 时钟 / 倒计时原语：全站非测试代码中唯一允许调用 `setInterval` 的位置。
 * 异步网络请求严禁使用本函数，必须使用 `startSequentialPolling`。
 */
export function startUiClock(onTick: () => void, intervalMs: number): () => void {
  const host = typeof window !== "undefined" ? window : globalThis;
  const timer = host.setInterval(onTick, intervalMs);
  return () => host.clearInterval(timer);
}
