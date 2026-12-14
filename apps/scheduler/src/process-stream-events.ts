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
  return `${trimmed.slice(0, Math.max(0, maxChars - 1))}…`;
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

/** 将已成功注入运行会话的人工消息或画布广播先脱敏再裁剪，规整为 `message.user` 过程流事件。 */
export function buildInjectedMessageEvent(
  source: "human" | "broadcast",
  rawContent: string,
  redact?: (value: string) => string,
): Record<string, unknown> {
  const safeContent = redact ? redact(rawContent) : rawContent;
  if (source === "human") {
    const idMatch = safeContent.match(/^message_id:\s*(\S+)/mu);
    const messageId = idMatch?.[1];
    let body = safeContent;
    if (safeContent.startsWith("[DeepSonar 人工消息]")) {
      const afterHeader = safeContent.replace(/^\[DeepSonar 人工消息\]\r?\nmessage_id:[^\r\n]*\r?\n+/u, "");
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
  const titleMatch = safeContent.match(/^title:\s*(.+)$/mu);
  const roleMatch = safeContent.match(/^source_role:\s*(.+)$/mu);
  const dataIndex = safeContent.indexOf("\ndata: ");
  const title = titleMatch?.[1]?.trim();
  const sender = roleMatch?.[1]?.trim() || "协同 Agent";
  const dataPreview = dataIndex >= 0 ? safeContent.slice(dataIndex + 7) : safeContent;
  return {
    type: "message.user",
    source: "broadcast",
    sender,
    ...(title ? { title: title.slice(0, 200) } : {}),
    text: boundText(dataPreview, USER_MESSAGE_TEXT_MAX),
  };
}

export interface ProjectedStreamFrame {
  type: string;
  frame: ({ type: string } & Record<string, unknown>) | null;
  toolName?: string;
  action?: string;
}

/** 仅消费持久化层已脱敏的 safeEvent，生成对外实时流帧，避免实时订阅与 HTTP 回放出现脱敏分叉。 */
export function projectSafeNormalizedStreamFrame(
  safeEvent: Record<string, unknown>,
  options?: { actionOf?: (toolName: string, input: unknown) => string },
): ProjectedStreamFrame {
  const type = String(safeEvent.type ?? "");
  if (type === "tool.call.started") {
    const toolName = String(safeEvent.toolName ?? "tool");
    const action = options?.actionOf ? options.actionOf(toolName, safeEvent.input) : toolName;
    return {
      type,
      toolName,
      action,
      frame: buildToolStartedStreamFrame(safeEvent, toolName, action) as { type: string } & Record<string, unknown>,
    };
  }
  if (type === "tool.call.progress") {
    return {
      type,
      frame: buildToolProgressStreamFrame(safeEvent) as { type: string } & Record<string, unknown>,
    };
  }
  if (type === "tool.call.completed") {
    const toolName = String(safeEvent.toolName ?? "tool");
    return {
      type,
      toolName,
      frame: buildToolCompletedStreamFrame(safeEvent) as { type: string } & Record<string, unknown>,
    };
  }
  if (type === "text.delta" || type === "reasoning.delta") {
    return {
      type,
      frame: { type, delta: String(safeEvent.delta ?? "").slice(0, 500) },
    };
  }
  if (type === "message.user") {
    return {
      type,
      frame: buildUserMessageStreamFrame(safeEvent) as { type: string } & Record<string, unknown>,
    };
  }
  if (type.startsWith("run.") || type.startsWith("message.")) {
    return {
      type,
      frame: { type, text: typeof safeEvent.text === "string" ? safeEvent.text.slice(0, 300) : undefined },
    };
  }
  return { type, frame: null };
}
