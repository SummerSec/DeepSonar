/**
 * 归一化过程流帧投影：补齐工具流式中间输出与运行时注入的人工/广播消息，
 * 使前端单 Job 过程流与真实 Pi / DSH 客户端对话一致，同时保持帧体积有界。
 */

const PROGRESS_TEXT_MAX = 2_000;
const USER_MESSAGE_TEXT_MAX = 4_000;

function extractStructuredText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((entry) => extractStructuredText(entry))
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (rec.content !== undefined) return extractStructuredText(rec.content);
    if (typeof rec.output === "string") return rec.output;
    if (typeof rec.result === "string") return rec.result;
    try {
      return JSON.stringify(rec);
    } catch {
      return "";
    }
  }
  return "";
}

function boundText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

export function buildToolStartedStreamFrame(
  event: Record<string, unknown>,
  toolName: string,
  action: string,
): Record<string, unknown> {
  return {
    type: "tool.call.started",
    toolName,
    action,
    callId: typeof event.callId === "string" ? event.callId : undefined,
    input: event.input,
  };
}

export function buildToolCompletedStreamFrame(event: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "tool.call.completed",
    toolName: event.toolName,
    callId: event.callId,
    isError: event.isError === true,
    result: event.result,
    error: event.error,
    exit: event.exit,
  };
}

export function buildToolProgressStreamFrame(event: Record<string, unknown>): Record<string, unknown> {
  const raw = event.content ?? event.partialResult ?? event.output ?? event.text;
  const content = boundText(extractStructuredText(raw), PROGRESS_TEXT_MAX);
  return {
    type: "tool.call.progress",
    ...(typeof event.callId === "string" && event.callId ? { callId: event.callId } : {}),
    ...(typeof event.toolName === "string" && event.toolName ? { toolName: event.toolName } : {}),
    ...(content ? { content } : {}),
  };
}

export function buildUserMessageStreamFrame(event: Record<string, unknown>): Record<string, unknown> {
  const text = typeof event.text === "string" ? boundText(event.text, USER_MESSAGE_TEXT_MAX) : "";
  return {
    type: "message.user",
    ...(typeof event.source === "string" && event.source ? { source: event.source } : {}),
    ...(typeof event.messageId === "string" && event.messageId ? { messageId: event.messageId } : {}),
    ...(typeof event.sender === "string" && event.sender ? { sender: event.sender } : {}),
    ...(typeof event.title === "string" && event.title ? { title: event.title.slice(0, 200) } : {}),
    text,
  };
}

/** 将已成功注入运行会话的人工消息或画布广播规整为 `message.user` 过程流事件。 */
export function buildInjectedMessageEvent(
  source: "human" | "broadcast",
  rawContent: string,
): Record<string, unknown> {
  if (source === "human") {
    const idMatch = rawContent.match(/^message_id:\s*(\S+)/mu);
    const messageId = idMatch?.[1];
    let body = rawContent;
    if (rawContent.startsWith("[DeepSonar 人工消息]")) {
      const afterHeader = rawContent.replace(/^\[DeepSonar 人工消息\]\r?\nmessage_id:[^\r\n]*\r?\n+/u, "");
      const cutAt = afterHeader.indexOf("\n\n不可变附件：");
      body = cutAt >= 0 ? afterHeader.slice(0, cutAt) : afterHeader;
    }
    return {
      type: "message.user",
      source: "human",
      sender: "人工",
      ...(messageId ? { messageId } : {}),
      text: boundText(body, USER_MESSAGE_TEXT_MAX),
    };
  }
  const titleMatch = rawContent.match(/^title:\s*(.+)$/mu);
  const roleMatch = rawContent.match(/^source_role:\s*(.+)$/mu);
  const dataIndex = rawContent.indexOf("\ndata: ");
  const title = titleMatch?.[1]?.trim();
  const sender = roleMatch?.[1]?.trim() || "协同 Agent";
  const dataPreview = dataIndex >= 0 ? rawContent.slice(dataIndex + 7) : rawContent;
  return {
    type: "message.user",
    source: "broadcast",
    sender,
    ...(title ? { title: title.slice(0, 200) } : {}),
    text: boundText(dataPreview, USER_MESSAGE_TEXT_MAX),
  };
}
