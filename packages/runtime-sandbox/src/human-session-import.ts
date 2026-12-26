/** Restricted conversation import. Configuration, extensions and tool execution state never cross Attempts. */
export interface NativeHumanSession {
  cli: "pi";
  version: string;
  sessionId: string;
  content: string;
}
export const HUMAN_SESSION_MAX_BYTES = 8 * 1024 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const PI_NATIVE_SESSION_VERSIONS: ReadonlySet<string> = new Set(["1.5.2", "1.6.0", "1.6.1", "1.10.0", "1.12.0"]);

export function nativeHumanSessionCapability(cli: string, version: string) {
  // #1228 / #1572：Pi 1.6.0–1.12.0 的会话仍是 version 3 布局（header + message 行），投影规则不变，
  // 因此按「已核验版本集合」放开；集合之外的版本仍判为 unverified。
  const supported = cli === "pi" && PI_NATIVE_SESSION_VERSIONS.has(version);
  return { status: supported ? "supported" as const : "unsupported" as const,
    mode: supported ? "restricted_conversation" : "structured",
    reason: supported ? "text_history_only" : cli === "dsh" ? "adapter_has_no_persistent_resume" : "unverified_adapter_version" };
}

function record(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_record");
  return value as Record<string, any>;
}
function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw new Error("invalid_content");
  // Tools are retained as inert historical descriptions, never as pending native calls.
  return content.map(block => {
    const value = record(block);
    if (value.type === "text") {
      if (typeof value.text !== "string") throw new Error("invalid_text_content");
      return value.text;
    }
    if (value.type === "tool_use" || value.type === "toolCall") {
      const toolName = typeof value.name === "string" && value.name.trim() ? `: ${value.name.trim()}` : "";
      return `[Historical tool proposal${toolName}] ${JSON.stringify(value.input ?? value.arguments ?? {})}`;
    }
    if (value.type === "tool_result") return `[Historical tool result] ${textContent(value.content ?? "")}`;
    if (value.type === "thinking" || value.type === "redacted_thinking" || value.type === "reasoning") return "";
    throw new Error("unverified_session_content_block");
  }).filter(Boolean).join("\n");
}
function safeText(value: string) {
  return value.split("\n").map(line => /(?:\.deepsonar|deepsonar-control|DEEPSONAR_[A-Z_]+|authorization\s*[:=]|\bBearer\s+|(?:api[_-]?key|password|secret|credential|access[_-]?token)\s*["']?\s*[:=]|-----BEGIN .*PRIVATE KEY)/iu.test(line)
    ? "[Excluded previous execution identity or secret]" : line).join("\n");
}

export function projectNativeHumanSession(cli: string, version: string, sessionId: string, source: string): {
  status: "supported" | "unsupported" | "rejected"; reason: string; content?: string;
} {
  const capability = nativeHumanSessionCapability(cli, version);
  if (capability.status !== "supported") return capability;
  try {
    if (!UUID.test(sessionId) || Buffer.byteLength(source) > HUMAN_SESSION_MAX_BYTES) throw new Error("identity_or_size");
    const lines = source.trim().split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0 || lines.length > 20_000) throw new Error("record_limit");
    const rows = lines.map(line => record(JSON.parse(line)));
    if (rows.some(row => row.isCompactSummary || row.subtype === "compact_boundary"
      || typeof row.customType === "string" && row.customType.startsWith("om."))) return {status:"unsupported",reason:"transformed_context_requires_structured"};
    const types = new Set(["session","message","model_change","thinking_level_change","usage","session_info","label"]);
    if (rows.some(row => !types.has(row.type))) return {status:"unsupported",reason:"unknown_session_record_type"};
    if (rows.some(row => row.type === "message" && !["system","user","assistant","toolResult"].includes(row.message?.role)))
      return {status:"unsupported",reason:"unknown_session_message_role"};
    const output: Record<string, unknown>[] = [];
    const header = rows.shift();
    if (header?.type !== "session" || header.version !== 3 || header.id !== sessionId || header.cwd !== "/workspace") throw new Error("pi_header");
    output.push({type:"session",version:3,id:sessionId,cwd:"/workspace",timestamp:header.timestamp});
    const seen = new Set<string>();
    let parent: string | null = null;
    let sourceParent: string | null = null;
    for (const row of rows) {
      const id = row.id;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id) || seen.has(id)) throw new Error("entry_identity");
      seen.add(id);
      const rowParent = row.parentId === undefined ? null : row.parentId;
      if (rowParent !== sourceParent) throw new Error("branched_history");
      sourceParent = id;
      if (row.type !== "message") continue;
      const message = row.message;
      if (!message || !["user","assistant","toolResult"].includes(message.role)) continue;
      const text = safeText(textContent(message.content));
      if (!text.trim()) continue;
      const role = message.role === "assistant" ? "assistant" : "user";
      const projected = role === "user" ? {role,content:text,timestamp:message.timestamp ?? 0} : {
        role,content:[{type:"text",text}],api:message.api,provider:message.provider,model:message.model,
        usage:message.usage,stopReason:"stop",timestamp:message.timestamp ?? 0,
      };
      output.push({type:"message",id,parentId:parent,timestamp:row.timestamp,message:projected});
      parent = id;
    }
    if (!parent) throw new Error("empty_history");
    const content = output.map(value => JSON.stringify(value)).join("\n") + "\n";
    if (Buffer.byteLength(content) > HUMAN_SESSION_MAX_BYTES) throw new Error("projection_size");
    return {status:"supported",reason:"text_history_only",content};
  } catch (error) {
    if (error instanceof Error && error.message === "unverified_session_content_block")
      return {status:"unsupported",reason:error.message};
    return {status:"rejected",reason:"invalid_or_unsupported_session_format"};
  }
}

export function nativeHumanSessionPath(session: NativeHumanSession) {
  if (!UUID.test(session.sessionId) || nativeHumanSessionCapability(session.cli,session.version).status !== "supported") throw new Error("HUMAN_NATIVE_SESSION_IDENTITY");
  return `/workspace/.deepsonar-home/.pi/agent/sessions/--workspace--/${session.sessionId}.jsonl`;
}
