import assert from "node:assert/strict";
import test from "node:test";
import { probeWorkerHealth } from "./health.js";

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
    list: async () => { throw new Error("探针不得看沙箱列表"); },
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
});

test("#1339 没配置探测镜像时如实回无法验证，不伪造健康结论", async () => {
  const result = await probeWorkerHealth("worker-a", 200, { ...baseDeps, probeImage: "" });
  assert.equal(result.healthy, false);
  assert.equal(result.verifiable, false, "没有样本时不得声称已验证");
  assert.match(result.reason, /无法验证/u);
});