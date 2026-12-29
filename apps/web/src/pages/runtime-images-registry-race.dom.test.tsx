import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { api, type RuntimeImagePullTask, type RuntimeImageRegistry } from "../api";

function installDom() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://127.0.0.1/images",
    pretendToBeVisual: true,
  });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value: v, writable: true, configurable: true });
  }
  return {
    dom,
    restore() {
      dom.window.close();
      for (const [k, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

function makeRegistry(readiness: "ready" | "preparing" | "unavailable"): RuntimeImageRegistry {
  const digest = `sha256:${"a".repeat(64)}`;
  return {
    schema: "deepsonar.registry/v2",
    schema_version: 2,
    platform_version: "0.8.5",
    min_runtime_image: { version: "0.8.0", by_image_key: {} },
    images: [],
    source: { kind: "remote" },
    metadata: { fetched_at: "2026-12-14T00:00:00.000Z" },
    fallback: false,
    error: null,
    checked_at: "2026-12-14T00:00:00.000Z",
    selected_channel: "github",
    image_status: [
      {
        image_key: "deepsonar-base",
        immutable_ref: `ghcr.io/summersec/deepsonar-base@${digest}`,
        readiness,
        error_code: null,
      },
    ],
  } as unknown as RuntimeImageRegistry;
}

function makePullTask(status: RuntimeImagePullTask["status"], completed: number, total: number): RuntimeImagePullTask {
  return {
    task_id: "pull-task-1609",
    purpose: "admin_bulk",
    status,
    started_at: "2026-12-14T00:00:00.000Z",
    finished_at: status === "succeeded" ? "2026-12-14T00:01:00.000Z" : null,
    total,
    completed,
    succeeded: completed,
    failed: 0,
    items: [],
  };
}

test("#1609 stale pull-start and pull-progress registry responses arriving after terminal ready refresh never revert UI readiness", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Route, Routes } = await import("react-router-dom");
  const { AuthProvider } = await import("../auth");
  const { ConfirmDialogProvider } = await import("../components/ConfirmDialog");
  const { RuntimeImagesPage } = await import("./RuntimeImagesPage");

  const origApi = { ...api };
  const origWinSetInterval = env.dom.window.setInterval;
  const origWinClearInterval = env.dom.window.clearInterval;
  const origGlobalSetInterval = globalThis.setInterval;
  const origGlobalClearInterval = globalThis.clearInterval;
  const origGlobalSetTimeout = globalThis.setTimeout.bind(globalThis);
  const origGlobalClearTimeout = globalThis.clearTimeout.bind(globalThis);

  const intervals = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 1;
  const fakeSetInterval = ((fn: () => void, ms?: number) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms: ms ?? 0 });
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  const fakeClearInterval = ((id: ReturnType<typeof setInterval>) => {
    intervals.delete(id as unknown as number);
  }) as typeof clearInterval;

  env.dom.window.setInterval = fakeSetInterval as unknown as typeof env.dom.window.setInterval;
  env.dom.window.clearInterval = fakeClearInterval as unknown as typeof env.dom.window.clearInterval;
  globalThis.setInterval = fakeSetInterval;
  globalThis.clearInterval = fakeClearInterval;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 2000) {
      const id = nextTimerId++;
      intervals.set(id, { fn: () => { intervals.delete(id); fn(); }, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return origGlobalSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    if (typeof id === "number" && intervals.has(id)) {
      intervals.delete(id);
      return;
    }
    origGlobalClearTimeout(id);
  }) as typeof clearTimeout;

  const registryQueue: Array<(value: RuntimeImageRegistry) => void> = [];
  let currentPullStatus: RuntimeImagePullTask = makePullTask("idle", 0, 0);

  Object.assign(api, {
    authStatus: async () => ({
      auth_required: false,
      has_users: true,
      bootstrap_available: false,
      default_admin_credentials_active: false,
      session_ttl_days: 7,
    }),
    authMe: async () => ({
      auth_required: false,
      authenticated: true,
      user: null,
      actor: { type: "internal", name: "admin", role: "admin", scopes: ["admin"] },
    }),
    credentials: async () => [],
    runtimeImages: async () => [],
    runtimeImagesRegistry: async () => new Promise<RuntimeImageRegistry>((resolve) => {
      registryQueue.push(resolve);
    }),
    runtimeImagesPullStatus: async () => currentPullStatus,
    pullRuntimeImagesRegistry: async () => {
      currentPullStatus = makePullTask("running", 0, 2);
      return { task: currentPullStatus } as never;
    },
  });

  const container = env.dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const firePullPoll = async () => {
    await act(async () => {
      for (const entry of [...intervals.values()]) {
        if (entry.ms === 2000) entry.fn();
      }
    });
    await flush();
  };

  try {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/images"] },
          createElement(
            AuthProvider,
            null,
            createElement(
              ConfirmDialogProvider,
              null,
              createElement(Routes, null, createElement(Route, { path: "/images", element: createElement(RuntimeImagesPage) })),
            ),
          ),
        ),
      );
    });
    await flush();

    // 1. Resolve initial registry load with unavailable.
    assert.equal(registryQueue.length, 1, "initial mount should fetch registry once");
    await act(async () => { registryQueue[0]!(makeRegistry("unavailable")); });
    await flush();
    assert.match(container.textContent ?? "", /未就绪|不可用|未准备/u);

    // 2. Click 异步拉取 -> triggers pullRegistry() -> fires pull-start registry request (#1) which stays pending.
    const pullBtn = [...container.querySelectorAll("button")].find((btn) => (btn.textContent ?? "").includes("异步拉取"));
    assert.ok(pullBtn, "异步拉取 button must render");
    await act(async () => { pullBtn!.click(); });
    await flush();
    const pullStartIdx = registryQueue.length - 1;
    assert.ok(pullStartIdx >= 1, "pull start must trigger a registry refresh");

    // 3. Advance pull status to running completed=1 -> triggers progress registry request which also stays pending.
    currentPullStatus = makePullTask("running", 1, 2);
    await firePullPoll();
    const pullProgressIdx = registryQueue.length - 1;
    assert.ok(pullProgressIdx > pullStartIdx, "pull progress must trigger a newer registry refresh");

    // 4. Advance pull status to succeeded -> triggers terminal refreshMarketplace() -> resolve IMMEDIATELY with ready.
    currentPullStatus = makePullTask("succeeded", 2, 2);
    await firePullPoll();
    const terminalIdx = registryQueue.length - 1;
    assert.ok(terminalIdx > pullProgressIdx, "terminal succeeded pull must trigger refreshMarketplace registry fetch");
    await act(async () => { registryQueue[terminalIdx]!(makeRegistry("ready")); });
    await flush();
    assert.match(container.textContent ?? "", /deepsonar-base\s*就绪/u, "terminal ready refresh must render 就绪");
    assert.doesNotMatch(container.textContent ?? "", /准备中/u);

    // 5. Late stale pull-start and pull-progress responses resolve AFTER terminal ready refresh:
    //    both must be ignored by registryRequestGeneration; page must stay 就绪.
    await act(async () => {
      registryQueue[pullStartIdx]!(makeRegistry("preparing"));
      registryQueue[pullProgressIdx]!(makeRegistry("unavailable"));
    });
    await flush();
    assert.match(container.textContent ?? "", /deepsonar-base\s*就绪/u, "stale not-ready responses must never overwrite terminal ready state");
    assert.doesNotMatch(container.textContent ?? "", /准备中/u, "stale preparing response must be discarded");
  } finally {
    env.dom.window.setInterval = origWinSetInterval;
    env.dom.window.clearInterval = origWinClearInterval;
    globalThis.setInterval = origGlobalSetInterval;
    globalThis.clearInterval = origGlobalClearInterval;
    globalThis.setTimeout = origGlobalSetTimeout;
    globalThis.clearTimeout = origGlobalClearTimeout;
    Object.assign(api, origApi);
    await act(async () => root.unmount());
    env.restore();
  }
});

test("#1609 first entry preempted by failing pull-triggered refresh settles error+retry and ignores late initial response", async () => {
  for (const scenario of ["progress-refreshRegistry", "terminal-refreshMarketplace"] as const) {
    const env = installDom();
    const { createRoot } = await import("react-dom/client");
    const { MemoryRouter, Route, Routes } = await import("react-router-dom");
    const { AuthProvider } = await import("../auth");
    const { ConfirmDialogProvider } = await import("../components/ConfirmDialog");
    const { RuntimeImagesPage } = await import("./RuntimeImagesPage");

    const origApi = { ...api };
    const origWinSetInterval = env.dom.window.setInterval;
    const origWinClearInterval = env.dom.window.clearInterval;
    const origGlobalSetInterval = globalThis.setInterval;
    const origGlobalClearInterval = globalThis.clearInterval;
    const origGlobalSetTimeout = globalThis.setTimeout.bind(globalThis);
    const origGlobalClearTimeout = globalThis.clearTimeout.bind(globalThis);

    const intervals = new Map<number, { fn: () => void; ms: number }>();
    let nextTimerId = 1;
    const fakeSetInterval = ((fn: () => void, ms?: number) => {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms: ms ?? 0 });
      return id as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    const fakeClearInterval = ((id: ReturnType<typeof setInterval>) => {
      intervals.delete(id as unknown as number);
    }) as typeof clearInterval;

    env.dom.window.setInterval = fakeSetInterval as unknown as typeof env.dom.window.setInterval;
    env.dom.window.clearInterval = fakeClearInterval as unknown as typeof env.dom.window.clearInterval;
    globalThis.setInterval = fakeSetInterval;
    globalThis.clearInterval = fakeClearInterval;
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
      if (ms === 2000) {
        const id = nextTimerId++;
        intervals.set(id, { fn: () => { intervals.delete(id); fn(); }, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      }
      return origGlobalSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      if (typeof id === "number" && intervals.has(id)) {
        intervals.delete(id);
        return;
      }
      origGlobalClearTimeout(id);
    }) as typeof clearTimeout;

    const registryQueue: Array<{ resolve: (value: RuntimeImageRegistry) => void; reject: (err: Error) => void }> = [];
    let currentPullStatus: RuntimeImagePullTask = makePullTask("running", 0, 2);

    Object.assign(api, {
      authStatus: async () => ({
        auth_required: false,
        has_users: true,
        bootstrap_available: false,
        default_admin_credentials_active: false,
        session_ttl_days: 7,
      }),
      authMe: async () => ({
        auth_required: false,
        authenticated: true,
        user: null,
        actor: { type: "internal", name: "admin", role: "admin", scopes: ["admin"] },
      }),
      credentials: async () => [],
      runtimeImages: async () => [],
      runtimeImagesRegistry: async () => new Promise<RuntimeImageRegistry>((resolve, reject) => {
        registryQueue.push({ resolve, reject });
      }),
      runtimeImagesPullStatus: async () => currentPullStatus,
    });

    const container = env.dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
    const firePullPoll = async () => {
      await act(async () => {
        for (const entry of [...intervals.values()]) {
          if (entry.ms === 2000) entry.fn();
        }
      });
      await flush();
    };

    try {
      await act(async () => {
        root.render(
          createElement(
            MemoryRouter,
            { initialEntries: ["/images"] },
            createElement(
              AuthProvider,
              null,
              createElement(
                ConfirmDialogProvider,
                null,
                createElement(Routes, null, createElement(Route, { path: "/images", element: createElement(RuntimeImagesPage) })),
              ),
            ),
          ),
        );
      });
      await flush();

      // 1. Initial load (#0) is still pending while page displays 加载中…
      assert.equal(registryQueue.length, 1, `${scenario}: initial mount should start first registry fetch`);
      assert.match(container.textContent ?? "", /目录来源：加载中/u);

      // 2. Existing running pull task advances before initial load settles -> triggers newer registry refresh (#1).
      currentPullStatus = scenario === "progress-refreshRegistry"
        ? makePullTask("running", 1, 2)
        : makePullTask("succeeded", 2, 2);
      await firePullPoll();
      assert.equal(registryQueue.length, 2, `${scenario}: pull update must preempt initial load with a newer generation`);

      // 3. Newer generation (#1) fails -> must clear loading and surface error + retry button (never stuck in 加载中…).
      await act(async () => {
        registryQueue[1]!.reject(new Error(`upstream timeout (${scenario})`));
      });
      await flush();
      assert.doesNotMatch(container.textContent ?? "", /目录来源：加载中/u, `${scenario}: failed current generation must clear loading`);
      assert.match(container.textContent ?? "", /目录来源：暂不可用/u);
      assert.match(container.textContent ?? "", new RegExp(`获取市场清单失败：upstream timeout \\(${scenario}\\)`, "u"));

      // 4. Stale initial load (#0) finally resolves late -> must be discarded and must not overwrite error state.
      await act(async () => {
        registryQueue[0]!.resolve(makeRegistry("unavailable"));
      });
      await flush();
      assert.match(container.textContent ?? "", /目录来源：暂不可用/u, `${scenario}: late initial load must not overwrite failed newer generation`);
      assert.match(container.textContent ?? "", new RegExp(`获取市场清单失败：upstream timeout \\(${scenario}\\)`, "u"));

      // 5. Clicking 重试 starts generation #2 and recovers cleanly to 就绪.
      const retryBtn = [...container.querySelectorAll("button")].find((btn) => (btn.textContent ?? "").trim() === "重试");
      assert.ok(retryBtn, `${scenario}: retry button must render after failed registry load`);
      await act(async () => { retryBtn!.click(); });
      await flush();
      assert.equal(registryQueue.length, 3, `${scenario}: clicking retry must issue a fresh generation`);
      await act(async () => {
        registryQueue[2]!.resolve(makeRegistry("ready"));
      });
      await flush();
      assert.match(container.textContent ?? "", /deepsonar-base\s*就绪/u, `${scenario}: retry must recover to ready`);
      assert.doesNotMatch(container.textContent ?? "", /获取市场清单失败/u);
    } finally {
      env.dom.window.setInterval = origWinSetInterval;
      env.dom.window.clearInterval = origWinClearInterval;
      globalThis.setInterval = origGlobalSetInterval;
      globalThis.clearInterval = origGlobalClearInterval;
      globalThis.setTimeout = origGlobalSetTimeout;
      globalThis.clearTimeout = origGlobalClearTimeout;
      Object.assign(api, origApi);
      await act(async () => root.unmount());
      env.restore();
    }
  }
});
