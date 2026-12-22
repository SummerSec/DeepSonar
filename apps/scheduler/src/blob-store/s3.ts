import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import { finished } from "node:stream/promises";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { assertManagedBlobUri, objectKeyFor } from "./keys.js";
import type { BlobPutOptions, BlobPutStreamResult, BlobStore } from "./types.js";

export interface S3BlobStoreOptions {
  bucket: string;
  /** Optional key prefix inside the bucket (no leading/trailing slash required). */
  prefix?: string;
  region?: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  /** Required for MinIO and most self-hosted S3-compatible endpoints. */
  forcePathStyle?: boolean;
  /**
   * Local cache root for materializeLocal (Job volume injection).
   * Defaults should point at BLOB_DIR so multi-node caches stay under the same tree.
   */
  cacheDir: string;
  /** Optional injectable client (tests). */
  client?: S3Client;
}

async function streamToBuffer(body: unknown): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === "string") return Buffer.from(body);
  if (typeof (body as { transformToByteArray?: () => Promise<Uint8Array> }).transformToByteArray === "function") {
    const bytes = await (body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray();
    return Buffer.from(bytes);
  }
  // Node.js Readable
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export class S3BlobStore implements BlobStore {
  readonly kind = "s3" as const;
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly cacheDir: string;

  constructor(options: S3BlobStoreOptions) {
    if (!options.bucket.trim()) throw new Error("blob_s3_bucket_required");
    if (!options.cacheDir.trim()) throw new Error("blob_s3_cache_dir_required");
    this.bucket = options.bucket.trim();
    this.prefix = (options.prefix ?? "").replace(/^\/+|\/+$/g, "");
    this.cacheDir = path.resolve(options.cacheDir);
    if (options.client) {
      this.client = options.client;
      return;
    }
    const config: S3ClientConfig = {
      region: options.region?.trim() || "us-east-1",
      forcePathStyle: options.forcePathStyle ?? Boolean(options.endpoint?.trim()),
    };
    if (options.endpoint?.trim()) config.endpoint = options.endpoint.trim();
    if (options.accessKeyId && options.secretAccessKey) {
      config.credentials = {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
      };
    }
    this.client = new S3Client(config);
  }

  private objectKey(blobUri: string): string {
    return objectKeyFor(this.prefix, blobUri);
  }

  private cachePath(blobUri: string): string {
    const safe = assertManagedBlobUri(blobUri);
    const absolute = path.resolve(this.cacheDir, ...safe.split("/"));
    const root = this.cacheDir + path.sep;
    if (!absolute.startsWith(root) && absolute !== this.cacheDir) throw new Error("invalid_asset_blob_uri");
    return absolute;
  }

  async put(key: string, bytes: Buffer, options?: BlobPutOptions): Promise<void> {
    const objectKey = this.objectKey(key);
    if (!options?.unpublished && await this.exists(key)) return;
    await this.client.send(new PutObjectCommand({
      ...(options?.unpublished ? { IfNoneMatch: "*" } : {}),
      Bucket: this.bucket,
      Key: objectKey,
      Body: bytes,
      ContentType: options?.contentType || "application/octet-stream",
      ContentLength: bytes.byteLength,
      Metadata: {
        "content-sha256": createHash("sha256").update(bytes).digest("hex"),
      },
    }));
  }

  async putStream(
    keyForDigest: (sha256: string) => string,
    stream: AsyncIterable<Uint8Array>,
    options?: BlobPutOptions,
  ): Promise<BlobPutStreamResult> {
    const tmpDir = path.join(this.cacheDir, ".stream-tmp");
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
      if (!options?.unpublished && await this.exists(key)) {
        return { key, sha256, bytes };
      }
      const objectKey = this.objectKey(key);
      const contentType = options?.contentType || "application/octet-stream";
      const MULTIPART_THRESHOLD = 32 * 1024 * 1024;
      const PART_SIZE = 8 * 1024 * 1024;
      if (bytes <= MULTIPART_THRESHOLD) {
        await this.client.send(new PutObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
          Body: createReadStream(temp),
          ContentType: contentType,
          ContentLength: bytes,
          Metadata: { "content-sha256": sha256 },
        }));
      } else {
        const created = await this.client.send(new CreateMultipartUploadCommand({
          Bucket: this.bucket,
          Key: objectKey,
          ContentType: contentType,
          Metadata: { "content-sha256": sha256 },
        }));
        const uploadId = created.UploadId;
        if (!uploadId) throw new Error("s3_multipart_init_failed");
        const parts: Array<{ ETag: string; PartNumber: number }> = [];
        const fh = await open(temp, "r");
        try {
          let offset = 0;
          let partNumber = 1;
          while (offset < bytes) {
            const chunkLen = Math.min(PART_SIZE, bytes - offset);
            const buf = Buffer.allocUnsafe(chunkLen);
            let filled = 0;
            while (filled < chunkLen) {
              const { bytesRead } = await fh.read(buf, filled, chunkLen - filled, offset + filled);
              if (bytesRead <= 0) break;
              filled += bytesRead;
            }
            const partBody = filled === chunkLen ? buf : buf.subarray(0, filled);
            const uploaded = await this.client.send(new UploadPartCommand({
              Bucket: this.bucket,
              Key: objectKey,
              UploadId: uploadId,
              PartNumber: partNumber,
              Body: partBody,
              ContentLength: partBody.byteLength,
            }));
            if (!uploaded.ETag) throw new Error("s3_multipart_missing_etag");
            parts.push({ ETag: uploaded.ETag, PartNumber: partNumber });
            offset += filled;
            partNumber += 1;
          }
          await this.client.send(new CompleteMultipartUploadCommand({
            Bucket: this.bucket,
            Key: objectKey,
            UploadId: uploadId,
            MultipartUpload: { Parts: parts },
          }));
        } catch (error) {
          await this.client.send(new AbortMultipartUploadCommand({
            Bucket: this.bucket,
            Key: objectKey,
            UploadId: uploadId,
          })).catch(() => undefined);
          throw error;
        } finally {
          await fh.close();
        }
      }
      return { key, sha256, bytes };
    } finally {
      writer.destroy();
      await rm(temp, { force: true }).catch(() => undefined);
    }
  }

  async get(key: string): Promise<Buffer> {
    const result = await this.client.send(new GetObjectCommand({
      Bucket: this.bucket,
      Key: this.objectKey(key),
    }));
    return streamToBuffer(result.Body);
  }

  async *readStream(key: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
    const { Body } = await this.client.send(new GetObjectCommand({
      Bucket: this.bucket, Key: this.objectKey(key),
    }), { abortSignal: signal });
    if (!(Body instanceof Readable)) throw new Error("asset_stream_unavailable");
    yield* addAbortSignal(signal, Body);
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({
        Bucket: this.bucket,
        Key: this.objectKey(key),
      }));
      return true;
    } catch (error) {
      const name = error && typeof error === "object" && "name" in error ? String((error as { name: unknown }).name) : "";
      const status = error && typeof error === "object" && "$metadata" in error
        ? Number((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode)
        : NaN;
      if (name === "NotFound" || name === "NoSuchKey" || status === 404) return false;
      throw error;
    }
  }

  async delete(key: string): Promise<boolean> {
    const existed = await this.exists(key);
    if (existed) {
      await this.client.send(new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: this.objectKey(key),
      }));
    }
    await rm(this.cachePath(key), { force: true }).catch(() => undefined);
    return existed;
  }

  async materializeLocal(key: string): Promise<string> {
    const cachePath = this.cachePath(key);
    const st = await stat(cachePath).catch(() => null);
    if (st?.isFile()) return cachePath;

    const bytes = await this.get(key);
    await mkdir(path.dirname(cachePath), { recursive: true });
    const temp = `${cachePath}.${randomUUID()}.tmp`;
    await writeFile(temp, bytes, { flag: "wx" });
    try {
      await rename(temp, cachePath);
    } catch (error) {
      const raced = await stat(cachePath).catch(() => null);
      if (raced?.isFile()) {
        await rm(temp, { force: true });
        return cachePath;
      }
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return cachePath;
  }

  /** Test helper: read a cached path if present. */
  async readCacheIfPresent(key: string): Promise<Buffer | null> {
    const cachePath = this.cachePath(key);
    const st = await stat(cachePath).catch(() => null);
    if (!st?.isFile()) return null;
    return readFile(cachePath);
  }
}
