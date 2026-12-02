import assert from "node:assert/strict";
import test from "node:test";
import { readJobCompletionRecovery } from "./routes.js";

const projection = {
  status: "needed" as const, code: "unknown_effect", recovery_revision: 3, wake_limit: 3, wakes_used: 0,
  deadline: "2026-12-02T17:05:03.000Z", blocking: { unknown: 1, pending: 0 }, truncated: false, remaining: 2,
};

test("#1397 没有 Attempt 时标 unknown/no_attempt，不冒充「没有恢复记录」", async () => {
  assert.deepEqual(await readJobCompletionRecovery(null, null), { state: "unknown", reason: "no_attempt" });
});

test("#1397 读到空投影时标 none（确实没有恢复状态）", async () => {
  assert.deepEqual(await readJobCompletionRecovery("attempt-1", async () => undefined), { state: "none" });
});

test("#1397 读到投影时只输出白名单字段", async () => {
  const view = await readJobCompletionRecovery("attempt-1", async () => projection);
  assert.equal(view.state, "recorded");
  assert.deepEqual(Object.keys(view).sort(), [
    "blocking", "code", "deadline", "recovery_revision", "remaining", "state",
    "status", "truncated", "wake_limit", "wakes_used",
  ]);
});

test("#1397 读取抛错标 unknown/read_failed，不静默当作没有记录", async () => {
  const view = await readJobCompletionRecovery("attempt-1", async () => { throw new Error("db down"); });
  assert.deepEqual(view, { state: "unknown", reason: "read_failed" });
});
