import type { ISql } from "postgres";
import { getSharedAssetBlobStore, assertSharedAssetBlobUri, sharedAssetUploadUri } from "../../blob-store/index.js";
import { config } from "../../config.js";
import { sql } from "../../db.js";
import { lockSharedAssetBlob } from "./blob-gc.js";

export interface QuotaScope {
  type: "platform" | "project" | "finding";
  projectId?: string | null;
  findingId?: string | null;
}

export function quotaKey(scope: QuotaScope) {
  if (scope.type === "platform") return "platform";
  // PostgreSQL 按 UUID 比较归属，锁键和预留也必须忽略 UUID 的大小写。
  return (scope.type === "finding" ? `finding:${scope.findingId}` : `project:${scope.projectId}`).toLowerCase();
}

export async function lockQuota(tx: ISql, scope: QuotaScope) {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`shared-assets:${quotaKey(scope)}`}, 0))`;
}

// 占用量包含仍待清理的字节。只有已确认删除或已纳入版本账本时才释放预留。
async function checkQuota(tx: ISql, scope: QuotaScope, extra: number) {
  const quota = scope.type === "finding" ? config.sharedAssets.findingQuotaBytes
    : scope.type === "platform" ? config.sharedAssets.platformQuotaBytes : config.sharedAssets.projectQuotaBytes;
  const owner = scope.type === "platform" ? tx`a.scope_type='platform'`
    : scope.type === "finding" ? tx`a.finding_id=${scope.findingId!}`
      : tx`a.scope_type='project' AND a.project_id=${scope.projectId!}`;
  const [usage] = await tx`SELECT
    (SELECT coalesce(sum(v.bytes),0) FROM shared_assets a JOIN shared_asset_versions v ON v.asset_id=a.id WHERE ${owner})
    + (SELECT coalesce(sum(bytes),0) FROM shared_asset_uploads WHERE quota_scope=${quotaKey(scope)}) AS total`;
  if (Number(usage.total) + extra > quota) throw new Error("asset_quota_exceeded");
}

type Upload = { id: string; sha: string; bytes: number; uri: string };

// 始终只删除本次预留自己的键。未知提交结果先查账，绝不按摘要删除其他人持有的文件。
async function discard(id: string, expiredOnly: boolean) {
  await sql.begin(async tx => {
    const [entry] = await tx`SELECT content_sha256 FROM shared_asset_uploads
      WHERE id=${id} AND (NOT ${expiredOnly} OR expires_at<=clock_timestamp()) FOR UPDATE SKIP LOCKED`;
    if (!entry) return;
    const uri = sharedAssetUploadUri(entry.content_sha256, id);
    const [committed] = await tx`SELECT 1 FROM shared_asset_blobs WHERE blob_uri=${uri}`;
    if (!committed) {
      const store = getSharedAssetBlobStore();
      if (!store.delete) throw new Error("asset_cleanup_unavailable");
      await store.delete(uri);
    }
    await tx`DELETE FROM shared_asset_uploads WHERE id=${id}`;
  });
}

// 准备时只锁本次预留，不占用项目配额锁、资产行或授权行。
// 预留独占的对象在登记索引之前不可查阅，成功时只发布指针，无需跨存储复制。
export async function withPreparedBlob<T>(
  scope: QuotaScope, file: { sha: string; content: Buffer; contentType: string; assetId?: string } | null,
  checkAccess: ((tx: ISql, scope: string, projectId: string | null) => Promise<void>) | undefined,
  commit: (upload: Upload | null) => Promise<T>,
): Promise<T> {
  if (!file) return commit(null);
  const { sha, content, contentType } = file;
  const bytes = content.byteLength;
  const id = await sql.begin(async tx => {
    await lockQuota(tx, scope);
    // 授权先于历史比较和配额判断。提交时仍须再次复核，不能跨文件准备持有授权锁。
    await checkAccess?.(tx, scope.type, scope.projectId ?? null);
    if (file.assetId) {
      const [known] = await tx`SELECT 1 FROM shared_asset_versions WHERE asset_id=${file.assetId} AND content_sha256=${sha}`;
      if (known) return null;
    }
    await checkQuota(tx, scope, bytes);
    const [row] = await tx`INSERT INTO shared_asset_uploads(quota_scope,content_sha256,bytes)
      VALUES (${quotaKey(scope)},${sha},${bytes}) RETURNING id`;
    return String(row.id);
  });
  if (!id) return commit(null);
  const ownUri = sharedAssetUploadUri(sha, id);
  try {
    // 先在短事务内等待早于本次预留的在途 GC 结束并读取已登记指针，不在对象存储 I/O 期间持有咨询锁。
    // 本次 shared_asset_uploads 已提交，后续发起的 GC 在核验引用时会命中该预留并跳过 target。
    const prepared = await sql.begin(async tx => {
      const [active] = await tx`SELECT id FROM shared_asset_uploads WHERE id=${id} FOR UPDATE`;
      if (!active) throw new Error("asset_upload_expired");
      await lockSharedAssetBlob(tx, sha);
      const [known] = await tx`SELECT blob_uri,bytes FROM shared_asset_blobs WHERE content_sha256=${sha}`;
      if (known && Number(known.bytes) !== bytes) throw new Error("asset_integrity_mismatch");
      const target = known ? assertSharedAssetBlobUri(known.blob_uri, sha) : ownUri;
      return { known: Boolean(known), target };
    });
    const uri = await sql.begin(async tx => {
      const [active] = await tx`SELECT id FROM shared_asset_uploads WHERE id=${id} FOR UPDATE`;
      if (!active) throw new Error("asset_upload_expired");
      const store = getSharedAssetBlobStore();
      if (!await store.exists(prepared.target)) {
        await store.put(prepared.target, content, { contentType, unpublished: !prepared.known });
      } else if (!prepared.known) {
        // 独占键在本次写入之前已存在，不能采用或删除不明来源的对象。
        await tx`DELETE FROM shared_asset_uploads WHERE id=${id}`;
        return null;
      }
      return prepared.target;
    });
    if (!uri) throw new Error("asset_upload_conflict");
    return await commit({ id, sha, bytes, uri });
  } finally {
    // 成功提交已清掉预留。回滚、重名或并发去重的副本单独回收。
    await discard(id, false).catch(() => console.warn("[共享文件] 本次暂存清理未确认，保留预留供后台复核"));
  }
}

// 由持有范围配额锁的最终事务调用，和版本、分类、审计一起提交。
export async function registerPreparedBlob(tx: ISql, scope: QuotaScope, upload: Upload, contentType: string) {
  const { id, sha, bytes, uri } = upload;
  const [held] = await tx`SELECT id FROM shared_asset_uploads WHERE id=${id} AND quota_scope=${quotaKey(scope)}
    AND content_sha256=${sha} AND bytes=${bytes} AND expires_at>clock_timestamp() FOR UPDATE`;
  if (!held) throw new Error("asset_upload_expired");
  await checkQuota(tx, scope, 0);
  await lockSharedAssetBlob(tx, sha);
  await tx`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
    VALUES (${sha},${bytes},${contentType},${uri}) ON CONFLICT(content_sha256) DO NOTHING`;
  const [blob] = await tx`SELECT blob_uri,bytes FROM shared_asset_blobs WHERE content_sha256=${sha}`;
  if (Number(blob.bytes) !== bytes) throw new Error("asset_integrity_mismatch");
  const winner = assertSharedAssetBlobUri(blob.blob_uri, sha);
  if (winner === uri) await tx`DELETE FROM shared_asset_uploads WHERE id=${id}`;
}

export async function reclaimAssetUploads(signal: AbortSignal) {
  let skipped = 0;
  // 按编号翻页，某个对象长期无法删除也不会挡住下一批。
  let after: string | null = null;
  while (!signal.aborted) {
    const rows: { id: string }[] = await sql`SELECT id FROM shared_asset_uploads
      WHERE expires_at<=clock_timestamp() AND (${after}::uuid IS NULL OR id>${after})
      ORDER BY id LIMIT 64`;
    for (const row of rows) {
      if (signal.aborted) break;
      try { await discard(row.id, true); }
      catch { skipped++; }
    }
    if (rows.length < 64) break;
    after = rows.at(-1)!.id;
  }
  if (skipped) console.warn("[共享文件] 有 %d 份暂存尚未完成回收", skipped);
}

export function startAssetUploadCleanup() {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function run() {
    try { await reclaimAssetUploads(controller.signal); }
    catch { console.warn("[共享文件] 暂存回收暂不可用，将在下轮重试"); }
    if (!controller.signal.aborted) timer = setTimeout(() => void run(), 60_000);
  }
  void run();
  return () => { controller.abort(); clearTimeout(timer); };
}
