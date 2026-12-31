import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalBlobStore, sharedAssetBlobUri, type BlobStore } from "../../blob-store/index.js";
import { reclaimOrphanSharedAssetBlobs } from "./blob-gc.js";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function createFakeBlobDb(options: {
  blobs: Array<{ content_sha256: string; blob_uri: string; created_at: Date }>;
  sharedAssetVersions?: string[];
  sharedAssetUploads?: string[];
  knowledgeVersions?: string[];
  skillSources?: Array<{ catalog_snapshot_hash?: string | null; candidate_hash?: string | null }>;
  knowledgeReceipts?: Array<{ blob_hash: string | null }>;
  workManifests?: Array<{ input_manifest_json: unknown }>;
  assignmentManifests?: Array<{ input_manifest_json: unknown }>;
  jobSnapshots?: Array<{ agent_snapshot_json: unknown }>;
}) {
  const blobs = options.blobs.map((row) => ({ ...row }));
  const sharedAssetVersions = options.sharedAssetVersions ?? [];
  const sharedAssetUploads = options.sharedAssetUploads ?? [];
  const knowledgeVersions = options.knowledgeVersions ?? [];
  const skillSources = options.skillSources ?? [];
  const knowledgeReceipts = options.knowledgeReceipts ?? [];
  const workManifests = options.workManifests ?? [];
  const assignmentManifests = options.assignmentManifests ?? [];
  const jobSnapshots = options.jobSnapshots ?? [];

  const pending = new Set<string>();
  const checks: string[] = [];
  const makeExecutor = (workingBlobs: typeof blobs) => {
    const exec = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<Array<Record<string, unknown>>> => {
      const text = strings.join("?").replace(/\s+/g, " ").trim();
      if (text.startsWith("SELECT pg_advisory_xact_lock")) return [];
      if (text.startsWith("SELECT content_sha256 FROM shared_asset_versions")) {
        return sharedAssetVersions.map((h) => ({ content_sha256: h }));
      }
      if (text.startsWith("SELECT content_sha256 FROM shared_asset_uploads")) {
        return sharedAssetUploads.map((h) => ({ content_sha256: h }));
      }
      if (text.startsWith("SELECT content_sha256 FROM project_knowledge_versions")) {
        return knowledgeVersions.map((h) => ({ content_sha256: h }));
      }
      if (text.startsWith("SELECT catalog_snapshot_hash FROM skill_sources")) {
        return skillSources.filter((s) => s.catalog_snapshot_hash != null).map((s) => ({ catalog_snapshot_hash: s.catalog_snapshot_hash }));
      }
      if (text.startsWith("SELECT candidate_hash FROM skill_sources")) {
        return skillSources.filter((s) => s.candidate_hash != null).map((s) => ({ candidate_hash: s.candidate_hash }));
      }
      if (text.startsWith("SELECT result_json->>'blob_hash' AS hash FROM project_knowledge_receipts")) {
        return knowledgeReceipts.map((r) => ({ hash: r.blob_hash }));
      }
      if (text === "SELECT input_manifest_json FROM project_knowledge_work") return workManifests;
      if (text === "SELECT input_manifest_json FROM project_knowledge_job_assignments") return assignmentManifests;
      if (text.startsWith("SELECT agent_snapshot_json FROM jobs")) return jobSnapshots;
      if (text.startsWith("SELECT content_sha256 FROM shared_asset_blobs")) {
        return workingBlobs.map((b) => ({ content_sha256: b.content_sha256 }));
      }
      if (text.startsWith("SELECT content_sha256, created_at FROM shared_asset_blobs")) {
        return workingBlobs.map((b) => ({ content_sha256: b.content_sha256, created_at: b.created_at }));
      }
      if (text.startsWith("SELECT 1 AS referenced WHERE")) {
        const target = String(values[0]);
        assert.ok(values.every(value => value === target));
        checks.push(target);
        return sharedAssetUploads.includes(target) ? [{ referenced: 1 }] : [];
      }
      if (text.startsWith("SELECT content_sha256, blob_uri, created_at, gc_pending FROM shared_asset_blobs")
        || text.startsWith("SELECT blob_uri FROM shared_asset_blobs")) {
        const target = String(values[0]);
        const found = workingBlobs.find(b => b.content_sha256 === target);
        return found ? [{ ...found, gc_pending: pending.has(target) }] : [];
      }
      if (text.startsWith("UPDATE shared_asset_blobs SET gc_pending")) {
        pending.add(String(values[0]));
        return [];
      }
      if (text.startsWith("DELETE FROM shared_asset_blobs")) {
        const target = String(values[0]);
        const idx = workingBlobs.findIndex((b) => b.content_sha256 === target);
        if (idx >= 0) workingBlobs.splice(idx, 1);
        return [];
      }
      throw new Error(`Unexpected fake SQL: ${text}`);
    };
    return exec;
  };

  const db = Object.assign(makeExecutor(blobs), {
    begin: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const staged = blobs.map((b) => ({ ...b }));
      const result = await fn(makeExecutor(staged));
      blobs.splice(0, blobs.length, ...staged);
      return result;
    },
  });

  return { db: db as unknown as NonNullable<Parameters<typeof reclaimOrphanSharedAssetBlobs>[0]>["db"], blobs, pending, checks };
}

test("#2014 Blob GC 在 unresolved_roots > 0 时 fail closed 终止全部删除", async () => {
  const orphanHash = sha256Hex("orphan-unresolved");
  const fake = createFakeBlobDb({
    blobs: [{ content_sha256: orphanHash, blob_uri: sharedAssetBlobUri(orphanHash), created_at: new Date("2026-01-01T00:00:00Z") }],
    workManifests: [{ input_manifest_json: "corrupted-not-array" }],
  });
  let deleteCalls = 0;
  const store: BlobStore = {
    kind: "s3",
    put: async () => {},
    get: async () => Buffer.alloc(0),
    exists: async () => true,
    delete: async () => { deleteCalls += 1; return true; },
    materializeLocal: async (key) => key,
  };
  const res = await reclaimOrphanSharedAssetBlobs({
    db: fake.db,
    store,
    now: new Date("2026-12-30T00:00:00Z"),
  });
  assert.equal(res.abortedDueToUnresolvedRoots, true);
  assert.ok(res.unresolvedRoots >= 1);
  assert.equal(res.deletedCount, 0);
  assert.equal(deleteCalls, 0);
  assert.equal(fake.blobs.length, 1);
});

test("#2014 Blob GC 保护新写入宽限期与在途 shared_asset_uploads 预留，并在 store.delete 失败时回滚 DB 行", async () => {
  const now = new Date("2026-12-30T12:00:00Z");
  const youngHash = sha256Hex("young");
  const uploadHash = sha256Hex("in-flight-upload");
  const failHash = sha256Hex("store-delete-fails");
  const fake = createFakeBlobDb({
    blobs: [
      { content_sha256: youngHash, blob_uri: sharedAssetBlobUri(youngHash), created_at: new Date(now.getTime() - 60_000) },
      { content_sha256: uploadHash, blob_uri: sharedAssetBlobUri(uploadHash), created_at: new Date(now.getTime() - 3600_000) },
      { content_sha256: failHash, blob_uri: sharedAssetBlobUri(failHash), created_at: new Date(now.getTime() - 3600_000) },
    ],
    sharedAssetUploads: [uploadHash],
  });
  const deletedUris: string[] = [];
  const store: BlobStore = {
    kind: "s3",
    put: async () => {},
    get: async () => Buffer.alloc(0),
    exists: async () => true,
    delete: async (uri) => {
      deletedUris.push(uri);
      throw new Error("simulated s3 delete failure");
    },
    materializeLocal: async (key) => key,
  };
  const res = await reclaimOrphanSharedAssetBlobs({ db: fake.db, store, now });
  assert.equal(res.abortedDueToUnresolvedRoots, false);
  assert.equal(res.skippedTooYoung, 1);
  assert.equal(res.candidates, 1);
  assert.equal(res.deletedCount, 0);
  assert.equal(res.failedCount, 1);
  assert.deepEqual(deletedUris, [sharedAssetBlobUri(failHash)]);
  assert.equal(fake.blobs.length, 3, "存储删除失败必须回滚数据库行");
});

test("#2160 中止仅结算已开始的对象，单项失败不提前锁住后续对象", async () => {
  const hashes = ["first", "second", "last"].map(sha256Hex);
  for (const abort of [true, false]) {
    const controller = new AbortController();
    const fake = createFakeBlobDb({ blobs: hashes.map(hash => ({
      content_sha256: hash, blob_uri: sharedAssetBlobUri(hash), created_at: new Date(0),
    })) });
    const touched: string[][] = [];
    const store: BlobStore = {
      kind: "fs", put: async () => {}, get: async () => Buffer.alloc(0), materializeLocal: async key => key,
      exists: async () => false,
      delete: async key => {
        touched.push([...fake.pending]);
        if (key === sharedAssetBlobUri(hashes[0]!)) {
          if (abort) controller.abort();
          throw new Error("删除回执待核对");
        }
        return true;
      },
    };
    const result = await reclaimOrphanSharedAssetBlobs({ db: fake.db, signal: controller.signal, store });
    assert.equal(result.failedCount, 1);
    assert.deepEqual(touched[0], [hashes[0]], "首个对象删除时其余对象尚未标记");
    assert.deepEqual(fake.checks, abort ? hashes.slice(0, 1) : hashes);
    assert.deepEqual(result.deletedHashes, abort ? [] : hashes.slice(1));
    assert.deepEqual(fake.blobs.map(row => row.content_sha256), abort ? hashes : hashes.slice(0, 1));
    if (abort) assert.deepEqual([...fake.pending], [hashes[0]]);
  }
});

test("#2014 Blob GC 在真实 FS BlobStore 与模拟 S3 BlobStore 上仅删除真正孤儿对象", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-blob-gc-"));
  try {
    const now = new Date("2026-12-30T12:00:00Z");
    const fsStore = new LocalBlobStore(dir);
    const orphanHash = sha256Hex("fs-orphan");
    const keptHash = sha256Hex("fs-kept");
    const orphanUri = sharedAssetBlobUri(orphanHash);
    const keptUri = sharedAssetBlobUri(keptHash);
    await fsStore.put(orphanUri, Buffer.from("fs-orphan"));
    await fsStore.put(keptUri, Buffer.from("fs-kept"));

    const fsFake = createFakeBlobDb({
      blobs: [
        { content_sha256: orphanHash, blob_uri: orphanUri, created_at: new Date(now.getTime() - 3600_000) },
        { content_sha256: keptHash, blob_uri: keptUri, created_at: new Date(now.getTime() - 3600_000) },
      ],
      knowledgeVersions: [keptHash],
    });
    const fsRes = await reclaimOrphanSharedAssetBlobs({ db: fsFake.db, store: fsStore, now });
    assert.equal(fsRes.deletedCount, 1);
    assert.deepEqual(fsRes.deletedHashes, [orphanHash]);
    assert.equal(await fsStore.exists(orphanUri), false);
    assert.equal(await fsStore.exists(keptUri), true);

    // 模拟 S3 BlobStore
    const s3Objects = new Map<string, Buffer>([
      [orphanUri, Buffer.from("s3-orphan")],
      [keptUri, Buffer.from("s3-kept")],
    ]);
    const s3Store: BlobStore = {
      kind: "s3",
      put: async (uri, bytes) => { s3Objects.set(uri, bytes); },
      get: async (uri) => s3Objects.get(uri) ?? Buffer.alloc(0),
      exists: async (uri) => s3Objects.has(uri),
      delete: async (uri) => s3Objects.delete(uri),
      materializeLocal: async (key) => key,
    };
    const s3Fake = createFakeBlobDb({
      blobs: [
        { content_sha256: orphanHash, blob_uri: orphanUri, created_at: new Date(now.getTime() - 3600_000) },
        { content_sha256: keptHash, blob_uri: keptUri, created_at: new Date(now.getTime() - 3600_000) },
      ],
      skillSources: [{ catalog_snapshot_hash: keptHash }],
    });
    const s3Res = await reclaimOrphanSharedAssetBlobs({ db: s3Fake.db, store: s3Store, now });
    assert.equal(s3Res.deletedCount, 1);
    assert.equal(s3Objects.has(orphanUri), false);
    assert.equal(s3Objects.has(keptUri), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
