/**
 * 平台内置 Pi 单次工具超时扩展：将冻结的 `runtime_knobs.tool_timeout_sec` 落到 Pi 1.10.0
 * 官方 `tool_call` 事件，就地填充或封顶 `bash` / `powershell` 的 `timeout`（秒）。
 * 与 DSH 的 `bash-local` (`timeoutMs` / `maxTimeoutMs`) 共用同一平台冻结配置。
 */
export const DEFAULT_TOOL_TIMEOUT_SEC = 300;
export const PI_TOOL_TIMEOUT_ENV = "DEEPSONAR_TOOL_TIMEOUT_SEC";
export const PI_TOOL_TIMEOUT_PATH = "/workspace/.deepsonar-home/.pi/agent/extensions/deepsonar-tool-timeout.mjs";

export const PI_TOOL_TIMEOUT_SOURCE = String.raw`
const DEFAULT_LIMIT_SEC = 300;
const SHELL_TOOLS = new Set(["bash", "powershell"]);

export function resolvePiToolTimeoutLimitSec(env = process.env) {
  const raw = env && env.DEEPSONAR_TOOL_TIMEOUT_SEC;
  if (raw === undefined || String(raw).trim() === "") return DEFAULT_LIMIT_SEC;
  const parsed = Number(String(raw).trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_LIMIT_SEC;
}

export function createPiToolTimeoutExtension(env = process.env) {
  const limitSec = resolvePiToolTimeoutLimitSec(env);
  return function install(pi) {
    pi.on("tool_call", (event) => {
      if (!event || !SHELL_TOOLS.has(event.toolName)) return;
      if (!event.input || typeof event.input !== "object") return;
      const current = event.input.timeout;
      if (typeof current !== "number" || !Number.isFinite(current) || current <= 0 || current > limitSec) {
        event.input.timeout = limitSec;
      }
    });
  };
}

export default createPiToolTimeoutExtension();
`;
