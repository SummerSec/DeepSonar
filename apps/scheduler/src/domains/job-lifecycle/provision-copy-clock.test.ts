import assert from "node:assert/strict";
import test from "node:test";
import { provisionCopyDue } from "./provision-copy-clock.js";

const at = (value: string) => new Date(value);
const claimed = at("2026-12-01T00:00:00.000Z");

test("#1315 没有进度时按基础预算收口", () => {
  assert.equal(provisionCopyDue({ claimedAt: claimed, attemptState: null, budgetSec: 300, now: at("2026-12-01T00:04:59Z") }), false);
  assert.equal(provisionCopyDue({ claimedAt: claimed, attemptState: null, budgetSec: 300, now: at("2026-12-01T00:05:00Z") }), true);
});

test("#1315 拷贝进行中放宽到 2×，但到点仍收口", () => {
  const state = { provision_copy_active_at: "2026-12-01T00:04:00.000Z" };
  assert.equal(provisionCopyDue({ claimedAt: claimed, attemptState: state, budgetSec: 300, now: at("2026-12-01T00:09:59Z") }), false);
  assert.equal(provisionCopyDue({ claimedAt: claimed, attemptState: state, budgetSec: 300, now: at("2026-12-01T00:10:00Z") }), true);
});

test("#1315 有效进度把起点推到最近一次完成（仍在 2× 硬上限内）", () => {
  const state = { provision_progress_at: "2026-12-01T00:04:00.000Z" };
  assert.equal(provisionCopyDue({ claimedAt: claimed, attemptState: state, budgetSec: 300, now: at("2026-12-01T00:08:59Z") }), false);
  assert.equal(provisionCopyDue({ claimedAt: claimed, attemptState: state, budgetSec: 300, now: at("2026-12-01T00:09:00Z") }), true);
  // 超过硬上限后，进度再新也必须收口。
  const late = { provision_progress_at: "2026-12-01T00:08:00.000Z" };
  assert.equal(provisionCopyDue({ claimedAt: claimed, attemptState: late, budgetSec: 300, now: at("2026-12-01T00:10:00Z") }), true);
});

test("#1315 2× 硬上限：反复刷新进度也不能无限延期", () => {
  const state = { provision_progress_at: "2026-12-01T00:09:59.000Z" };
  assert.equal(provisionCopyDue({ claimedAt: claimed, attemptState: state, budgetSec: 300, now: at("2026-12-01T00:10:01Z") }), true,
    "超过 claimed_at + 2×预算必须收口");
});

test("#1315 非法/越界时间不算进度（含用户 payload 形状）", () => {
  for (const bad of ["not-a-date", "2026-13-40T00:00:00Z", "2026-11-30T23:59:59Z", "2026-12-01T05:00:00Z", 7, null]) {
    assert.equal(provisionCopyDue({ claimedAt: claimed, attemptState: { provision_progress_at: bad }, budgetSec: 300,
      now: at("2026-12-01T00:06:00Z") }), true, `非法进度不得延后收口：${String(bad)}`);
  }
});
