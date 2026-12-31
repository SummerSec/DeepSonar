import type { PlatformToolConfig } from "@deepsonar/shared-types";
import type { RoleConfigView } from "./api";
import { ApiRequestError } from "./login-error";

export function roleConfigErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) return error.serverMessage?.trim() || "请求未完成，请稍后重试。";
  return error instanceof Error ? error.message : String(error);
}

export interface ConfigForm {
  agent_cli: string;
  dsh_task_mode: "standard" | "ptc";
  model: string;
  env_keys: string[];
  env_vars: Record<string, string>;
  config_files: Array<{ path: string; content: string }>;
  instructions_mode: "append" | "replace";
  instructions_markdown: string;
  runtime_image_key: string;
  modules: string[];
  skills: string;
  commands: string;
  mcps: string;
  subagents: string;
  platform_tools: PlatformToolConfig;
}

const EMPTY: ConfigForm = {
  agent_cli: "",
  dsh_task_mode: "standard",
  model: "",
  env_keys: [],
  env_vars: {},
  config_files: [],
  instructions_mode: "append",
  instructions_markdown: "",
  runtime_image_key: "",
  modules: [],
  skills: "[]",
  commands: "[]",
  mcps: "[]",
  subagents: "[]",
  platform_tools: {},
};

export function formOf(cfg: RoleConfigView | null | undefined, isNewProjectOverride = false): ConfigForm {
  if (!cfg) return EMPTY;
  return {
    agent_cli: cfg.agent_cli ?? "",
    dsh_task_mode: cfg.dsh_task_mode ?? "standard",
    model: cfg.model ?? "",
    env_keys: cfg.env_keys ?? [],
    env_vars: cfg.env_vars_json ?? {},
    config_files: (cfg.config_files ?? []).map((file) => ({ path: file.path, content: file.content })),
    instructions_mode: isNewProjectOverride ? "append" : (cfg.instructions_mode ?? "append"),
    instructions_markdown: isNewProjectOverride ? "" : (cfg.instructions_markdown ?? ""),
    runtime_image_key: cfg.runtime_image_key ?? "",
    modules: cfg.modules_json ?? [],
    skills: JSON.stringify(cfg.skills_json ?? [], null, 2),
    commands: JSON.stringify(cfg.commands_json ?? [], null, 2),
    mcps: JSON.stringify(cfg.mcps_json ?? [], null, 2),
    subagents: JSON.stringify(cfg.subagents_json ?? [], null, 2),
    platform_tools: cfg.platform_tools_json ?? {},
  };
}
