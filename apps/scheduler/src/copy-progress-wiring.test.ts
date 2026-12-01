import assert from "node:assert/strict";
import test from "node:test";
import { runWithCopyMarkers, type CopyMarkerPhase } from "./copy-progress-wiring.js";

const recorder = () => {
  const seen: CopyMarkerPhase[] = [];
  return { seen, note: async (phase: CopyMarkerPhase) => { seen.push(phase); } };
};

test("#1315 成功路径：先 started，回调 finished 被等待后返回", async () => {
  const r = recorder();
  const value = await runWithCopyMarkers({ note: r.note, run: async (onProgress) => {
    onProgress("copy_started");
    onProgress("copy_completed");
    return "ok";
  } });
  assert.equal(value, "ok");
  assert.deepEqual(r.seen, ["started", "finished"]);
});

test("#1315 失败路径：只写 failed，不写 finished", async () => {
  const r = recorder();
  await assert.rejects(runWithCopyMarkers({ note: r.note, run: async (onProgress) => {
    onProgress("copy_started");
    throw new Error("copy failed");
  } }), /copy failed/u);
  assert.deepEqual(r.seen, ["started", "failed"], "失败只清理，不得记成完成");
});

test("#1315 回调倒序（先 completed 后 started）也收敛：finished 先落，started 后落不改变结果", async () => {
  const r = recorder();
  await runWithCopyMarkers({ note: r.note, run: async (onProgress) => {
    onProgress("copy_completed");
    onProgress("copy_started");
    return null;
  } });
  // 倒序时两次写入都按「回调到来的顺序」落定；真正拒绝迟到 started 的是 SQL 侧的 settled 检查。
  assert.deepEqual(r.seen, ["finished", "started"], "倒序也要把两次写入等齐，不能丢写");
});

test("#1315 写标记失败不阻断执行", async () => {
  let ran = false;
  const value = await runWithCopyMarkers({ note: async () => { throw new Error("db down"); },
    run: async () => { ran = true; return 7; } });
  assert.equal(ran, true, "标记写失败不得阻断拷贝本身");
  assert.equal(value, 7);
});
