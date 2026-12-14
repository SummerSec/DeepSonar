import type { StreamPage } from "./api";
import { ApiRequestError } from "./login-error";

export interface StreamItem {
  type: string;
  attempt_id?: string;
  seq: number;
  at: number;
  cursor?: string;
  delta?: string;
  toolName?: string;
  action?: string;
  text?: string;
  input?: unknown;
  result?: unknown;
  output?: unknown;
  error?: unknown;
  exit?: unknown;
  exitCode?: unknown;
  isError?: boolean;
  callId?: string;
  content?: unknown;
  source?: string;
  sender?: string;
  title?: string;
  messageId?: string;
}

/** 渲染单元：text 段落会随 delta 追加增长；tool 卡片 started→progress→completed 置完成态；user 呈现人工与广播输入 */
export type StreamBlock =
  | { kind: "text"; key: string; text: string; reasoning: boolean }
  | {
      kind: "tool";
      key: string;
      callId?: string;
      name: string;
      action: string;
      input?: string;
      partialOutput?: string;
      result?: string;
      error?: string;
      exit?: number;
      done: boolean;
      failed?: boolean;
      endedWithoutResult?: boolean;
      startedAt?: number;
      completedAt?: number;
    }
  | {
      kind: "user";
      key: string;
      source: "prompt" | "human" | "broadcast";
      sender: string;
      title?: string;
      messageId?: string;
      text: string;
      at?: number;
    }
  | { kind: "meta"; key: string; text: string };

export type StreamKindFilter = "all" | "user" | "text" | "reasoning" | "tool" | "meta";

export function streamItemKey(item: Pick<StreamItem, "attempt_id" | "seq">): string {
  return `${item.attempt_id ?? "legacy"}:${item.seq}`;
}

export function mergeStreamRecords(
  before: readonly Record<string, unknown>[],
  incoming: readonly Record<string, unknown>[],
): Array<Record<string, unknown>> {
  const seen = new Set(before.map((item) => `${String(item.attempt_id ?? "legacy")}:${String(item.seq ?? "")}`));
  const added = incoming.filter((item) => {
    const key = `${String(item.attempt_id ?? "legacy")}:${String(item.seq ?? "")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return added.length > 0 ? [...before, ...added] : [...before];
}

export function describeProcessStreamPage(
  page: Pick<StreamPage, "visibility" | "unpersisted" | "truncated" | "gap">,
): string | null {
  if (page.visibility === "unavailable") {
    return "本副本看不到已确认的过程证据（未共享 BLOB_DIR，或 Job 在其他 Scheduler）";
  }
  if (page.unpersisted) return "仍有未落盘窗口，不保证零丢失";
  if (page.gap) return "实时流存在 CURSOR_GAP，请从归档首帧重新加载";
  if (page.truncated) return "实时流归档已截断，较早帧可能存在 CURSOR_GAP";
  return null;
}

function boundedExit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= -255 && value <= 255 ? value : undefined;
}

function formatToolValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const redacted = redactToolValue(value);
  const text = typeof redacted === "string" ? redacted : JSON.stringify(redacted);
  return text && text.length > 4000 ? `${text.slice(0, 4000)}...` : text;
}

/** Display-side defense for archives created before runtime redaction. */
export function redactToolValue(value: unknown, key?: string): unknown {
  if (key && /pass(word)?|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key|client[-_]?secret/i.test(key)) return "[REDACTED]";
  if (typeof value === "string") {
    return value
      .replace(/\b(?:deepsonar_(?:prod|dev|user|job)_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})\b/gi, "[REDACTED]")
      .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
      .replace(/((?:api[-_]?key|token|secret|password|authorization|cookie)\s*[:=]\s*)(?!Bearer\b|Basic\b)([^\s,;]+)/gi, "$1[REDACTED]");
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((entry) => redactToolValue(entry));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 100).map(([entryKey, entryValue]) => [entryKey, redactToolValue(entryValue, entryKey)]));
  }
  return value;
}

function settleOpenToolsInAttempt(blocks: StreamBlock[], namespace: string): StreamBlock[] {
  let changed = false;
  const next = blocks.map((block) => {
    if (block.kind === "tool" && !block.done && !block.endedWithoutResult && block.key.startsWith(namespace)) {
      changed = true;
      return { ...block, endedWithoutResult: true };
    }
    return block;
  });
  return changed ? next : blocks;
}

function validTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function reduceStreamItem(blocks: StreamBlock[], item: StreamItem): StreamBlock[] {
  const key = streamItemKey(item);
  const namespace = `${item.attempt_id ?? "legacy"}:`;
  if (item.type === "text.delta" || item.type === "reasoning.delta") {
    const reasoning = item.type === "reasoning.delta";
    if (typeof item.delta !== "string" || item.delta.length === 0) return blocks;
    const last = blocks[blocks.length - 1];
    if (last?.kind === "text" && last.reasoning === reasoning && last.key.startsWith(namespace)) {
      return [...blocks.slice(0, -1), { ...last, text: last.text + (item.delta ?? "") }];
    }
    return [...blocks, { kind: "text", key, text: item.delta ?? "", reasoning }];
  }
  if (item.type === "tool.call.started") {
    const formattedInput = formatToolValue(item.input);
    const startedAt = validTimestamp(item.at);
    if (item.callId) {
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        if (b.kind === "tool" && b.key.startsWith(namespace) && b.callId === item.callId) {
          return [
            ...blocks.slice(0, i),
            {
              ...b,
              name: b.name && b.name !== "tool" ? b.name : (item.toolName ?? b.name),
              action: b.action || item.action || "",
              input: b.input ?? formattedInput,
              startedAt: b.startedAt ?? startedAt,
            },
            ...blocks.slice(i + 1),
          ];
        }
      }
    }
    return [
      ...blocks,
      {
        kind: "tool",
        key,
        callId: item.callId,
        name: item.toolName ?? "tool",
        action: item.action ?? "",
        input: formattedInput,
        done: false,
        startedAt,
      },
    ];
  }
  if (item.type === "tool.call.progress") {
    const chunk = formatToolValue(item.content ?? item.output ?? item.result);
    if (!chunk) return blocks;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.kind === "tool" && !b.done && b.key.startsWith(namespace) && (!item.callId || b.callId === item.callId)) {
        return [
          ...blocks.slice(0, i),
          { ...b, partialOutput: chunk },
          ...blocks.slice(i + 1),
        ];
      }
    }
    return blocks;
  }
  if (item.type === "tool.call.completed") {
    const completedAt = validTimestamp(item.at);
    const closeAt = (index: number): StreamBlock[] => {
      const b = blocks[index] as Extract<StreamBlock, { kind: "tool" }>;
      return [
        ...blocks.slice(0, index),
        {
          ...b,
          done: true,
          partialOutput: undefined,
          endedWithoutResult: undefined,
          result: formatToolValue(item.result ?? item.output),
          error: formatToolValue(item.error),
          exit: boundedExit(item.exit ?? item.exitCode),
          failed: item.isError === true || item.error !== undefined,
          completedAt: completedAt ?? b.completedAt,
        },
        ...blocks.slice(index + 1),
      ];
    };
    if (item.callId) {
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        if (b.kind === "tool" && b.key.startsWith(namespace) && b.callId === item.callId) {
          return b.done ? blocks : closeAt(i);
        }
      }
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        if (b.kind === "tool" && !b.done && b.key.startsWith(namespace) && !b.callId && (!item.toolName || b.name === item.toolName)) {
          return closeAt(i);
        }
      }
    } else {
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        if (b.kind === "tool" && !b.done && b.key.startsWith(namespace)) {
          return closeAt(i);
        }
      }
    }
    return [
      ...blocks,
      {
        kind: "tool",
        key,
        callId: item.callId,
        name: item.toolName ?? "tool",
        action: item.action ?? "",
        result: formatToolValue(item.result ?? item.output),
        error: formatToolValue(item.error),
        exit: boundedExit(item.exit ?? item.exitCode),
        done: true,
        failed: item.isError === true || item.error !== undefined,
      },
    ];
  }
  if (item.type === "message.user") {
    const source = item.source === "broadcast" ? "broadcast" : item.source === "prompt" ? "prompt" : "human";
    const text = typeof item.text === "string" ? item.text : "";
    if (!text.trim()) return blocks;
    return [
      ...blocks,
      {
        kind: "user",
        key,
        source,
        sender: item.sender ?? (source === "broadcast" ? "协同 Agent" : "人工"),
        title: item.title,
        messageId: item.messageId,
        text,
        at: item.at,
      },
    ];
  }
  if (item.type === "run.started") return [...blocks, { kind: "meta", key, text: "agent 开始运行" }];
  if (item.type === "run.completed") return [...settleOpenToolsInAttempt(blocks, namespace), { kind: "meta", key, text: "运行结束" }];
  if (item.type === "run.settled" || item.type === "run.agent_end") return settleOpenToolsInAttempt(blocks, namespace);
  if (item.type === "run.error") return [...settleOpenToolsInAttempt(blocks, namespace), { kind: "meta", key, text: `运行出错：${item.text ?? ""}` }];
  return blocks;
}

/** 将持久化 stream 记录还原为与实时流相同的 block 列表 */
export function recordsToStreamBlocks(records: Array<Record<string, unknown>>): StreamBlock[] {
  let blocks: StreamBlock[] = [];
  for (const record of records) {
    const payload =
      record.payload_json && typeof record.payload_json === "object"
        ? (record.payload_json as Record<string, unknown>)
        : record;
    const type = String(record.type ?? payload.type ?? "");
    const item: StreamItem = {
      type,
      attempt_id: typeof record.attempt_id === "string"
        ? record.attempt_id
        : typeof payload.attempt_id === "string"
          ? payload.attempt_id
          : undefined,
      seq: Number(record.seq ?? record.job_seq ?? blocks.length + 1),
      at: record.at != null || record.ts != null ? Number(record.at ?? record.ts) : 0,
      delta: typeof payload.delta === "string" ? payload.delta : undefined,
      toolName: typeof payload.toolName === "string" ? payload.toolName : typeof payload.tool_name === "string" ? payload.tool_name : undefined,
      action: typeof payload.action === "string" ? payload.action : typeof payload.message === "string" ? payload.message : undefined,
      input: payload.input,
      result: payload.result,
      output: payload.output,
      error: payload.error,
      exit: payload.exit,
      exitCode: payload.exitCode,
      isError: payload.isError === true || payload.is_error === true,
      callId: typeof payload.callId === "string" ? payload.callId : typeof payload.call_id === "string" ? payload.call_id : undefined,
      content: payload.content ?? payload.partialResult,
      source: typeof payload.source === "string" ? payload.source : undefined,
      sender: typeof payload.sender === "string" ? payload.sender : undefined,
      title: typeof payload.title === "string" ? payload.title : undefined,
      messageId: typeof payload.messageId === "string" ? payload.messageId : typeof payload.message_id === "string" ? payload.message_id : undefined,
      text:
        typeof payload.text === "string"
          ? payload.text
          : typeof payload.message === "string"
            ? payload.message
            : undefined,
    };
    if (
      !type.includes("delta") &&
      !type.startsWith("tool.") &&
      !type.startsWith("run.") &&
      !type.startsWith("message.") &&
      !type.startsWith("text") &&
      !type.startsWith("reasoning")
    ) {
      const text =
        [payload.message, payload.text, payload.summary, payload.title]
          .find((v): v is string => typeof v === "string" && v.trim().length > 0) ??
        JSON.stringify(payload);
      blocks = [...blocks, { kind: "meta", key: streamItemKey(item), text: `${type}: ${text}` }];
      continue;
    }
    blocks = reduceStreamItem(blocks, item);
  }
  return blocks;
}

export function filterStreamBlocks(
  blocks: StreamBlock[],
  kind: StreamKindFilter,
  query: string,
): StreamBlock[] {
  const needle = query.trim().toLowerCase();
  return blocks.filter((b) => {
    const blockKind = b.kind === "text" && b.reasoning ? "reasoning" : b.kind;
    if (kind !== "all" && blockKind !== kind) return false;
    if (!needle) return true;
    if (b.kind === "text") return b.text.toLowerCase().includes(needle);
    if (b.kind === "user") return `${b.sender} ${b.title ?? ""} ${b.text}`.toLowerCase().includes(needle);
    if (b.kind === "tool") {
      return `${b.name} ${b.action} ${b.input ?? ""} ${b.partialOutput ?? ""} ${b.result ?? ""} ${b.error ?? ""} ${b.exit ?? ""}`.toLowerCase().includes(needle);
    }
    return b.text.toLowerCase().includes(needle);
  });
}

const STARTING_JOB_STATUSES = new Set(["pending", "claimed", "provisioning"]);

export function isStartingJobStatus(status?: string | null): boolean {
  return Boolean(status && STARTING_JOB_STATUSES.has(status));
}

export function describeStartingJobStatus(
  status?: string | null,
  options?: { canvasPaused?: boolean },
): string | null {
  if (status === "pending") {
    return options?.canvasPaused
      ? "当前任务处于暂停状态，目标尚在等待调度；进入运行态后将连接实时流"
      : "等待调度认领中…（进入运行态后自动连接实时流）";
  }
  if (status === "claimed") return "调度器已认领，正在分配执行资源…（就绪后自动连接实时流）";
  if (status === "provisioning") return "正在准备沙箱与运行环境…（就绪后自动连接实时流）";
  return null;
}

export function classifyWsTicketFailure(
  error: unknown,
  options?: { jobStatus?: string | null; canvasPaused?: boolean },
): { runEnded: boolean; retryable: boolean; statusText: string } {
  const message = error instanceof Error ? error.message : String(error);
  const errorCode = error instanceof ApiRequestError ? error.errorCode : null;
  const reportedJobStatus =
    (error instanceof ApiRequestError ? error.jobStatus : null) ?? options?.jobStatus ?? null;
  const cursorError =
    errorCode === "INVALID_CURSOR" ||
    errorCode === "CURSOR_GAP" ||
    message.includes("INVALID_CURSOR") ||
    message.includes("CURSOR_GAP");
  if (cursorError) {
    return {
      runEnded: false,
      retryable: false,
      statusText:
        errorCode === "CURSOR_GAP" || message.includes("CURSOR_GAP")
          ? "实时流游标 CURSOR_GAP，请刷新归档"
          : "实时流游标 INVALID_CURSOR，请刷新归档",
    };
  }
  const notRunning =
    errorCode === "JOB_NOT_RUNNING" ||
    message.includes("JOB_NOT_RUNNING") ||
    message.includes("job is not running");
  if (notRunning) {
    if (isStartingJobStatus(reportedJobStatus)) {
      return {
        runEnded: false,
        retryable: true,
        statusText: describeStartingJobStatus(reportedJobStatus, options) ?? "正在启动运行，等待连接实时流…",
      };
    }
    return {
      runEnded: true,
      retryable: false,
      statusText: "Job 已结束，实时流已关闭；可查看归档过程",
    };
  }
  const authError =
    (error instanceof ApiRequestError && error.status === 401) ||
    message.includes("401") ||
    message.includes("AUTH");
  if (authError) {
    return {
      runEnded: false,
      retryable: false,
      statusText: "实时流鉴权失败，请重新登录",
    };
  }
  return {
    runEnded: false,
    retryable: true,
    statusText: "实时流暂不可用，正在重试…",
  };
}
