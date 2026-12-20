import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { setSharedAssetBlobStoreForTests } from "../../blob-store/index.js";
import type { BlobStore } from "../../blob-store/types.js";
import { MAX_CONCURRENT_ASSET_READS, withVerifiedAssetRead } from "./verified-read.js";

function barrier<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test("后台补算独占一个读取名额，可取消且不占用交互读取名额", async () => {
  const bytes = Buffer.from("后台复查");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const uri = `shared-assets/sha256/${sha256.slice(0, 2)}/${sha256}`;
  const entered = barrier<number>();
  const release = barrier();
  let reads = 0;
  const store: BlobStore = {
    kind: "fs",
    async put() {},
    async get() { return bytes; },
    async exists() { return true; },
    async materializeLocal() { return "/tmp/unused"; },
    async *readStream(_key, signal) {
      reads++;
      entered.resolve(reads);
      await release.promise;
      signal.throwIfAborted();
      yield bytes;
    },
  };
  setSharedAssetBlobStoreForTests(store);
  try {
    const backfillController = new AbortController();
    const backfill = withVerifiedAssetRead({
      uri, size: bytes.byteLength, sha256, operation: "backfill", signal: backfillController.signal,
    }, async () => {});
    await entered.promise;

    let secondRead = false;
    const interactive = withVerifiedAssetRead({
      uri, size: bytes.byteLength, sha256, operation: "preview", signal: new AbortController().signal,
    }, async result => {
      secondRead = "prefix" in result;
    });
    while (reads < 2) await new Promise(resolve => setImmediate(resolve));

    let busy: unknown;
    await withVerifiedAssetRead({
      uri, size: bytes.byteLength, sha256, operation: "backfill", signal: new AbortController().signal,
    }, async result => { busy = result; });
    assert.deepEqual(busy, { error: "asset_read_busy" });
    assert.equal(reads, 2);
    assert.equal(MAX_CONCURRENT_ASSET_READS, 4);

    backfillController.abort();
    release.resolve();
    await Promise.all([backfill, interactive]);
    assert.equal(secondRead, true);
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }
});
