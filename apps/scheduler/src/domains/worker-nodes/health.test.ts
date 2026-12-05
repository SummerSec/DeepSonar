import assert from "node:assert/strict";
import test from "node:test";
import { probeWorkerHealth } from "./health.js";

// 依赖注入：不碰真实 docker/execd，只验证「用什么判定恢复」。
const worker = { id: "worker-a", endpoint: "10.0.0.7", protocol: "http" as const };
const workerDeps = { findWorker: async () => worker, apiKey: () => "test-key" };

function fakeClient(connect: () => Promise<unknown>) {
  return {
    create: async () => { throw new Error("探针不得创建沙箱"); },
    connect,
    list: async () => { throw new Error("探针不得看沙箱列表"); },
  } as never;
}

function session(runAsync: () => Promise<unknown>) {
  return { runAsync, close: async () => undefined };
}

function ptyHandle(termination: string) {
  return {
    getTerminationDiagnostic: () => ({ termination }),
    async *[Symbol.asyncIterator]() { yield { type: "stdout", chunk: "ok" }; },
  };
}

test("#1339 没有活着的沙箱就无法验证终端通路，探针如实回不健康", async () => {
  const result = await probeWorkerHealth("worker-a", 200, {
    ...workerDeps, findSandbox: async () => null,
  });
  assert.equal(result.healthy, false);
  assert.match(result.reason, /cannot be verified/u);
});

test("#1339 只有 PTY 进程正常退出才算恢复", async () => {
  const result = await probeWorkerHealth("worker-a", 1_000, {
    ...workerDeps,
    findSandbox: async () => "sandbox-1",
    createClient: () => fakeClient(async () => session(async () => ptyHandle("process_exit"))),
  });
  assert.equal(result.healthy, true);
  assert.match(result.reason, /pty round-trip ok/u);
});

test("#1339 传输失效与建连失败都不算恢复", async () => {
  const transport = await probeWorkerHealth("worker-a", 1_000, {
    ...workerDeps,
    findSandbox: async () => "sandbox-1",
    createClient: () => fakeClient(async () => session(async () => ptyHandle("transport_error"))),
  });
  assert.equal(transport.healthy, false);
  assert.match(transport.reason, /transport_error/u);

  const gone = await probeWorkerHealth("worker-a", 1_000, {
    ...workerDeps,
    findSandbox: async () => "sandbox-1",
    createClient: () => fakeClient(async () => undefined),
  });
  assert.equal(gone.healthy, false);
  assert.match(gone.reason, /gone/u);
});

test("#1339 PTY 卡住按超时判失败，不把悬空连接当健康", async () => {
  const result = await probeWorkerHealth("worker-a", 50, {
    ...workerDeps,
    findSandbox: async () => "sandbox-1",
    createClient: () => fakeClient(async () => session(async () => ({
      getTerminationDiagnostic: () => undefined,
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined) }),
    }))),
  });
  assert.equal(result.healthy, false);
  assert.match(result.reason, /TIMEOUT/u);
});