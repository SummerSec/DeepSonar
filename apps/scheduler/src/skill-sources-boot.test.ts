import assert from "node:assert/strict";
import test from "node:test";
import { OfficialCatalogError } from "./domains/skill-source/official-catalog-release.js";
import type { SkillSourceRateLimitWindow } from "./domains/skill-source/official-rate-limit.js";
import {
  cloneSkillSource,
  runWithTimeout,
  startSkillSourceBootSync,
  syncTrustedSkillSourcesOnce,
} from "./skill-sources.js";

test("模块源启动同步超时而不是永久等待 GitHub", async () => {
  let settled = false;
  await assert.rejects(
    runWithTimeout((signal) => new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        settled = true;
        reject(signal.reason);
      }, { once: true });
    }), 20, "skill-source boot sync"),
    /20ms 后超时/,
  );
  assert.equal(settled, true);
});

test("git clone 被中止时不会回退默认分支", async () => {
  const controller = new AbortController();
  const calls: string[][] = [];
  await assert.rejects(
    cloneSkillSource({
      repoUrl: "http://127.0.0.1/skills.git",
      branch: "feature",
      destination: "/tmp/skills",
      signal: controller.signal,
      execFile: async (_file, args, options) => {
        calls.push(args);
        assert.equal(options.signal, controller.signal);
        controller.abort(new Error("已停止"));
        throw new Error("clone 已中止");
      },
    }),
    /clone 已中止/,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[4], "feature");
  assert.equal(calls[0]?.[5], "http://127.0.0.1/skills.git");
});

test("模块源启动同步在后台运行且不阻塞调用方", async () => {
  let started = 0;
  let settled = false;
  const stop = startSkillSourceBootSync({
    enabled: true,
    timeoutMs: 5_000,
    retryDelaysMs: [1],
    sleep: async () => {},
    listSources: async () => [{ id: "src-1", name: "DeepSonar-Skills" }],
    sync: async (_id, signal) => {
      started += 1;
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          settled = true;
          reject(signal.reason);
        }, { once: true });
      });
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(started, 1);
  stop();
  for (let attempt = 0; attempt < 20 && !settled; attempt++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(settled, true);
});

test("模块源启动同步对悬挂来源应用显式超时", async () => {
  let settled = false;
  await assert.rejects(
    syncTrustedSkillSourcesOnce({
      timeoutMs: 20,
      listSources: async () => [{ id: "src-1", name: "DeepSonar-Skills" }],
      sync: async (_id, signal) => new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          settled = true;
          reject(signal.reason);
        }, { once: true });
      }),
    }),
    /20ms 后超时/,
  );
  assert.equal(settled, true);
});

test("来源 A 失败后仍执行来源 B，并在本轮结束后抛错", async () => {
  const calls: string[] = [];
  await assert.rejects(
    syncTrustedSkillSourcesOnce({
      timeoutMs: 20,
      listSources: async () => [
        { id: "src-a", name: "A" },
        { id: "src-b", name: "B" },
      ],
      sync: async (id) => {
        calls.push(id);
        if (id === "src-a") throw new Error("A 同步失败");
        return { modules: 2 };
      },
    }),
    (error: unknown) => error instanceof AggregateError && /A 同步失败/.test(error.message),
  );
  assert.deepEqual(calls, ["src-a", "src-b"]);
});

test("stop 会中止当前模块源同步", async () => {
  let started!: () => void;
  const syncStarted = new Promise<void>((resolve) => { started = resolve; });
  let aborted = false;
  let settled = false;
  const stop = startSkillSourceBootSync({
    enabled: true,
    timeoutMs: 5_000,
    retryDelaysMs: [1],
    listSources: async () => [{ id: "src-a", name: "A" }],
    sync: async (_id, signal) => {
      started();
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          settled = true;
          reject(signal.reason);
        }, { once: true });
      });
    },
  });
  await syncStarted;
  stop();
  for (let attempt = 0; attempt < 20 && !aborted; attempt++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(aborted, true);
  assert.equal(settled, true);
});

test("#1721 其他源失败触发启动重试时仍遵守限流窗口，过期后可继续", async () => {
  let clock = 0;
  let builtin = 0, other = 0;
  const windows = new Map<string, SkillSourceRateLimitWindow>();
  const pass = () => syncTrustedSkillSourcesOnce({
    timeoutMs: 1000, now: () => clock, rateLimitWindows: windows,
    listSources: async () => [{ id: "builtin", name: "A" }, { id: "other", name: "B" }],
    sync: async id => {
      if (id === "builtin" && ++builtin === 1) {
        throw new OfficialCatalogError("official_rate_limited", { retry_after_ms: 90_000 });
      }
      if (id === "other" && ++other === 1) throw new Error("B failed");
      return { modules: 1 };
    },
  });
  await assert.rejects(pass(), /B failed/);
  clock = 30_000;
  assert.equal(await pass(), 90_000);
  assert.equal(builtin, 1);
  assert.equal(other, 2);
  clock = 90_000;
  assert.equal(await pass(), null);
  assert.equal(builtin, 2);
  assert.equal(windows.size, 0);
});

test("#1721 无法表示的限流时间暂停该源，避免溢出为立即重试", async () => {
  let calls = 0;
  const windows = new Map<string, SkillSourceRateLimitWindow>();
  const pass = () => syncTrustedSkillSourcesOnce({
    timeoutMs: 1000, rateLimitWindows: windows,
    listSources: async () => [{ id: "builtin", name: "A" }],
    sync: async () => {
      calls++;
      throw new OfficialCatalogError("official_rate_limited", { pause_auto_check: true });
    },
  });
  assert.equal(await pass(), null);
  assert.equal(await pass(), null);
  assert.equal(calls, 1);
  assert.equal(windows.get("builtin")?.pausedAutoCheck, true);
});

test("启动同步重试跳过已完成来源，并在非限流失败耗尽后停止", async () => {
  const calls: Record<string, number> = { a: 0, b: 0 };
  const sleepDelays: number[] = [];
  const windows = new Map<string, SkillSourceRateLimitWindow>();
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  const stop = startSkillSourceBootSync({
    enabled: true,
    timeoutMs: 1_000,
    retryDelaysMs: [10, 20, 40],
    maxFailureAttempts: 3,
    rateLimitWindows: windows,
    listSources: async () => [
      { id: "a", name: "Source-A" },
      { id: "b", name: "Source-B" },
    ],
    sync: async (id) => {
      calls[id] = (calls[id] ?? 0) + 1;
      if (id === "a") {
        throw new OfficialCatalogError("official_download_failed", { detail: "http_error", http_status: 403 });
      }
      return { modules: 23 };
    },
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
  });
  try {
    // 轮询等待异步启动循环结束（最多 100 次微任务/宏任务切换）
    for (let i = 0; i < 100; i += 1) {
      if (calls.a === 3 && sleepDelays.length === 2) {
        resolveDone();
        break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await done;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(calls.a, 3);
    assert.equal(calls.b, 1);
    assert.deepEqual(sleepDelays, [10, 20]);
  } finally {
    stop();
  }
});

test("非限流 OfficialCatalogError 在 AggregateError 中透出 detail 与 http_status", async () => {
  await assert.rejects(
    syncTrustedSkillSourcesOnce({
      timeoutMs: 1_000,
      listSources: async () => [{ id: "builtin", name: "DeepSonar-Builtin" }],
      sync: async () => {
        throw new OfficialCatalogError("official_download_failed", { detail: "http_error", http_status: 403 });
      },
    }),
    (error: unknown) =>
      error instanceof AggregateError
      && /official_download_failed/.test(error.message)
      && /detail=http_error/.test(error.message)
      && /http_status=403/.test(error.message),
  );
});

test("限流窗口恢复后跳过已完成来源，且限流不消耗非限流失败次数", async () => {
  let clock = 0;
  const calls: Record<string, number> = { a: 0, b: 0 };
  const windows = new Map<string, SkillSourceRateLimitWindow>();
  const sleepDelays: number[] = [];
  const stop = startSkillSourceBootSync({
    enabled: true,
    timeoutMs: 1_000,
    retryDelaysMs: [5],
    maxFailureAttempts: 2,
    now: () => clock,
    rateLimitWindows: windows,
    listSources: async () => [
      { id: "a", name: "Source-A" },
      { id: "b", name: "Source-B" },
    ],
    sync: async (id) => {
      calls[id] = (calls[id] ?? 0) + 1;
      if (id === "a" && calls.a === 1) {
        throw new OfficialCatalogError("official_rate_limited", { retry_after_ms: 60_000 });
      }
      if (id === "a" && calls.a === 2) {
        throw new OfficialCatalogError("official_download_failed", { detail: "network_error" });
      }
      return { modules: 2 };
    },
    sleep: async (ms) => {
      sleepDelays.push(ms);
      clock += ms;
    },
  });
  try {
    for (let i = 0; i < 100; i += 1) {
      if (calls.a === 3) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(calls.a, 3);
    assert.equal(calls.b, 1);
    assert.deepEqual(sleepDelays, [60_000, 5]);
    assert.equal(windows.size, 0);
  } finally {
    stop();
  }
});
