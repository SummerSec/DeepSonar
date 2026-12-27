import { allowedPlatformTools, normalizeLegacyPlatformTools, requiredPlatformTools } from "@deepsonar/shared-types";
import { z } from "zod";
import { RoleConfigPutBody } from "./role-config-schema.js";
import { parseContextWindowTokens } from "./provider-settings.js";
import { validateRuntimeKnobOverride } from "./runtime-knobs.js";
import { parseModuleSelector } from "@deepsonar/shared-types";
import { parseSandboxLimitsOverride, sandboxLimitsExceedPlatform, SANDBOX_LIMITS_EXCEED_PLATFORM } from "./domains/role-runtime-snapshot/sandbox-limits.js";
import { CONFIG_FILE_MAX_COUNT, CONFIG_FILE_MAX_BYTES, CONFIG_FILE_MAX_TOTAL, validateEnvVars, validateConfigFilePath, scanConfigContent } from "./role-config-validation.js";

export function validateRoleConfigValues(
  body: z.infer<typeof RoleConfigPutBody>, projectId: string | null,
  role: { name: string; kind: "role" | "hub" | "system" },
  policy: {
    sandboxLimits: Parameters<typeof sandboxLimitsExceedPlatform>[1];
    sandboxMaxLimits?: Parameters<typeof sandboxLimitsExceedPlatform>[1];
    isEnvKeyAllowed: (key: string) => boolean;
  },
): { error: string | null; error_code?: string } {
    if (projectId && body.runtime_image_key != null) {
      return { error: "项目 RoleConfig 不接受 runtime_image_key；运行镜像由平台目录与 Job 快照决定" };
    }
    let sandboxLimits: ReturnType<typeof parseSandboxLimitsOverride>;
    try {
      sandboxLimits = parseSandboxLimitsOverride(body.sandbox_limits);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    // #697 / #1534: 全局与项目 RoleConfig 均可在平台硬上限（DEEPSONAR_SANDBOX_MAX_*）内配置资源，越界统一拒绝。
    const sandboxCeiling = policy.sandboxMaxLimits ?? policy.sandboxLimits;
    if (sandboxLimitsExceedPlatform(sandboxLimits, sandboxCeiling)) {
      return {
        error: "sandbox_limits 任一维度不得超过平台硬上限（DEEPSONAR_SANDBOX_MAX_*，未设置时等于 DEEPSONAR_SANDBOX_*）",
        error_code: SANDBOX_LIMITS_EXCEED_PLATFORM,
      };
    }
    if (body.instructions_mode === "replace" && (typeof body.instructions_markdown !== "string" || body.instructions_markdown.trim().length === 0)) {
      return {
        error: "replace 模式下 instructions_markdown 不能为空；如需恢复内置默认请切换为 append 并留空",
        error_code: "INSTRUCTIONS_REQUIRED_FOR_REPLACE",
      };
    }
    const knobsErr = validateRuntimeKnobOverride(body.runtime_knobs);
    if (knobsErr) return { error: knobsErr };
    const envErr = validateEnvVars(body.env_vars);
    try {
      parseContextWindowTokens(body.context_window_tokens);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    if (envErr) return { error: envErr };
    for (const key of body.env_keys) {
      if (!policy.isEnvKeyAllowed(key)) return { error: `env_key 不在白名单: ${key}` };
    }
    for (const selector of body.modules) {
      try {
        parseModuleSelector(selector);
      } catch (error) {
        return { error: `模块 selector 非法（${selector}）: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    // #1219 迁移窗口：已保存的旧工具键在保存时归一化成新键（新键优先），
    // 否则编辑页改一项无关设置就会因为旧键不在白名单而存不下来。
    body.platform_tools = normalizeLegacyPlatformTools(body.platform_tools) as typeof body.platform_tools;
    const allowedTools = new Set<string>(allowedPlatformTools(role.name, role.kind));
    for (const tool of Object.keys(body.platform_tools)) {
      if (!allowedTools.has(tool)) return { error: `角色 ${role.name} 不支持平台工具: ${tool}` };
    }
    for (const tool of requiredPlatformTools(role.kind)) {
      if (body.platform_tools[tool] === false) return { error: `终态必需平台工具不可关闭: ${tool}` };
    }
    // #690: RoleConfig no longer accepts credentials / pi_extensions bindings.
    if (body.config_files.length > CONFIG_FILE_MAX_COUNT) {
      return { error: `配置文件数量超限（>${CONFIG_FILE_MAX_COUNT}）` };
    }
    let totalBytes = 0;
    for (const f of body.config_files) {
      const pathErrors = (body.agent_cli ? [body.agent_cli] : ["pi", "dsh"])
        .map((cli) => validateConfigFilePath(cli, f.path));
      const pathErr = pathErrors.some((error) => error === null) ? null : pathErrors[0];
      if (pathErr) return { error: `配置文件 ${f.path}: ${pathErr}` };
      const bytes = Buffer.byteLength(f.content, "utf8");
      if (bytes > CONFIG_FILE_MAX_BYTES) {
        return { error: `配置文件 ${f.path} 超过单文件大小限制` };
      }
      totalBytes += bytes;
      const secretHit = scanConfigContent(f.content);
      if (secretHit) {
        return { error: `配置文件 ${f.path} 命中密钥特征（${secretHit}），请改用 Credential` };
      }
    }
    if (totalBytes > CONFIG_FILE_MAX_TOTAL) return { error: `配置文件总大小超限` };
    return { error: null };
}
