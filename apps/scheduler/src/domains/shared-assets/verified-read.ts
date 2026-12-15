import { createHash, randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSharedAssetBlobUri, getSharedAssetBlobStore } from "../../blob-store/index.js";
import { SHARED_ASSET_PREVIEW_MAX_BYTES } from "./preview.js";

// 每个调度进程共享上限，包含慢客户端下载期间。满载时不排队。
export const MAX_CONCURRENT_ASSET_READS = 4;
let activeReads = 0;

type ReadInput = {
  uri: string;
  size: number;
  sha256: string;
  operation: "preview" | "download" | "pack" | "verify";
  signal: AbortSignal;
};

type ReadResult =
  | { error: "asset_read_busy" | "asset_unavailable" | "asset_integrity_mismatch" }
  | { prefix: Buffer }
  | { file: FileHandle };

async function verify(input: ReadInput, file: FileHandle | undefined): Promise<ReadResult> {
  const store = getSharedAssetBlobStore();
  if (!store.readStream) return { error: "asset_unavailable" };
  // 多保留一个字节用于判断截断处的 UTF-8 字符边界，复制后不持有来源分块。
  const keep = input.operation === "preview" ? Math.min(input.size, SHARED_ASSET_PREVIEW_MAX_BYTES + 1)
    : input.operation === "pack" ? input.size : 0;
  const prefix = Buffer.alloc(keep);
  const hash = createHash("sha256");
  let offset = 0;
  for await (const chunk of store.readStream(assertSharedAssetBlobUri(input.uri), input.signal)) {
    input.signal.throwIfAborted();
    if (chunk.byteLength > input.size - offset) return { error: "asset_integrity_mismatch" };
    hash.update(chunk);
    if (file) await file.writeFile(chunk);
    else if (offset < prefix.length) prefix.set(chunk.subarray(0, prefix.length - offset), offset);
    offset += chunk.byteLength;
  }
  if (offset !== input.size || hash.digest("hex") !== input.sha256) return { error: "asset_integrity_mismatch" };
  return file ? { file } : { prefix };
}

export async function withVerifiedAssetRead(input: ReadInput, respond: (result: ReadResult) => Promise<void>) {
  if (activeReads >= MAX_CONCURRENT_ASSET_READS) return respond({ error: "asset_read_busy" });
  activeReads++;
  let file: FileHandle | undefined;
  try {
    let result: ReadResult;
    try {
      if (input.operation === "download") {
        // 仅保留本次请求的私有句柄。取消、校验失败或进程退出时不留下有名副本。
        const path = join(tmpdir(), `deepsonar-asset-${randomUUID()}`);
        file = await open(path, "wx+", 0o600);
        await unlink(path);
      }
      result = await verify(input, file);
    } catch {
      result = { error: "asset_unavailable" };
    }
    if (!input.signal.aborted) await respond(result);
  } finally {
    try { await file?.close(); } finally { activeReads--; }
  }
}
