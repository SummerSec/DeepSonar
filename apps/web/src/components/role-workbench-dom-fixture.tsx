import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import type { GlobalRoleConfigEntry, ProjectRole } from "../api";
import { RoleWorkbench, type RoleWorkbenchProps } from "./RoleWorkbench";

export function makeRole(id: string, name: string, title: string, kind: ProjectRole["kind"]): ProjectRole {
  return {
    id,
    name,
    title,
    description: `${title} 职责说明`,
    kind,
    builtin: kind !== "role",
    ui_color: kind === "role" ? "#3b82f6" : null,
    enabled: true,
    default_enabled: true,
  };
}

export function makeGlobalConfig(roleId: string, version = 1): GlobalRoleConfigEntry {
  return {
    id: `cfg-${roleId}`,
    role_id: roleId,
    project_id: null,
    role_name: roleId,
    role_title: roleId,
    role_kind: "role",
    version,
    agent_cli: "pi",
    model: "model-test",
    instructions_markdown: null,
    env_keys: [], env_vars_json: {}, config_files: [],
    modules_json: [], skills_json: [], commands_json: [], mcps_json: [], subagents_json: [],
    platform_tools_json: {},
    dsh_task_mode: "standard",
    runtime_image_key: null,
    context_window_tokens: null,
    sandbox_limits_json: {},
    created_at: "2026-12-26T10:00:00.000Z",
    updated_at: "2026-12-26T10:00:00.000Z",
  };
}

export async function setupWorkbench(t: TestContext) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://127.0.0.1" });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  const role = { ...makeRole("role-audit", "audit", "审计", "role"), builtin: true };
  const config: GlobalRoleConfigEntry = {
    ...makeGlobalConfig(role.id, 7), instructions_markdown: "已保存指令",
    builtin_instructions_markdown: "新基线", builtin_instructions_sha256: "a".repeat(64),
    acknowledged_builtin_markdown: "旧基线", builtin_baseline_status: "updated", has_builtin_update: true,
    context_window_tokens: 8192, runtime_knobs_json: { timeoutSec: 600 }, sandbox_limits_json: { cpu: 1 },
    skills_json: [{ name: "示例技能" }],
  };
  const props: RoleWorkbenchProps = {
    projectId: null, roles: [role], globalConfigs: [config], projConfigs: [],
    credentials: [], sources: [], sourceDetails: {}, busy: false, saved: false,
    onSaveConfig: async () => undefined,
  };
  const render = () => act(async () => root.render(<RoleWorkbench {...props} />));
  const click = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(label));
    assert.ok(button && !button.disabled, `应能点击「${label}」`);
    await act(async () => button.click());
  };
  const fill = async (selector: string, value: string) => {
    const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    assert.ok(field);
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
      field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(field.value, value);
  };
  return { container, dom, root, props, role, config, render, click, fill };
}
