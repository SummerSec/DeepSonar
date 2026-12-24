import { once } from "node:events";
import { Worker } from "node:worker_threads";
import type { AssetObservations } from "@deepsonar/shared-types";
import { ruleModule, unknownAsset } from "./recognition-rules.js";

export { unknownAsset };
export const ASSET_RULE_REVISION = 11;
export const ASSET_INSPECTION_MAX_BYTES = 256 * 1024;
// 超出 256 KiB 的文件只向解析线程传递前 256 KiB 头部做有界采样；超过 32 MiB 的大文件保持超限语义。
export const ASSET_HEAD_SAMPLE_MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_PENDING = 8;
const BOOT_DEADLINE_MS = 5000;
const DEADLINE_MS = 3000;
const limited = (): AssetObservations => ({ ...unknownAsset(), evidence: "limit" });

// 一个进程只用一个解析线程。逐份处理，超时销毁当前线程，迟到的结果不能交给下一份文件。
type WorkerHandle = { thread: Worker; isReady: boolean; ready: Promise<void> };
let worker: WorkerHandle | undefined;
let idle = Promise.resolve();
let pending = 0;

function isReadySignal(value: unknown): value is { type: "ready" } {
  return typeof value === "object" && value !== null && (value as { type?: unknown }).type === "ready";
}

function startWorker(): WorkerHandle {
  const thread = new Worker(ruleModule, {
    execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 },
    workerData: { role: "shared-file-classification", maxTextBytes: ASSET_INSPECTION_MAX_BYTES },
  });
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => undefined);
  const handle: WorkerHandle = { thread, isReady: false, ready };
  const onReady = (msg: unknown) => {
    if (!isReadySignal(msg)) return;
    handle.isReady = true;
    thread.off("message", onReady);
    resolveReady();
  };
  thread.on("message", onReady);
  const clear = (err?: unknown) => {
    if (worker === handle) worker = undefined;
    if (!handle.isReady) {
      thread.off("message", onReady);
      rejectReady(err instanceof Error ? err : new Error("worker_exited_before_ready"));
    }
  };
  thread.once("exit", () => clear());
  thread.once("error", (err) => clear(err));
  return handle;
}

async function waitForReady(handle: WorkerHandle, signal: AbortSignal): Promise<void> {
  if (handle.isReady) return;
  if (signal.aborted) throw signal.reason ?? new Error("aborted");
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    handle.ready.then(
      () => { signal.removeEventListener("abort", onAbort); resolve(); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

async function waitForResult(thread: Worker, signal: AbortSignal): Promise<AssetObservations> {
  for (;;) {
    const [message] = await once(thread, "message", { signal });
    if (!isReadySignal(message)) return message as AssetObservations;
  }
}

async function parse(
  input: Uint8Array<ArrayBuffer>, truncated: boolean, queueDeadline?: AbortSignal, signal?: AbortSignal,
): Promise<AssetObservations | undefined> {
  // 线程可以不发 error 就退出。此时立即结束本次等待，不能把平台中断记成文件超限。
  const exited = new AbortController();
  const onExit = () => exited.abort();
  let handle: WorkerHandle | undefined;
  let parser: Worker | undefined;
  let parsingStarted = false;
  let parseTimeout: AbortSignal | undefined;
  try {
    handle = worker ??= startWorker();
    parser = handle.thread;
    parser.ref();
    parser.once("exit", onExit);
    // 冷启动等待线程加载规则模块：此阶段超时归为平台暂不可用（返回 undefined 留待补算），不得误记原件永久 limit。
    if (!handle.isReady) {
      const bootTimeout = queueDeadline ?? AbortSignal.timeout(BOOT_DEADLINE_MS);
      if (bootTimeout.aborted || signal?.aborted) return;
      const bootStop = AbortSignal.any(signal ? [bootTimeout, signal, exited.signal] : [bootTimeout, exited.signal]);
      await waitForReady(handle, bootStop);
    }
    // 排队的文件沿用入队时限，不额外等待。只有未排队、线程已就绪且独占完整时限时才能判定解析超时。
    parseTimeout = queueDeadline ?? AbortSignal.timeout(DEADLINE_MS);
    if (parseTimeout.aborted || signal?.aborted) return;
    const stop = AbortSignal.any(signal ? [parseTimeout, signal, exited.signal] : [parseTimeout, exited.signal]);
    parsingStarted = true;
    parser.postMessage({ bytes: input, truncated }, [input.buffer]);
    return await waitForResult(parser, stop);
  } catch (error) {
    const timedOut = parsingStarted && !queueDeadline && Boolean(parseTimeout?.aborted) && !exited.signal.aborted;
    // 错误事件可能已经清除了全局引用，仍要结束本次解析持有的线程。
    if (worker === handle) worker = undefined;
    await parser?.terminate();
    if (signal?.aborted) return;
    const outOfMemory = error instanceof Error && "code" in error && error.code === "ERR_WORKER_OUT_OF_MEMORY";
    if (outOfMemory || timedOut) return limited();
    return;
  } finally {
    parser?.off("exit", onExit);
    parser?.unref();
  }
}

// 字节或单次解析超限有确定结论。排队饱和、取消、线程故障则留待维护补算，不影响原件入库。
export async function inspectAsset(bytes: Buffer, signal?: AbortSignal, totalBytes?: number) {
  if (signal?.aborted) return;
  const effectiveTotal = Math.max(bytes.length, totalBytes ?? bytes.length);
  if (effectiveTotal > ASSET_HEAD_SAMPLE_MAX_FILE_BYTES) return limited();
  if (pending >= MAX_PENDING) return;
  const queueDeadline = pending ? AbortSignal.timeout(DEADLINE_MS) : undefined;
  pending++;
  const truncated = effectiveTotal > ASSET_INSPECTION_MAX_BYTES;
  const sample = bytes.length > ASSET_INSPECTION_MAX_BYTES ? bytes.subarray(0, ASSET_INSPECTION_MAX_BYTES) : bytes;
  const input = new Uint8Array(sample);
  const result = idle.then(() => parse(input, truncated, queueDeadline, signal)).catch(() => undefined);
  idle = result.then(() => { pending--; });
  return result;
}
