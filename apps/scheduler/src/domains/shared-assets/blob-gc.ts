import type { ISql } from "postgres";
import { assertSharedAssetBlobUri, getSharedAssetBlobStore, type BlobStore } from "../../blob-store/index.js";
import { sql } from "../../db.js";
import { planKnowledgeBlobReachability } from "../project-knowledge/reachability.js";
import type { KnowledgeDb } from "../project-knowledge/types.js";

const SHA256_RE = /^[0-9a-f]{64}$/;
/** 默认仅回收创建满 10 分钟以上的零引用 Blob，避开刚写入但尚未登记引用指针的在途请求。 */
export const DEFAULT_BLOB_GC_MIN_AGE_MS = 10 * 60 * 1000;
const BLOB_GC_BATCH_LIMIT = 200;

/**
 * 获取单个 content_sha256 的事务级咨询锁。
 * 上传复用、知识/技能登记与全库零引用 Blob GC 共用此锁，消除「GC 删除后旧上传复用已失效指针」的并发窗口。
 */
export async function lockSharedAssetBlob(tx: ISql | typeof sql, sha256: string): Promise<void> {
  await (tx as typeof sql)`SELECT pg_advisory_xact_lock(hashtextextended(${`shared-asset-blob:${sha256}`}, 0))`;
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

function manifestHasHash(value: unknown, targetSha: string): boolean | "unresolved" {
  if (!Array.isArray(value)) return "unresolved";
  for (const entry of value) {
    const hash = (entry as { blob_hash?: unknown } | null)?.blob_hash;
    if (typeof hash !== "string" || !SHA256_RE.test(hash)) return "unresolved";
    if (hash === targetSha) return true;
  }
  return false;
}

/**
 * 在 per-sha256 咨询锁与行锁内，二次核验目标 Blob 在全库 8 类引用根中是否严格零引用。
 * 任一查询出现异常结构或未确定引用均返回 true（宁漏不误删）。
 */
async function isBlobReferencedInTx(tx: typeof sql, sha256: string): Promise<boolean> {
  const [directRef] = await tx`
    SELECT 1 AS hit
      WHERE EXISTS (SELECT 1 FROM shared_asset_versions WHERE content_sha256 = ${sha256})
         OR EXISTS (SELECT 1 FROM shared_asset_uploads WHERE content_sha256 = ${sha256})
         OR EXISTS (SELECT 1 FROM project_knowledge_versions WHERE content_sha256 = ${sha256})
         OR EXISTS (SELECT 1 FROM skill_sources WHERE catalog_snapshot_hash = ${sha256} OR candidate_hash = ${sha256})
         OR EXISTS (
           SELECT 1 FROM project_knowledge_receipts
            WHERE operation = 'submit_task_knowledge_suggestion'
              AND result_json->>'result' = 'suggestions'
              AND result_json->>'blob_hash' = ${sha256}
         )
         OR EXISTS (
           SELECT 1 FROM jobs j
            WHERE j.agent_snapshot_json->'job_skill_catalog'->'sources' @>
                  jsonb_build_array(jsonb_build_object('manifest_hash', ${sha256}::text))
               OR j.agent_snapshot_json->'project_knowledge_catalog'->'entries' @>
                  jsonb_build_array(jsonb_build_object('hash', ${sha256}::text))
         )
         OR EXISTS (
           SELECT 1 FROM project_knowledge_work w
            WHERE w.input_manifest_json @> jsonb_build_array(jsonb_build_object('blob_hash', ${sha256}::text))
         )
         OR EXISTS (
           SELECT 1 FROM project_knowledge_job_assignments a
            WHERE a.input_manifest_json @> jsonb_build_array(jsonb_build_object('blob_hash', ${sha256}::text))
         )
    LIMIT 1`;
  if (directRef) return true;

  // 防御损坏的 manifest JSON 或非法 hash（与 planKnowledgeBlobReachability fail-closed 口径对齐）。
  const [invalidReceipt] = await tx`
    SELECT 1 AS hit FROM project_knowledge_receipts
     WHERE operation = 'submit_task_knowledge_suggestion'
       AND result_json->>'result' = 'suggestions'
       AND (result_json->>'blob_hash' IS NULL OR result_json->>'blob_hash' !~ '^[a-f0-9]{64}$')
     LIMIT 1`;
  if (invalidReceipt) return true;

  const workRows = await tx`
    SELECT input_manifest_json FROM project_knowledge_work
     WHERE jsonb_typeof(input_manifest_json) <> 'array'`;
  if (workRows.length > 0) return true;
  const assignRows = await tx`
    SELECT input_manifest_json FROM project_knowledge_job_assignments
     WHERE jsonb_typeof(input_manifest_json) <> 'array'`;
  if (assignRows.length > 0) return true;

  const allWork = await tx`SELECT input_manifest_json FROM project_knowledge_work`;
  for (const row of allWork) {
    if (manifestHasHash(row.input_manifest_json, sha256) !== false) return true;
  }
  const allAssign = await tx`SELECT input_manifest_json FROM project_knowledge_job_assignments`;
  for (const row of allAssign) {
    if (manifestHasHash(row.input_manifest_json, sha256) !== false) return true;
  }

  return false;
}

/**
 * 全库零引用安全 Blob 物理回收。
 * - 复用 `planKnowledgeBlobReachability` 根扫描口径，并额外纳入在途 `shared_asset_uploads`；
 * - 存在任意 `unresolved_roots > 0` 时 fail closed 跳过本轮全部物理删除；
 * - 逐项在 per-sha256 咨询锁 + 行锁内二次核验零引用后，先删除 `shared_asset_blobs` 行并在提交前删除底层 FS/S3 对象；
 * - 底层存储删除失败时事务回滚，保证数据库行不丢失且下轮可安全重试。
 */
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

  const plan = await planKnowledgeBlobReachability(db as unknown as KnowledgeDb);
  const uploadRows = await db`SELECT content_sha256 FROM shared_asset_uploads`;
  const activeRoots = new Set<string>(plan.reachable.map((entry) => entry.hash));
  let unresolved = plan.unresolved_roots;
  for (const row of uploadRows) {
    const hash = row.content_sha256;
    if (typeof hash !== "string" || !SHA256_RE.test(hash)) {
      unresolved += 1;
      continue;
    }
    activeRoots.add(hash);
  }
  result.unresolvedRoots = unresolved;
  if (unresolved > 0) {
    result.abortedDueToUnresolvedRoots = true;
    return result;
  }

  const indexed = await db`
    SELECT content_sha256, created_at
      FROM shared_asset_blobs
     ORDER BY created_at ASC, content_sha256 ASC`;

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

  for (const candidate of batch) {
    if (options.signal?.aborted) break;
    if (options.onBeforeVerifyCandidate) {
      await options.onBeforeVerifyCandidate(candidate.hash);
    }
    try {
      const outcome = await db.begin(async (tx) => {
        const exec = tx as unknown as typeof sql;
        await lockSharedAssetBlob(exec, candidate.hash);
        const [blob] = await exec`
          SELECT content_sha256, blob_uri, created_at
            FROM shared_asset_blobs
           WHERE content_sha256 = ${candidate.hash}
           FOR UPDATE SKIP LOCKED`;
        if (!blob) return "missing" as const;
        const createdAt = blob.created_at instanceof Date ? blob.created_at : new Date(String(blob.created_at));
        if (!Number.isFinite(createdAt.getTime()) || createdAt.getTime() > cutoff.getTime()) {
          return "too_young" as const;
        }
        if (await isBlobReferencedInTx(exec, candidate.hash)) {
          return "referenced" as const;
        }
        let uri: string;
        try {
          uri = assertSharedAssetBlobUri(String(blob.blob_uri), candidate.hash);
        } catch {
          return "unavailable" as const;
        }
        await exec`DELETE FROM shared_asset_blobs WHERE content_sha256 = ${candidate.hash}`;
        // 仍持有咨询锁与行锁：存储删除抛错将回滚整个事务，避免丢行或破坏并发复用。
        await store.delete!(uri);
        return "deleted" as const;
      });
      if (outcome === "deleted") {
        result.deletedCount += 1;
        result.deletedHashes.push(candidate.hash);
      } else if (outcome === "referenced") {
        result.skippedReferenced += 1;
      } else if (outcome === "too_young") {
        result.skippedTooYoung += 1;
      } else if (outcome === "unavailable") {
        result.skippedUnavailable += 1;
      }
    } catch {
      result.failedCount += 1;
    }
  }

  return result;
}
