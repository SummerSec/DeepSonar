import assert from "node:assert/strict";
import { consumeAppShellEscape } from "../../layout/AppShell";
import test from "node:test";
import { act, useRef, useState } from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router-dom";
import { api, type AuthMe, type FindingDetail } from "../../api";
import { useCanvasSync } from "../../canvas/useCanvasSync";
import { AuthProvider } from "../../auth";
import { FindingDetailPanel } from "../../FindingDetailPanel";
import { ConfirmDialogProvider, useConfirmDialog } from "../ConfirmDialog";
import { DashboardSignalDrawer } from "../dashboard/DashboardSignalDrawer";
import { MotionDrawerShell } from "./ActionPrimitives";

function setupDom() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const replacements = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    KeyboardEvent: dom.window.KeyboardEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = new Map(Object.keys(replacements).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return {
    dom,
    restore: () => {
      for (const [key, descriptor] of saved.entries()) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
      dom.window.close();
    },
  };
}

function dispatchEscape(
  dom: JSDOM,
  target: EventTarget = dom.window.window,
  opts: {
    cancelable?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  } = {},
) {
  const event = new dom.window.KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: opts.cancelable ?? true,
    ctrlKey: opts.ctrlKey,
    metaKey: opts.metaKey,
    altKey: opts.altKey,
    shiftKey: opts.shiftKey,
  });
  if (opts.isComposing) {
    Object.defineProperty(event, "isComposing", { value: true });
  }
  if (opts.keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { value: opts.keyCode });
  }
  target.dispatchEvent(event);
  return event;
}

function buildFindingDetail(id: string): FindingDetail {
  return {
    verification_control: {
      verify_status: "pending",
      subject_revision: "git:abc12345",
      latest_round_id: null,
    },
    finding: {
      id,
      project_id: "proj-esc",
      job_id: "job-analyze-1",
      node_id: "node-finding-1",
      fingerprint: `fp-${id}`,
      title: `租户隔离缺陷 (${id})`,
      severity: "high",
      profile: "web-authz",
      category: "idor",
      tags_json: [],
      evidence_refs_json: [],
      scoring_json: {},
      location: "src/export.ts:42",
      summary: "导出路径缺少租户校验。",
      verify_status: "pending",
      disposition: "open",
      disposition_note: null,
      disposition_by: null,
      disposition_at: null,
      created_at: "2026-12-23T08:00:00.000Z",
      raw_json: {},
      source_job_type: "analyze",
      source_job_status: "succeeded",
    },
    verification_jobs: [],
    source_events: [],
    verification_rounds: [],
    trace: {
      source: {
        job_id: "job-analyze-1",
        job_type: "analyze",
        job_status: "succeeded",
        node_id: "node-finding-1",
        job_node_id: "node-job-1",
        canvas_id: "canvas-1",
        at: "2026-12-23T08:00:00.000Z",
      },
      evidence: { review: [], test: [] },
      rounds: [],
      intents: [],
      hubs: [],
      flow: { nodes: [], edges: [] },
      gaps: [],
      node_ids: ["node-finding-1"],
      edge_ids: [],
    },
  };
}

test("MotionDrawerShell Escape respects IME, modifiers, topmost modal, and ConfirmDialog priority", async () => {
  const env = setupDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  let closeCalls = 0;

  function Harness() {
    const confirm = useConfirmDialog();
    const [open, setOpen] = useState(true);
    if (!open) return null;
    return (
      <MotionDrawerShell
        aria-label="测试抽屉"
        onClose={() => {
          closeCalls += 1;
          setOpen(false);
        }}
      >
        <button
          type="button"
          onClick={() => {
            void confirm({ title: "确认操作", description: "测试确认框", confirmLabel: "确认" });
          }}
        >
          打开确认框
        </button>
      </MotionDrawerShell>
    );
  }

  try {
    await act(async () => {
      root.render(
        <ConfirmDialogProvider>
          <Harness />
        </ConfirmDialogProvider>,
      );
    });
    assert.ok(env.dom.window.document.querySelector('[role="dialog"][aria-label="测试抽屉"]'));

    // IME composition and modified Escape must not close the drawer.
    await act(async () => {
      dispatchEscape(env.dom, env.dom.window.window, { isComposing: true });
      dispatchEscape(env.dom, env.dom.window.window, { keyCode: 229 });
      dispatchEscape(env.dom, env.dom.window.window, { ctrlKey: true });
      dispatchEscape(env.dom, env.dom.window.window, { metaKey: true });
      dispatchEscape(env.dom, env.dom.window.window, { altKey: true });
      dispatchEscape(env.dom, env.dom.window.window, { shiftKey: true });
    });
    assert.equal(closeCalls, 0);

    // Stacked topmost modal dialog prevents lower drawer from closing.
    const topModal = env.dom.window.document.createElement("div");
    topModal.setAttribute("role", "dialog");
    topModal.setAttribute("aria-modal", "true");
    env.dom.window.document.body.appendChild(topModal);
    await act(async () => {
      dispatchEscape(env.dom);
    });
    assert.equal(closeCalls, 0);
    topModal.remove();

    // Open ConfirmDialog inside the drawer.
    const trigger = env.dom.window.document.querySelector("button")!;
    await act(async () => {
      trigger.click();
    });
    assert.ok(env.dom.window.document.querySelector('[role="alertdialog"]'));

    // First Escape closes only ConfirmDialog; drawer stays open.
    await act(async () => {
      dispatchEscape(env.dom);
    });
    assert.equal(env.dom.window.document.querySelector('[role="alertdialog"]'), null);
    assert.ok(env.dom.window.document.querySelector('[role="dialog"][aria-label="测试抽屉"]'));
    assert.equal(closeCalls, 0);

    // Second Escape closes the drawer and marks the event defaultPrevented.
    let secondEvent: KeyboardEvent | null = null;
    await act(async () => {
      secondEvent = dispatchEscape(env.dom);
    });
    assert.equal(secondEvent!.defaultPrevented, true);
    assert.equal(closeCalls, 1);
    assert.equal(env.dom.window.document.querySelector('[role="dialog"][aria-label="测试抽屉"]'), null);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test("FindingDetailPanel real ConfirmDialog closes first on Escape, then closes drawer", async (t) => {
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  const env = setupDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const originalFinding = api.finding;
  const originalReports = api.findingReports;
  const originalAuth = api.authMe;
  let closeCalls = 0;

  api.finding = async (id) => buildFindingDetail(id);
  api.findingReports = async () => [];
  api.authMe = async () => ({
    authenticated: true,
    auth_required: true,
    actor: { type: "api_token", name: "viewer", project_id: "proj-esc", scopes: ["tasks:read"] },
  }) as AuthMe;

  try {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ConfirmDialogProvider>
            <AuthProvider><FindingDetailPanel findingId="finding-esc-test" onClose={() => { closeCalls += 1; }} /></AuthProvider>
          </ConfirmDialogProvider>
        </MemoryRouter>,
      );
    });
    assert.ok(env.dom.window.document.querySelector('[role="dialog"][aria-label="Finding 详情"]'));

    // Click the real "强制验证" action button to open ConfirmDialog.
    const forceVerifyBtn = [...env.dom.window.document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.includes("强制验证"),
    );
    assert.ok(forceVerifyBtn, "loaded FindingDetailPanel should render 强制验证 button");
    await act(async () => {
      forceVerifyBtn.click();
    });
    assert.ok(env.dom.window.document.querySelector('[role="alertdialog"]'));

    // First Escape closes only the real ConfirmDialog.
    await act(async () => {
      dispatchEscape(env.dom);
    });
    assert.equal(env.dom.window.document.querySelector('[role="alertdialog"]'), null);
    assert.equal(closeCalls, 0);

    // Second Escape closes FindingDetailPanel and prevents default.
    let escapeEvent: KeyboardEvent | null = null;
    await act(async () => {
      escapeEvent = dispatchEscape(env.dom);
    });
    assert.equal(escapeEvent!.defaultPrevented, true);
    assert.equal(closeCalls, 1);
  } finally {
    await act(async () => root.unmount());
    api.finding = originalFinding;
    api.findingReports = originalReports;
    api.authMe = originalAuth;
    env.restore();
  }
});

test("DashboardSignalDrawer calls onClose once on Escape and yields to alertdialog", async () => {
  const env = setupDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  let closeCalls = 0;

  try {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <DashboardSignalDrawer
            inspected={{
              kind: "finding",
              item: {
                id: "f-1",
                title: "示例风险发现",
                severity: "high",
                verify_status: "pending",
                disposition: "open",
                project_id: "proj-1",
                project_name: "演示项目",
                created_at: "2026-12-23T08:00:00.000Z",
              },
            }}
            onClose={() => { closeCalls += 1; }}
          />
        </MemoryRouter>,
      );
    });
    assert.ok(env.dom.window.document.querySelector('[role="dialog"][aria-label="风险发现速览"]'));

    const alertDialog = env.dom.window.document.createElement("div");
    alertDialog.setAttribute("role", "alertdialog");
    env.dom.window.document.body.appendChild(alertDialog);
    await act(async () => {
      dispatchEscape(env.dom);
    });
    assert.equal(closeCalls, 0);
    alertDialog.remove();

    await act(async () => {
      dispatchEscape(env.dom);
    });
    assert.equal(closeCalls, 1, "single Escape must invoke onClose exactly once");
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test("closing FindingDetailPanel via Escape keeps underlying useCanvasSync selection even when focus is in sidebar aside", async (t) => {
  t.mock.method(api, "authStatus", async () => ({ auth_required: false }));
  const env = setupDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const originalFinding = api.finding;
  const originalReports = api.findingReports;
  const originalAuth = api.authMe;
  const originalCanvasSummary = api.canvasSummary;
  const originalCanvasNode = api.canvasNode;
  const originalCanvasDelta = api.canvasDelta;
  const originalCanvasBroadcasts = api.canvasBroadcasts;
  const originalCanvasMessages = api.canvasMessages;
  let drawerClosed = 0;

  const targetNode = {
    id: "node-1",
    canvas_id: "canvas-esc",
    node_type: "target",
    title: "目标节点",
    status: "running",
    body_json: {},
    created_at: "2026-12-23T08:00:00.000Z",
    updated_at: "2026-12-23T08:00:00.000Z",
  };
  api.finding = async (id) => buildFindingDetail(id);
  api.findingReports = async () => [];
  api.authMe = async () => ({
    authenticated: true,
    auth_required: true,
    actor: { type: "api_token", name: "viewer", project_id: "proj-esc", scopes: ["tasks:read"] },
  }) as AuthMe;
  api.canvasSummary = async () => ({
    revision: "1",
    watermark: "1",
    canvas: {
      id: "canvas-esc",
      project_id: "proj-esc",
      title: "Esc Canvas",
      status: "running",
      created_at: "2026-12-23T08:00:00.000Z",
    },
    nodes: [targetNode],
    edges: [],
    jobs: [],
    findings: [],
  }) as never;
  api.canvasNode = async () => ({ node: targetNode }) as never;
  api.canvasDelta = () => new Promise(() => {});
  api.canvasBroadcasts = () => new Promise(() => {});
  api.canvasMessages = () => new Promise(() => {});

  function CanvasWithFindingDrawer() {
    const rootRef = useRef<HTMLDivElement>(null);
    const { selected } = useCanvasSync({
      canvasId: "canvas-esc",
      active: true,
      canvasRootRef: rootRef,
      focusNodeId: "node-1",
    });
    const [findingOpen, setFindingOpen] = useState(true);
    return (
      <div ref={rootRef}>
        <aside>
          <button id="sidebar-focus" type="button">
            {selected ? `selected:${selected.id}` : "selected:none"}
          </button>
        </aside>
        {findingOpen && (
          <FindingDetailPanel
            findingId="finding-esc-canvas"
            onClose={() => {
              drawerClosed += 1;
              setFindingOpen(false);
            }}
          />
        )}
      </div>
    );
  }

  try {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ConfirmDialogProvider>
            <AuthProvider><CanvasWithFindingDrawer /></AuthProvider>
          </ConfirmDialogProvider>
        </MemoryRouter>,
      );
    });
    const sidebarButton = env.dom.window.document.getElementById("sidebar-focus")!;
    assert.equal(sidebarButton.textContent, "selected:node-1");

    // Simulate Escape originating from the underlying sidebar aside while FindingDetailPanel is open.
    await act(async () => {
      dispatchEscape(env.dom, sidebarButton);
    });
    assert.equal(drawerClosed, 1);
    assert.equal(sidebarButton.textContent, "selected:node-1", "Escape must not clear underlying canvas selection");
  } finally {
    await act(async () => root.unmount());
    api.finding = originalFinding;
    api.findingReports = originalReports;
    api.authMe = originalAuth;
    api.canvasSummary = originalCanvasSummary;
    api.canvasNode = originalCanvasNode;
    api.canvasDelta = originalCanvasDelta;
    api.canvasBroadcasts = originalCanvasBroadcasts;
    api.canvasMessages = originalCanvasMessages;
    env.restore();
  }
});

test("双抽屉焦点留在下层时只关闭顶层", async () => {
  const env = setupDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const closed: string[] = [];
  try {
    await act(async () => root.render(<>
      <MotionDrawerShell aria-label="下层" onClose={() => closed.push("下层")}><button>下层</button></MotionDrawerShell>
      <MotionDrawerShell aria-label="上层" onClose={() => closed.push("上层")}>详情</MotionDrawerShell>
    </>));
    const button = env.dom.window.document.querySelector("button")!;
    const doc = env.dom.window.document;
    const permanent = doc.createElement("div");
    permanent.setAttribute("role", "listbox");
    permanent.className = "rw-role-list";
    doc.body.prepend(permanent);
    button.focus();
    for (const [role, css] of [["listbox", "searchable-select-popup"], ["menu", "ds-col-popover"]] as const) {
      const popup = doc.createElement("div");
      popup.className = css;
      popup.setAttribute("role", role);
      doc.body.appendChild(popup);
      await act(async () => { dispatchEscape(env.dom, button); });
      assert.deepEqual(closed, []);
      popup.remove();
    }
    await act(async () => { dispatchEscape(env.dom, button); });
    assert.deepEqual(closed, ["上层"]);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test("Escape in HumanMessageComposer textarea closes composer first, then portaled MotionDrawerShell", async () => {
  const env = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { createPortal } = await import("react-dom");
  const { HumanMessageComposer } = await import("../../HumanMessageComposer");
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  let composerClosed = 0;
  let drawerClosed = 0;

  function StackedHarness() {
    const [composerOpen, setComposerOpen] = useState(true);
    const [drawerOpen, setDrawerOpen] = useState(true);
    return (
      <>
        {drawerOpen && createPortal(
          <MotionDrawerShell
            aria-label="运行详情"
            onClose={() => {
              drawerClosed += 1;
              setDrawerOpen(false);
            }}
          >
            <div>底层详情</div>
          </MotionDrawerShell>,
          env.dom.window.document.body,
        )}
        {composerOpen && (
          <HumanMessageComposer
            canvasId="canvas-esc"
            projectId="proj-esc"
            selectedNode={null}
            onClose={() => {
              composerClosed += 1;
              setComposerOpen(false);
            }}
            onSent={() => {}}
          />
        )}
      </>
    );
  }

  try {
    await act(async () => {
      root.render(
        <ConfirmDialogProvider>
          <StackedHarness />
        </ConfirmDialogProvider>,
      );
    });
    const textarea = env.dom.window.document.querySelector("textarea");
    assert.ok(textarea, "HumanMessageComposer should render a textarea");

    const doc = env.dom.window.document;
    const command = doc.createElement("section");
    command.className = "command-panel";
    command.setAttribute("role", "dialog");
    command.setAttribute("aria-modal", "true");
    const search = command.appendChild(doc.createElement("input"));
    doc.getElementById("root")!.appendChild(command);
    const onCommand = (event: KeyboardEvent) => {
      consumeAppShellEscape(event, { commandOpen: true, menuOpen: false }, () => command.remove(), () => {});
    };
    env.dom.window.addEventListener("keydown", onCommand);
    search.focus();
    await act(async () => { dispatchEscape(env.dom, search); });
    env.dom.window.removeEventListener("keydown", onCommand);
    assert.equal(command.isConnected, false);
    assert.equal(composerClosed, 0);
    assert.equal(drawerClosed, 0);
    assert.equal(textarea.isConnected, true);

    let firstEvent: KeyboardEvent | null = null;
    await act(async () => {
      firstEvent = dispatchEscape(env.dom, textarea);
    });
    assert.equal(firstEvent!.defaultPrevented, true);
    assert.equal(composerClosed, 1, "first Escape must close HumanMessageComposer");
    assert.equal(drawerClosed, 0, "first Escape must not close underlying portaled drawer");

    let secondEvent: KeyboardEvent | null = null;
    await act(async () => {
      secondEvent = dispatchEscape(env.dom);
    });
    assert.equal(secondEvent!.defaultPrevented, true);
    assert.equal(drawerClosed, 1, "second Escape must close underlying MotionDrawerShell");
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
