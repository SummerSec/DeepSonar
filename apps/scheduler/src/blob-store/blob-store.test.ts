import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import type { S3Client } from "@aws-sdk/client-s3";
import {
  LocalBlobStore,
  S3BlobStore,
  assertSharedAssetBlobUri,
  assertTrafficEvidenceBlobUri,
  objectKeyFor,
  parseBlobStoreKind,
  sharedAssetBlobUri,
  trafficEvidenceBlobUri,
} from "./index.js";

test("shared asset blob uri is CAS path", () => {
  const sha = "a".repeat(64);
  assert.equal(sharedAssetBlobUri(sha), `shared-assets/sha256/aa/${sha}`);
  assert.equal(assertSharedAssetBlobUri(`shared-assets/sha256/aa/${sha}`), `shared-assets/sha256/aa/${sha}`);
  assert.throws(() => sharedAssetBlobUri("not-a-hash"), /invalid_asset_blob_sha256/);
  assert.throws(() => assertSharedAssetBlobUri("shared-assets/sha256/bb/" + "a".repeat(64)), /invalid_asset_blob_uri/);
  assert.throws(() => assertSharedAssetBlobUri("../etc/passwd"), /invalid_asset_blob_uri/);
});

test("objectKeyFor applies optional prefix", () => {
  const sha = "b".repeat(64);
  const uri = sharedAssetBlobUri(sha);
  assert.equal(objectKeyFor("", uri), uri);
  assert.equal(objectKeyFor("deepsonar/blobs", uri), `deepsonar/blobs/${uri}`);
  assert.equal(objectKeyFor("/deepsonar/blobs/", uri), `deepsonar/blobs/${uri}`);
});

test("parseBlobStoreKind only accepts fs|s3 and rejects leftover aliases", () => {
  assert.equal(parseBlobStoreKind(undefined), "fs");
  assert.equal(parseBlobStoreKind("fs"), "fs");
  assert.equal(parseBlobStoreKind("S3"), "s3");
  for (const leftover of ["local", "file", "filesystem", "minio", "object"]) {
    assert.throws(() => parseBlobStoreKind(leftover), /unsupported_blob_store/);
  }
  assert.throws(() => parseBlobStoreKind("nfs"), /unsupported_blob_store/);
});

test("S3 查阅直接消费响应分块，取消时关闭流", async () => {
  const body = new Readable({ read() {} });
  let sent = 0;
  const client = {
    async send() {
      sent++;
      body.push(Buffer.from("第一块"));
      return { Body: body };
    },
  } as unknown as S3Client;
  const store = new S3BlobStore({ bucket: "fixtures", cacheDir: os.tmpdir(), client });
  const controller = new AbortController();
  const reader = store.readStream(sharedAssetBlobUri("a".repeat(64)), controller.signal);
  const first = await reader.next();
  assert.deepEqual(first.value, Buffer.from("第一块"));
  controller.abort();
  await assert.rejects(reader.next(), { name: "AbortError" });
  assert.equal(body.destroyed, true);
  assert.equal(sent, 1);
});

test("LocalBlobStore put/get/exists/materialize", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deepsonar-blob-"));
  try {
    const store = new LocalBlobStore(root);
    const bytes = Buffer.from("hello-shared-asset");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const key = sharedAssetBlobUri(sha);

    assert.equal(await store.exists(key), false);
    await store.put(key, bytes, { contentType: "text/plain" });
    assert.equal(await store.exists(key), true);
    assert.deepEqual(await store.get(key), bytes);
    // Idempotent put of identical CAS content.
    await store.put(key, bytes);
    const local = await store.materializeLocal(key);
    assert.equal(path.normalize(local), path.normalize(path.join(root, ...key.split("/"))));
    assert.deepEqual(await store.get(key), bytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("LocalBlobStore rejects path escape keys", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deepsonar-blob-"));
  try {
    const store = new LocalBlobStore(root);
    await assert.rejects(() => store.get("shared-assets/../secret"), /invalid_asset_blob_uri/);
    await assert.rejects(() => store.get("traffic-evidence/../secret"), /invalid_traffic_blob_uri/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("LocalBlobStore supports traffic-evidence keys and deletion", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deepsonar-traffic-blob-"));
  try {
    const store = new LocalBlobStore(root);
    const projectId = "11111111-1111-4111-8111-111111111111";
    const attemptId = "22222222-2222-4222-8222-222222222222";
    const bytes = Buffer.from("raw-http-evidence");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const key = trafficEvidenceBlobUri(projectId, attemptId, sha);
    assert.equal(assertTrafficEvidenceBlobUri(key), key);

    await store.put(key, bytes, { contentType: "application/json" });
    assert.equal(await store.exists(key), true);
    assert.deepEqual(await store.get(key), bytes);
    assert.equal(await store.delete(key), true);
    assert.equal(await store.exists(key), false);
    assert.equal(await store.delete(key), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
