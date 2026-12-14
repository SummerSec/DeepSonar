import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { api, type Project } from "./api";

function installDom() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://127.0.0.1/",
    pretendToBeVisual: true,
  });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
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

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function findCheckboxByLabelText(doc: Document, pattern: RegExp): HTMLInputElement {
  const label = [...doc.querySelectorAll("label")].find((node) => pattern.test(node.textContent ?? ""));
  const checkbox = label?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;
  assert.ok(checkbox, `checkbox matching ${pattern} must render`);
  return checkbox;
}

test("#1609 NewProjectForm separates default-on capture from opt-in TLS decryption across untouched, deny, and opt-in paths", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthProvider } = await import("./auth");
  const { NewProjectForm } = await import("./components/NewProjectForm");

  const origApi = { ...api };
  const createdPayloads: Array<Parameters<typeof api.createProject>[0]> = [];
  let seq = 0;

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
      actor: { type: "internal", name: "tester", role: "admin", scopes: ["admin"] },
    }),
    createProject: async (input: Parameters<typeof api.createProject>[0]): Promise<Project> => {
      createdPayloads.push(input);
      seq += 1;
      return { id: `proj-${seq}`, name: input.name, description: input.description ?? "", status: "active" };
    },
  });

  const mountAndRun = async (run: (doc: Document, win: Window) => Promise<void>) => {
    const container = env.dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(
            MemoryRouter,
            { initialEntries: ["/projects"] },
            createElement(AuthProvider, null, createElement(NewProjectForm, {})),
          ),
        );
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      await run(env.dom.window.document, env.dom.window as unknown as Window);
    } finally {
      await act(async () => root.unmount());
    }
  };

  try {
    // 1. Untouched form: capture defaults ON with clear disclosure; TLS decrypt defaults OFF.
    await mountAndRun(async (doc, win) => {
      const captureBox = findCheckboxByLabelText(doc, /默认开启网络流量审计/);
      const tlsBox = findCheckboxByLabelText(doc, /同时授权 TLS 解密/);
      assert.equal(captureBox.checked, true, "capture checkbox must default ON");
      assert.equal(tlsBox.checked, false, "TLS decryption checkbox must default OFF");
      assert.equal(tlsBox.disabled, false, "TLS checkbox is selectable while capture is ON");

      const nameInput = doc.querySelector<HTMLInputElement>('input[required]')!;
      await act(async () => { setControlValue(nameInput, "Untouched Capture Only"); });
      const form = doc.querySelector("form")!;
      await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    });

    assert.deepEqual(createdPayloads[0]?.traffic_audit, {
      enabled: true,
      allow_tls_decryption: false,
    });

    // 2. Explicit opt-in for TLS decryption, then explicit deny of capture clears and disables TLS.
    await mountAndRun(async (doc, win) => {
      const captureBox = findCheckboxByLabelText(doc, /默认开启网络流量审计/);
      const tlsBox = findCheckboxByLabelText(doc, /同时授权 TLS 解密/);
      await act(async () => { tlsBox.click(); });
      assert.equal(tlsBox.checked, true);

      const nameInput = doc.querySelector<HTMLInputElement>('input[required]')!;
      await act(async () => { setControlValue(nameInput, "Capture Plus TLS"); });
      const form = doc.querySelector("form")!;
      await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    });

    assert.deepEqual(createdPayloads[1]?.traffic_audit, {
      enabled: true,
      allow_tls_decryption: true,
    });

    // 3. Explicit deny: unchecking capture disables and unchecks TLS decrypt, submits enabled=false.
    await mountAndRun(async (doc, win) => {
      const captureBox = findCheckboxByLabelText(doc, /默认开启网络流量审计/);
      const tlsBox = findCheckboxByLabelText(doc, /同时授权 TLS 解密/);
      await act(async () => { tlsBox.click(); });
      assert.equal(tlsBox.checked, true);
      await act(async () => { captureBox.click(); });
      assert.equal(captureBox.checked, false);
      assert.equal(tlsBox.checked, false, "turning off capture must uncheck TLS decrypt");
      assert.equal(tlsBox.disabled, true, "turning off capture must disable TLS decrypt");

      const nameInput = doc.querySelector<HTMLInputElement>('input[required]')!;
      await act(async () => { setControlValue(nameInput, "Explicitly Denied"); });
      const form = doc.querySelector("form")!;
      await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    });

    assert.deepEqual(createdPayloads[2]?.traffic_audit, {
      enabled: false,
      allow_tls_decryption: false,
    });
  } finally {
    Object.assign(api, origApi);
    env.restore();
  }
});

test("#1609 IntentLaunchRail separates capture/TLS checkboxes and forwards allow_egress=false when egress is denied", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthProvider } = await import("./auth");
  const { IntentLaunchRail } = await import("./components/IntentLaunchRail");

  const origApi = { ...api };
  const createdProjects: Array<Parameters<typeof api.createProject>[0]> = [];
  const readinessCalls: Array<{ projectId: string; options?: { allow_egress?: boolean } }> = [];
  const taskPayloads: Array<{ projectId: string; payload: Parameters<typeof api.createTask>[1] }> = [];
  let seq = 0;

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
      actor: { type: "internal", name: "tester", role: "admin", scopes: ["admin"] },
    }),
    createProject: async (input: Parameters<typeof api.createProject>[0]): Promise<Project> => {
      createdProjects.push(input);
      seq += 1;
      return { id: `qs-proj-${seq}`, name: input.name, description: input.description ?? "", status: "active" };
    },
    readiness: async (projectId: string, options?: { allow_egress?: boolean }) => {
      readinessCalls.push({ projectId, options });
      return {
        schema: "deepsonar.readiness/v1" as const,
        ready: true,
        execution_mode: "fake" as const,
        scope: { kind: "project" as const, project_id: projectId },
        network_policy: { allow_egress: options?.allow_egress ?? false, source: "task" as const, material_source: "unspecified" as const },
        checks: [{ code: "HUB_ROLE_READY", state: "pass" as const, severity: "info" as const, message: "ok" }],
        summary: { errors: 0, warnings: 0, infos: 1 },
        generated_at: "2026-12-14T00:00:00.000Z",
      };
    },
    createTask: async (projectId: string, payload: Parameters<typeof api.createTask>[1]) => {
      taskPayloads.push({ projectId, payload });
      return { canvas_id: `canvas-${seq}`, job: { id: `job-${seq}`, status: "pending" } } as never;
    },
  });

  const mountAndSubmit = async (configure: (doc: Document, win: Window) => Promise<void>) => {
    const container = env.dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(
            MemoryRouter,
            { initialEntries: ["/"] },
            createElement(AuthProvider, null, createElement(IntentLaunchRail, { projects: [], forcedNewProject: true })),
          ),
        );
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      const doc = env.dom.window.document;
      const win = env.dom.window as unknown as Window;
      const inputs = [...doc.querySelectorAll<HTMLInputElement>('input[required]')];
      const goalArea = doc.querySelector<HTMLTextAreaElement>('textarea[required]')!;
      await act(async () => {
        setControlValue(inputs[0]!, "合成任务");
        setControlValue(goalArea, "合成目标描述");
        setControlValue(inputs[1]!, `快捷项目-${seq + 1}`);
      });
      await configure(doc, win);
      const form = doc.querySelector("form")!;
      await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    } finally {
      await act(async () => root.unmount());
    }
  };

  try {
    // 1. Untouched quick-start with egress denied -> capture=true, tls=false, and allow_egress=false passed to readiness/task.
    await mountAndSubmit(async (doc) => {
      const captureBox = findCheckboxByLabelText(doc, /默认开启网络流量审计/);
      const tlsBox = findCheckboxByLabelText(doc, /同时授权 TLS 解密/);
      assert.equal(captureBox.checked, true);
      assert.equal(tlsBox.checked, false);
      const denyRadio = doc.querySelector<HTMLInputElement>('input[type="radio"][value="deny"]')!;
      assert.ok(denyRadio, "deny egress radio must exist");
      await act(async () => { denyRadio.click(); });
    });

    assert.deepEqual(createdProjects[0]?.traffic_audit, {
      enabled: true,
      allow_tls_decryption: false,
    });
    assert.deepEqual(readinessCalls[0]?.options, { allow_egress: false });
    assert.equal(taskPayloads[0]?.payload.allow_egress, false);

    // 2. Explicit capture=false -> disables TLS and submits enabled=false, allow_tls_decryption=false.
    await mountAndSubmit(async (doc) => {
      const captureBox = findCheckboxByLabelText(doc, /默认开启网络流量审计/);
      const tlsBox = findCheckboxByLabelText(doc, /同时授权 TLS 解密/);
      await act(async () => { captureBox.click(); });
      assert.equal(captureBox.checked, false);
      assert.equal(tlsBox.disabled, true);
    });
    assert.deepEqual(createdProjects[1]?.traffic_audit, {
      enabled: false,
      allow_tls_decryption: false,
    });
  } finally {
    Object.assign(api, origApi);
    env.restore();
  }
});
