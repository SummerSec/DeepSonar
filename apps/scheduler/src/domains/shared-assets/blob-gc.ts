import type { ISql } from "postgres";
import { assertSharedAssetBlobUri, getSharedAssetBlobStore, type BlobStore } from "../../blob-store/index.js";
import { sql } from "../../db.js";
import { planKnowledgeBlobReachability } from "../project-knowledge/reachability.js";
import { asSqlExecutor } from "../../db-types.js";
import { warnSwallowedError } from "../../safe-error-log.js";

const SHA256_RE = /^[0-9a-f]{64}$/;
/** 默认仅回收创建满 10 分钟以上的零引用 Blob，避开刚写入但尚未登记引用指针的在途请求。 */
export const DEFAULT_BLOB_GC_MIN_AGE_MS = 10 * 60 * 1000;
const BLOB_GC_BATCH_LIMIT = 200;

/**
 * 获取单个 content_sha256 的事务级咨询锁。
 * 上传复用、知识/技能登记与全库零引用 Blob GC 共用此锁，消除「GC 删除后旧上传复用已失效指针」的并发窗口。
 */
export async function lockSharedAssetBlob(tx: ISql, sha256: string): Promise<void> {
  await lockBlobKey(tx, sha256);
  const [pending] = await tx`SELECT 1 FROM shared_asset_blobs WHERE content_sha256 = ${sha256} AND gc_pending`;
  if (pending) throw new Error("asset_blob_gc_pending");
}

async function lockBlobKey(tx: ISql, sha256: string) {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`shared-asset-blob:${sha256}`}, 0))`;
}

export interface BlobGcResult {
  abortedDueToUnresolvedRoots: boolean;
  unresolvedRoots: number;
  candidates: number;
  deletedCount: number;
  skippedReferenced: number;
  skippedTooYoung: number;
  skippedUnavailable: number;
  failedCount: number;
  deletedHashes: string[];
}

async function scanRoots(db: typeof sql) {
  const plan = await planKnowledgeBlobReachability(db);
  const roots = new Set(plan.reachable.map(entry => entry.hash));
  let unresolved = plan.unresolved_roots;
  for (const row of await db`SELECT content_sha256 FROM shared_asset_uploads`) {
    if (typeof row.content_sha256 !== "string" || !SHA256_RE.test(row.content_sha256)) unresolved++;
    else roots.add(row.content_sha256);
  }
  return { roots, unresolved };
}

/** 先提交删除意图，再删除对象。结果未知时仅核实对象是否缺失，不重放删除。 */
export async function reclaimOrphanSharedAssetBlobs(options: {
  db?: typeof sql;
  store?: BlobStore;
  signal?: AbortSignal;
  now?: Date;
  minBlobAgeMs?: number;
  limit?: number;
  onBeforeVerifyCandidate?: (sha256: string) => Promise<void>;
} = {}): Promise<BlobGcResult> {
  const db = options.db ?? sql;
  const store = options.store ?? getSharedAssetBlobStore();
  const now = options.now ?? new Date();
  const minBlobAgeMs = Math.max(options.minBlobAgeMs ?? DEFAULT_BLOB_GC_MIN_AGE_MS, 0);
  const limit = Math.min(Math.max(options.limit ?? BLOB_GC_BATCH_LIMIT, 1), 1000);
  const cutoff = new Date(now.getTime() - minBlobAgeMs);

  const result: BlobGcResult = {
    abortedDueToUnresolvedRoots: false,
    unresolvedRoots: 0,
    candidates: 0,
    deletedCount: 0,
    skippedReferenced: 0,
    skippedTooYoung: 0,
    skippedUnavailable: 0,
    failedCount: 0,
    deletedHashes: [],
  };

  if (typeof store.delete !== "function") {
    return result;
  }

  const { roots: activeRoots, unresolved } = await scanRoots(db);
  result.unresolvedRoots = unresolved;
  if (unresolved > 0) {
    result.abortedDueToUnresolvedRoots = true;
    return result;
  }

  const indexed = await db`
    SELECT content_sha256, created_at
      FROM shared_asset_blobs
     ORDER BY gc_pending, created_at ASC, content_sha256 ASC`;

  const candidates: Array<{ hash: string; createdAt: Date }> = [];
  for (const row of indexed) {
    const hash = String(row.content_sha256);
    if (activeRoots.has(hash)) continue;
    const createdAt = row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at));
    if (!Number.isFinite(createdAt.getTime()) || createdAt.getTime() > cutoff.getTime()) {
      result.skippedTooYoung += 1;
      continue;
    }
    candidates.push({ hash, createdAt });
  }

  result.candidates = candidates.length;
  const batch = candidates.slice(0, limit);

  if (!batch.length || options.signal?.aborted) return result;
  for (const { hash } of batch) await options.onBeforeVerifyCandidate?.(hash);

  // 按固定顺序获取锁。整批只复核一次全库根，写方在同一把锁下检查删除意图。
  const claims = await db.begin(async tx => {
    const exec = asSqlExecutor(tx);
    const hashes = batch.map(entry => entry.hash).sort();
    for (const hash of hashes) await lockBlobKey(tx, hash);
    const fresh = await scanRoots(exec);
    if (fresh.unresolved) {
      result.abortedDueToUnresolvedRoots = true;
      result.unresolvedRoots = fresh.unresolved;
      return [];
    }
    const claimed: Array<{ hash: string; uri: string; pending: boolean }> = [];
    for (const hash of hashes) {
      if (fresh.roots.has(hash)) {
        result.skippedReferenced++;
        continue;
      }
      const [blob] = await exec`SELECT content_sha256, blob_uri, created_at, gc_pending FROM shared_asset_blobs
        WHERE content_sha256 = ${hash} FOR UPDATE SKIP LOCKED`;
      if (!blob) continue;
      const created = new Date(blob.created_at).getTime();
      if (!Number.isFinite(created) || created > cutoff.getTime()) {
        result.skippedTooYoung++;
        continue;
      }
      let uri: string;
      try {
        uri = assertSharedAssetBlobUri(blob.blob_uri, hash);
      } catch (error) {
        warnSwallowedError("shared-assets", "blob_gc_uri", error, { hash });
        result.skippedUnavailable++;
        continue;
      }
      if (!blob.gc_pending) await exec`UPDATE shared_asset_blobs SET gc_pending = true WHERE content_sha256 = ${hash}`;
      claimed.push({ hash, uri, pending: blob.gc_pending === true });
    }
    return claimed;
  });

  for (const { hash, uri, pending } of claims) {
    try {
      const removed = await db.begin(async tx => {
        await lockBlobKey(tx, hash);
        const [blob] = await tx`SELECT blob_uri FROM shared_asset_blobs
          WHERE content_sha256 = ${hash} AND gc_pending FOR UPDATE`;
        if (blob?.blob_uri !== uri) return false;
        if (!pending) await store.delete!(uri);
        if (await store.exists(uri)) throw new Error("asset_blob_gc_unconfirmed");
        await tx`DELETE FROM shared_asset_blobs WHERE content_sha256 = ${hash}`;
        return true;
      });
      if (removed) {
        result.deletedCount++;
        result.deletedHashes.push(hash);
      }
    } catch (error) {
      warnSwallowedError("shared-assets", "blob_gc_pending", error, { hash });
      result.failedCount++;
    }
  }

  return result;
}
