import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { AuthProvider } from "../auth";
import { ConfirmDialogProvider } from "../components/ConfirmDialog";
import { ProjectDataPage } from "./ProjectDataPage";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const CANVAS_A = "canvas-alpha-001";
const CANVAS_B = "canvas-beta-002";
const SNAP_ID = "22222222-2222-4222-8222-222222222222";

function LocationProbe() {
  const loc = useLocation();
  return createElement("div", { "data-testid": "loc" }, `${loc.pathname}${loc.search}`);
}

async function setupDom(initialUrl: string) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: `http://127.0.0.1${initialUrl}`,
    pretendToBeVisual: true,
  });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  dom.window.localStorage.setItem("deepsonar_session", "test-session-token");
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const cleanup = async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const k of Object.keys(globals)) {
      const desc = Reflect.get(previous, k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
  };
  return { dom, container, root, cleanup };
}

function makeSnapshotResponse(overrides?: { items?: unknown[]; total?: number }) {
  return {
    project_id: PROJECT_ID,
    items: overrides?.items ?? [
      {
        id: SNAP_ID,
        project_id: PROJECT_ID,
        canvas_id: CANVAS_A,
        canvas_title: "登录接口审计",
        kind: "source_baseline",
        snapshot_version: 2,
        content_sha256: "a".repeat(64),
        manifest_sha256: "b".repeat(64),
        archive_bytes: 2048,
        unpacked_bytes: 4096,
        file_count: 12,
        mount_path: "/workspace/.deepsonar/snapshots/source_baseline",
        source_meta_json: {},
        labels_json: {},
        origin: "human",
        status: "active",
        revoked_at: null,
        revoked_reason: null,
        archived_at: null,
        created_by: "tester",
        created_by_job_id: null,
        created_at: "2026-12-30T08:00:00.000Z",
        active_ref_count: 0,
        total_ref_count: 1,
        authoritative_truth: false,
        is_finding: false,
      },
    ],
    total: overrides?.total ?? 1,
    limit: 20,
    offset: 0,
    has_more: false,
  };
}

function makeCoverageResponse(opts?: {
  items?: unknown[];
  total?: number;
  filteredTotal?: number;
  dedupeHints?: unknown[];
}) {
  const total = opts?.total ?? 5;
  const filteredTotal = opts?.filteredTotal ?? 1;
  return {
    project_id: PROJECT_ID,
    items: opts?.items ?? [
      {
        id: "33333333-3333-4333-8333-333333333333",
        project_id: PROJECT_ID,
        canvas_id: CANVAS_A,
        item_key: "POST /api/login",
        surface_kind: "endpoint",
        title: "用户登录接口",
        status: "untested",
        source_job_id: null,
        last_job_id: null,
        evidence_fact_id: null,
        details: {},
        created_at: "2026-12-30T08:00:00.000Z",
        updated_at: "2026-12-30T08:05:00.000Z",
      },
    ],
    summary: {
      untested: total > 0 ? 2 : 0,
      in_progress: total > 0 ? 1 : 0,
      tested: total > 0 ? 1 : 0,
      blocked: total > 0 ? 1 : 0,
      ruled_out: 0,
      total,
    },
    dedupe_hints: opts?.dedupeHints ?? [
      {
        item_key: "POST /api/login",
        surface_kind: "endpoint",
        canvas_count: 2,
        canvas_ids: [CANVAS_A, CANVAS_B],
        status_counts: { untested: 1, in_progress: 0, tested: 1, blocked: 0, ruled_out: 0, total: 2 },
        already_covered: true,
        latest_updated_at: "2026-12-30T08:05:00.000Z",
      },
    ],
    filtered_total: filteredTotal,
    limit: 50,
    offset: 0,
    has_more: false,
  };
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function confirmArchive(button: HTMLButtonElement) {
  await act(async () => button.click());
  const dialog = document.querySelector('[role="alertdialog"]');
  assert.ok(dialog);
  assert.match(dialog.textContent ?? "", /释放配额.*回收只读卷.*只读审计/);
  const confirm = [...dialog.querySelectorAll("button")].find(b => b.textContent?.trim() === "归档快照");
  assert.ok(confirm);
  await act(async () => confirm.click());
  await flush();
}

async function renderWorkbench(root: Awaited<ReturnType<typeof setupDom>>["root"], initialPath: string) {
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [initialPath] },
        createElement(
          AuthProvider,
          null,
          createElement(LocationProbe),
          createElement(
            Routes,
            null,
            createElement(Route, {
              path: "/projects/:projectId/data",
              element: createElement(ConfirmDialogProvider, { children: createElement(ProjectDataPage) }),
            }),
          ),
        ),
      ),
    );
  });
  await flush();
}

test("ProjectDataPage 三视图切换、URL 同步与 tasks:read-only 默认进入覆盖面", async () => {
  const initialPath = `/projects/${PROJECT_ID}/data`;
  const { container, root, cleanup } = await setupDom(initialPath);
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/auth/status")) {
      return new Response(JSON.stringify({ auth_required: true, has_users: true, version: "0.11.2" }), { status: 200 });
    }
    if (url.includes("/api/auth/me")) {
      return new Response(JSON.stringify({
        auth_required: true,
        authenticated: true,
        actor: { type: "api_token", name: "tasks-reader", role: "viewer", scopes: ["tasks:read"] },
        user: null,
      }), { status: 200 });
    }
    if (url.includes("/coverage")) {
      return new Response(JSON.stringify(makeCoverageResponse()), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
  }) as typeof fetch;

  try {
    await renderWorkbench(root, initialPath);
    const text = container.textContent ?? "";
    assert.match(text, /全项目覆盖汇总（共 5 项）/);
    assert.match(text, /当前筛选：1 项/);
    assert.match(text, /跨任务重合提示（1）/);
    assert.match(text, /POST \/api\/login/);

    // 切换到无权限的「工作区快照」视图：仅本视图提示无权，不阻断切回覆盖面
    const snapshotsTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) =>
      b.textContent?.includes("工作区快照"),
    );
    assert.ok(snapshotsTab);
    await act(async () => {
      snapshotsTab.click();
    });
    await flush();
    assert.match(container.textContent ?? "", /无权查看工作区快照/);
    assert.match(container.querySelector('[data-testid="loc"]')?.textContent ?? "", /view=snapshots/);

    // 切回「项目覆盖面」依然正常
    const coverageTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) =>
      b.textContent?.includes("项目覆盖面"),
    );
    assert.ok(coverageTab);
    await act(async () => {
      coverageTab.click();
    });
    await flush();
    assert.match(container.textContent ?? "", /全项目覆盖汇总（共 5 项）/);
    assert.match(container.querySelector('[data-testid="loc"]')?.textContent ?? "", /view=coverage/);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test("ProjectDataPage 快照视图 assets:read 仅显示下载，隐藏归档与撤销", async () => {
  const initialPath = `/projects/${PROJECT_ID}/data?view=snapshots`;
  const { container, root, cleanup } = await setupDom(initialPath);
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/auth/status")) {
      return new Response(JSON.stringify({ auth_required: true, has_users: true, version: "0.11.2" }), { status: 200 });
    }
    if (url.includes("/api/auth/me")) {
      return new Response(JSON.stringify({
        auth_required: true,
        authenticated: true,
        actor: { type: "api_token", name: "snap-reader", role: "viewer", scopes: ["assets:read"] },
        user: null,
      }), { status: 200 });
    }
    if (url.includes("/workspace-snapshots")) {
      return new Response(JSON.stringify(makeSnapshotResponse()), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [], result_revision: "r1" }), { status: 200 });
  }) as typeof fetch;

  try {
    await renderWorkbench(root, initialPath);
    assert.match(container.textContent ?? "", /登录接口审计/);
    assert.ok([...container.querySelectorAll("button")].some((b) => b.textContent?.includes("下载")));
    assert.equal([...container.querySelectorAll("button")].some((b) => b.textContent?.includes("归档")), false);
    assert.equal([...container.querySelectorAll("button")].some((b) => b.textContent?.includes("撤销")), false);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test("ProjectDataPage 快照视图 assets:write 支持归档与内联撤销", async () => {
  const initialPath = `/projects/${PROJECT_ID}/data?view=snapshots`;
  const { dom, container, root, cleanup } = await setupDom(initialPath);
  const originalFetch = globalThis.fetch;
  let archiveCalled = false;
  let revokeCalled = false;
  let revokeBody: unknown = null;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/auth/status")) {
      return new Response(JSON.stringify({ auth_required: true, has_users: true, version: "0.11.2" }), { status: 200 });
    }
    if (url.includes("/api/auth/me")) {
      return new Response(JSON.stringify({
        auth_required: true,
        authenticated: true,
        actor: { type: "api_token", name: "snap-editor", role: "editor", scopes: ["assets:read", "assets:write"] },
        user: null,
      }), { status: 200 });
    }
    if (url.includes(`/workspace-snapshots/${SNAP_ID}/archive`) && init?.method === "POST") {
      archiveCalled = true;
      return new Response(JSON.stringify({ snapshot: makeSnapshotResponse().items[0], active_ref_count: 0 }), { status: 200 });
    }
    if (url.includes(`/workspace-snapshots/${SNAP_ID}/revoke`) && init?.method === "POST") {
      revokeCalled = true;
      revokeBody = init.body ? JSON.parse(String(init.body)) : null;
      return new Response(JSON.stringify({
        snapshot: makeSnapshotResponse().items[0],
        active_ref_count: 0,
        new_delivery_blocked: true,
        existing_running_jobs_not_recalled: true,
      }), { status: 200 });
    }
    if (url.includes("/workspace-snapshots")) {
      return new Response(JSON.stringify(makeSnapshotResponse()), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [], result_revision: "r1" }), { status: 200 });
  }) as typeof fetch;

  try {
    await renderWorkbench(root, initialPath);
    const archiveBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "归档");
    assert.ok(archiveBtn);
    await confirmArchive(archiveBtn);
    assert.equal(archiveCalled, true);

    const revokeBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "撤销");
    assert.ok(revokeBtn);
    await act(async () => {
      revokeBtn.click();
    });
    await flush();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="撤销原因"]');
    assert.ok(input);
    assert.match(container.textContent ?? "", /操作不可恢复/);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "过期快照");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const confirmBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "确认撤销");
    assert.ok(confirmBtn);
    await act(async () => {
      confirmBtn.click();
    });
    await flush();
    assert.equal(revokeCalled, true);
    assert.deepEqual(revokeBody, { reason: "过期快照" });
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test("ProjectDataPage 快照末页归档 21→20 后自动回退有效页（Barry04 回归）", async () => {
  const initialPath = `/projects/${PROJECT_ID}/data?view=snapshots`;
  const { container, root, cleanup } = await setupDom(initialPath);
  const originalFetch = globalThis.fetch;
  const makeItem = (idx: number) => ({
    ...makeSnapshotResponse().items[0] as Record<string, unknown>,
    id: `22222222-2222-4222-8222-${String(idx).padStart(12, "0")}`,
    snapshot_version: idx + 1,
    canvas_title: `快照任务-${idx + 1}`,
  });
  let totalActive = 21;
  const requestedOffsets: number[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/auth/status")) {
      return new Response(JSON.stringify({ auth_required: true, has_users: true, version: "0.11.2" }), { status: 200 });
    }
    if (url.includes("/api/auth/me")) {
      return new Response(JSON.stringify({
        auth_required: true,
        authenticated: true,
        actor: { type: "api_token", name: "snap-editor", role: "editor", scopes: ["assets:read", "assets:write"] },
        user: null,
      }), { status: 200 });
    }
    if (url.includes("/archive") && init?.method === "POST") {
      totalActive = 20;
      return new Response(JSON.stringify({ snapshot: makeItem(20), active_ref_count: 0 }), { status: 200 });
    }
    if (url.includes("/workspace-snapshots")) {
      const parsed = new URL(url, "http://127.0.0.1");
      const offset = Number(parsed.searchParams.get("offset") ?? "0");
      requestedOffsets.push(offset);
      const all = Array.from({ length: totalActive }, (_, i) => makeItem(i));
      const slice = all.slice(offset, offset + 20);
      return new Response(
        JSON.stringify({
          project_id: PROJECT_ID,
          items: slice,
          total: totalActive,
          limit: 20,
          offset,
          has_more: offset + slice.length < totalActive,
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ items: [], result_revision: "r1" }), { status: 200 });
  }) as typeof fetch;

  try {
    await renderWorkbench(root, initialPath);
    assert.match(container.textContent ?? "", /共 21 个快照/);
    const nextBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("下一页"));
    assert.ok(nextBtn);
    await act(async () => {
      nextBtn.click();
    });
    await flush();
    assert.match(container.textContent ?? "", /快照任务-21/);

    const archiveBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "归档");
    assert.ok(archiveBtn);
    await confirmArchive(archiveBtn);

    assert.ok(requestedOffsets.includes(20), "归档前须已访问第 2 页 offset=20");
    assert.equal(requestedOffsets[requestedOffsets.length - 1], 0, "越界后须自动回退 offset=0 重拉");
    const text = container.textContent ?? "";
    assert.match(text, /共 20 个快照/);
    assert.match(text, /快照任务-1/);
    assert.doesNotMatch(text, /当前筛选无匹配快照/);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test("ProjectDataPage 撤权收起撤销确认区且切换项目重置筛选与页码", async () => {
  const projectB = "99999999-9999-4999-8999-999999999999";
  const initialPath = `/projects/${PROJECT_ID}/data?view=snapshots`;
  const { container, root, cleanup } = await setupDom(initialPath);
  const originalFetch = globalThis.fetch;
  let allowWrite = true;
  const projectRequests: Array<{ projectId: string; offset: number }> = [];

  const authResponse = () => new Response(JSON.stringify({
    auth_required: true,
    authenticated: true,
    actor: {
      type: "api_token",
      name: "dynamic-actor",
      role: allowWrite ? "editor" : "viewer",
      scopes: allowWrite ? ["assets:read", "assets:write"] : ["assets:read"],
    },
    user: null,
  }), { status: 200 });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/auth/status")) {
      return new Response(JSON.stringify({ auth_required: true, has_users: true, version: "0.11.2" }), { status: 200 });
    }
    if (url.includes("/api/auth/me")) {
      return authResponse();
    }
    if (url.includes("/workspace-snapshots")) {
      const parsed = new URL(url, "http://127.0.0.1");
      const pid = parsed.pathname.split("/projects/")[1]?.split("/")[0] ?? "";
      const offset = Number(parsed.searchParams.get("offset") ?? "0");
      projectRequests.push({ projectId: pid, offset });
      const items = Array.from({ length: 21 }, (_, idx) => ({
        ...(makeSnapshotResponse().items[0] as Record<string, unknown>),
        id: `${pid === projectB ? "bbbbbbbb" : "22222222"}-2222-4222-8222-${String(idx).padStart(12, "0")}`,
        project_id: pid,
        canvas_title: pid === projectB ? "项目B快照" : `项目A快照-${idx + 1}`,
      })).slice(offset, offset + 20);
      return new Response(JSON.stringify({
        project_id: pid,
        items,
        total: 21,
        limit: 20,
        offset,
        has_more: offset + items.length < 21,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [], result_revision: "r1" }), { status: 200 });
  }) as typeof fetch;

  const { useNavigate } = await import("react-router-dom");
  const { useAuth } = await import("../auth");
  let navigateTo: ((to: string) => void) | null = null;
  let refreshAuth: (() => Promise<void>) | null = null;
  function NavGrabber() {
    navigateTo = useNavigate();
    refreshAuth = useAuth().refresh;
    return null;
  }

  const renderWithNav = async () => {
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: [initialPath] },
          createElement(
            AuthProvider,
            null,
            createElement(NavGrabber),
            createElement(
              Routes,
              null,
              createElement(Route, {
                path: "/projects/:projectId/data",
                element: createElement(ConfirmDialogProvider, { children: createElement(ProjectDataPage) }),
              }),
            ),
          ),
        ),
      );
    });
    await flush();
  };

  try {
    await renderWithNav();
    const revokeBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "撤销");
    assert.ok(revokeBtn);
    await act(async () => {
      revokeBtn.click();
    });
    await flush();
    assert.ok(container.querySelector('input[aria-label="撤销原因"]'));

    // 模拟权限降为只读：刷新 auth/me 后，已打开的撤销表单须立即收起
    allowWrite = false;
    await act(async () => {
      await refreshAuth!();
    });
    await flush();
    assert.equal(container.querySelector('input[aria-label="撤销原因"]'), null);

    // 恢复写权限并翻到第 2 页，再切换到项目 B
    allowWrite = true;
    await act(async () => {
      await refreshAuth!();
    });
    await flush();
    const nextBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("下一页"));
    assert.ok(nextBtn);
    await act(async () => {
      nextBtn.click();
    });
    await flush();
    assert.equal(projectRequests[projectRequests.length - 1]?.offset, 20);

    await act(async () => {
      navigateTo!(`/projects/${projectB}/data?view=snapshots`);
    });
    await flush();
    const lastReq = projectRequests[projectRequests.length - 1];
    assert.deepEqual(lastReq, { projectId: projectB, offset: 0 });
    assert.match(container.textContent ?? "", /项目B快照/);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test("ProjectDataPage 首屏加载/错误无假零，刷新失败保留旧数据并显示行内重试", async () => {
  const initialPath = `/projects/${PROJECT_ID}/data?view=coverage`;
  const { container, root, cleanup } = await setupDom(initialPath);
  const originalFetch = globalThis.fetch;
  let mode: "pending" | "error" | "ok" = "pending";
  let resolvePending: ((res: Response) => void) | null = null;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/auth/status")) {
      return new Response(JSON.stringify({ auth_required: true, has_users: true, version: "0.11.2" }), { status: 200 });
    }
    if (url.includes("/api/auth/me")) {
      return new Response(JSON.stringify({
        auth_required: true,
        authenticated: true,
        actor: { type: "api_token", name: "reader", role: "viewer", scopes: ["assets:read", "tasks:read"] },
        user: null,
      }), { status: 200 });
    }
    if (url.includes("/coverage")) {
      if (mode === "pending") {
        return await new Promise<Response>((resolve) => {
          resolvePending = resolve;
        });
      }
      if (mode === "error") {
        return new Response(JSON.stringify({ error: "覆盖服务暂不可用" }), { status: 500 });
      }
      return new Response(JSON.stringify(makeCoverageResponse()), { status: 200 });
    }
    if (url.includes("/workspace-snapshots")) {
      return new Response(JSON.stringify({ error: "快照服务错误" }), { status: 500 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  try {
    await renderWorkbench(root, initialPath);
    // 首屏加载中：禁止出现假零
    assert.match(container.textContent ?? "", /正在加载/);
    assert.doesNotMatch(container.textContent ?? "", /全项目覆盖汇总（共 0 项）/);
    assert.doesNotMatch(container.textContent ?? "", /当前筛选 0 \/ 全项目 0/);

    // 首屏失败：同样禁止出现假零
    await act(async () => {
      resolvePending?.(new Response(JSON.stringify({ error: "覆盖接口报错" }), { status: 500 }));
    });
    await flush();
    assert.match(container.textContent ?? "", /项目覆盖面加载失败/);
    assert.doesNotMatch(container.textContent ?? "", /全项目覆盖汇总（共 0 项）/);
    assert.doesNotMatch(container.textContent ?? "", /当前筛选 0 \/ 全项目 0/);

    // 重试成功
    mode = "ok";
    const retryBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "重试");
    assert.ok(retryBtn);
    await act(async () => {
      retryBtn.click();
    });
    await flush();
    assert.match(container.textContent ?? "", /全项目覆盖汇总（共 5 项）/);
    assert.match(container.textContent ?? "", /用户登录接口/);

    // 刷新失败：保留上一份汇总与列表，并出现行内 alert + 重试按钮
    mode = "error";
    const refreshBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "刷新");
    assert.ok(refreshBtn);
    await act(async () => {
      refreshBtn.click();
    });
    await flush();
    assert.match(container.textContent ?? "", /全项目覆盖汇总（共 5 项）/);
    assert.match(container.textContent ?? "", /用户登录接口/);
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /刷新失败/);

    // 切到快照视图首屏失败：禁止出现「共 0 个快照」
    const snapshotsTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) =>
      b.textContent?.includes("工作区快照"),
    );
    assert.ok(snapshotsTab);
    await act(async () => {
      snapshotsTab.click();
    });
    await flush();
    assert.match(container.textContent ?? "", /工作区快照加载失败/);
    assert.doesNotMatch(container.textContent ?? "", /共 0 个快照/);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test("ProjectDataPage 覆盖面区分无记录与筛选无匹配，支持重试与清空筛选", async () => {
  const initialPath = `/projects/${PROJECT_ID}/data?view=coverage`;
  const { dom, container, root, cleanup } = await setupDom(initialPath);
  const originalFetch = globalThis.fetch;
  let phase: "error" | "filtered_empty" | "populated" = "error";

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/auth/status")) {
      return new Response(JSON.stringify({ auth_required: true, has_users: true, version: "0.11.2" }), { status: 200 });
    }
    if (url.includes("/api/auth/me")) {
      return new Response(JSON.stringify({
        auth_required: true,
        authenticated: true,
        actor: { type: "api_token", name: "reader", role: "viewer", scopes: ["tasks:read"] },
        user: null,
      }), { status: 200 });
    }
    if (url.includes("/coverage")) {
      if (phase === "error") {
        return new Response(JSON.stringify({ error: "覆盖接口超时" }), { status: 500 });
      }
      if (phase === "filtered_empty" && url.includes("q=no-match")) {
        return new Response(
          JSON.stringify(makeCoverageResponse({ items: [], total: 5, filteredTotal: 0, dedupeHints: [] })),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify(makeCoverageResponse()), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  try {
    await renderWorkbench(root, initialPath);
    assert.match(container.textContent ?? "", /项目覆盖面加载失败/);
    const retryBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "重试");
    assert.ok(retryBtn);

    // 重试成功
    phase = "filtered_empty";
    await act(async () => {
      retryBtn.click();
    });
    await flush();
    assert.match(container.textContent ?? "", /用户登录接口/);

    // 搜索无匹配：保留全项目总数 5 并显示「清空筛选」
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索覆盖键或标题"]');
    assert.ok(searchInput);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(searchInput, "no-match");
      searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const searchBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "搜索");
    assert.ok(searchBtn);
    await act(async () => {
      searchBtn.click();
    });
    await flush();
    assert.match(container.textContent ?? "", /当前筛选无匹配记录/);
    assert.match(container.textContent ?? "", /全项目共有 5 项覆盖记录/);

    // 清空筛选恢复结果
    phase = "populated";
    const clearBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "清空筛选");
    assert.ok(clearBtn);
    await act(async () => {
      clearBtn.click();
    });
    await flush();
    assert.match(container.textContent ?? "", /用户登录接口/);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test("ProjectDataPage 快照视图翻页与切筛选失败不保留旧页、不渲染倒挂区间且归档收起撤销表单", async () => {
  const initialPath = `/projects/${PROJECT_ID}/data?view=snapshots`;
  const { dom, container, root, cleanup } = await setupDom(initialPath);
  const originalFetch = globalThis.fetch;
  const makeItem = (idx: number) => ({
    ...makeSnapshotResponse().items[0] as Record<string, unknown>,
    id: `22222222-2222-4222-8222-${String(idx).padStart(12, "0")}`,
    snapshot_version: idx + 1,
    canvas_title: `快照页项-${idx + 1}`,
  });
  let failNextPage = false;
  let failFiltered = false;
  const offsets: number[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/auth/status")) {
      return new Response(JSON.stringify({ auth_required: true, has_users: true, version: "0.11.2" }), { status: 200 });
    }
    if (url.includes("/api/auth/me")) {
      return new Response(JSON.stringify({
        auth_required: true,
        authenticated: true,
        actor: { type: "api_token", name: "snap-editor", role: "editor", scopes: ["assets:read", "assets:write"] },
        user: null,
      }), { status: 200 });
    }
    if (url.includes("/archive") && init?.method === "POST") {
      return new Response(JSON.stringify({ snapshot: makeItem(0), active_ref_count: 0 }), { status: 200 });
    }
    if (url.includes("/workspace-snapshots")) {
      const parsed = new URL(url, "http://127.0.0.1");
      const offset = Number(parsed.searchParams.get("offset") ?? "0");
      offsets.push(offset);
      if (failNextPage && offset === 20) {
        return new Response(JSON.stringify({ error: "第二页加载失败" }), { status: 500 });
      }
      if (failFiltered && parsed.searchParams.get("status") === "archived") {
        return new Response(JSON.stringify({ error: "筛选请求失败" }), { status: 500 });
      }
      const all = Array.from({ length: 45 }, (_, i) => makeItem(i));
      const slice = all.slice(offset, offset + 20);
      return new Response(JSON.stringify({
        project_id: PROJECT_ID,
        items: slice,
        total: 45,
        limit: 20,
        offset,
        has_more: offset + slice.length < 45,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [], result_revision: "r1" }), { status: 200 });
  }) as typeof fetch;

  try {
    await renderWorkbench(root, initialPath);
    assert.match(container.textContent ?? "", /第 1–20 条 \/ 共 45 条/);

    // 1. 打开第 1 项撤销表单后点击第 1 项归档：成功后撤销表单必须自动收起
    const firstRow = container.querySelector("tbody tr");
    assert.ok(firstRow);
    const revokeBtn = [...firstRow.querySelectorAll("button")].find((b) => b.textContent?.trim() === "撤销");
    assert.ok(revokeBtn);
    await act(async () => {
      revokeBtn.click();
    });
    await flush();
    assert.ok(container.querySelector('input[aria-label="撤销原因"]'));
    const archiveBtn = [...firstRow.querySelectorAll("button")].find((b) => b.textContent?.trim() === "归档");
    assert.ok(archiveBtn);
    await confirmArchive(archiveBtn);
    assert.equal(container.querySelector('input[aria-label="撤销原因"]'), null, "归档同快照后必须收起撤销表单");

    // 2. 翻到第 2 页失败：不得出现第 21–20 条倒挂区间，也不得允许继续点下一页跳到 offset=40
    failNextPage = true;
    const nextBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("下一页"));
    assert.ok(nextBtn);
    await act(async () => {
      nextBtn.click();
    });
    await flush();
    const afterPageFail = container.textContent ?? "";
    assert.match(afterPageFail, /工作区快照加载失败/);
    assert.doesNotMatch(afterPageFail, /第 21–20 条/);
    assert.doesNotMatch(afterPageFail, /快照页项-1\b/);
    assert.equal(offsets.includes(40), false);
    assert.equal(
      [...container.querySelectorAll("button")].some((b) => b.textContent?.includes("下一页")),
      false,
      "翻页失败时不得保留旧分页栏允许继续翻页",
    );

    // 3. 切筛选失败：不展示旧页数据
    failNextPage = false;
    failFiltered = true;
    const statusTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="快照状态"]');
    assert.ok(statusTrigger);
    await act(async () => {
      statusTrigger.click();
    });
    await flush();
    const archivedOption = [...dom.window.document.querySelectorAll('[role="option"]')].find((el) =>
      el.textContent?.includes("已归档"),
    ) as HTMLElement | undefined;
    assert.ok(archivedOption);
    await act(async () => {
      archivedOption.click();
    });
    await flush();
    const afterFilterFail = container.textContent ?? "";
    assert.match(afterFilterFail, /工作区快照加载失败/);
    assert.doesNotMatch(afterFilterFail, /共 45 个快照/);
    assert.doesNotMatch(afterFilterFail, /快照页项-1\b/);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

test("ProjectDataPage 覆盖面切筛选失败时不保留旧筛选列表与旧重合提示", async () => {
  const initialPath = `/projects/${PROJECT_ID}/data?view=coverage`;
  const { dom, container, root, cleanup } = await setupDom(initialPath);
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/auth/status")) {
      return new Response(JSON.stringify({ auth_required: true, has_users: true, version: "0.11.2" }), { status: 200 });
    }
    if (url.includes("/api/auth/me")) {
      return new Response(JSON.stringify({
        auth_required: true,
        authenticated: true,
        actor: { type: "api_token", name: "reader", role: "viewer", scopes: ["tasks:read"] },
        user: null,
      }), { status: 200 });
    }
    if (url.includes("/coverage")) {
      if (url.includes("q=broken")) {
        return new Response(JSON.stringify({ error: "覆盖筛选失败" }), { status: 500 });
      }
      return new Response(JSON.stringify(makeCoverageResponse()), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  try {
    await renderWorkbench(root, initialPath);
    assert.match(container.textContent ?? "", /用户登录接口/);
    assert.match(container.textContent ?? "", /跨任务重合提示（1）/);

    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索覆盖键或标题"]');
    assert.ok(searchInput);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(searchInput, "broken");
      searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const searchBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "搜索");
    assert.ok(searchBtn);
    await act(async () => {
      searchBtn.click();
    });
    await flush();
    const text = container.textContent ?? "";
    assert.match(text, /项目覆盖面加载失败/);
    assert.doesNotMatch(text, /用户登录接口/);
    assert.doesNotMatch(text, /跨任务重合提示（1）/);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});
