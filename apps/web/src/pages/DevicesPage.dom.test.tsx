import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act } from "react";

const pushed = { rig: "default", devices: 1, ok: true, revision: 2, mode: "platform" };
const failed = { rig: "rig-b", devices: 1, ok: false, reason: "unavailable" };

for (const [name, receipt, expected, style] of [
  ["推送成功", { released: 1, rig_pushes: [pushed] }, "default ✓ 1 台", "ok"],
  ["部分推送失败", { released: 1, rig_pushes: [pushed, failed] }, "default ✓ 1 台 · rig-b ✗ 不可达/契约不符", "warn"],
  ["并发释放后无在途租约", { released: 0, rig_pushes: [] }, "当前没有可释放的租约", "ok"],
  ["拒绝旧回执", { released: 1, rig_push: [pushed] }, "租约释放结果不完整", "error"],
  ["租约已结束", { error_code: "DEVICE_LEASE_NOT_ACTIVE" }, "无需再次释放", "error"],
] as const) {
  test(`设备页强制释放后显示${name}`, async (t) => {
    const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1/devices", pretendToBeVisual: true });
    const { window } = dom;
    const globals = {
      window, document: window.document, localStorage: window.localStorage, HTMLElement: window.HTMLElement,
      Node: window.Node, Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true,
    };
    for (const [key, value] of Object.entries(globals)) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, value });
      t.after(() => {
        if (previous) Object.defineProperty(globalThis, key, previous);
        else Reflect.deleteProperty(globalThis, key);
      });
    }
    const { createRoot } = await import("react-dom/client");
    const { AuthProvider } = await import("../auth");
    const { ToastHost } = await import("../toast");
    const { DevicesPage } = await import("./DevicesPage");
    let releases = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === "/api/auth/status") return Response.json({ auth_required: false });
      if (url === "/api/devices") return Response.json({ devices: [], rig: {
        enabled: true, broker_configured: true, rigs: [], invalid_entries: [], transports: ["adb"],
      } });
      if (url === "/api/device-leases") return Response.json({ leases: [{
        id: "lease-1", device_key: "rig-1", device_transport: "adb", job_id: "job-1",
        state: releases ? "released" : "active",
      }] });
      assert.equal(url, "/api/device-leases/lease-1/release");
      assert.equal(init.method, "POST");
      releases++;
      return Response.json(receipt, { status: "error_code" in receipt ? 409 : 200 });
    });
    const container = window.document.getElementById("root");
    assert.ok(container);
    const root = createRoot(container);
    const release = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "强制释放");
    try {
      await act(async () => root.render(<AuthProvider><DevicesPage /><ToastHost /></AuthProvider>));
      const button = release();
      assert.ok(button, container.textContent ?? "");
      await act(async () => button.click());
      assert.equal(releases, 1);
      const notice = container.querySelector(`.app-feedback.is-${style}`)?.textContent ?? "";
      assert.ok(notice.includes(expected), container.textContent ?? "");
      const toast = window.document.querySelector(`.app-toast.is-${style}`);
      assert.ok(toast?.textContent?.includes(expected), "长列表也要在当前视口显示反馈");
      if ("rig_pushes" in receipt && receipt.released) {
        assert.match(notice, /已强制释放 rig-1 的租约/);
        assert.equal(release(), undefined);
      } else {
        assert.doesNotMatch(container.textContent ?? "", /已强制释放/);
      }
    } finally {
      await act(async () => root.unmount());
      window.close();
    }
  });
}
