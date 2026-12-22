/**
 * Content-addressed blob storage for shared assets.
 *
 * Keys are logical, backend-independent paths such as:
 *   shared-assets/sha256/ab/<64-hex>
 *
 * Bytes never live in PostgreSQL; the DB only stores content_sha256 + blob_uri.
 */

export interface BlobPutOptions {
  contentType?: string;
  /** 未发布的预留对象本身就是暂存文件，只有本次请求可以写。 */
  unpublished?: boolean;
}

export interface BlobPutStreamResult {
  key: string;
  sha256: string;
  bytes: number;
}

export interface BlobStore {
  readonly kind: "fs" | "s3";
  /** Persist bytes at the logical key (idempotent for identical CAS content). */
  put(key: string, bytes: Buffer, options?: BlobPutOptions): Promise<void>;
  /** Stream arbitrarily large content into CAS storage while hashing on the fly without full-body RAM buffering. */
  putStream?(
    keyForDigest: (sha256: string) => string,
    stream: AsyncIterable<Uint8Array>,
    options?: BlobPutOptions,
  ): Promise<BlobPutStreamResult>;
  get(key: string): Promise<Buffer>;
  /** 用户只读查阅必须分块读取。缺少流式能力时拒绝查阅，禁止回退到整件缓冲。 */
  readStream?(key: string, signal: AbortSignal): AsyncIterable<Uint8Array>;
  exists(key: string): Promise<boolean>;
  /** Delete bytes at a managed blob key (used for traffic evidence retention/deletion). */
  delete?(key: string): Promise<boolean>;
  /**
   * Ensure a local filesystem path for volume injection / docker cp.
   * S3 backends may download into a local cache directory first.
   */
  materializeLocal(key: string): Promise<string>;
}

export type BlobStoreKind = "fs" | "s3";
