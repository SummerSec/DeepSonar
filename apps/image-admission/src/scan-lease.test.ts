import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { heartbeatMs, withScanHeartbeat } from "./scan-lease.js";

test("#2049 扫描半小时持续续期，结束即停", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let beats = 0;
  const result = await withScanHeartbeat("long", async () => { beats++; }, async (signal) => {
    for (let elapsed = 0; elapsed < 30 * 60_000; elapsed += heartbeatMs) {
      t.mock.timers.tick(heartbeatMs);
      await setImmediate();
      assert.equal(signal.aborted, false);
    }
    return "done";
  });
  assert.equal(result, "done");
  assert.equal(beats, Math.ceil(30 * 60_000 / heartbeatMs));
  t.mock.timers.tick(heartbeatMs);
  assert.equal(beats, Math.ceil(30 * 60_000 / heartbeatMs));
});

for (const stalled of [false, true]) {
  test(`#2049 续期${stalled ? "无响应" : "失败"}时取消在途命令，不接受迟到结果`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let beats = 0;
    const scan = withScanHeartbeat("lost", async () => {
      beats++;
      if (stalled) await new Promise(() => {});
      throw new Error("数据库不可用");
    }, async (signal) => {
      t.mock.timers.tick(heartbeatMs);
      await setImmediate();
      if (stalled) t.mock.timers.tick(heartbeatMs);
      assert.equal(signal.aborted, true);
      return "late";
    });
    await assert.rejects(scan, { code: "SCAN_LEASE_EXPIRED" });
    t.mock.timers.tick(heartbeatMs);
    assert.equal(beats, 1);
  });
}
