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

test("#1339 单个任务反复断连不触发检查，只有同一宿主的多个不同任务才请求", () => {
  const circuit = new WorkerPtyCircuitRegistry({ windowMs: 60_000 });
  const now = 1_000_000;
  for (let i = 0; i < 3; i++) circuit.recordObservation("worker-a", obs(), now + i * 100, "job-1");
  assert.equal(circuit.statusFor("worker-a", now + 500).state, "closed");
  assert.deepEqual(circuit.workersNeedingHealthCheck(), []);

  circuit.recordObservation("worker-a", obs({ termination: "transport_closed" }), now + 600, "job-2");
  const pending = circuit.statusFor("worker-a", now + 700);
  assert.equal(pending.state, "pending_check");
  assert.equal(pending.recent_distinct_jobs, 2);
  assert.equal(pending.recent_failures, 4);
  assert.deepEqual(circuit.workersNeedingHealthCheck(), ["worker-a"]);
});

test("#1339 归属不明的断连永不停派，宿主主动关闭与正常退出都不计入", () => {
  const circuit = new WorkerPtyCircuitRegistry();
  const now = 3_000_000;
  for (const jobId of ["job-1", "job-2", "job-3"]) {
    assert.equal(circuit.recordObservation(null, obs(), now, jobId), null, "未知宿主不归到任何 worker");
    assert.equal(circuit.recordObservation("http://proxy:8080/sandboxes", obs(), now, jobId), null);
  }
  assert.deepEqual(circuit.workersNeedingHealthCheck(), []);
  assert.equal(circuit.unknownRecentFailures(now), 6);

  circuit.recordObservation("worker-b", obs(), now, "job-1");
  circuit.recordObservation("worker-b", obs({ close_requested: true }), now + 1, "job-2");
  circuit.recordObservation("worker-b", obs({ host_kill_requested: true, host_kill_caller: "terminal_close" }), now + 2, "job-3");
  circuit.recordObservation("worker-b", obs({ phase: "connect", termination: "connect_timeout" }), now + 3, "job-4");
  assert.equal(circuit.statusFor("worker-b", now + 4).state, "closed", "只有流阶段且非主动关闭才算失败");
});

test("#1339 检查失败才停派，一次通过不恢复，连续两次才接回", async () => {
  const { runPendingWorkerHealthChecks, resetWorkerHealthProbeStateForTests } = await import("./health.js");
  resetWorkerHealthProbeStateForTests();
  const circuit = new WorkerPtyCircuitRegistry();
  const now = 4_000_000;
  // 坏宿主：两个不同任务断连 → 请求检查。好宿主：只有一个任务失败 → 不请求。
  circuit.recordObservation("worker-bad", obs(), now, "job-1");
  circuit.recordObservation("worker-bad", obs(), now + 1, "job-2");
  circuit.recordObservation("worker-good", obs(), now + 2, "job-1");

  const checked: string[] = [];
  // 库里的停派状态用内存替身模拟，含连续通过与 fencing 口径。
  const pausedAt = new Map<string, Date>();
  let clock = new Date(now);
  let passes = 0;
  const deps = {
    circuit,
    resumePasses: 2,
    minReprobeIntervalMs: 0,
    listPaused: async () => [...pausedAt.keys()],
    claimProbe: async (workerId: string) => ({ token: "round-token", paused: pausedAt.has(workerId) }),
    markAttempted: async () => true,
    apply: async (workerId: string, healthy: boolean) => {
      if (!healthy) {
        pausedAt.set(workerId, clock);
        passes = 0;
        return "paused" as const;
      }
      passes += 1;
      if (passes < 2) return "counted" as const;
      pausedAt.delete(workerId);
      passes = 0;
      return "resumed" as const;
    },
  };
  const failing = async (workerId: string) => { checked.push(workerId); return { healthy: false, verifiable: true, reason: "boom" }; };
  assert.equal(await runPendingWorkerHealthChecks({ ...deps, probe: failing }), 1);
  assert.deepEqual(checked, ["worker-bad"], "只检查请求过的那台，健康宿主不被牵连");
  assert.deepEqual([...pausedAt.keys()], ["worker-bad"], "检查失败才停派，且只停这台");
  assert.deepEqual(circuit.workersNeedingHealthCheck(), [], "落库停派后应清理内存 pending_check，由 listPaused 接管");
  assert.equal(circuit.statusFor("worker-good", now + 5).state, "closed");

  const healthy = async (workerId: string) => { checked.push(workerId); return { healthy: true, verifiable: true, reason: "ok" }; };
  clock = new Date(now + 1_000);
  await runPendingWorkerHealthChecks({ ...deps, probe: healthy });
  assert.deepEqual([...pausedAt.keys()], ["worker-bad"], "一次通过不得恢复接单");
  clock = new Date(now + 2_000);
  await runPendingWorkerHealthChecks({ ...deps, probe: healthy });
  assert.deepEqual([...pausedAt.keys()], [], "连续通过两次才恢复");
  assert.deepEqual(checked.filter((id) => id === "worker-good"), [], "健康宿主全程不被牵连");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 调度器重启后仍按库里的停派记录复检，并带上检查开始时间做 fencing", async () => {
  const { runPendingWorkerHealthChecks, resetWorkerHealthProbeStateForTests } = await import("./health.js");
  resetWorkerHealthProbeStateForTests();
  // 新进程：内存里没有任何待检查记录，只有库里的停派状态。
  const circuit = new WorkerPtyCircuitRegistry();
  const checked: string[] = [];
  const calls: Array<{ workerId: string; healthy: boolean; token: string }> = [];
  const count = await runPendingWorkerHealthChecks({
    circuit,
    probe: async (workerId: string) => { checked.push(workerId); return { healthy: true, verifiable: true, reason: "ok" }; },
    listPaused: async () => ["worker-paused"],
    claimProbe: async () => ({ token: "round-token", paused: true }),
    markAttempted: async () => true,
    apply: async (workerId: string, healthy: boolean, round: { token: string }) => {
      calls.push({ workerId, healthy, token: round.token });
      return "counted" as const;
    },
  });
  assert.equal(count, 1);
  assert.deepEqual(checked, ["worker-paused"], "重启后仍要复检已停派的宿主");
  assert.equal(calls[0]?.workerId, "worker-paused");
  assert.equal(calls[0]?.token, "round-token", "结果必须带回检查开始时读到的轮次令牌做 CAS");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 这一轮无法验证时如实跳过，不改写停派状态", async () => {
  const { runPendingWorkerHealthChecks, resetWorkerHealthProbeStateForTests } = await import("./health.js");
  resetWorkerHealthProbeStateForTests();
  const circuit = new WorkerPtyCircuitRegistry();
  const applied: string[] = [];
  const released: string[] = [];
  const count = await runPendingWorkerHealthChecks({
    circuit,
    probe: async () => ({ healthy: false, verifiable: false, reason: "没有探测镜像" }),
    listPaused: async () => ["worker-paused"],
    claimProbe: async () => ({ token: "round-token", paused: true }),
    markAttempted: async () => true,
    apply: async (workerId: string) => { applied.push(workerId); return "paused" as const; },
    releaseProbe: async (workerId: string) => { released.push(workerId); return true; },
  });
  assert.equal(count, 0, "无法验证不计入已检查");
  assert.deepEqual(applied, [], "无样本时不得写入或解除停派");
  assert.deepEqual(released, ["worker-paused"], "检查没发起也要还探针租约，否则本轮领不到下一次复查");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 创建结果未知时保留探针租约，不改写停派状态", async () => {
  const { runPendingWorkerHealthChecks, resetWorkerHealthProbeStateForTests } = await import("./health.js");
  resetWorkerHealthProbeStateForTests();
  const circuit = new WorkerPtyCircuitRegistry();
  const applied: string[] = [];
  const count = await runPendingWorkerHealthChecks({
    circuit,
    probe: async () => ({ healthy: false, verifiable: true, outcomeUnknown: true, reason: "WORKER_HEALTH_CREATE_TIMEOUT" }),
    listPaused: async () => ["worker-a"],
    claimProbe: async () => ({ token: "round-token", paused: true }),
    markAttempted: async () => true,
    apply: async (workerId: string) => { applied.push(workerId); return "paused" as const; },
    markUnknown: async () => true,
  });
  assert.equal(count, 1, "这一轮确实发过探针");
  assert.deepEqual(applied, [], "结果未知不得写入停派");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 单台宿主查库或探针异常不拖停后续宿主，未落 attempted 时尽力归还租约", async () => {
  const { runPendingWorkerHealthChecks, resetWorkerHealthProbeStateForTests } = await import("./health.js");
  resetWorkerHealthProbeStateForTests();
  const circuit = new WorkerPtyCircuitRegistry();

  // 1) claimProbe 抛错：隔离单台，后续宿主照常检查。
  const appliedClaim: string[] = [];
  const countClaim = await runPendingWorkerHealthChecks({
    circuit,
    listPaused: async () => ["worker-boom", "worker-ok"],
    claimProbe: async (workerId) => {
      if (workerId === "worker-boom") throw new Error("transient pg error");
      return { token: "1", paused: true };
    },
    probe: async () => ({ healthy: true, verifiable: true, reason: "ok" }),
    apply: async (workerId) => { appliedClaim.push(workerId); return "counted" as const; },
    minReprobeIntervalMs: 0,
  });
  assert.equal(countClaim, 1);
  assert.deepEqual(appliedClaim, ["worker-ok"]);

  // 2) probe 在 beforeCreate 之前抛错：未落 attempted，应尽力 releaseProbe，并继续检查后续宿主。
  const releasedBefore: string[] = [];
  const appliedBefore: string[] = [];
  const countBefore = await runPendingWorkerHealthChecks({
    circuit,
    listPaused: async () => ["worker-boom", "worker-ok"],
    claimProbe: async () => ({ token: "1", paused: true }),
    releaseProbe: async (workerId) => { releasedBefore.push(workerId); return true; },
    probe: async (workerId) => {
      if (workerId === "worker-boom") throw new Error("createClient boom");
      return { healthy: true, verifiable: true, reason: "ok" };
    },
    apply: async (workerId) => { appliedBefore.push(workerId); return "counted" as const; },
    minReprobeIntervalMs: 0,
  });
  assert.equal(countBefore, 1);
  assert.deepEqual(releasedBefore, ["worker-boom"]);
  assert.deepEqual(appliedBefore, ["worker-ok"]);

  // 3) probe 在 beforeCreate 落库 attempted 之后抛错：不得释放租约，避免别的副本误接手；但仍继续检查后续宿主。
  const releasedAfter: string[] = [];
  const appliedAfter: string[] = [];
  const countAfter = await runPendingWorkerHealthChecks({
    circuit,
    listPaused: async () => ["worker-boom", "worker-ok"],
    claimProbe: async () => ({ token: "1", paused: true }),
    markAttempted: async () => true,
    releaseProbe: async (workerId) => { releasedAfter.push(workerId); return true; },
    probe: async (workerId, options) => {
      if (workerId === "worker-boom") {
        await options?.beforeCreate?.();
        throw new Error("unexpected post-attempt crash");
      }
      return { healthy: true, verifiable: true, reason: "ok" };
    },
    apply: async (workerId) => { appliedAfter.push(workerId); return "counted" as const; },
    minReprobeIntervalMs: 0,
  });
  assert.equal(countAfter, 1);
  assert.deepEqual(releasedAfter, [], "已落 attempted 后抛错不得释放租约");
  assert.deepEqual(appliedAfter, ["worker-ok"]);
  resetWorkerHealthProbeStateForTests();
});

test("#1339 最小复检间隔与定时复检循环：冷却期内跳过，到期与循环触发后继续", async () => {
  const {
    runPendingWorkerHealthChecks,
    resetWorkerHealthProbeStateForTests,
    startWorkerHealthCheckLoop,
    WORKER_HEALTH_REPROBE_INTERVAL_MS,
  } = await import("./health.js");
  resetWorkerHealthProbeStateForTests();
  const circuit = new WorkerPtyCircuitRegistry();
  let fakeNow = 10_000;
  let probed = 0;
  const runOnce = () => runPendingWorkerHealthChecks({
    circuit,
    listPaused: async () => ["worker-paused"],
    claimProbe: async () => ({ token: "1", paused: true }),
    probe: async () => { probed += 1; return { healthy: true, verifiable: true, reason: "ok" }; },
    apply: async () => "counted" as const,
    minReprobeIntervalMs: WORKER_HEALTH_REPROBE_INTERVAL_MS,
    now: () => fakeNow,
  });

  assert.equal(await runOnce(), 1);
  fakeNow += WORKER_HEALTH_REPROBE_INTERVAL_MS - 1;
  assert.equal(await runOnce(), 0, "最小复检间隔内不得重复复检");
  assert.equal(probed, 1);
  fakeNow += 1;
  assert.equal(await runOnce(), 1, "间隔到期后允许下一次复检");
  assert.equal(probed, 2);

  // 定时复检循环：无外部事件也能自动触发，stop 后立即停止。
  let ticks = 0;
  const stop = startWorkerHealthCheckLoop({
    intervalMs: 15,
    run: async () => { ticks += 1; return 0; },
  });
  const deadline = Date.now() + 1_000;
  while (ticks < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  stop();
  const afterStop = ticks;
  assert.ok(afterStop >= 2, `定时循环应在空闲期自动触发（实际 ${afterStop} 次）`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(ticks, afterStop, "停止循环后不得再触发");
  resetWorkerHealthProbeStateForTests();
});
