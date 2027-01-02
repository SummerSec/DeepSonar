import assert from "node:assert/strict";
import test from "node:test";
import { inspectDockerSecurity } from "../../opensandbox-security.fixture.js";
import {
  probeWorkerHealth,
  WORKER_HEALTH_PROBE_LEASE_MS,
  WORKER_HEALTH_TIMEOUT_MS,
  resetWorkerHealthProbeStateForTests,
  runPendingWorkerHealthChecks,
  type WorkerHealthProbe,
  WORKER_HEALTH_PROBE_TTL_SECONDS,
} from "./health.js";

// 依赖注入：不碰真实 docker/execd，只验证「用什么样本、按什么判定」。
const worker = { id: "worker-a", kind: "local" as const, endpoint: "10.0.0.7", protocol: "http" as const };
const baseDeps = { findWorker: async () => worker, apiKey: () => "test-key", probeImage: "docker.io/library/busybox@sha256:test" };

function ptyHandle(termination: string) {
  return {
    getTerminationDiagnostic: () => ({ termination }),
    async *[Symbol.asyncIterator]() { yield { type: "stdout", chunk: "ok" }; },
  };
}

function fakeClient(overrides: {
  list?: () => Promise<never>;
  create?: (input: unknown) => Promise<unknown>;
}) {
  const created: unknown[] = [];
  const destroyed: string[] = [];
  const client = {
    list: overrides.list ?? (async () => [] as unknown[]),
    connect: async () => { throw new Error("探针不得借用业务沙箱"); },
    create: overrides.create ?? (async (input: unknown) => {
      created.push(input);
      return {
        id: "probe", inspectSecurity: inspectDockerSecurity,
        runAsync: async () => ptyHandle("process_exit"),
        kill: async () => { destroyed.push("killed"); },
        close: async () => undefined,
      };
    }),
  };
  return { client: client as never, created, destroyed };
}

test("#2069 权限探测超时不改变派发状态，越权才判不健康，无效句柄只关闭", async () => {
  for (const mode of ["timeout", "unavailable", "violation", "invalid"] as const) {
    const calls: string[] = [];
    const fake = fakeClient({ create: async () => ({
      id: mode === "invalid" ? "bad/id" : "probe",
      async inspectSecurity() {
        if (mode === "timeout") await new Promise(resolve => setTimeout(resolve, 150));
        if (mode === "unavailable") throw new Error("inspect unavailable private-data");
        const receipt = await inspectDockerSecurity.call({ id: "probe" });
        receipt.HostConfig.Privileged = true;
        return receipt;
      },
      runAsync: async () => { calls.push("run"); return ptyHandle("process_exit"); },
      kill: async () => { calls.push("kill"); }, close: async () => { calls.push("close"); },
    }) });
    const result = await probeWorkerHealth(worker.id, 100, { ...baseDeps, createClient: () => fake.client });
    assert.equal(result.healthy, false);
    assert.equal(result.verifiable, mode === "violation");
    assert.equal(Boolean(result.outcomeUnknown), mode === "invalid");
    assert.deepEqual(calls, mode === "invalid" ? ["close"] : ["kill", "close"]);
    assert.doesNotMatch(result.reason, /private-data/);
  }
});

test("#2069 PTY 探针缺证时回收本次句柄，不执行命令或恢复节点", async () => {
  const actions: string[] = [];
  const fake = fakeClient({ create: async () => ({
    id: "probe", runAsync: async () => { actions.push("run"); return ptyHandle("process_exit"); },
    kill: async () => { actions.push("kill"); }, close: async () => { actions.push("close"); },
  }) });
  const result = await probeWorkerHealth(worker.id, 1_000, { ...baseDeps, createClient: () => fake.client });
  assert.equal(result.healthy, false);
  assert.deepEqual(actions, ["kill", "close"]);
  const remote = await probeWorkerHealth(worker.id, 1_000, {
    ...baseDeps, findWorker: async () => ({ ...worker, kind: "remote" }), createClient: () => fake.client,
  });
  assert.equal(remote.verifiable, false);
  assert.deepEqual(actions, ["kill", "close"]);
});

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
      id: "probe", inspectSecurity: inspectDockerSecurity,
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
      id: "probe", inspectSecurity: inspectDockerSecurity,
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

function refused(address = "127.0.0.1:18081") {
  return Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: "ECONNREFUSED" });
}

function fetchFailure(...errors: unknown[]) {
  return new TypeError("fetch failed", { cause: new AggregateError(errors) });
}

async function checkFailure(stage: "list" | "create", error: unknown, expected: "paused" | "unknown" | "released") {
  resetWorkerHealthProbeStateForTests();
  const fail = async () => { throw error; };
  const { client } = fakeClient(stage === "list" ? { list: fail } : { create: fail });
  const writes: string[] = [];
  let result: WorkerHealthProbe | undefined;
  await runPendingWorkerHealthChecks({
    listPaused: async () => [worker.id],
    claimProbe: async () => ({ token: "1", paused: true }),
    markAttempted: async () => { writes.push("attempted"); return true; },
    probe: async (id, options) => {
      result = await probeWorkerHealth(id, 1_000, { ...baseDeps, createClient: () => client, ...options });
      return result;
    },
    apply: async (_, healthy) => { writes.push(healthy ? "healthy" : "paused"); return "paused"; },
    markUnknown: async () => { writes.push("unknown"); return true; },
    releaseProbe: async () => { writes.push("released"); return true; },
  });
  resetWorkerHealthProbeStateForTests();
  assert.ok(result);
  assert.equal(result.healthy, false);
  assert.equal(result.verifiable, expected !== "released");
  assert.equal(result.outcomeUnknown, expected === "unknown");
  assert.deepEqual(writes, stage === "create" ? ["attempted", expected] : [expected]);
}

test("#2052 只有各地址均明确未受理时才写回不健康，不锁未知", async () => {
  for (const code of ["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"]) {
    await checkFailure("create", fetchFailure(Object.assign(new Error(`connect ${code}`), { code })), "paused");
  }
  const both = fetchFailure(refused("::1:18081"), refused());
  await checkFailure("create", both, "paused");
  await checkFailure("list", both, "paused");
  await checkFailure("create", { errors: [{ code: "ECONNREFUSED" }, new Error("getaddrinfo ENOTFOUND worker")] }, "paused");
});

for (const code of ["ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET", "EPIPE", "ECONNABORTED", "ERR_SOCKET_CLOSED",
  "ERR_STREAM_PREMATURE_CLOSE", "UND_ERR_ABORTED", "AbortError", "UNKNOWN"]) {
  test(`#2052 创建时拒绝连接与 ${code} 混合，必须写入未知`, async () => {
    const other = code === "AbortError" ? new DOMException("aborted", code)
      : Object.assign(new Error(code === "UND_ERR_SOCKET" ? "other side closed" : code), { code });
    await checkFailure("create", fetchFailure(refused(), other), "unknown");
  });
}

test("#2052 HTTP 响应与矛盾的外层错误不能由内层拒绝连接证明未受理", async () => {
  const gateway = Object.assign(refused(), { statusCode: 502 });
  await checkFailure("create", gateway, "unknown");
  await checkFailure("create", fetchFailure(refused(), new Error("socket hang up")), "unknown");
  await checkFailure("create", fetchFailure(refused(), Object.assign(refused(), { status: 503 })), "unknown");
  await checkFailure("create", Object.assign(fetchFailure(refused()), { code: "EPIPE" }), "unknown");
  for (const message of ["socket hang up", "request timed out", "HTTP 500 ECONNREFUSED"]) {
    await checkFailure("create", new Error(message, { cause: refused() }), "unknown");
  }
});

test("#2052 前置列表收到 502 或混合错误，只释放租约，不停派也不锁未知", async () => {
  await checkFailure("list", Object.assign(refused(), { statusCode: 502 }), "released");
  await checkFailure("list", fetchFailure(refused(), new Error("ETIMEDOUT")), "released");
});

test("#2052 聚合错误超过上限时，不因断连出现在第 4 或第 5 位而改变结果", async () => {
  for (const message of ["ECONNRESET", "socket hang up", "ETIMEDOUT"]) {
    for (const index of [3, 4]) {
      const errors: Error[] = [refused(), refused(), refused(), refused()];
      errors.splice(index, 0, new Error(message));
      await checkFailure("create", fetchFailure(...errors), "unknown");
    }
  }
  await checkFailure("create", fetchFailure(refused(), refused(), refused(), refused(), refused()), "unknown");
});

test("#2052 空分支、过深原因链、环路或并存的未知 cause 都必须写入未知", async () => {
  await checkFailure("create", Object.assign(new AggregateError([]), { code: "ECONNREFUSED" }), "unknown");
  let deep: Error = refused();
  for (let i = 0; i < 6; i++) deep = new TypeError("fetch failed", { cause: deep });
  await checkFailure("create", fetchFailure(refused(), deep), "unknown");
  const cycle = new AggregateError([refused()]);
  cycle.cause = cycle;
  await checkFailure("create", cycle, "unknown");
  await checkFailure("create", { errors: [refused()], cause: new Error("unknown") }, "unknown");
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
      id: "probe", inspectSecurity: inspectDockerSecurity,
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

test("#1339 查不出宿主上是否还有探针时同样不新建，且不误锁 unknown", async () => {
  resetWorkerHealthProbeStateForTests();
  let created = 0;
  let beforeCreateCalls = 0;
  const client = {
    list: async () => { throw new Error("502 Bad Gateway"); },
    create: async () => { created += 1; throw new Error("不该走到这里"); },
  };
  const result = await probeWorkerHealth("worker-a", 1_000, {
    ...baseDeps,
    createClient: () => client as never,
    beforeCreate: async () => { beforeCreateCalls += 1; return true; },
  });
  assert.equal(created, 0);
  assert.equal(beforeCreateCalls, 0, "前置只读失败时不得落 attempted");
  assert.equal(result.healthy, false);
  assert.equal(result.verifiable, false, "无法确认结束就不能当已结束");
  assert.equal(result.outcomeUnknown, false, "尚未发起 create()，前置瞬态失败不得误锁 unknown");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 前置 list() 报 ECONNREFUSED 确认宿主不可达：直接判不健康、不写 unknown、不调 create", async () => {
  resetWorkerHealthProbeStateForTests();
  let created = 0;
  let beforeCreateCalls = 0;
  const client = {
    list: async () => { throw new Error("connect ECONNREFUSED 10.0.0.7:18081"); },
    create: async () => { created += 1; throw new Error("不该走到这里"); },
  };
  const result = await probeWorkerHealth("worker-a", 1_000, {
    ...baseDeps,
    createClient: () => client as never,
    beforeCreate: async () => { beforeCreateCalls += 1; return true; },
  });
  assert.equal(created, 0);
  assert.equal(beforeCreateCalls, 0);
  assert.equal(result.healthy, false);
  assert.equal(result.verifiable, true, "明确主机不可达可直接走停派");
  assert.equal(result.outcomeUnknown, false, "未发起 create() 不得写 unknown");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 前置 list() 超时或 502 不锁 unknown，外层释放租约且不调用 markAttempted", async () => {
  resetWorkerHealthProbeStateForTests();
  const hangingClient = {
    list: async () => new Promise(() => undefined),
    create: async () => { throw new Error("不该走到这里"); },
  };
  const timedOut = await probeWorkerHealth("worker-a", 30, { ...baseDeps, createClient: () => hangingClient as never });
  assert.equal(timedOut.healthy, false);
  assert.equal(timedOut.verifiable, false);
  assert.equal(timedOut.outcomeUnknown, false);

  const released: string[] = [];
  const attempted: string[] = [];
  const markedUnknown: string[] = [];
  const badGatewayClient = {
    list: async () => { throw new Error("502 Bad Gateway"); },
    create: async () => { throw new Error("不该走到这里"); },
  };
  const count = await runPendingWorkerHealthChecks({
    circuit: { workersNeedingHealthCheck: () => ["worker-a"], forget: () => undefined },
    listPaused: async () => [],
    claimProbe: async () => ({ token: "1", paused: false }),
    markAttempted: async (workerId) => { attempted.push(workerId); return true; },
    markUnknown: async (workerId) => { markedUnknown.push(workerId); return true; },
    releaseProbe: async (workerId) => { released.push(workerId); return true; },
    apply: async () => { throw new Error("前置只读瞬态失败不得改写停派状态"); },
    probe: (workerId, options) => probeWorkerHealth(workerId, 1_000, {
      ...baseDeps,
      createClient: () => badGatewayClient as never,
      beforeCreate: options?.beforeCreate,
    }),
    minReprobeIntervalMs: 0,
  });
  assert.equal(count, 0);
  assert.deepEqual(attempted, [], "前置 list() 失败时不得落 attempted");
  assert.deepEqual(markedUnknown, [], "前置 list() 失败时不得锁 unknown");
  assert.deepEqual(released, ["worker-a"], "外层应释放本轮租约等待下轮重试");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 beforeCreate 仅在 list() 之后、create() 之前调用，轮次丢失时不调 create", async () => {
  resetWorkerHealthProbeStateForTests();
  const order: string[] = [];
  let listCalls = 0;
  const client = {
    list: async () => {
      listCalls += 1;
      order.push(`list:${listCalls}`);
      return listCalls === 1 ? [] : [{ resourceId: "probe-1" }];
    },
    create: async () => {
      order.push("create");
      return {
        id: "probe", inspectSecurity: inspectDockerSecurity,
        runAsync: async () => ptyHandle("process_exit"),
        kill: async () => undefined,
        close: async () => undefined,
      };
    },
  };
  const ok = await probeWorkerHealth("worker-a", 1_000, {
    ...baseDeps,
    createClient: () => client as never,
    beforeCreate: async () => { order.push("beforeCreate"); return true; },
  });
  assert.equal(ok.healthy, true);
  assert.deepEqual(order, ["list:1", "beforeCreate", "create", "list:2"]);

  let createdWhenLost = 0;
  const lostClient = {
    list: async () => [],
    create: async () => { createdWhenLost += 1; throw new Error("轮次已丢失，不得新建探针"); },
  };
  const lost = await probeWorkerHealth("worker-a", 1_000, {
    ...baseDeps,
    createClient: () => lostClient as never,
    beforeCreate: async () => false,
  });
  assert.equal(createdWhenLost, 0);
  assert.equal(lost.healthy, false);
  assert.equal(lost.verifiable, false);
  assert.notEqual(lost.outcomeUnknown, true);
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

test("#1339 建完之后发现多个探针沙箱：有更早请求迟到，跳过 PTY 并照样回收", async () => {
  resetWorkerHealthProbeStateForTests();
  let calls = 0;
  let ranPty = 0;
  let killed = 0;
  const client = {
    list: async () => {
      calls += 1;
      return calls === 1 ? [] : [{ resourceId: "a" }, { resourceId: "b" }];
    },
    create: async () => ({
      id: "probe",
      runAsync: async () => { ranPty += 1; return ptyHandle("process_exit"); },
      kill: async () => { killed += 1; },
      close: async () => undefined,
    }),
  };
  const result = await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => client as never });
  assert.equal(result.outcomeUnknown, true, "重叠时必须落库未知、不写停派");
  assert.equal(ranPty, 0, "重叠探针不得继续执行 PTY 往返");
  assert.equal(killed, 1, "已建探针仍须销毁");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 建完后的复查失败按结果未知处理，跳过 PTY 不当成确定失败", async () => {
  resetWorkerHealthProbeStateForTests();
  let calls = 0;
  let ranPty = 0;
  let killed = 0;
  const client = {
    list: async () => {
      calls += 1;
      if (calls === 1) return [];
      throw new Error("list unavailable after create");
    },
    create: async () => ({
      id: "probe",
      runAsync: async () => { ranPty += 1; return ptyHandle("process_exit"); },
      kill: async () => { killed += 1; },
      close: async () => undefined,
    }),
  };
  const result = await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => client as never });
  assert.equal(result.healthy, false);
  assert.equal(result.outcomeUnknown, true, "查不出重叠就不能说健康宿主坏了");
  assert.equal(result.verifiable, false, "也不得让调度器把这次写成确定失败");
  assert.equal(ranPty, 0, "复查失败时跳过 PTY 往返");
  assert.equal(killed, 1, "已建探针仍须销毁");
  resetWorkerHealthProbeStateForTests();
});

test("#1339 探针沙箱清理 kill/close 超时同样置为 cleanup failed (outcomeUnknown=true)", async () => {
  resetWorkerHealthProbeStateForTests();
  const client = {
    list: async () => [] as unknown[],
    create: async () => ({
      id: "probe", inspectSecurity: inspectDockerSecurity,
      runAsync: async () => ptyHandle("process_exit"),
      kill: async () => new Promise<void>(() => undefined),
      close: async () => undefined,
    }),
  };
  const result = await probeWorkerHealth("worker-a", 30, { ...baseDeps, createClient: () => client as never });
  assert.equal(result.outcomeUnknown, true, "kill 超时必须按清理失败记为结果未知");
  assert.match(result.reason, /cleanup failed/u);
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

test("#1339 前置列表的错误码在 cause 里同样能证明宿主不可达", async () => {
  resetWorkerHealthProbeStateForTests();
  const wrapped = new TypeError("fetch failed", {
    cause: new AggregateError([Object.assign(new Error("connect ECONNREFUSED 10.0.0.7:18081"), { code: "ECONNREFUSED" })]),
  });
  const client = { list: async () => { throw wrapped; }, create: async () => { throw new Error("不该走到 create"); } };
  const result = await probeWorkerHealth("worker-a", 1_000, { ...baseDeps, createClient: () => client as never });
  assert.equal(result.verifiable, true, "包装错误里的确定不可达要判成有效失败，不能当不可验证");
  assert.equal(result.outcomeUnknown, false);
  assert.match(result.reason, /不可达/u);
  resetWorkerHealthProbeStateForTests();
});
