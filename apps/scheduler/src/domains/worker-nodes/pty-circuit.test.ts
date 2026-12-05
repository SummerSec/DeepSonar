import assert from "node:assert/strict";
import test from "node:test";
import type { RuntimeProcessObservation } from "@deepsonar/runtime-sandbox";
import {
  normalizeObservedWorkerId,
  WorkerPtyCircuitRegistry,
} from "./pty-circuit.js";

function obs(
  overrides: Partial<RuntimeProcessObservation["diagnostic"]> = {},
): Pick<RuntimeProcessObservation, "diagnostic"> {
  return {
    diagnostic: {
      source: "opensandbox_pty",
      phase: "stream",
      termination: "transport_error",
      exit_frame: null,
      websocket_close: { code: 1006, reason: "not-used", was_clean: false },
      websocket_error: null,
      connection_lifetime_ms: 4200,
      host_kill_requested: false,
      close_requested: false,
      ...overrides,
    },
  };
}

test("#1339 normalizeObservedWorkerId accepts platform worker IDs and rejects URLs or free text", () => {
  assert.equal(normalizeObservedWorkerId("worker-a"), "worker-a");
  assert.equal(normalizeObservedWorkerId("local"), "local");
  assert.equal(normalizeObservedWorkerId("node_01.prod:west"), "node_01.prod:west");
  assert.equal(normalizeObservedWorkerId(null), null);
  assert.equal(normalizeObservedWorkerId(""), null);
  assert.equal(normalizeObservedWorkerId("http://10.0.0.1:8080/v1"), null);
  assert.equal(normalizeObservedWorkerId("worker with spaces"), null);
  assert.equal(normalizeObservedWorkerId("a".repeat(65)), null);
});

test("#1339 单个任务反复断连不触发停派，只有同一宿主的多个不同任务才请求健康检查", () => {
  const circuit = new WorkerPtyCircuitRegistry({ windowMs: 60_000 });
  const now = 1_000_000;
  // 同一个 Job 连续三次断连：只计观测，不请求检查、不暂停。
  for (let i = 0; i < 3; i++) circuit.recordObservation("worker-a", obs(), now + i * 100, "job-1");
  assert.equal(circuit.statusFor("worker-a", now + 500).state, "closed");
  assert.deepEqual(circuit.workersNeedingHealthCheck(), []);
  assert.deepEqual(circuit.pausedWorkerIds(), []);

  // 第二个不同任务断连才进入待检查，仍未暂停派发。
  circuit.recordObservation("worker-a", obs({ termination: "transport_closed" }), now + 600, "job-2");
  const pending = circuit.statusFor("worker-a", now + 700);
  assert.equal(pending.state, "pending_check");
  assert.equal(pending.recent_distinct_jobs, 2);
  assert.equal(pending.recent_failures, 4);
  assert.deepEqual(circuit.workersNeedingHealthCheck(), ["worker-a"]);
  assert.deepEqual(circuit.pausedWorkerIds(), [], "请求检查不等于停派");
});

test("#1339 健康检查失败才暂停派发，连续通过后自动恢复", () => {
  const circuit = new WorkerPtyCircuitRegistry({ resumePasses: 2 });
  const now = 2_000_000;
  circuit.recordObservation("worker-a", obs(), now, "job-1");
  circuit.recordObservation("worker-a", obs(), now + 10, "job-2");
  assert.equal(circuit.statusFor("worker-a", now + 20).state, "pending_check");

  const paused = circuit.applyHealthCheck("worker-a", false, now + 30);
  assert.equal(paused?.state, "paused");
  assert.ok(paused?.paused_at);
  assert.deepEqual(circuit.pausedWorkerIds(), ["worker-a"]);

  // 只通过一次还不恢复。
  circuit.applyHealthCheck("worker-a", true, now + 40);
  assert.deepEqual(circuit.pausedWorkerIds(), ["worker-a"], "一次通过不足以恢复");
  // 连续第二次通过后恢复接单，并把失败窗口清空。
  const resumed = circuit.applyHealthCheck("worker-a", true, now + 50);
  assert.equal(resumed?.state, "closed");
  assert.equal(resumed?.recent_failures, 0);
  assert.deepEqual(circuit.pausedWorkerIds(), []);
});

test("#1339 归属不明的断连永不停派，宿主主动关闭与正常退出都不计入", () => {
  const circuit = new WorkerPtyCircuitRegistry();
  const now = 3_000_000;
  for (const jobId of ["job-1", "job-2", "job-3"]) {
    assert.equal(circuit.recordObservation(null, obs(), now, jobId), null, "未知宿主不归到任何 worker");
    assert.equal(circuit.recordObservation("http://proxy:8080/sandboxes", obs(), now, jobId), null);
  }
  assert.deepEqual(circuit.workersNeedingHealthCheck(), []);
  assert.deepEqual(circuit.pausedWorkerIds(), []);
  assert.equal(circuit.unknownRecentFailures(now), 6);

  circuit.recordObservation("worker-b", obs(), now, "job-1");
  circuit.recordObservation("worker-b", obs({ close_requested: true }), now + 1, "job-2");
  circuit.recordObservation("worker-b", obs({ host_kill_requested: true, host_kill_caller: "terminal_close" }), now + 2, "job-3");
  circuit.recordObservation("worker-b", obs({ phase: "connect", termination: "connect_timeout" }), now + 3, "job-4");
  assert.equal(circuit.statusFor("worker-b", now + 4).state, "closed", "只有流阶段且非主动关闭才算失败");
});

test("#1339 两台宿主：坏的那台暂停派发、好的照常接单，恢复后自动接回", async () => {
  const { runPendingWorkerHealthChecks } = await import("./health.js");
  const circuit = new WorkerPtyCircuitRegistry({ resumePasses: 2 });
  const now = 4_000_000;
  // 坏宿主：两个不同任务断连 → 请求检查。好宿主：只有一个任务失败 → 不请求。
  circuit.recordObservation("worker-bad", obs(), now, "job-1");
  circuit.recordObservation("worker-bad", obs(), now + 1, "job-2");
  circuit.recordObservation("worker-good", obs(), now + 2, "job-1");

  const checked: string[] = [];
  // 停派状态在库里：用内存替身记下暂停记录，验证「重启后仍记得」与 fencing 口径。
  const paused = new Set<string>();
  let clock = now;
  const deps = {
    circuit,
    listPaused: async () => [...paused],
    pause: async (workerId: string) => { paused.add(workerId); },
    clearPause: async (workerId: string) => { paused.delete(workerId); return true; },
    now: () => new Date(clock),
  };
  const failing = async (workerId: string) => { checked.push(workerId); return false; };
  assert.equal(await runPendingWorkerHealthChecks({ ...deps, probe: failing }), 1);
  assert.deepEqual(checked, ["worker-bad"], "只检查请求过的那台，健康宿主不被牵连");
  assert.deepEqual([...paused], ["worker-bad"], "检查失败才暂停，且只暂停这台");
  assert.equal(circuit.statusFor("worker-good", now + 5).state, "closed");

  // 恢复：连续两次检查通过后自动接回。
  const healthy = async (workerId: string) => { checked.push(workerId); return true; };
  clock += 1_000;
  await runPendingWorkerHealthChecks({ ...deps, probe: healthy });
  assert.deepEqual(circuit.pausedWorkerIds(), ["worker-bad"], "一次通过还不恢复");
  clock += 1_000;
  await runPendingWorkerHealthChecks({ ...deps, probe: healthy });
  assert.deepEqual(circuit.pausedWorkerIds(), [], "连续通过后自动恢复接单");
  assert.deepEqual([...paused], [], "库里的暂停记录也要被清掉");
});

test("#1339 调度器重启后仍按库里的暂停记录继续检查，不会忘记停派", async () => {
  const { runPendingWorkerHealthChecks } = await import("./health.js");
  // 新进程：内存里没有任何待检查记录，只有库里的暂停状态。
  const circuit = new WorkerPtyCircuitRegistry();
  const checked: string[] = [];
  const calls: Array<{ workerId: string; startedAt: Date }> = [];
  const count = await runPendingWorkerHealthChecks({
    circuit,
    probe: async (workerId: string) => { checked.push(workerId); return true; },
    listPaused: async () => ["worker-paused"],
    pause: async () => { throw new Error("健康时不应再暂停"); },
    clearPause: async (workerId: string, startedAt: Date) => { calls.push({ workerId, startedAt }); return true; },
    now: () => new Date("2026-12-05T00:00:00.000Z"),
  });
  assert.equal(count, 1);
  assert.deepEqual(checked, ["worker-paused"], "重启后仍要检查已暂停的宿主");
  assert.equal(calls[0]?.workerId, "worker-paused");
  assert.equal(calls[0]?.startedAt.toISOString(), "2026-12-05T00:00:00.000Z", "解除停派必须带上检查开始时间做 fencing");
});
