import assert from "node:assert/strict";
import test from "node:test";
import { act, useState } from "react";
import { JSDOM } from "jsdom";
import { api } from "../../api";
import { FindingDetailPanel } from "../../FindingDetailPanel";
import { ConfirmDialogProvider, useConfirmDialog } from "../ConfirmDialog";
import { MotionDrawerShell } from "./ActionPrimitives";

function setupDom() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1" });
  const replacements = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    KeyboardEvent: dom.window.KeyboardEvent,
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

function dispatchEscape(dom: JSDOM, opts: { cancelable?: boolean } = {}) {
  const event = new dom.window.KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: opts.cancelable ?? true,
  });
  dom.window.window.dispatchEvent(event);
  return event;
}

test("MotionDrawerShell closes on Escape with preventDefault and yields to ConfirmDialog alertdialog", async () => {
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

test("FindingDetailPanel closes on Escape and yields while alertdialog is present", async () => {
  const env = setupDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const originalFinding = api.finding;
  const originalReports = api.findingReports;
  let closeCalls = 0;

  api.finding = () => new Promise(() => {});
  api.findingReports = () => new Promise(() => {});

  try {
    await act(async () => {
      root.render(
        <ConfirmDialogProvider>
          <FindingDetailPanel findingId="finding-esc-test" onClose={() => { closeCalls += 1; }} />
        </ConfirmDialogProvider>,
      );
    });
    assert.ok(env.dom.window.document.querySelector('[role="dialog"][aria-label="Finding 详情"]'));

    // When an alertdialog is present, Escape does not close FindingDetailPanel.
    const alertDialog = env.dom.window.document.createElement("div");
    alertDialog.setAttribute("role", "alertdialog");
    env.dom.window.document.body.appendChild(alertDialog);
    await act(async () => {
      dispatchEscape(env.dom);
    });
    assert.equal(closeCalls, 0);
    alertDialog.remove();

    // When an earlier listener already prevented default, Escape does not close FindingDetailPanel.
    await act(async () => {
      const event = new env.dom.window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      event.preventDefault();
      env.dom.window.window.dispatchEvent(event);
    });
    assert.equal(closeCalls, 0);

    // Without alertdialog, Escape closes FindingDetailPanel and prevents default.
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
    env.restore();
  }
});
