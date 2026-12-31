import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  OPENSANDBOX_UPLOAD_CIRCUIT_OPEN,
  UPLOAD_CIRCUIT_COOLDOWN_MS,
  UPLOAD_CIRCUIT_JOBS_TO_TRIP,
  UPLOAD_CIRCUIT_WAVES_TO_TRIP,
  classifyOpenSandboxUploadFailure,
  closeOpenSandboxUploadCircuit,
  createOpenSandboxUploadCircuitError,
  openSandboxUploadCircuitAllowsDispatch,
  openSandboxUploadCircuitStatus,
  probeOpenSandboxUploadBeforeDispatch,
  recordOpenSandboxJobOutcome,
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

test("successful job closes an open circuit", async () => {
  await tripOpenSandboxUploadCircuit("test");
  assert.equal(openSandboxUploadCircuitAllowsDispatch(), false);
  await recordOpenSandboxJobOutcome({ projectId: "p4", canvasId: "c4", ok: true });
  assert.equal(openSandboxUploadCircuitStatus().state, "closed");
  assert.equal(openSandboxUploadCircuitAllowsDispatch(), true);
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

test("close helper is exported for recovery paths", () => {
  closeOpenSandboxUploadCircuit("manual");
  assert.equal(openSandboxUploadCircuitStatus().state, "closed");
});
