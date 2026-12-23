import path from "node:path";
import { assertWorkspaceWritePath, shellQuote, type RuntimeHost } from "./runtime-host.js";

/** 默认单沙箱并发文件上传上限：在压低 execd 串行往返的同时避免打爆连接池。 */
export const DEFAULT_WORKSPACE_UPLOAD_CONCURRENCY = 6;
/** 单次 mkdir -p 命令最多拼接的目录数，远离 ARG_MAX 上限。 */
export const MAX_MKDIR_BATCH_SIZE = 64;

const verifiedRuntimeHomes = new WeakSet<object>();

export type WorkspaceFileBatchHost = Pick<RuntimeHost, "run" | "uploadFile" | "ensureDirectories">;

export interface UploadWorkspaceFilesOptions {
  /** 并发上传数（默认 6，自动钳制在 1..16）。 */
  concurrency?: number;
}

/**
 * 批量上传 /workspace 内文件：
 * 1. 在发起任何沙箱 I/O 前，先全量校验所有目标路径（保持原子拒绝语义）；
 * 2. 将所有唯一父目录合并为批量目录创建，消除逐文件重复 mkdir -p；
 * 3. 以有界并发上传文件内容，显著压缩启动阶段 execd 往返耗时。
 */
export async function uploadWorkspaceFilesBatched(
  host: WorkspaceFileBatchHost,
  entries: ReadonlyArray<readonly [destPath: string, content: string | Buffer]>,
  options?: UploadWorkspaceFilesOptions,
): Promise<void> {
  if (entries.length === 0) return;

  const validated: Array<readonly [string, string | Buffer]> = [];
  const uniqueDirs = new Set<string>();
  for (const [destPath, content] of entries) {
    const normalized = assertWorkspaceWritePath(destPath);
    validated.push([normalized, content]);
    const dir = path.posix.dirname(normalized);
    if (dir !== "/" && dir !== "." && dir !== "/workspace") {
      uniqueDirs.add(dir);
    }
  }

  const dirs = [...uniqueDirs];
  if (dirs.length > 0) {
    if (host.ensureDirectories) {
      await host.ensureDirectories(dirs);
    } else {
      for (let i = 0; i < dirs.length; i += MAX_MKDIR_BATCH_SIZE) {
        const chunk = dirs.slice(i, i + MAX_MKDIR_BATCH_SIZE);
        await host.run(`mkdir -p -- ${chunk.map(shellQuote).join(" ")}`);
      }
    }
  }

  const requested = options?.concurrency ?? DEFAULT_WORKSPACE_UPLOAD_CONCURRENCY;
  const concurrency = Math.max(1, Math.min(16, Math.trunc(requested) || DEFAULT_WORKSPACE_UPLOAD_CONCURRENCY));
  if (concurrency === 1 || validated.length === 1) {
    for (const [destPath, content] of validated) {
      await host.uploadFile(content, destPath);
    }
    return;
  }

  let nextIndex = 0;
  let firstError: unknown = null;
  let failed = false;
  const workerCount = Math.min(concurrency, validated.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!failed) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= validated.length) return;
      const [destPath, content] = validated[idx]!;
      try {
        await host.uploadFile(content, destPath);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw firstError;
}

/**
 * 对同一 RuntimeHost 实例只校验一次可写 RUNTIME_HOME，消除同一 Job 启动期重复 execd 探测。
 * 失败结果绝不缓存，保证不可写目录始终 fail closed。
 */
export async function ensureRuntimeHomeOnce(
  host: Pick<RuntimeHost, "run">,
  ensureFn: (host: Pick<RuntimeHost, "run">) => Promise<void>,
): Promise<void> {
  if (verifiedRuntimeHomes.has(host)) return;
  await ensureFn(host);
  verifiedRuntimeHomes.add(host);
}
