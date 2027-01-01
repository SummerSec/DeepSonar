import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactElement } from "react";
import type { AuthMe } from "../api";
import { ApiRequestError } from "../login-error";
import type { SurfaceTreeApiClient } from "./SurfaceTreeView";
import type { CanvasCoverageResponse, CanvasSurfaceTrafficResponse } from "./surface-tree-api";

const cssHooks = registerHooks({
  load(url, options, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export {};", shortCircuit: true };
    return nextLoad(url, options);
  },
});

async function loadSurfaceTreeDeps() {
  const [{ createRoot }, { SurfaceTreeView }] = await Promise.all([
    import("react-dom/client"),
    import("./SurfaceTreeView"),
  ]);
  return { createRoot, SurfaceTreeView };
}

test.after(() => cssHooks.deregister());

async function setupDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://127.0.0.1/",
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
  const prevNode = (globalThis as unknown as { Node?: unknown }).Node;
  const prevResizeObserver = (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver;
  const prevDomRect = (globalThis as unknown as { DOMRect?: unknown }).DOMRect;
  const prevMatchMedia = dom.window.matchMedia;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  class MockDOMRect {
    x = 0;
    y = 0;
    width = 200;
    height = 40;
    top = 0;
    right = 200;
    bottom = 40;
    left = 0;
    toJSON() {
      return this;
    }
  }

  dom.window.matchMedia = (() => ({
    matches: true,
    media: "(prefers-reduced-motion: reduce)",
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof dom.window.matchMedia;

  const raf = (cb: () => void) => {
    const id = setTimeout(() => cb(), 0);
    return Number(id);
  };
  const caf = (id: number) => clearTimeout(id);
  (dom.window as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = raf;
  (dom.window as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = caf;
  (dom.window as unknown as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  (dom.window as unknown as { DOMRect: unknown }).DOMRect = MockDOMRect;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;
  (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = dom.window.HTMLElement;
  (globalThis as unknown as { Node: unknown }).Node = dom.window.Node;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  (globalThis as unknown as { DOMRect: unknown }).DOMRect = MockDOMRect;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = raf;
  (globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = caf;

  const { createRoot, SurfaceTreeView } = await loadSurfaceTreeDeps();
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  return {
    container,
    SurfaceTreeView,
    render(el: ReactElement) {
      act(() => {
        root.render(el);
      });
    },
    async flush() {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    },
    cleanup() {
      act(() => {
        root.unmount();
      });
      dom.window.matchMedia = prevMatchMedia;
      (globalThis as unknown as { window: unknown }).window = prevWindow;
      (globalThis as unknown as { document: unknown }).document = prevDocument;
      (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = prevHTMLElement;
      (globalThis as unknown as { Node: unknown }).Node = prevNode;
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = prevResizeObserver;
      (globalThis as unknown as { DOMRect: unknown }).DOMRect = prevDomRect;
      (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = prevRaf;
      (globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = prevCaf;
    },
  };
}

function makeCoverageResponse(): CanvasCoverageResponse {
  return {
    canvas_id: "canvas-1",
    items: [
      {
        id: "cov-1",
        project_id: "proj-1",
        canvas_id: "canvas-1",
        item_key: "/api/orders/12345?token=LEAK_IN_KEY",
        surface_kind: "endpoint",
        title: "订单详情接口",
        status: "tested",
        source_job_id: null,
        last_job_id: null,
        evidence_fact_id: null,
        details: {},
        created_at: "2026-12-18T00:00:00Z",
        updated_at: "2026-12-18T00:00:00Z",
      },
      {
        id: "cov-2",
        project_id: "proj-1",
        canvas_id: "canvas-1",
        item_key: "/api/billing/refund",
        surface_kind: "endpoint",
        title: "退款审核接口",
        status: "blocked",
        source_job_id: null,
        last_job_id: null,
        evidence_fact_id: null,
        details: {},
        created_at: "2026-12-18T00:00:00Z",
        updated_at: "2026-12-18T00:00:00Z",
      },
    ],
    summary: {
      tested: 4,
      in_progress: 0,
      untested: 0,
      blocked: 1,
      ruled_out: 1,
      total: 6,
    },
    filtered_total: 4,
    limit: 50,
    offset: 0,
    has_more: true,
  };
}

function makeTrafficResponse(): CanvasSurfaceTrafficResponse {
  return {
    canvas_id: "canvas-1",
    readonly: true,
    source: "traffic_audit_target",
    capture_state: "observed",
    items: [
      {
        host: "api.local",
        normalized_path: "/api/orders/{id}",
        observation_count: 7,
        methods: ["GET"],
        status_classes: ["2xx"],
        status_counts: { "2xx": 7 },
        last_observed_at: "2026-12-18T08:00:00Z",
      },
      // 防御性测试：即便有未命中模板的合成短标记（含普通与百分号编码形式）混入流量层，也不得渲染到 DOM
      {
        host: "api.local",
        normalized_path: "/private/mk-plain/mk%2Denc",
        observation_count: 2,
        methods: ["GET"],
        status_classes: ["2xx"],
        status_counts: { "2xx": 2 },
        last_observed_at: "2026-12-18T08:01:00Z",
      },
    ],
    total_paths: 1,
    total_observations: 9,
    matched_observations: 7,
    unmatched_observations: 2,
    unmatched_summary: {
      observation_count: 2,
      // 防御性测试：即便有未知方法合成标记流入，前端也必须按固定枚举合并为「其他」而不回显
      methods: ["GET", "MKMETH7A" as unknown as "OTHER"],
      status_classes: ["2xx"],
      status_counts: { "2xx": 2 },
      last_observed_at: "2026-12-18T08:01:00Z",
    },
    scanned_records: 9,
    truncated: false,
  };
}

test("场景 1/4/5：细粒度权限分裂（有 tasks:read 无 findings:read）、五态保真与三类计数区分", async () => {
  const env = await setupDom();
  const { SurfaceTreeView } = env;
  let findingsCalled = 0;
  const apiClient: SurfaceTreeApiClient = {
    getCoverage: async () => makeCoverageResponse(),
    getSurfaceTraffic: async () => makeTrafficResponse(),
    listCanvasFindings: async () => {
      findingsCalled += 1;
      return { items: [], truncated: false };
    },
  };
  const authTasksOnly = {
    auth_required: true,
    authenticated: true,
    actor: { type: "token", name: "tasks-only", scopes: ["tasks:read"] },
  } as unknown as AuthMe;

  try {
    env.render(
      createElement(SurfaceTreeView, {
        canvasId: "canvas-1",
        projectId: "proj-1",
        taskTitle: "电商主站评估",
        active: true,
        authOverride: authTasksOnly,
        apiClient,
      }),
    );
    await env.flush();

    const text = env.container.textContent ?? "";
    // 1. 权限分裂：绝不请求 Findings，绝不显示「0 条发现」，显式标明「发现：无权限查看」
    assert.equal(findingsCalled, 0);
    assert.match(text, /发现：无权限查看/);
    assert.match(text, /当前凭据缺少发现读取权限/);
    assert.doesNotMatch(text, /0\s*条发现|显示发现（0）/);

    // 4. 五态保真：4 tested + 1 blocked + 1 ruled_out 由五态胶囊分别呈现，不显示冗余解释行
    assert.equal(env.container.querySelector('[data-testid="surface-five-state-caption"]'), null);
    assert.doesNotMatch(text, /尚未定列覆盖前沿条目|无公开模板来源|不展开路径|不展开原始路径/);
    const testedPill = env.container.querySelector('[data-testid="coverage-status-pill-tested"]')?.textContent ?? "";
    const blockedPill = env.container.querySelector('[data-testid="coverage-status-pill-blocked"]')?.textContent ?? "";
    const ruledOutPill = env.container.querySelector('[data-testid="coverage-status-pill-ruled_out"]')?.textContent ?? "";
    assert.match(testedPill, /已测\s*4/);
    assert.match(blockedPill, /受阻\s*1/);
    assert.match(ruledOutPill, /已排除\s*1/);
    assert.doesNotMatch(text, /6\s*项全部已测|全部已测/);

    // 5. 三类计数严格区分：画布总数 6 / 筛选结果 4 / 当前页 2 条
    const trio = env.container.querySelector('[data-testid="surface-count-trio"]')?.textContent ?? "";
    assert.match(trio, /画布总数\s*6/);
    assert.match(trio, /筛选结果\s*4/);
    assert.match(trio, /当前页\s*2\s*条/);

    // 3. 首屏防泄漏：不回显 query 中的敏感 token、未命中模板路径合成短标记（普通与编码）与未知 HTTP 方法合成标记
    assert.doesNotMatch(text, /LEAK_IN_KEY|mk-plain|mk-enc|mk%2Denc|MKMETH7A/i);

    const node = env.container.querySelector<HTMLElement>(".react-flow__node");
    assert.ok(node);
    act(() => node.click());
    const drawer = () => env.container.querySelector('[data-testid="surface-detail-drawer"]');
    assert.ok(drawer());
    const escape = (options: KeyboardEventInit = {}, consumed = false) => {
      const event = new window.KeyboardEvent("keydown", { key: "Escape", cancelable: true, ...options });
      if (consumed) event.preventDefault();
      act(() => { window.dispatchEvent(event); });
    };
    for (const role of ["dialog", "alertdialog", "listbox"]) {
      const overlay = document.createElement("div");
      overlay.setAttribute("role", role);
      if (role === "listbox") overlay.className = "searchable-select-popup";
      document.body.appendChild(overlay);
      escape();
      assert.ok(drawer(), role);
      overlay.remove();
    }
    escape({ isComposing: true });
    escape({ ctrlKey: true });
    escape({}, true);
    assert.ok(drawer());
    const permanentList = document.createElement("div");
    permanentList.setAttribute("role", "listbox");
    document.body.appendChild(permanentList);
    escape();
    assert.equal(drawer(), null);
    permanentList.remove();
  } finally {
    env.cleanup();
  }
});

test("场景 2：撤权与晚到响应竞态立即清空旧数据，晚到响应绝不恢复受限视图", async () => {
  const env = await setupDom();
  const { SurfaceTreeView } = env;
  const lateResolvers: {
    coverage?: (value: CanvasCoverageResponse) => void;
    traffic?: (value: CanvasSurfaceTrafficResponse) => void;
  } = {};
  let callIndex = 0;

  const apiClient: SurfaceTreeApiClient = {
    getCoverage: () => {
      callIndex += 1;
      if (callIndex === 1) return Promise.resolve(makeCoverageResponse());
      return new Promise<CanvasCoverageResponse>((resolve) => {
        lateResolvers.coverage = resolve;
      });
    },
    getSurfaceTraffic: () => {
      if (callIndex === 1) return Promise.resolve(makeTrafficResponse());
      return new Promise<CanvasSurfaceTrafficResponse>((resolve) => {
        lateResolvers.traffic = resolve;
      });
    },
    listCanvasFindings: async () => ({ items: [], truncated: false }),
  };

  const authAllowed = {
    auth_required: true,
    authenticated: true,
    actor: { type: "token", name: "full-reader", scopes: ["tasks:read", "findings:read"] },
  } as unknown as AuthMe;
  const authRevoked = {
    auth_required: true,
    authenticated: true,
    actor: { type: "token", name: "revoked-reader", scopes: [] },
  } as unknown as AuthMe;

  try {
    env.render(
      createElement(SurfaceTreeView, {
        canvasId: "canvas-1",
        projectId: "proj-1",
        taskTitle: "电商主站评估",
        active: true,
        authOverride: authAllowed,
        apiClient,
      }),
    );
    await env.flush();
    assert.ok(env.container.querySelector('[data-testid="surface-count-trio"]'));

    // 触发一次刷新生成在途请求
    const refreshBtn = env.container.querySelector('button[aria-label="刷新暴露面树"]') as HTMLButtonElement | null;
    assert.ok(refreshBtn);
    act(() => {
      refreshBtn.click();
    });

    // 在途请求尚未返回时发生撤权
    env.render(
      createElement(SurfaceTreeView, {
        canvasId: "canvas-1",
        projectId: "proj-1",
        taskTitle: "电商主站评估",
        active: true,
        authOverride: authRevoked,
        apiClient,
      }),
    );
    await env.flush();
    assert.ok(env.container.querySelector('[data-testid="surface-tree-access-denied"]'));
    assert.equal(env.container.querySelector('[data-testid="surface-count-trio"]'), null);

    // 晚到响应此时 resolve，必须被请求代际/撤权守卫丢弃，绝不恢复受限视图
    lateResolvers.coverage?.(makeCoverageResponse());
    lateResolvers.traffic?.(makeTrafficResponse());
    await env.flush();
    assert.ok(env.container.querySelector('[data-testid="surface-tree-access-denied"]'));
    assert.equal(env.container.querySelector('[data-testid="surface-count-trio"]'), null);
  } finally {
    env.cleanup();
  }
});

test("场景 2b：服务端返回 403 时立即清空已加载的暴露面数据，普通网络错误保留旧结果并提示重试", async () => {
  const env = await setupDom();
  const { SurfaceTreeView } = env;
  let mode: "ok" | "403" | "neterr" = "ok";

  const apiClient: SurfaceTreeApiClient = {
    getCoverage: async () => {
      if (mode === "403") {
        throw new ApiRequestError({
          method: "GET",
          path: "/canvases/canvas-1/coverage",
          status: 403,
          errorCode: "FORBIDDEN",
          serverMessage: "forbidden",
          retryAfterSec: null,
        });
      }
      if (mode === "neterr") throw new Error("upstream timeout");
      return makeCoverageResponse();
    },
    getSurfaceTraffic: async () => makeTrafficResponse(),
    listCanvasFindings: async () => ({ items: [], truncated: false }),
  };

  const authAllowed = {
    auth_required: true,
    authenticated: true,
    actor: { type: "token", name: "reader", scopes: ["tasks:read", "findings:read"] },
  } as unknown as AuthMe;

  try {
    env.render(
      createElement(SurfaceTreeView, {
        canvasId: "canvas-1",
        projectId: "proj-1",
        taskTitle: "电商主站评估",
        active: true,
        authOverride: authAllowed,
        apiClient,
      }),
    );
    await env.flush();
    assert.ok(env.container.querySelector('[data-testid="surface-count-trio"]'));

    mode = "neterr";
    const refreshBtn = env.container.querySelector('button[aria-label="刷新暴露面树"]') as HTMLButtonElement;
    act(() => {
      refreshBtn.click();
    });
    await env.flush();
    // 普通网络错误保留上次有效结果，并提示刷新失败与重试
    assert.ok(env.container.querySelector('[data-testid="surface-tree-refresh-error"]'));
    assert.ok(env.container.querySelector('[data-testid="surface-count-trio"]'));

    mode = "403";
    act(() => {
      refreshBtn.click();
    });
    await env.flush();

    assert.ok(env.container.querySelector('[data-testid="surface-tree-access-denied"]'));
    assert.equal(env.container.querySelector('[data-testid="surface-count-trio"]'), null);
  } finally {
    env.cleanup();
  }
});
