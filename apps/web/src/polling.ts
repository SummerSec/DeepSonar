/**
 * 串行非重叠轮询：立即执行首轮，每次 Promise 结束（成功或失败）后再等待 intervalMs 调度下一轮。
 *
 * 相比固定 `setInterval`，当单次请求耗时超过 intervalMs 时不会叠发并发请求，
 * 也不会触发基于 `seqRef` 或 `AbortController` 的永久丢包/自中止活锁。
 */
export function startSequentialPolling(
  task: () => Promise<unknown>,
  intervalMs: number,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const scheduleNext = () => {
    if (stopped) return;
    timer = globalThis.setTimeout(() => {
      timer = null;
      run();
    }, intervalMs);
  };

  const run = () => {
    if (stopped) return;
    Promise.resolve()
      .then(() => {
        if (stopped) return;
        return task();
      })
      .catch(() => {
        /* 由调用方自行处理错误；轮询循环不因单次失败中断 */
      })
      .finally(scheduleNext);
  };

  run();

  return () => {
    stopped = true;
    if (timer !== null) {
      globalThis.clearTimeout(timer);
      timer = null;
    }
  };
}
