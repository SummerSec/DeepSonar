import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  OPENSANDBOX_UPLOAD_CIRCUIT_OPEN,
  UPLOAD_CIRCUIT_COOLDOWN_MS,
  UPLOAD_CIRCUIT_JOBS_TO_TRIP,
  UPLOAD_CIRCUIT_WAVES_TO_TRIP,
  claimOpenSandboxUploadTrial,
  classifyOpenSandboxUploadFailure,
  createOpenSandboxUploadCircuitError,
  openSandboxUploadCircuitAllowsDispatch,
  openSandboxUploadCircuitStatus,
  probeOpenSandboxUploadBeforeDispatch,
  recordOpenSandboxJobOutcome,
  releaseOpenSandboxUploadTrial,
  resetOpenSandboxUploadCircuitForTests,
  sealOpenSandboxUploadWave,
  setOpenSandboxUploadCircuitTestHooks,
  tripOpenSandboxUploadCircuit,
} from "./opensandbox-upload-circuit.js";
import { bindScheduleWake, noteCreateCircuitCooldownWake, unbindScheduleWake } from "./schedule-wake.js";

test.beforeEach(() => {
  resetOpenSandboxUploadCircuitForTests();
  setOpenSandboxUploadCircuitTestHooks({ autoRestart: false });
});

const uploadErr = Object.assign(new Error("Upload failed (status=500)"), {
  statusCode: 500,
  code: "UNEXPECTED_RESPONSE",
});

test("upload failure classifier matches transient upload 5xx and rejects auth errors", () => {
  assert.equal(classifyOpenSandboxUploadFailure(uploadErr), true);
  assert.equal(
    classifyOpenSandboxUploadFailure(Object.assign(new Error("forbidden"), { statusCode: 403 })),
    false,
  );
  assert.equal(classifyOpenSandboxUploadFailure(createOpenSandboxUploadCircuitError()), false);
});

test("two consecutive all-upload waves trip the circuit and block dispatch", async () => {
  let now = 1_000_000;
  const alerts: string[] = [];
  setOpenSandboxUploadCircuitTestHooks({
    now: () => now,
    dockerRestart: async () => {
      throw new Error("restart must stay gated");
    },
    alertSink: (line) => {
      alerts.push(line);
    },
  });

  const scope = { projectId: "p1", canvasId: "c1" };
  for (let i = 0; i < UPLOAD_CIRCUIT_WAVES_TO_TRIP; i++) {
    await recordOpenSandboxJobOutcome({ ...scope, ok: false, error: uploadErr });
    await recordOpenSandboxJobOutcome({ ...scope, ok: false, error: uploadErr });
    await sealOpenSandboxUploadWave(scope);
    now += 5 * 60 * 1000;
  }

  const status = openSandboxUploadCircuitStatus();
  assert.equal(status.state, "open");
  assert.equal(openSandboxUploadCircuitAllowsDispatch(), false);
  assert.match(status.lastTripReason ?? "", /consecutive_upload_waves|upload_failures/);
  assert.ok(alerts.some((line) => line.includes("ALERT opensandbox_upload_persistent")));
  assert.match(
    createOpenSandboxUploadCircuitError(status).message,
    new RegExp(OPENSANDBOX_UPLOAD_CIRCUIT_OPEN),
  );
});

test("absolute upload failure count inside the window trips without waiting for waves", async () => {
  let now = 2_000_000;
  setOpenSandboxUploadCircuitTestHooks({ now: () => now });

  for (let i = 0; i < UPLOAD_CIRCUIT_JOBS_TO_TRIP; i++) {
    await recordOpenSandboxJobOutcome({
      projectId: "p2",
      canvasId: "c2",
      ok: false,
      error: uploadErr,
    });
    now += 1_000;
  }

  assert.equal(openSandboxUploadCircuitStatus().state, "open");
  assert.equal(openSandboxUploadCircuitAllowsDispatch(), false);
});

test("mixed non-upload failure resets consecutive upload waves", async () => {
  let now = 3_000_000;
  setOpenSandboxUploadCircuitTestHooks({ now: () => now });
  const scope = { projectId: "p3", canvasId: "c3" };

  await recordOpenSandboxJobOutcome({ ...scope, ok: false, error: uploadErr });
  await recordOpenSandboxJobOutcome({ ...scope, ok: false, error: uploadErr });
  await sealOpenSandboxUploadWave(scope);
  assert.equal(openSandboxUploadCircuitStatus().consecutiveUploadWaves, 1);

  now += 5 * 60 * 1000;
  await recordOpenSandboxJobOutcome({ ...scope, ok: false, error: new Error("model 401") });
  await sealOpenSandboxUploadWave(scope);
  assert.equal(openSandboxUploadCircuitStatus().consecutiveUploadWaves, 0);
  assert.equal(openSandboxUploadCircuitStatus().state, "closed");
});

test("#2032 冷却期间旧任务成功只清除本画布的失败计数", async () => {
  const scope = { projectId: "p4", canvasId: "c4" };
  await recordOpenSandboxJobOutcome({ ...scope, ok: false, error: uploadErr });
  await tripOpenSandboxUploadCircuit("test");
  const before = openSandboxUploadCircuitStatus();
  assert.equal(before.recentUploadFailures, 1);
  const after = await recordOpenSandboxJobOutcome({ ...scope, attemptId: "old", ok: true });
  assert.equal(after.recentUploadFailures, 0);
  assert.equal(after.state, "open");
  assert.equal(after.openedAt, before.openedAt);
  assert.equal(openSandboxUploadCircuitAllowsDispatch(), false);
});

test("#2032 其他画布的旧任务成功不能替在途探针确认恢复，探针失败重新冷却并唤醒", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let kicks = 0;
  bindScheduleWake(() => { kicks++; });
  t.after(unbindScheduleWake);
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((_, reject) => { fail = reject; });
  setOpenSandboxUploadCircuitTestHooks({ uploadProbe: () => pending });
  await tripOpenSandboxUploadCircuit("seed");
  t.mock.timers.tick(UPLOAD_CIRCUIT_COOLDOWN_MS + 100);
  assert.equal(kicks, 1);
  const recovery = probeOpenSandboxUploadBeforeDispatch();
  await recordOpenSandboxJobOutcome({ projectId: "other", canvasId: "old", attemptId: "old", ok: true });
  assert.equal(openSandboxUploadCircuitStatus().state, "half_open");
  assert.equal((await probeOpenSandboxUploadBeforeDispatch()).ok, false);
  fail(uploadErr);
  assert.equal((await recovery).ok, false);
  assert.equal(openSandboxUploadCircuitStatus().state, "open");
  assert.equal(openSandboxUploadCircuitStatus().openedAt, new Date().toISOString());
  t.mock.timers.tick(UPLOAD_CIRCUIT_COOLDOWN_MS - 1);
  assert.equal((await probeOpenSandboxUploadBeforeDispatch()).ok, false);
  assert.equal(kicks, 1);
  t.mock.timers.tick(100);
  assert.equal(kicks, 2);
});

test("#2032 仅当前试派可以穿过半开闸门并结算；旧任务成功和迟到释放均无效", async () => {
  let now = 4_000_000;
  setOpenSandboxUploadCircuitTestHooks({ now: () => now, uploadProbe: async () => ({ skipped: true }) });
  await tripOpenSandboxUploadCircuit("seed");
  now += UPLOAD_CIRCUIT_COOLDOWN_MS;
  assert.equal((await probeOpenSandboxUploadBeforeDispatch()).ok, true);
  assert.equal((await probeOpenSandboxUploadBeforeDispatch("B")).ok, false, "旧任务不能抢占空闲租约");
  assert.equal(claimOpenSandboxUploadTrial("A"), true);
  assert.equal((await probeOpenSandboxUploadBeforeDispatch("A")).ok, true);
  assert.equal((await probeOpenSandboxUploadBeforeDispatch("B")).ok, false);
  await recordOpenSandboxJobOutcome({ attemptId: "B", ok: true });
  releaseOpenSandboxUploadTrial("B");
  assert.equal(openSandboxUploadCircuitStatus().state, "half_open");
  assert.equal((await probeOpenSandboxUploadBeforeDispatch()).ok, false);
  assert.equal(openSandboxUploadCircuitAllowsDispatch({ activeProvisioning: 0 }), false);
  assert.equal(claimOpenSandboxUploadTrial("C"), false);
  await recordOpenSandboxJobOutcome({ attemptId: "A", ok: false, error: uploadErr });
  assert.equal(openSandboxUploadCircuitStatus().state, "open");
  assert.equal(openSandboxUploadCircuitStatus().openedAt, new Date(now).toISOString());
  now += UPLOAD_CIRCUIT_COOLDOWN_MS - 1;
  assert.equal((await probeOpenSandboxUploadBeforeDispatch()).ok, false);
  now++;
  assert.equal((await probeOpenSandboxUploadBeforeDispatch()).ok, true);
  assert.equal(claimOpenSandboxUploadTrial("D"), true);
  releaseOpenSandboxUploadTrial("A");
  await recordOpenSandboxJobOutcome({ attemptId: "A", ok: true });
  assert.equal(openSandboxUploadCircuitStatus().state, "half_open");
  assert.equal(openSandboxUploadCircuitAllowsDispatch(), false);
  await recordOpenSandboxJobOutcome({ attemptId: "D", ok: true });
  assert.equal(openSandboxUploadCircuitStatus().state, "closed");
  assert.equal(openSandboxUploadCircuitAllowsDispatch(), true);
});

test("#2032 非上传失败不消费旧的熔断计数，释放试派唤醒后只允许一个新持有者", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let kicks = 0;
  bindScheduleWake(() => { kicks++; });
  t.after(unbindScheduleWake);
  setOpenSandboxUploadCircuitTestHooks({ uploadProbe: async () => ({ skipped: true }) });
  for (let i = 0; i < UPLOAD_CIRCUIT_JOBS_TO_TRIP; i++) {
    await recordOpenSandboxJobOutcome({ ok: false, error: uploadErr });
  }
  t.mock.timers.tick(UPLOAD_CIRCUIT_COOLDOWN_MS + 100);
  assert.equal((await probeOpenSandboxUploadBeforeDispatch()).ok, true);
  assert.equal(claimOpenSandboxUploadTrial("A"), true);
  await recordOpenSandboxJobOutcome({ attemptId: "A", ok: false, error: new Error("模型不可用") });
  releaseOpenSandboxUploadTrial("A");
  t.mock.timers.tick(100);
  assert.equal(kicks, 2);
  assert.equal(openSandboxUploadCircuitStatus().state, "half_open");
  assert.equal(claimOpenSandboxUploadTrial("B"), true);
  assert.equal(claimOpenSandboxUploadTrial("C"), false);
});

test("#2032 冷却前不探测，半开探测在途时拒绝并发派发", async () => {
  let now = 4_000_000;
  let probed = 0;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  setOpenSandboxUploadCircuitTestHooks({ now: () => now, uploadProbe: () => { probed++; return pending; } });
  await tripOpenSandboxUploadCircuit("seed");
  assert.equal((await probeOpenSandboxUploadBeforeDispatch()).ok, false);
  assert.equal(probed, 0);
  now += UPLOAD_CIRCUIT_COOLDOWN_MS;
  const recovery = probeOpenSandboxUploadBeforeDispatch();
  assert.equal(openSandboxUploadCircuitStatus().state, "half_open");
  assert.equal(openSandboxUploadCircuitAllowsDispatch(), false);
  assert.equal((await probeOpenSandboxUploadBeforeDispatch()).ok, false);
  assert.equal(probed, 1);
  finish();
  assert.equal((await recovery).ok, true);
  assert.equal(openSandboxUploadCircuitStatus().state, "closed");
});

test("#2032 关闭轮询时，上传冷却到期仍独立唤醒，失败后再次唤醒", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let kicks = 0;
  bindScheduleWake(() => { kicks++; });
  t.after(unbindScheduleWake);
  setOpenSandboxUploadCircuitTestHooks({ uploadProbe: async () => { throw uploadErr; } });
  await tripOpenSandboxUploadCircuit("seed");
  noteCreateCircuitCooldownWake(100);
  t.mock.timers.tick(UPLOAD_CIRCUIT_COOLDOWN_MS - 1);
  assert.equal(kicks, 1);
  t.mock.timers.tick(100);
  assert.equal(kicks, 2);
  assert.equal((await probeOpenSandboxUploadBeforeDispatch()).ok, false);
  t.mock.timers.tick(UPLOAD_CIRCUIT_COOLDOWN_MS + 100);
  assert.equal(kicks, 3);
});

test("auto-restart stays gated when explicitly disabled via test hook", async () => {
  let restarted = 0;
  setOpenSandboxUploadCircuitTestHooks({
    dockerRestart: async () => {
      restarted += 1;
    },
    autoRestart: false,
  });
  await tripOpenSandboxUploadCircuit("gate_check");
  assert.equal(restarted, 0);
  assert.match(openSandboxUploadCircuitStatus().healResult ?? "", /skipped_auto_restart_disabled/);
});

test("auto-restart runs docker restart of scheduler when enabled via test hook (#609)", async () => {
  let restarted = 0;
  let name = "";
  setOpenSandboxUploadCircuitTestHooks({
    dockerRestart: async (container) => {
      restarted += 1;
      name = container;
    },
    autoRestart: true,
  });
  await tripOpenSandboxUploadCircuit("heal_check");
  assert.equal(restarted, 1);
  assert.match(name, /scheduler/);
  assert.doesNotMatch(name, /opensandbox/);
  assert.match(openSandboxUploadCircuitStatus().healResult ?? "", /restarted:.*scheduler/);
});

test("upload circuit docs target scheduler heal and undici transport recycle (#609)", () => {
  const circuit = readFileSync(new URL("./opensandbox-upload-circuit.ts", import.meta.url), "utf8");
  const cfg = readFileSync(new URL("./config.ts", import.meta.url), "utf8");
  assert.match(circuit, /scheduler/);
  assert.match(circuit, /undici|client-pool|closeTransport/);
  assert.match(circuit, /DEEPSONAR_SCHEDULER_CONTAINER_NAME|healContainerName|schedulerContainerName/);
  assert.match(cfg, /DEEPSONAR_SCHEDULER_CONTAINER_NAME/);
  assert.match(cfg, /deepsonar-scheduler-1/);
});

test("#2032 跨轮迟到的旧探针不能替新探针确认恢复", async () => {
  let now = 1_000_000;
  let finish!: () => void;
  const oldProbe = new Promise<void>(resolve => { finish = resolve; });
  setOpenSandboxUploadCircuitTestHooks({ now: () => now, uploadProbe: () => oldProbe });
  await tripOpenSandboxUploadCircuit("first");
  now += UPLOAD_CIRCUIT_COOLDOWN_MS;
  const old = probeOpenSandboxUploadBeforeDispatch();
  await tripOpenSandboxUploadCircuit("second");
  now += UPLOAD_CIRCUIT_COOLDOWN_MS;
  setOpenSandboxUploadCircuitTestHooks({ uploadProbe: async () => ({ skipped: true }) });
  await probeOpenSandboxUploadBeforeDispatch();
  assert.equal(claimOpenSandboxUploadTrial("current"), true);
  finish();
  assert.equal((await old).ok, false);
  assert.equal(openSandboxUploadCircuitStatus().state, "half_open");
  assert.equal((await probeOpenSandboxUploadBeforeDispatch("current")).ok, true);
});
