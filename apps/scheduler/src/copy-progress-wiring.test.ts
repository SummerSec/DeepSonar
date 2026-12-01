import assert from "node:assert/strict";
import test from "node:test";
import { runWithCopyMarkers, type CopyMarkerPhase } from "./copy-progress-wiring.js";

const tick = (ms = 25) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const gate = () => {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { opened, release };
};

test("#1315 返回前必须等 finished 落定（删掉等待即失败）", async () => {
  const g = gate();
  const seen: CopyMarkerPhase[] = [];
  const pending = runWithCopyMarkers({
    note: async (phase) => { if (phase === "finished") await g.opened; seen.push(phase); },
    run: async (onProgress) => { onProgress("copy_started"); onProgress("copy_completed"); return "ok"; },
  });
  let resolved = false;
  void pending.then(() => { resolved = true; });
  await tick();
  assert.equal(resolved, false, "finished 未落定前不得返回");
  assert.deepEqual(seen, ["started"], "finished 还没落定");
  g.release();
  assert.equal(await pending, "ok");
  assert.deepEqual(seen, ["started", "finished"]);
});

test("#1315 失败时先等已排队写入，再写 failed（不得提前清理）", async () => {
  const g = gate();
  const seen: CopyMarkerPhase[] = [];
  const pending = runWithCopyMarkers({
    note: async (phase) => { if (phase === "started") await g.opened; seen.push(phase); },
    run: async (onProgress) => { onProgress("copy_started"); throw new Error("copy failed"); },
  });
  let settled = false;
  void pending.catch(() => { settled = true; });
  await tick();
  assert.equal(settled, false, "started 未落定时不得收尾");
  assert.deepEqual(seen, [], "尚未写入任何标记");
  g.release();
  await assert.rejects(pending, /copy failed/u);
  assert.deepEqual(seen, ["started", "failed"], "先落 started，再落 failed");
});

test("#1315 写标记拒绝不被吞成成功，也不阻断执行", async () => {
  const calls: CopyMarkerPhase[] = [];
  let ran = false;
  const value = await runWithCopyMarkers({
    note: async (phase) => { calls.push(phase); if (phase === "started") throw new Error("db down"); },
    run: async (onProgress) => { onProgress("copy_started"); ran = true; return 7; },
  });
  assert.equal(ran, true, "标记写失败不得阻断拷贝");
  assert.equal(value, 7, "标记写失败也不得把成功变成失败");
  assert.deepEqual(calls, ["started"], "只写回调触发的 started，没有 completed 就不写 finished");
});

test("#1315 失败路径里写标记的拒绝也不得吞掉原始错误", async () => {
  const calls: CopyMarkerPhase[] = [];
  await assert.rejects(runWithCopyMarkers({
    note: async (phase) => { calls.push(phase); if (phase === "started") throw new Error("db down"); },
    run: async (onProgress) => { onProgress("copy_started"); throw new Error("copy failed"); },
  }), /copy failed/u, "原始失败原因必须保留");
  assert.deepEqual(calls, ["started", "failed"], "failed 清理确实被执行过一次");
});
