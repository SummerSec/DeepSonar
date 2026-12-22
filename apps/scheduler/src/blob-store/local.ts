import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { assertManagedBlobUri } from "./keys.js";
import type { BlobPutOptions, BlobPutStreamResult, BlobStore } from "./types.js";

function absolutePath(root: string, key: string): string {
  const safe = assertManagedBlobUri(key);
  const absolute = path.resolve(root, ...safe.split("/"));
  const rootResolved = path.resolve(root) + path.sep;
  if (!absolute.startsWith(rootResolved) && absolute !== path.resolve(root)) {
    throw new Error("invalid_asset_blob_uri");
  }
  return absolute;
}

export class LocalBlobStore implements BlobStore {
  readonly kind = "fs" as const;

  constructor(private readonly rootDir: string) {
    if (!rootDir) throw new Error("blob_store_root_required");
  }

  async put(key: string, bytes: Buffer, options?: BlobPutOptions): Promise<void> {
    const absolute = absolutePath(this.rootDir, key);
    await mkdir(path.dirname(absolute), { recursive: true });
    if (options?.unpublished) {
      // 失败时由持久化预留定位半写对象，不再产生无人认领的随机临时文件。
      await writeFile(absolute, bytes, { flag: "wx", mode: 0o600 });
      return;
    }
    const existing = await stat(absolute).catch(() => null);
    if (existing?.isFile()) {
      const current = await readFile(absolute);
      if (current.equals(bytes)) return;
      // CAS keys must never map to different payloads.
      const currentSha = createHash("sha256").update(current).digest("hex");
      const nextSha = createHash("sha256").update(bytes).digest("hex");
      if (currentSha !== nextSha) throw new Error("blob_cas_conflict");
      return;
    }
    const temp = `${absolute}.${randomUUID()}.tmp`;
    await writeFile(temp, bytes, { flag: "wx" });
    try {
      await rename(temp, absolute);
    } catch (error) {
      const raced = await stat(absolute).catch(() => null);
      if (raced?.isFile()) {
        await rm(temp, { force: true });
        return;
      }
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async putStream(
    keyForDigest: (sha256: string) => string,
    stream: AsyncIterable<Uint8Array>,
  ): Promise<BlobPutStreamResult> {
    const tmpDir = path.join(path.resolve(this.rootDir), ".stream-tmp");
    await mkdir(tmpDir, { recursive: true });
    const temp = path.join(tmpDir, `${randomUUID()}.tmp`);
    const hash = createHash("sha256");
    let bytes = 0;
    const writer = createWriteStream(temp, { flags: "wx", mode: 0o600 });
    try {
      for await (const chunk of stream) {
        if (!chunk || chunk.byteLength === 0) continue;
        hash.update(chunk);
        bytes += chunk.byteLength;
        if (!writer.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              writer.off("error", onErr);
              resolve();
            };
            const onErr = (err: Error) => {
              writer.off("drain", onDrain);
              reject(err);
            };
            writer.once("drain", onDrain);
            writer.once("error", onErr);
          });
        }
      }
      writer.end();
      await finished(writer);
      const sha256 = hash.digest("hex");
      const key = assertManagedBlobUri(keyForDigest(sha256));
      const absolute = absolutePath(this.rootDir, key);
      await mkdir(path.dirname(absolute), { recursive: true });
      const existing = await stat(absolute).catch(() => null);
      if (existing?.isFile()) {
        await rm(temp, { force: true }).catch(() => undefined);
        return { key, sha256, bytes };
      }
      try {
        await rename(temp, absolute);
      } catch (error) {
        const raced = await stat(absolute).catch(() => null);
        if (raced?.isFile()) {
          await rm(temp, { force: true }).catch(() => undefined);
          return { key, sha256, bytes };
        }
        throw error;
      }
      return { key, sha256, bytes };
    } catch (error) {
      writer.destroy();
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async get(key: string): Promise<Buffer> {
    return readFile(absolutePath(this.rootDir, key));
  }

  async *readStream(key: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
    yield* createReadStream(absolutePath(this.rootDir, key), { signal, highWaterMark: 64 * 1024 });
  }

  async exists(key: string): Promise<boolean> {
    try {
      return (await stat(absolutePath(this.rootDir, key))).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async delete(key: string): Promise<boolean> {
    try {
      await unlink(absolutePath(this.rootDir, key));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async materializeLocal(key: string): Promise<string> {
    const absolute = absolutePath(this.rootDir, key);
    const st = await stat(absolute).catch(() => null);
    if (!st?.isFile()) throw new Error("asset_blob_missing");
    return absolute;
  }
}
