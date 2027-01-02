import assert from "node:assert/strict";
import test from "node:test";
import { warmupNotice, type WarmupHealth, formatHealthOpenSandbox, healthOpenSandboxDegraded } from "./health-status";

test("OpenSandbox health copy stays hidden when the probe is skipped", () => {
  assert.equal(formatHealthOpenSandbox(undefined), null);
  assert.equal(formatHealthOpenSandbox({ level: "skipped", ready: true }), null);
  assert.equal(healthOpenSandboxDegraded({ level: "skipped", ready: true }), false);
});

test("OpenSandbox health copy reports ready and fail-closed states without probe text", () => {
  assert.equal(formatHealthOpenSandbox({ level: "ok", ready: true }), "OpenSandbox 就绪");
  assert.equal(formatHealthOpenSandbox({ level: "error", ready: false }), "OpenSandbox 不可达");
  assert.equal(formatHealthOpenSandbox({ level: "unconfigured", ready: false }), "OpenSandbox 未配置");
  assert.equal(healthOpenSandboxDegraded({ level: "ok", ready: true }), false);
  assert.equal(healthOpenSandboxDegraded({ level: "error", ready: false }), true);
  assert.equal(healthOpenSandboxDegraded({ level: "unconfigured", ready: false }), true);
});

test("#2236 管理面可达但熔断时显示暂停，恢复后才显示就绪", () => {
  const blocked = { level: "ok", ready: false, error: null, domain: "<redacted>" } as const;
  assert.equal(formatHealthOpenSandbox(blocked), "OpenSandbox 暂停领取");
  assert.equal(healthOpenSandboxDegraded(blocked), true);
  const healthy = { ...blocked, ready: true };
  assert.equal(formatHealthOpenSandbox(healthy), "OpenSandbox 就绪");
  assert.equal(healthOpenSandboxDegraded(healthy), false);
});

test("startup notice uses only measured bytes and hides itself when ready", () => {
  const progress = { stage: "downloading" as const, image: "deepsonar-base", version: "v1.2.3",
    completed: 2, pull_attempt: 1, failure: null, downloaded_bytes: 512, total_bytes: 1024 };
  const state: WarmupHealth = { status: "preparing", attempt: 1, required: 4, error: null, retry_at: null, progress };
  assert.equal(warmupNotice(null), null);
  const aggregate = warmupNotice({ ...state, progress: undefined })!;
  assert.doesNotMatch(aggregate.details, /0\/4|deepsonar-base|%/);
  const limited = warmupNotice({ ...state, status: "failed", error: null,
    progress: { ...progress, image: null, version: null, failure: null } })!;
  assert.match(limited.details, /2\/4.*联系管理员/);
  assert.doesNotMatch(limited.details, /deepsonar-base|v1.2.3/);
  assert.equal(warmupNotice({ ...state, status: "ready" }), null);
  assert.match(warmupNotice(state)!.details, /2\/4.*deepsonar-base v1.2.3.*下载中.*512 B.*1.0 KB.*50%/);
  const partial = warmupNotice({ ...state, progress: { ...progress, total_bytes: null } })!;
  assert.equal(partial.percent, null);
  assert.match(partial.details, /512 B/);
  assert.doesNotMatch(partial.details, /%/);
  const retry = warmupNotice({ ...state, attempt: 3, progress: { ...progress, pull_attempt: 2, stage: "extracting" } })!;
  assert.match(retry.details, /准备重试中（第 2 次）.*下载重试中（第 1 次）.*解压中/);
  const failure = warmupNotice({ ...state, status: "failed", error: "raw-error", retry_at: "later",
    progress: { ...progress, pull_attempt: 2, failure: "disk_full" } })!;
  assert.doesNotMatch(failure.details, /重试中/);
  const resumed = warmupNotice({ ...state, progress: { ...progress, pull_attempt: 2 } })!;
  assert.match(resumed.details, /下载重试中（第 1 次）/);
  assert.doesNotMatch(resumed.details, /将自动重试/);
  assert.match(failure.details, /清理磁盘.*自动重试/);
  assert.doesNotMatch(failure.details, /raw-error/);
});
