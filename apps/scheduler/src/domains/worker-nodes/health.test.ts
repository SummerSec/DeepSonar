import assert from "node:assert/strict";
import test from "node:test";
import {
  probeWorkerHealth,
  WORKER_HEALTH_PROBE_LEASE_MS,
  WORKER_HEALTH_TIMEOUT_MS,
  resetWorkerHealthProbeStateForTests,
  runPendingWorkerHealthChecks,
  WORKER_HEALTH_PROBE_TTL_SECONDS,
} from "./health.js";

// 依赖注入：不碰真实 docker/execd，只验证「用什么样本、按什么判定」。
const worker = { id: "worker-a", endpoint: "10.0.0.7", protocol: "http" as const };
const baseDeps = { findWorker: async () => worker, apiKey: () => "test-key", probeImage: "docker.io/library/busybox@sha256:test" };

function ptyHandle(termination: string) {
  return {
    getTerminationDiagnostic: () => ({ termination }),
    async *[Symbol.asyncIterator]() { yield { type: "stdout", chunk: "ok" }; },
  };
}

function fakeClient(overrides: {
  create?: (input: unknown) => Promise<unknown>;
}) {
  const created: unknown[] = [];
  const destroyed: string[] = [];
  const client = {
    list: async () => [] as unknown[],
    connect: async () => { throw new Error("探针不得借用业务沙箱"); },
    create: overrides.create ?? (async (input: unknown) => {
      created.push(input);
      return {
        runAsync: async () => ptyHandle("process_exit"),
        kill: async () => { destroyed.push("killed"); },
        close: async () => undefined,
      };
    }),
  };
  return { client: client as never, created, destroyed };
}

test("#1339 探针自己起一次性沙箱，跑 PTY 往返后销毁，不碰业务沙箱与列表", async () => {
  const fake = fakeClient({});
  const result = await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => fake.client });
  assert.equal(result.healthy, true);
  assert.equal(result.verifiable, true);
  assert.equal(fake.created.length, 1, "必须自己创建探测沙箱");
  assert.deepEqual(fake.destroyed, ["killed"], "探测沙箱必须回收");
  const input = fake.created[0] as { image: string; metadata: Record<string, string>; volumes: unknown[] };
  assert.equal(input.image, "docker.io/library/busybox@sha256:test");
  assert.equal(input.metadata["deepsonar.probe"], "pty-health");
  assert.deepEqual(input.volumes, [], "探测沙箱不挂业务卷");
});

test("#1339 宿主空闲（没有业务沙箱）时也能独立验证并恢复", async () => {
  // 没有任何租约可借：create/connect 之外的路径都会抛错，能通过说明样本独立于业务沙箱。
  const fake = fakeClient({});
  const result = await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => fake.client });
  assert.equal(result.healthy, true);
});

test("#1339 只有 PTY 进程正常退出才算恢复", async () => {
  const fake = fakeClient({
    create: async () => ({
      runAsync: async () => ptyHandle("transport_error"),
      kill: async () => undefined,
      close: async () => undefined,
    }),
  });
  const result = await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => fake.client });
  assert.equal(result.healthy, false);
  assert.match(result.reason, /transport_error/u);
});

test("#1339 创建失败与超时都判失败，并且照样回收", async () => {
  const failed = await probeWorkerHealth("worker-a", 1_000, {
    ...baseDeps,
    createClient: () => fakeClient({ create: async () => { throw new Error("host unreachable"); } }).client,
  });
  assert.equal(failed.healthy, false);
  assert.match(failed.reason, /host unreachable/u);

  const hanging = fakeClient({
    create: async () => ({
      runAsync: async () => ({
        getTerminationDiagnostic: () => undefined,
        [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined) }),
      }),
      kill: async () => undefined,
      close: async () => undefined,
    }),
  });
  const timedOut = await probeWorkerHealth("worker-a", 50, { ...baseDeps, createClient: () => hanging.client });
  assert.equal(timedOut.healthy, false);
  assert.match(timedOut.reason, /TIMEOUT/u);
  // 这里 create 已经返回、拿到句柄并在 finally 里 kill：超时是确定的失败，不是「结果未知」。
  assert.notEqual(timedOut.outcomeUnknown, true);
});

test("#1339 没有句柄时只有明确未被受理的错误才算确定失败", async () => {
  // 响应途中连接被重置：宿主可能已经建出探针沙箱，客户端却拿不到句柄。
  const reset = await probeWorkerHealth("worker-a", 1_000, {
    ...baseDeps,
    createClient: () => fakeClient({ create: async () => { throw new Error("read ECONNRESET"); } }).client,
  });
  assert.equal(reset.outcomeUnknown, true, "连接被重置不能当确定失败，调用方不得清探针租约");

  // 连接被拒：请求没被受理，是确定失败，可以立即回写。
  const refused = await probeWorkerHealth("worker-a", 1_000, {
    ...baseDeps,
    createClient: () => fakeClient({ create: async () => { throw new Error("connect ECONNREFUSED 10.0.0.7:18081"); } }).client,
  });
  assert.equal(refused.outcomeUnknown, false, "明确未被受理：可以立即回写失败");
  assert.equal(refused.healthy, false);
  resetWorkerHealthProbeStateForTests();
});

test("#1339 无法验证时释放本轮探针租约", async () => {
  resetWorkerHealthProbeStateForTests();
  const released: string[] = [];
  await runPendingWorkerHealthChecks({
    probe: async () => ({ healthy: false, verifiable: false, reason: "no probe image" }),
    listPaused: async () => ["worker-a"],
    claimProbe: async () => ({ token: "t", paused: true }),
    markAttempted: async () => true,
    apply: async () => { throw new Error("无法验证不得回写停派状态"); },
    releaseProbe: async (workerId) => { released.push(workerId); return true; },
  });
  assert.deepEqual(released, ["worker-a"], "检查没发起也要还租约，否则这台宿主本轮领不到复查");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 没配置探测镜像时如实回无法验证，不伪造健康结论", async () => {
  const result = await probeWorkerHealth("worker-a", 200, { ...baseDeps, probeImage: "" });
  assert.equal(result.healthy, false);
  assert.equal(result.verifiable, false, "没有样本时不得声称已验证");
  assert.match(result.reason, /无法验证/u);
});
test("#1339 探测沙箱带服务端有限租期，客户端拿不到句柄时宿主也会回收", async () => {
  const fake = fakeClient({});
  await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => fake.client });
  const input = fake.created[0] as { timeoutSeconds: number | null };
  assert.equal(input.timeoutSeconds, WORKER_HEALTH_PROBE_TTL_SECONDS, "探针沙箱必须给有限 TTL");
  assert.ok(WORKER_HEALTH_PROBE_TTL_SECONDS > 0 && WORKER_HEALTH_PROBE_TTL_SECONDS < 3_600);
});

test("#1339 创建结果未知后进入冷却，调度循环不再滚动发探针", async () => {
  resetWorkerHealthProbeStateForTests();
  const hanging = fakeClient({
    create: async () => new Promise(() => undefined),
  });
  const first = await probeWorkerHealth("worker-a", 30, { ...baseDeps, createClient: () => hanging.client });
  assert.equal(first.healthy, false, "拿不到句柄不能算健康");
  assert.equal(first.outcomeUnknown, true, "创建超时：宿主可能已受理，调用方不能清探针租约");
  let probed = 0;
  const count = await runPendingWorkerHealthChecks({
    probe: async () => { probed += 1; return { healthy: true, verifiable: true, reason: "ok" }; },
    listPaused: async () => ["worker-a"],
    claimProbe: async () => ({ token: "t", paused: true }),
    markAttempted: async () => true,
    apply: async () => "counted",
  });
  assert.equal(probed, 0, "结果未知的宿主在冷却期内不得再发探针");
  assert.equal(count, 0);
  resetWorkerHealthProbeStateForTests();
});

test("#1339 同一宿主同时只允许一个探针在飞", async () => {
  resetWorkerHealthProbeStateForTests();
  let concurrent = 0;
  let maxConcurrent = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const probe = async () => {
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await gate;
    concurrent -= 1;
    return { healthy: true, verifiable: true, reason: "ok" };
  };
  const deps = {
    probe,
    listPaused: async () => ["worker-a"],
    claimProbe: async () => ({ token: "t", paused: true }),
    markAttempted: async () => true,
    apply: async () => "counted" as const,
  };
  const first = runPendingWorkerHealthChecks(deps);
  const second = runPendingWorkerHealthChecks(deps);
  await new Promise((r) => setTimeout(r, 20));
  release?.();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(maxConcurrent, 1, "同宿主不得并发探针");
  assert.equal(a + b, 1, "第二次调用跳过在飞的宿主");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 探针沙箱清理失败时保留租约，不让别的调度器接着建探针", async () => {
  resetWorkerHealthProbeStateForTests();
  const client = {
    list: async () => [] as unknown[],
    create: async () => ({
      runAsync: async () => ptyHandle("process_exit"),
      kill: async () => { throw new Error("destroy failed"); },
      close: async () => undefined,
    }),
  };
  const result = await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => client as never });
  assert.equal(result.healthy, true, "PTY 往返本身是通过的");
  assert.equal(result.outcomeUnknown, true, "清理失败属于结果未知：调用方不得回写、不得清探针租约");
  assert.match(result.reason, /cleanup failed/u);
  resetWorkerHealthProbeStateForTests();
});

test("#1339 探针租约严格长于建沙箱超时加宿主侧沙箱硬期限", () => {
  const lowerBound = WORKER_HEALTH_TIMEOUT_MS + WORKER_HEALTH_PROBE_TTL_SECONDS * 1_000;
  assert.ok(
    WORKER_HEALTH_PROBE_LEASE_MS > lowerBound,
    `租约 ${WORKER_HEALTH_PROBE_LEASE_MS}ms 必须大于超时加 TTL ${lowerBound}ms：否则租约过期时首个探针可能还在`,
  );
});

test("#1339 宿主上还有未结束的探针沙箱时不新建第二个", async () => {
  resetWorkerHealthProbeStateForTests();
  let created = 0;
  const client = {
    list: async () => [{ resourceId: "sandbox-old", jobId: "pty-health-probe", attemptId: "pty-health-probe", state: "running" }],
    create: async () => { created += 1; throw new Error("不该走到这里"); },
  };
  const result = await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => client as never });
  assert.equal(created, 0, "宿主还没确认结束就不能再建探针");
  assert.equal(result.outcomeUnknown, true, "保留租约，等宿主自己回收");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 查不出宿主上是否还有探针时同样不新建（notStarted，不是 outcomeUnknown）", async () => {
  resetWorkerHealthProbeStateForTests();
  let created = 0;
  const client = {
    list: async () => { throw new Error("list unavailable"); },
    create: async () => { created += 1; throw new Error("不该走到这里"); },
  };
  const result = await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => client as never });
  assert.equal(created, 0);
  assert.equal(result.notStarted, true, "一次 create 都没发出去，must != outcome unknown");
  assert.equal(result.outcomeUnknown, undefined, "不能与「已发出未确认」混为一谈");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 宿主还有残留探针时不还租约：调度层也要挡住重复新建", async () => {
  resetWorkerHealthProbeStateForTests();
  const released: string[] = [];
  const applied: string[] = [];
  const count = await runPendingWorkerHealthChecks({
    circuit: { workersNeedingHealthCheck: () => ["worker-a"], forget: () => undefined },
    probe: async () => ({ healthy: false, verifiable: false, outcomeUnknown: true, reason: "宿主上仍有 1 个未结束的探针沙箱" }),
    listPaused: async () => [],
    claimProbe: async () => ({ token: "t", paused: false }),
    markAttempted: async () => true,
    apply: async (workerId) => { applied.push(workerId); return "verified"; },
    releaseProbe: async (workerId) => { released.push(workerId); return true; },
    markUnknown: async () => true,
  });
  assert.equal(count, 0, "没发起检查不计入已验证");
  assert.deepEqual(released, [], "结果未知不能因为 verifiable=false 就还租约");
  assert.deepEqual(applied, [], "不得改写停派状态");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 建完之后发现多个探针沙箱：有更早请求迟到，不据此判定", async () => {
  resetWorkerHealthProbeStateForTests();
  let calls = 0;
  const client = {
    list: async () => {
      calls += 1;
      return calls === 1 ? [] : [{ resourceId: "a" }, { resourceId: "b" }];
    },
    create: async () => ({
      runAsync: async () => ptyHandle("process_exit"),
      kill: async () => undefined,
      close: async () => undefined,
    }),
  };
  const result = await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => client as never });
  assert.equal(result.outcomeUnknown, true, "重叠时必须保留租约、不写停派");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 建完后的复查失败按结果未知处理，不当成 PTY 失败", async () => {
  resetWorkerHealthProbeStateForTests();
  let calls = 0;
  const client = {
    list: async () => {
      calls += 1;
      if (calls === 1) return [];
      throw new Error("list unavailable after create");
    },
    create: async () => ({
      runAsync: async () => ptyHandle("process_exit"),
      kill: async () => undefined,
      close: async () => undefined,
    }),
  };
  const result = await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => client as never });
  assert.equal(result.healthy, false);
  assert.equal(result.outcomeUnknown, true, "查不出重叠就不能说健康宿主坏了");
  assert.equal(result.verifiable, false, "也不得让调度器把这次写成确定失败");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 结果未知记成宿主级状态，之后不再自动建探针", async () => {
  resetWorkerHealthProbeStateForTests();
  const marked: string[] = [];
  const released: string[] = [];
  await runPendingWorkerHealthChecks({
    circuit: { workersNeedingHealthCheck: () => ["worker-a"], forget: () => undefined },
    probe: async () => ({ healthy: false, verifiable: true, outcomeUnknown: true, reason: "recv reset" }),
    listPaused: async () => [],
    claimProbe: async () => ({ token: "t", paused: false }),
    markAttempted: async () => true,
    apply: async () => { throw new Error("结果未知不得写停派"); },
    releaseProbe: async (workerId) => { released.push(workerId); return true; },
    markUnknown: async (workerId) => { marked.push(workerId); return true; },
  });
  assert.deepEqual(marked, ["worker-a"], "未知必须留成宿主级状态");
  assert.deepEqual(released, [], "未知不是不可验证，不能顺手还租约");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 前置 checked 失败时不发探针，也不占用该轮预算", async () => {
  resetWorkerHealthProbeStateForTests();
  const markedAttempted: string[] = [];
  const markedUnknown: string[] = [];
  const released: string[] = [];
  const applied: string[] = [];
  const created: string[] = [];
  let listFails = true;
  const probe = async (_workerId: string) => {
    // 模拟真实 probeWorkerHealth 的前置 list 失败路径：
    if (listFails) {
      return { healthy: false, verifiable: false, notStarted: true, reason: "前置 list 失败：宿主连不上" };
    }
    created.push(_workerId);
    return { healthy: true, verifiable: true, reason: "ok" };
  };
  let releasedOnce = false;
  await runPendingWorkerHealthChecks({
    probe,
    circuit: { workersNeedingHealthCheck: () => ["A"], forget: () => undefined },
    listPaused: async () => [],
    claimProbe: async () => ({ token: "t", paused: false }),
    apply: async (workerId) => { applied.push(workerId); return "paused"; },
    releaseProbe: async (workerId) => { released.push(workerId); releasedOnce = true; return true; },
    markAttempted: async (workerId) => { markedAttempted.push(workerId); return true; },
    markUnknown: async (workerId) => { markedUnknown.push(workerId); return true; },
  });
  assert.equal(releasedOnce, true, "没发 create 就得还租约");
  assert.deepEqual(markedAttempted, [], "前置失败不得标「已发起」");
  assert.deepEqual(markedUnknown, [], "前置失败也不是「结果未知」");
  assert.deepEqual(created, [], "更不能真的去建探针沙箱");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 notStarted 不拖停后面的宿主检查", async () => {
  resetWorkerHealthProbeStateForTests();
  const applied: string[] = [];
  const released: string[] = [];
  const markedAttempted: string[] = [];
  const healthyChecked: string[] = [];
  let listFails = true;
  const probe = async (workerId: string) => {
    if (listFails && workerId === "A") {
      return { healthy: false, verifiable: false, notStarted: true, reason: "A 前置 list 失败" };
    }
    healthyChecked.push(workerId);
    return { healthy: true, verifiable: true, reason: "ok" };
  };
  await runPendingWorkerHealthChecks({
    probe,
    circuit: { workersNeedingHealthCheck: () => ["A", "B"], forget: () => undefined },
    listPaused: async () => [],
    claimProbe: async () => ({ token: "t", paused: false }),
    apply: async (workerId) => { applied.push(workerId); return "verified"; },
    releaseProbe: async (workerId) => { released.push(workerId); return true; },
    markAttempted: async (workerId) => { markedAttempted.push(workerId); return true; },
    markUnknown: async () => true,
  });
  assert.deepEqual(released, ["A"], "A 没发 create，租约立即还回");
  assert.deepEqual(markedAttempted, ["B"], "B 照常发起探针");
  assert.deepEqual(healthyChecked, ["B"], "B 不被 A 的前置失败牵连");
  resetWorkerHealthProbeStateForTests();
});
