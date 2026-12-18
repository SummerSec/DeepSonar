// Pi 1.10 checks the threshold after a tool turn, before preparing the
// next assistant request. A failed optional summary does not end that loop.
// This observer owns no RPC, credentials, retry, timer or completion authority.
export interface PiAutoCompaction {
  phase?: "tool_turn" | "summarizing" | "waiting" | "next_turn" | "spent";
  pending?: string;
}

const interrupted = new Set(["Summarization", "Turn prefix summarization"].map(kind =>
  "Auto-compaction failed: " + kind + " failed: Error reading response: malformed server-sent event JSON."));

function completedToolTurn(message: Record<string, unknown> | undefined, results: unknown): boolean {
  if (message?.role !== "assistant" || message.stopReason !== "toolUse" || !Array.isArray(message.content)
    || !Array.isArray(results) || !results.length) return false;
  const calls = message.content.filter(block => block?.type === "toolCall");
  const ids = new Set(calls.map(call => call.id));
  return calls.length === results.length && ids.size === calls.length && results.every(result =>
    result?.role === "toolResult" && result.isError === false && typeof result.toolCallId === "string"
    && result.toolCallId && ids.delete(result.toolCallId));
}

export function observeAutoCompaction(state: PiAutoCompaction, line: Record<string, unknown>): boolean {
  const message = line.message as Record<string, unknown> | undefined;
  if (state.pending) {
    if (line.type === "turn_start" && state.phase === "waiting") state.phase = "next_turn";
    else if (line.type === "turn_end" || line.type === "agent_end" || line.type === "agent_start"
      || line.type === "compaction_start") state.phase = "spent";
    return false;
  }
  if (state.phase === "spent") return false;
  if (line.type === "turn_end") {
    state.phase = completedToolTurn(message, line.toolResults) ? "tool_turn" : undefined;
  } else if (line.type === "compaction_start") {
    state.phase = state.phase === "tool_turn" && line.reason === "threshold" ? "summarizing" : undefined;
  } else if (line.type === "compaction_end") {
    const matched = state.phase === "summarizing";
    state.phase = undefined;
    if (matched && line.reason === "threshold" && line.aborted === false && line.willRetry === false
      && line.result === undefined && typeof line.errorMessage === "string" && interrupted.has(line.errorMessage)) {
      state.phase = "waiting";
      state.pending = line.errorMessage;
      return true;
    }
  } else if (["agent_start", "agent_end", "agent_settled", "turn_start", "message_start"].includes(String(line.type))) {
    state.phase = undefined;
  }
  return false;
}

// Only a complete subsequent assistant message proves native forward progress.
// Neither a retry notification nor the previous turn's output can settle it.
export function confirmNativeTurn(state: PiAutoCompaction, message: Record<string, unknown> | undefined): boolean {
  if (state.phase !== "next_turn" || !state.pending || message?.role !== "assistant" || !Array.isArray(message.content)) return false;
  const valid = message.content.some(block =>
    (message.stopReason === "stop" && block?.type === "text" && typeof block.text === "string" && block.text.trim())
    || (message.stopReason === "toolUse" && block?.type === "toolCall" && typeof block.id === "string" && block.id
      && typeof block.name === "string" && block.name && block.arguments && typeof block.arguments === "object"
      && !Array.isArray(block.arguments)));
  if (!valid) return false;
  state.phase = "spent";
  state.pending = undefined;
  return true;
}
