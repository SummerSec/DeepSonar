/**
 * 平台内置 Pi 大输出落盘截断扩展：监听 Pi 1.12.0 官方 `tool_result` 事件，
 * 仅对 `bash` / `powershell` 返回的超阈值（默认 15,360 字符）输出执行原子落盘，
 * 并向模型返回有界的「头部 6K + 中间省略说明（总字符数、字节数、行数、落盘路径与按需查看提示）+ 尾部 4K」。
 * 落盘失败时安全兜底为有界首尾截断，不抛异常中断任务。
 */
export const DEFAULT_SHELL_OUTPUT_SPILL_CHARS = 15_360;
export const DEFAULT_SPILL_HEAD_CHARS = 6_000;
export const DEFAULT_SPILL_TAIL_CHARS = 4_000;
export const PI_SHELL_OUTPUT_SPILL_ENV = "DEEPSONAR_SHELL_OUTPUT_SPILL_CHARS";
export const PI_SHELL_OUTPUT_SPILL_DIR = "/workspace/.deepsonar-tool-output";
export const PI_SHELL_OUTPUT_SPILL_PATH = "/workspace/.deepsonar-home/.pi/agent/extensions/deepsonar-shell-output-spill.mjs";

export const PI_SHELL_OUTPUT_SPILL_SOURCE = String.raw`
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const DEFAULT_THRESHOLD_CHARS = 15360;
const DEFAULT_HEAD_CHARS = 6000;
const DEFAULT_TAIL_CHARS = 4000;
const DEFAULT_SPILL_DIR = "/workspace/.deepsonar-tool-output";
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const SECRET_ENV_NAME_RE = /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH)/i;
const MIN_SECRET_ENV_VALUE_LEN = 6;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const URL_USERINFO_RE = /(https?:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi;
const KV_SECRET_RE = /\b((?:api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|auth[-_]?token|id[-_]?token|session[-_]?token|secret|token|password|passwd|authorization|cookie)\s*[:=]\s*["']?)[^\s"',;}\]]+/gi;

export function redactPiShellSpillText(rawText, env = process.env) {
  if (typeof rawText !== "string" || !rawText) return "";
  let redacted = rawText;
  if (env && typeof env === "object") {
    const secrets = [];
    for (const [key, value] of Object.entries(env)) {
      if (!SECRET_ENV_NAME_RE.test(key)) continue;
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (trimmed.length >= MIN_SECRET_ENV_VALUE_LEN) secrets.push(trimmed);
    }
    secrets.sort((a, b) => b.length - a.length);
    for (const secret of secrets) {
      redacted = redacted.split(secret).join("[REDACTED]");
    }
  }
  redacted = redacted.replace(BEARER_RE, "$1[REDACTED]");
  redacted = redacted.replace(URL_USERINFO_RE, "$1[REDACTED]$2");
  redacted = redacted.replace(KV_SECRET_RE, "$1[REDACTED]");
  return redacted;
}

export function resolvePiShellOutputSpillChars(env = process.env) {
  const raw = env && env.DEEPSONAR_SHELL_OUTPUT_SPILL_CHARS;
  if (raw === undefined || String(raw).trim() === "") return DEFAULT_THRESHOLD_CHARS;
  const parsed = Number(String(raw).trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_THRESHOLD_CHARS;
}

function countLines(text) {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return text.charCodeAt(text.length - 1) === 10 ? lines - 1 : lines;
}

function sliceHeadSafe(text, maxChars) {
  let end = Math.min(text.length, Math.max(0, maxChars));
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function sliceTailSafe(text, maxChars) {
  let start = Math.max(0, text.length - Math.max(0, maxChars));
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return text.slice(start);
}

function resolveHeadTailLengths(threshold, headChars, tailChars) {
  if (headChars + tailChars < threshold) {
    return { headLen: headChars, tailLen: tailChars };
  }
  const headLen = Math.max(1, Math.floor(threshold * 0.55));
  const tailLen = Math.max(0, Math.min(Math.floor(threshold * 0.35), threshold - headLen - 1));
  return { headLen, tailLen };
}

function extractTextAndOtherBlocks(content) {
  if (typeof content === "string") {
    return { isString: true, text: content, otherBlocks: [] };
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const textParts = [];
  const otherBlocks = [];
  for (const block of content) {
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else {
      otherBlocks.push(block);
    }
  }
  return { isString: false, text: textParts.join("\n"), otherBlocks };
}

export function createPiShellOutputSpillExtension(env = process.env, options = {}) {
  const spillDir = typeof options.spillDir === "string" && options.spillDir.trim()
    ? options.spillDir.trim()
    : DEFAULT_SPILL_DIR;
  const configuredHead = Number.isSafeInteger(options.headChars) && options.headChars > 0
    ? options.headChars
    : DEFAULT_HEAD_CHARS;
  const configuredTail = Number.isSafeInteger(options.tailChars) && options.tailChars >= 0
    ? options.tailChars
    : DEFAULT_TAIL_CHARS;
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
  const fsOps = options.fs || { mkdirSync, renameSync, unlinkSync, writeFileSync };
  let seq = 0;

  return function install(pi) {
    pi.on("tool_result", (event) => {
      if (!event || !SHELL_TOOLS.has(event.toolName)) return;
      const extracted = extractTextAndOtherBlocks(event.content);
      if (!extracted) return;

      const threshold = resolvePiShellOutputSpillChars(env);
      if (extracted.text.length <= threshold) return;

      const safeText = redactPiShellSpillText(extracted.text, env);
      const { headLen, tailLen } = resolveHeadTailLengths(threshold, configuredHead, configuredTail);
      const head = sliceHeadSafe(safeText, headLen);
      const tail = sliceTailSafe(safeText, tailLen);
      const totalChars = safeText.length;
      const totalBytes = Buffer.byteLength(safeText, "utf8");
      const totalLines = countLines(safeText);
      const omittedChars = Math.max(0, totalChars - head.length - tail.length);

      seq += 1;
      const spillPath = path.join(spillDir, "shell-" + seq + "-" + nowFn() + ".log");
      const tmpPath = spillPath + ".tmp-" + process.pid + "-" + seq;
      let saved = false;
      try {
        fsOps.mkdirSync(spillDir, { recursive: true, mode: 0o700 });
        fsOps.writeFileSync(tmpPath, safeText, { encoding: "utf8", mode: 0o600 });
        fsOps.renameSync(tmpPath, spillPath);
        saved = true;
      } catch {
        try {
          fsOps.unlinkSync(tmpPath);
        } catch {
          // 清理临时文件失败不影响任务兜底返回
        }
        saved = false;
      }

      const notice = saved
        ? "\n\n[DeepSonar shell output spill] 输出已脱敏并截断：总计 "
          + totalChars + " 字符（" + totalBytes + " 字节，" + totalLines + " 行），"
          + "已省略中间 " + omittedChars + " 字符。脱敏后输出已保存至：" + spillPath
          + "（仅当前沙箱会话临时目录，正常结束时尝试清理）\n请按需查看片段：sed -n '1,200p' '" + spillPath + "' 或 grep -n '<pattern>' '" + spillPath + "'\n\n"
        : "\n\n[DeepSonar shell output spill] 输出已脱敏并截断：总计 "
          + totalChars + " 字符（" + totalBytes + " 字节，" + totalLines + " 行），"
          + "已省略中间 " + omittedChars + " 字符。脱敏输出落盘失败（" + spillDir
          + "）；请缩小命令输出范围或分段查看。\n\n";

      const formatted = head + notice + tail;
      if (extracted.isString) {
        return { content: formatted };
      }
      return { content: [{ type: "text", text: formatted }, ...extracted.otherBlocks] };
    });
  };
}

export default createPiShellOutputSpillExtension();
`;
