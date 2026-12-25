/**
 * 平台内置 Pi 单条 Shell 命令超时扩展：将冻结的 `runtime_knobs.shell_command_timeout_sec`
 * 与剩余 Job 截止时间（DEEPSONAR_JOB_DEADLINE_AT）落到 Pi 1.10.0 官方 `tool_call` 事件，
 * 仅对 `bash` / `powershell` 就地填充或封顶 `timeout`（秒），不覆盖文件读写、MCP 或子代理调用；
 * 命令超时失败时通过 `tool_result` 附加简洁自愈提示，不伪造或干预 Control API 的 RepairFeedback。
 * 与 DSH 的 `bash-local` (`timeoutMs` / `maxTimeoutMs`) 共用同一平台冻结配置。
 */
export const DEFAULT_SHELL_COMMAND_TIMEOUT_SEC = 300;
export const PI_SHELL_COMMAND_TIMEOUT_ENV = "DEEPSONAR_SHELL_COMMAND_TIMEOUT_SEC";
export const PI_SHELL_COMMAND_TIMEOUT_PATH = "/workspace/.deepsonar-home/.pi/agent/extensions/deepsonar-shell-timeout.mjs";

export const PI_SHELL_COMMAND_TIMEOUT_SOURCE = String.raw`
const DEFAULT_LIMIT_SEC = 300;
const JOB_DEADLINE_RESERVE_SEC = 15;
const MIN_DEADLINE_CLAMP_SEC = 5;
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const TIMEOUT_ERROR_RE = /\b(?:timed?\s*out|etimedout|deadline exceeded)\b|超时/iu;

export function resolvePiShellCommandTimeoutLimitSec(env = process.env) {
  const raw = env && env.DEEPSONAR_SHELL_COMMAND_TIMEOUT_SEC;
  if (raw === undefined || String(raw).trim() === "") return DEFAULT_LIMIT_SEC;
  const parsed = Number(String(raw).trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_LIMIT_SEC;
}

export function resolveEffectivePiShellCommandTimeoutSec(env = process.env, nowMs = Date.now()) {
  const configured = resolvePiShellCommandTimeoutLimitSec(env);
  const rawDeadline = env && env.DEEPSONAR_JOB_DEADLINE_AT;
  if (typeof rawDeadline !== "string" || !rawDeadline.trim()) return configured;
  const deadlineMs = Date.parse(rawDeadline.trim());
  if (!Number.isFinite(deadlineMs)) return configured;
  const remainingSec = Math.floor((deadlineMs - nowMs) / 1000) - JOB_DEADLINE_RESERVE_SEC;
  if (remainingSec >= configured) return configured;
  return Math.max(MIN_DEADLINE_CLAMP_SEC, Math.min(configured, remainingSec));
}

function parseRequestedTimeoutSec(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function resultTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

export function createPiShellCommandTimeoutExtension(env = process.env, nowFn = () => Date.now()) {
  return function install(pi) {
    pi.on("tool_call", (event) => {
      if (!event || !SHELL_TOOLS.has(event.toolName)) return;
      if (!event.input || typeof event.input !== "object") return;
      const limitSec = resolveEffectivePiShellCommandTimeoutSec(env, nowFn());
      const requested = parseRequestedTimeoutSec(event.input.timeout);
      if (requested === null || requested > limitSec) {
        event.input.timeout = limitSec;
      } else if (typeof event.input.timeout !== "number") {
        event.input.timeout = requested;
      }
    });

    pi.on("tool_result", (event) => {
      if (!event || !SHELL_TOOLS.has(event.toolName) || event.isError !== true) return;
      const text = resultTextFromContent(event.content);
      if (!TIMEOUT_ERROR_RE.test(text)) return;
      const limitSec = resolveEffectivePiShellCommandTimeoutSec(env, nowFn());
      const hint = "[DeepSonar shell timeout guard] Single shell command hit the execution timeout (<= "
        + limitSec
        + "s). Do not repeat the identical hung command; narrow target scope, pass explicit non-interactive / --max-time flags, or split long scans into bounded steps.";
      if (text.includes("[DeepSonar shell timeout guard]")) return;
      if (Array.isArray(event.content)) {
        return { content: [...event.content, { type: "text", text: hint }] };
      }
    });
  };
}

export default createPiShellCommandTimeoutExtension();
`;
