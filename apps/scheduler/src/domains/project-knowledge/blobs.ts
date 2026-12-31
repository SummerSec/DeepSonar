import { getSharedAssetBlobStore, sharedAssetBlobUri } from "../../blob-store/index.js";
import { KnowledgeCandidate, KNOWLEDGE_LIMITS, type KnowledgeCandidate as Candidate } from "@deepsonar/shared-types";
import { lockSharedAssetBlob } from "../shared-assets/blob-gc.js";
import { canonical, KnowledgeOperationError, reject, sha256, type KnowledgeDb } from "./types.js";

export async function writeKnowledgeBlob(db: KnowledgeDb, value: unknown): Promise<{ hash: string; bytes: number }> {
  const buffer = Buffer.from(canonical(value), "utf8");
  const hash = sha256(buffer);
  const uri = sharedAssetBlobUri(hash);
  const store = getSharedAssetBlobStore();
  const prepare = async (tx: import("postgres").ISql) => {
    await lockSharedAssetBlob(tx, hash);
    if (!await store.exists(uri)) await store.put(uri, buffer, { contentType: "application/json" });
    // 在登记引用前续期复用的旧孤儿，新对象仍随业务事务登记。
    await tx`UPDATE shared_asset_blobs SET created_at = clock_timestamp() WHERE content_sha256 = ${hash}`;
  };
  if (typeof db.begin === "function") await db.begin(prepare);
  else await prepare(db);
  return { hash, bytes: buffer.length };
}

export async function registerKnowledgeBlob(tx: KnowledgeDb, hash: string, bytes: number): Promise<void> {
  await lockSharedAssetBlob(tx, hash);
  const uri = sharedAssetBlobUri(hash);
  if (!(await getSharedAssetBlobStore().exists(uri))) {
    throw new KnowledgeOperationError("KNOWLEDGE_SOURCE_MISSING", "Knowledge blob is unavailable in CAS store");
  }
  await tx`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
    VALUES(${hash},${bytes},'application/json',${uri}) ON CONFLICT(content_sha256) DO NOTHING`;
}

export async function readKnowledgeBlob(db: KnowledgeDb, hash: string): Promise<unknown> {
  const [row] = await db`SELECT blob_uri,bytes FROM shared_asset_blobs WHERE content_sha256=${hash}`;
  if (!row) return reject("KNOWLEDGE_SOURCE_MISSING", "Knowledge content is unavailable");
  return readStoredKnowledgeBlob({ hash, uri: String(row.blob_uri), bytes: Number(row.bytes) });
}

/** 已在目录查询中取得存储元数据时，复用同一读取上限和完整性校验。 */
export async function readStoredKnowledgeBlob({ hash, uri, bytes }: { hash: string; uri: string; bytes: number }): Promise<unknown> {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > KNOWLEDGE_LIMITS.bundleBytes * 3)
    return reject("KNOWLEDGE_INPUT_TOO_LARGE", "Knowledge content exceeds the bounded CAS read budget");
  const content = await getSharedAssetBlobStore().get(uri);
  if (content.length !== bytes || sha256(content) !== hash) throw new KnowledgeOperationError("KNOWLEDGE_HASH_MISMATCH", "Knowledge content hash mismatch", "permanent_failure", "Stop using this frozen content and report its integrity failure to Scheduler; changing the requested hash cannot repair stored evidence.");
  return JSON.parse(content.toString("utf8")) as unknown;
}

/** Version CAS bytes are canonical JSON of the complete KnowledgeCandidate. */
export async function readKnowledgeVersionContent(db: KnowledgeDb, versionId: string): Promise<Candidate> {
  const [row] = await db`SELECT content_sha256,revoked_at FROM project_knowledge_versions WHERE id=${versionId}`;
  if (!row || row.revoked_at) return reject("KNOWLEDGE_REVOKED", "Knowledge version is unavailable");
  return KnowledgeCandidate.parse(await readKnowledgeBlob(db, String(row.content_sha256)));
}
