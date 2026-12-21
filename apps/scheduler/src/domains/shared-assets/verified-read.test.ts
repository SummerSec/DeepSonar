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
  const full = barrier<number>();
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
      if (reads === MAX_CONCURRENT_ASSET_READS + 1) full.resolve(reads);
      await release.promise;
      signal.throwIfAborted();
      yield bytes;
    },
  };
  setSharedAssetBlobStoreForTests(store);
  try {
    const backfillController = new AbortController();
    const read = async (operation: "backfill" | "preview", signal = new AbortController().signal) => {
      let response: unknown;
      await withVerifiedAssetRead({ uri, size: bytes.byteLength, sha256, operation, signal },
        async result => { response = result; });
      return response;
    };
    const backfill = read("backfill", backfillController.signal);
    assert.deepEqual(await read("backfill"), { error: "asset_read_busy" });
    const interactive = Array.from({ length: MAX_CONCURRENT_ASSET_READS }, () => read("preview"));
    // 有任一预览被提前拒绝时直接失败，避免一直等待读取名额。
    assert.equal(await Promise.race([full.promise, ...interactive]), MAX_CONCURRENT_ASSET_READS + 1);
    assert.deepEqual(await read("preview"), { error: "asset_read_busy" });
    backfillController.abort();
    release.resolve();
    assert.equal(await backfill, undefined);
    for (const result of await Promise.all(interactive)) assert.deepEqual(result, { prefix: bytes });
    assert.deepEqual(await read("backfill"), { prefix: bytes });
  } finally {
    release.resolve();
    setSharedAssetBlobStoreForTests(null);
  }
});
