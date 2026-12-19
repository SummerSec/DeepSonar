import { once } from "node:events";
import { Worker } from "node:worker_threads";
import type { AssetObservations } from "@deepsonar/shared-types";
import { SHARED_ASSET_PREVIEW_MAX_BYTES } from "./preview.js";
import { ruleModule, unknownAsset } from "./recognition-rules.js";

export { unknownAsset };
export const ASSET_RULE_REVISION = 10;
export const ASSET_INSPECTION_MAX_BYTES = 256 * 1024;
const MAX_PENDING = 8;
const DEADLINE_MS = 3000;
const limited = (): AssetObservations => ({ ...unknownAsset(), evidence: "limit" });

// 一个进程只用一个解析线程。逐份处理，超时销毁当前线程，迟到的结果不能交给下一份文件。
let worker: Worker | undefined;
let idle = Promise.resolve();
let pending = 0;

function startWorker() {
  const started = new Worker(ruleModule, {
    execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 },
    workerData: { role: "shared-file-classification", maxTextBytes: SHARED_ASSET_PREVIEW_MAX_BYTES },
  });
  const clear = () => { if (worker === started) worker = undefined; };
  started.once("exit", clear);
  started.once("error", clear);
  return started;
}

async function parse(
  input: Uint8Array<ArrayBuffer>, queueDeadline?: AbortSignal, signal?: AbortSignal,
): Promise<AssetObservations | undefined> {
  // 排队的文件沿用入队时限，不额外等待。只有未排队、独占完整时限时才能判定解析超时。
  const timeout = queueDeadline ?? AbortSignal.timeout(DEADLINE_MS);
  if (timeout.aborted || signal?.aborted) return;
  // 线程可以不发 error 就退出。此时立即结束本次等待，不能把平台中断记成文件超限。
  const exited = new AbortController();
  const onExit = () => exited.abort();
  let parser: Worker | undefined;
  try {
    parser = worker ??= startWorker();
    parser.ref();
    parser.once("exit", onExit);
    const stop = AbortSignal.any(signal ? [timeout, signal, exited.signal] : [timeout, exited.signal]);
    parser.postMessage(input, [input.buffer]);
    const [result] = await once(parser, "message", { signal: stop });
    return result;
  } catch (error) {
    const timedOut = !queueDeadline && timeout.aborted && !exited.signal.aborted;
    // 错误事件可能已经清除了全局引用，仍要结束本次解析持有的线程。
    if (worker === parser) worker = undefined;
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
export async function inspectAsset(bytes: Buffer, signal?: AbortSignal) {
  if (signal?.aborted) return;
  if (bytes.length > ASSET_INSPECTION_MAX_BYTES) return limited();
  if (pending >= MAX_PENDING) return;
  const queueDeadline = pending ? AbortSignal.timeout(DEADLINE_MS) : undefined;
  pending++;
  const input = new Uint8Array(bytes);
  const result = idle.then(() => parse(input, queueDeadline, signal)).catch(() => undefined);
  idle = result.then(() => { pending--; });
  return result;
}
