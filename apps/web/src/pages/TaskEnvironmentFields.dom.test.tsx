import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

function setupDom(context: test.TestContext) {
  const hooks = registerHooks({
    load(url, options, nextLoad) {
      if (url.endsWith(".css")) return { format: "module", source: "export {};", shortCircuit: true };
      return nextLoad(url, options);
    },
  });
  context.after(() => hooks.deregister());
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
    url: "http://127.0.0.1/",
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return {
    dom,
    cleanup() {
      dom.window.close();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

function setInputValue(dom: JSDOM, input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = input instanceof dom.window.HTMLTextAreaElement
    ? dom.window.HTMLTextAreaElement.prototype
    : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

test("#1320 目标环境输入受控并回调到调用方，支持 disabled 与浅色表面类", async (context) => {
  const env = setupDom(context);
  const { createRoot } = await import("react-dom/client");
  const { TaskEnvironmentFields } = await import("./TaskEnvironmentFields.js");

  let software = "";
  let version = "";
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const render = async (disabled = false) => {
    await act(async () => {
      root.render(createElement(TaskEnvironmentFields, {
        software,
        version,
        disabled,
        onSoftware: (value: string) => { software = value; },
        onVersion: (value: string) => { version = value; },
      }));
    });
  };
  try {
    await render();
    const inputs = [...env.dom.window.document.querySelectorAll("input")];
    assert.equal(inputs.length, 2, "必须渲染软件与版本两个输入");
    assert.ok(inputs.every((el) => el.className.includes("theme-input-surface")), "输入框必须使用 theme-input-surface 以适配浅色主题");

    await act(async () => { setInputValue(env.dom, inputs[0], "openharmony"); });
    assert.equal(software, "openharmony", "软件输入必须回调到调用方");
    await act(async () => { setInputValue(env.dom, inputs[1], "16.0"); });
    assert.equal(version, "16.0", "版本输入必须回调到调用方");

    await render(true);
    const after = [...env.dom.window.document.querySelectorAll("input")];
    assert.equal(after[0].value, "openharmony");
    assert.equal(after[1].value, "16.0");
    assert.ok(after.every((el) => el.disabled), "disabled=true 时两个输入框都必须禁用");
  } finally {
    await act(async () => { root.unmount(); });
    env.cleanup();
  }
});

test("#1320 三态提示文案与单字段部分覆盖警告", async (context) => {
  const env = setupDom(context);
  const { createRoot } = await import("react-dom/client");
  const { TaskEnvironmentFields } = await import("./TaskEnvironmentFields.js");
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  const render = async (props: Parameters<typeof TaskEnvironmentFields>[0]) => {
    await act(async () => {
      root.render(createElement(TaskEnvironmentFields, props));
    });
    return env.dom.window.document.body.textContent ?? "";
  };
  try {
    const absentText = await render({ software: "", version: "", onSoftware: () => {}, onVersion: () => {} });
    assert.match(absentText, /留空即不声明/u);
    assert.match(absentText, /未证实/u);

    const loadingText = await render({
      software: "",
      version: "",
      onSoftware: () => {},
      onVersion: () => {},
      projectDefault: { state: "loading" },
    });
    assert.match(loadingText, /正在读取项目默认环境/u);
    assert.doesNotMatch(loadingText, /未证实/u);

    const unavailableText = await render({
      software: "",
      version: "",
      onSoftware: () => {},
      onVersion: () => {},
      projectDefault: { state: "unavailable" },
    });
    assert.match(unavailableText, /暂时无法预览项目默认环境/u);
    assert.match(unavailableText, /提交会重新读取/u);
    assert.doesNotMatch(unavailableText, /未证实|会被服务端拒绝|按「未声明」提交/u);

    const defaultText = await render({
      software: "",
      version: "",
      onSoftware: () => {},
      onVersion: () => {},
      projectDefault: { state: "default", value: { software: "openharmony", version: "2.0" } },
    });
    assert.match(defaultText, /沿用：项目默认 openharmony 2\.0/u);
    assert.match(defaultText, /填写可覆盖/u);
    assert.doesNotMatch(defaultText, /未证实/u);

    // 仅填写版本而留空软件时，服务端整对象覆盖会丢弃默认 software，必须明确提示。
    const partialOverrideText = await render({
      software: "",
      version: "16.0",
      onSoftware: () => {},
      onVersion: () => {},
      projectDefault: { state: "default", value: { software: "openharmony", version: "2.0" } },
    });
    assert.match(partialOverrideText, /整体替换项目默认环境（openharmony 2\.0）/u);
    assert.match(partialOverrideText, /留空的「目标软件」不会自动沿用/u);

    // 两者均填写时按完整覆盖提示冻结进快照。
    const fullOverrideText = await render({
      software: "openharmony",
      version: "16.0",
      onSoftware: () => {},
      onVersion: () => {},
      projectDefault: { state: "default", value: { software: "openharmony", version: "2.0" } },
    });
    assert.match(fullOverrideText, /冻结进快照/u);
    assert.doesNotMatch(fullOverrideText, /不会自动沿用/u);
  } finally {
    await act(async () => { root.unmount(); });
    env.cleanup();
  }
});

test("#1320 首页快捷入口 IntentLaunchRail：回显项目默认环境、切项目清空、提交携带覆盖值", async (context) => {
  const env = setupDom(context);
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthProvider } = await import("../auth.js");
  const { IntentLaunchRail } = await import("../components/IntentLaunchRail.js");
  const api = (await import("../api.js")).api as unknown as Record<string, unknown>;

  const orig = {
    authStatus: api.authStatus,
    project: api.project,
    readiness: api.readiness,
    createTask: api.createTask,
  };
  const createdPayloads: unknown[] = [];
  const root = createRoot(env.dom.window.document.getElementById("root")!);
  try {
    api.authStatus = async () => ({ auth_required: false, bootstrap_required: false });
    api.project = async (id: string) => ({
      id,
      name: id === "p1" ? "Project Alpha" : "Project Beta",
      description: "",
      status: "active",
      target_environment: id === "p1" ? { software: "openharmony", version: "5.0" } : null,
      created_at: "2026-12-01T00:00:00.000Z",
    });
    api.readiness = async (projectId: string) => ({
      ready: true,
      scope: { kind: "project", project_id: projectId },
      checks: [],
    });
    api.createTask = async (_projectId: string, body: unknown) => {
      createdPayloads.push(body);
      return { canvas_id: "c-1", title: "T", warnings: [] };
    };

    const projects = [
      { id: "p1", name: "Project Alpha", description: "", status: "active" as const, created_at: "2026-12-01T00:00:00.000Z" },
      { id: "p2", name: "Project Beta", description: "", status: "active" as const, created_at: "2026-12-01T00:00:00.000Z" },
    ];

    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(
            AuthProvider,
            null,
            createElement(IntentLaunchRail, { projects, forcedNewProject: false }),
          ),
        ),
      );
    });
    // 等待 authStatus 与 project(p1) resolve
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const doc = env.dom.window.document;
    const bodyText = () => doc.body.textContent ?? "";
    assert.match(bodyText(), /沿用：项目默认 openharmony 5\.0/u, "首页快捷入口必须透传并展示选中项目的默认环境");

    // 填写标题、目标与覆盖环境
    const titleInput = doc.querySelector("input[id^='quick-start-title-']") as HTMLInputElement;
    const goalArea = doc.querySelector("textarea") as HTMLTextAreaElement;
    const swInput = doc.querySelector("input[placeholder='例如：openharmony']") as HTMLInputElement;
    const verInput = doc.querySelector("input[placeholder='例如：16.0']") as HTMLInputElement;
    assert.ok(titleInput && goalArea && swInput && verInput, "必须找到标题、目标与环境输入框");

    await act(async () => {
      setInputValue(env.dom, titleInput, "核查版本差异");
      setInputValue(env.dom, goalArea, "验证 16.0 行为");
      setInputValue(env.dom, swInput, "openharmony");
      setInputValue(env.dom, verInput, "16.0");
    });

    // 切到 Project Beta 后，覆盖输入必须被清空，避免把旧项目的软件版本带到新项目
    const projectSelectBtn = doc.querySelector("button[aria-label='项目空间']") as HTMLButtonElement;
    assert.ok(projectSelectBtn, "必须找到项目选择器");
    await act(async () => { projectSelectBtn.click(); });
    const betaOption = [...doc.querySelectorAll("[role='option'], button")].find((el) => el.textContent?.includes("Project Beta")) as HTMLElement | undefined;
    assert.ok(betaOption, "必须找到 Project Beta 选项");
    await act(async () => { betaOption.click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    assert.equal(swInput.value, "", "切换项目后目标软件输入必须清空");
    assert.equal(verInput.value, "", "切换项目后目标版本输入必须清空");
    assert.match(bodyText(), /留空即不声明/u, "Project Beta 无默认环境时应回退到不声明提示");

    // 在 Beta 上填写新环境并提交，验证 taskEnvironmentPayload 透传到 api.createTask
    await act(async () => {
      setInputValue(env.dom, swInput, "  chromium ");
      setInputValue(env.dom, verInput, " 130.0 ");
    });
    const form = doc.querySelector("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new env.dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    assert.equal(createdPayloads.length, 1, "提交后必须调用一次 api.createTask");
    assert.deepEqual(
      (createdPayloads[0] as Record<string, unknown>).environment,
      { software: "chromium", version: "130.0" },
      "提交载荷必须包含去空白后的 environment",
    );
  } finally {
    await act(async () => { root.unmount(); });
    Object.assign(api, orig);
    env.cleanup();
  }
});
