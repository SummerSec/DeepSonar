/**
 * Anthropic Messages 上游中转兼容指纹（#736）。
 *
 * 部分 new-api 架构的第三方中转在 Anthropic Messages 路径上只按 `User-Agent`
 * 是否以 `claude-cli` 开头判定客户端，否则返回 401 `unauthorized client detected`。
 * DeepSonar 已停用 Claude Code 运行时，但 Pi / DSH 走 Anthropic Messages 路径时，
 * 调度器自发的推理探测、模型目录发现与网关转发仍需携带该兼容头，避免误报认证失败。
 *
 * 与 #321 不同：#321 是同一上游在 OpenAI-responses 路径上按 body `input[0]`
 * 识别客户端；本指纹只用于 Anthropic Messages 路径。
 */
export const CLAUDE_CLI_VERSION = "2.1.312";

export const CLAUDE_CLI_USER_AGENT = `claude-cli/${CLAUDE_CLI_VERSION} (external, cli)`;

/** Anthropic Messages 上游请求应携带的客户端兼容头（小写键，每次返回新对象）。 */
export function claudeCliFingerprintHeaders(): Record<string, string> {
  return { "user-agent": CLAUDE_CLI_USER_AGENT, "x-app": "cli" };
}
