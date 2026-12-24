/**
 * 拷贝标记的编排（#1315 r17）。
 *
 * 调用方只需提供「写标记」和「真正执行」两个动作，编排保证：
 * - 进入前先写 `started`（已在跑之前就标成进行中）；
 * - `onProgress(copy_completed)` 触发的 `finished` 与调用方的收尾一起被等待，
 *   不依赖后台 void 写的先后；
 * - 抛错时先等已排队的写入落定，再写 `failed`（只清理、不写进度）。
 * 这样「标记先到 / 回调后到」的竞争被收敛到一个可测函数里。
 */
import { warnSwallowedError } from "./safe-error-log.js";

export type CopyMarkerPhase = "started" | "finished" | "failed";
export type CopyProgressPhase = "copy_started" | "copy_completed";

export async function runWithCopyMarkers<T>(input: {
  note: (phase: CopyMarkerPhase) => Promise<void>;
  run: (onProgress: (phase: CopyProgressPhase) => void) => Promise<T>;
}): Promise<T> {
  const pending: Array<Promise<void>> = [];
  const track = (promise: Promise<void>): void => { pending.push(promise.catch((err) => warnSwallowedError("copy-progress-wiring", "note_progress", err))); };
  try {
    // `started` 仍由真实的 copy_started 回调触发（不提前写），编排在返回/抛错前统一等齐。
    const result = await input.run((phase) => {
      track(input.note(phase === "copy_started" ? "started" : "finished"));
    });
    await Promise.allSettled(pending);
    return result;
  } catch (error) {
    await Promise.allSettled(pending);
    await input.note("failed").catch((err) => warnSwallowedError("copy-progress-wiring", "note_failed", err));
    throw error;
  }
}
