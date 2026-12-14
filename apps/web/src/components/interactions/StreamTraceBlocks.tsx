import { Brain, CaretDown, Check, CircleNotch, Clock, File, WarningCircle, Wrench, X } from "@phosphor-icons/react";
import { Bot, Radio, User } from "kubai-icons-react";
import { useState } from "react";
import type { CanvasHumanMessage } from "../../api";
import { humanMessageStatusLabel } from "../../human-messages";
import type { StreamBlock, StreamKindFilter } from "../../LiveStream";
import { MarkdownView } from "../../MarkdownView";
import { CopyMorphButton } from "./CopyMorphButton";

export type ToolStreamBlock = Extract<StreamBlock, { kind: "tool" }>;
export type TextStreamBlock = Extract<StreamBlock, { kind: "text" }>;
export type UserStreamBlock = Extract<StreamBlock, { kind: "user" }>;

export type GroupedStreamEntry =
  | { kind: "tool-group"; key: string; steps: ToolStreamBlock[] }
  | { kind: "single"; block: Exclude<StreamBlock, { kind: "tool" }> };

/** 把连续的工具调用合并为一条纵向轨道胶囊，避免长过程流刷屏。 */
export function groupStreamBlocks(blocks: readonly StreamBlock[]): GroupedStreamEntry[] {
  const out: GroupedStreamEntry[] = [];
  for (const block of blocks) {
    if (block.kind === "tool") {
      const last = out[out.length - 1];
      if (last?.kind === "tool-group") {
        last.steps.push(block);
      } else {
        out.push({ kind: "tool-group", key: `tg:${block.key}`, steps: [block] });
      }
    } else {
      out.push({ kind: "single", block });
    }
  }
  return out;
}

export function countStreamKinds(blocks: readonly StreamBlock[]): Record<StreamKindFilter, number> & { failedTools: number } {
  let text = 0;
  let reasoning = 0;
  let tool = 0;
  let user = 0;
  let meta = 0;
  let failedTools = 0;
  for (const block of blocks) {
    if (block.kind === "text") {
      if (block.reasoning) reasoning += 1;
      else text += 1;
    } else if (block.kind === "tool") {
      tool += 1;
      if (block.failed) failedTools += 1;
    } else if (block.kind === "user") {
      user += 1;
    } else {
      meta += 1;
    }
  }
  return { all: blocks.length, text, reasoning, tool, user, meta, failedTools };
}

/** 按 Pi CLI 风格格式化单条工具标题：bash 显示 `$ command`，其余优先显示动作或工具名。 */
export function formatPiToolHeadline(step: Pick<ToolStreamBlock, "name" | "action" | "input">): string {
  const lower = step.name.trim().toLowerCase();
  if (lower === "bash" || lower === "shell") {
    const raw = step.action?.trim() || "";
    const stripped = raw.replace(/^(?:bash|shell)\s+/iu, "").trim();
    if (stripped) return `$ ${stripped}`;
    if (step.input) {
      try {
        const parsed = JSON.parse(step.input) as Record<string, unknown>;
        if (typeof parsed.command === "string" && parsed.command.trim()) {
          return `$ ${parsed.command.trim().slice(0, 140)}`;
        }
      } catch {
        /* fallback below */
      }
    }
    return `$ ${step.name}`;
  }
  return step.action || step.name;
}

/** Pi 客户端风格对话消息卡：区分任务下发、人工消息（附真实投递/确认态）与跨 Agent 广播。 */
export function UserMessageCard({
  block,
  ledgerMessage,
  defaultCollapsed = false,
}: {
  block: UserStreamBlock;
  ledgerMessage?: CanvasHumanMessage;
  defaultCollapsed?: boolean;
}) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const isPrompt = block.source === "prompt";
  const isBroadcast = block.source === "broadcast";
  const statusLabel = ledgerMessage ? humanMessageStatusLabel(ledgerMessage.status) : null;
  const statusTone = ledgerMessage?.status ?? "injected";
  const firstLine = block.text.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";
  const timeText = block.at ? new Date(block.at).toLocaleTimeString("zh-CN", { hour12: false }) : null;

  return (
    <div className={`ds-pi-msg ds-pi-msg--${block.source}`}>
      <div className="ds-pi-msg-head">
        <span className="ds-pi-msg-role">
          {isBroadcast ? <Radio size={12} trigger="none" /> : <User size={12} trigger="none" />}
          <span>{isPrompt ? "任务下发 Prompt" : isBroadcast ? `协同广播 · ${block.sender}` : block.sender || "人工"}</span>
        </span>
        {block.title && <span className="min-w-0 truncate text-[11px] text-[var(--text)]">{block.title}</span>}
        {statusLabel && (
          <span className={`ds-pi-delivery-badge is-${statusTone}`}>{statusLabel}</span>
        )}
        {timeText && <span className="ml-auto shrink-0 font-mono text-[10px] text-[var(--muted)]">{timeText}</span>}
        {(isPrompt || isBroadcast) && (
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
          >
            <CaretDown size={11} className={collapsed ? "-rotate-90" : ""} />
            {collapsed ? "展开" : "收起"}
          </button>
        )}
      </div>
      {collapsed ? (
        <div className="ds-pi-msg-preview">{firstLine || "（空内容）"}</div>
      ) : (
        <div className="ds-pi-msg-body">
          <MarkdownView markdown={block.text || "（无正文）"} controls={false} scrollable={false} />
          {ledgerMessage && ledgerMessage.attachments.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {ledgerMessage.attachments.map((att) => (
                <span key={att.version_id} className="ds-pi-file-chip">
                  <File size={11} />
                  <span>{att.filename ?? att.logical_key ?? att.version_id}</span>
                </span>
              ))}
            </div>
          )}
          {ledgerMessage?.ack_summary && (
            <div className="mt-1.5 font-mono text-[10px] text-emerald-400/90">
              Agent 确认摘要：{ledgerMessage.ack_summary}
            </div>
          )}
          {ledgerMessage?.error && (
            <div className="mt-1.5 font-mono text-[10px] text-red-400">
              投递异常：{ledgerMessage.error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Pi 客户端风格助手轮次抬头。 */
export function AssistantTurnHeader({
  agentLabel,
  modelLabel,
  streaming = false,
}: {
  agentLabel?: string;
  modelLabel?: string;
  streaming?: boolean;
}) {
  return (
    <div className="ds-pi-turn-head">
      <Bot size={13} trigger="none" className="shrink-0 text-[var(--accent)]" />
      <span className="font-mono text-[11px] font-medium text-[var(--text)]">{agentLabel || "Agent"}</span>
      {modelLabel && (
        <span className="rounded-full border border-[var(--line)] bg-[var(--surface-control)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--muted)]">
          {modelLabel}
        </span>
      )}
      {streaming && (
        <span className="inline-flex items-center gap-1 font-mono text-[10px] text-[var(--accent)]">
          <CircleNotch size={10} className="animate-spin" />
          输出中
        </span>
      )}
    </div>
  );
}

/** 思考链折叠展开胶囊：默认收起为单行摘要，点击展开带左侧冷蓝纵轨的完整思考文本。 */
export function ReasoningAccordionCard({
  block,
  expanded,
  streaming = false,
  onToggle,
}: {
  block: TextStreamBlock;
  expanded: boolean;
  streaming?: boolean;
  onToggle: () => void;
}) {
  const lineCount = block.text.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  const charCount = block.text.trim().length;
  const firstLine = block.text.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";

  return (
    <div className="ds-reasoning-pill">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={expanded ? "收起思考过程" : "展开思考过程"}
        onClick={onToggle}
        className="ds-reasoning-head"
      >
        <CaretDown size={12} className={`shrink-0 transition-transform ${expanded ? "" : "-rotate-90"}`} />
        <Brain size={13} className="shrink-0 text-[var(--accent)]" />
        <span className="shrink-0 text-[var(--text)]">{streaming ? "思考中…" : "思考摘要"}</span>
        <span className="shrink-0 rounded-full border border-[var(--line)] bg-[var(--surface-control)] px-1.5 py-0.5 text-[10px]">
          {lineCount} 段 · {charCount} 字
        </span>
        {!expanded && firstLine && (
          <span className="min-w-0 flex-1 truncate opacity-75">{firstLine}</span>
        )}
      </button>
      {expanded && (
        <div className="ds-reasoning-body">
          <MarkdownView markdown={block.text} controls={false} className="font-mono text-[12px] italic text-[var(--muted)]" />
        </div>
      )}
    </div>
  );
}

export type ToolStepVisualStatus = "running" | "succeeded" | "failed" | "incomplete" | "unloaded";

/** 按真实事件与运行终态判定单个工具步骤状态；未收到完成回执时不冒充成功，也不在终态后伪造运行中。 */
export function resolveToolStepStatus(
  step: Pick<ToolStreamBlock, "done" | "failed" | "endedWithoutResult">,
  options: { runEnded?: boolean; hasMore?: boolean } = {},
): ToolStepVisualStatus {
  if (step.done) return step.failed ? "failed" : "succeeded";
  if (step.endedWithoutResult) return "incomplete";
  if (options.runEnded) return options.hasMore ? "unloaded" : "incomplete";
  return "running";
}

/** 智能体工具调用折叠条：收敛连续工具调用链，运行中节点旋转，结束后收敛为成功、失败或未收尾标记。 */
export function ToolTraceGroupCard({
  steps,
  expandedStepKeys,
  onToggleStep,
  runEnded = false,
  hasMore = false,
}: {
  steps: readonly ToolStreamBlock[];
  expandedStepKeys: ReadonlySet<string>;
  onToggleStep: (key: string) => void;
  runEnded?: boolean;
  hasMore?: boolean;
}) {
  const statuses = steps.map((step) => resolveToolStepStatus(step, { runEnded, hasMore }));
  const runningCount = statuses.filter((status) => status === "running").length;
  const failedCount = statuses.filter((status) => status === "failed").length;
  const incompleteCount = statuses.filter((status) => status === "incomplete").length;
  const unloadedCount = statuses.filter((status) => status === "unloaded").length;
  const doneCount = statuses.filter((status) => status === "succeeded" || status === "failed").length;
  const [groupOpen, setGroupOpen] = useState(() => steps.length === 1 || runningCount > 0 || failedCount > 0);
  const latest = steps[steps.length - 1];
  const summaryParts = [
    `${steps.length} 步`,
    failedCount > 0 ? `${failedCount} 失败` : "",
    incompleteCount > 0 ? `${incompleteCount} 未收到结束回执` : "",
    unloadedCount > 0 ? `${unloadedCount} 待加载后续页` : "",
  ].filter(Boolean);

  return (
    <div className="ds-trace-group">
      <button
        type="button"
        aria-expanded={groupOpen}
        onClick={() => setGroupOpen((current) => !current)}
        className="ds-trace-group-head"
      >
        {runningCount > 0 ? (
          <CircleNotch size={13} className="shrink-0 animate-spin text-[var(--badge-running)]" />
        ) : failedCount > 0 ? (
          <X size={13} className="shrink-0 text-[var(--badge-failed)]" />
        ) : incompleteCount > 0 ? (
          <WarningCircle size={13} className="shrink-0 text-[var(--badge-warn,var(--muted))]" />
        ) : unloadedCount > 0 ? (
          <Clock size={13} className="shrink-0 text-[var(--muted)]" />
        ) : (
          <Check size={13} className="shrink-0 text-[var(--badge-success)]" />
        )}
        <Wrench size={12} className="shrink-0 text-[var(--muted)]" />
        <span className="font-mono text-[11px] font-medium text-[var(--text)]">
          {runningCount > 0
            ? `工具调用进行中（${doneCount}/${steps.length}）`
            : `工具调用链（${summaryParts.join(" · ")}）`}
        </span>
        {!groupOpen && latest && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--muted)]">
            {latest.action || latest.name}
          </span>
        )}
        <CaretDown
          size={12}
          className={`ml-auto shrink-0 text-[var(--muted)] transition-transform ${groupOpen ? "rotate-180" : ""}`}
        />
      </button>

      {groupOpen && (
        <div className="ds-trace-steps">
          {steps.map((step, index) => {
            const isExpanded = expandedStepKeys.has(step.key);
            const stepStatus = statuses[index]!;
            const headline = formatPiToolHeadline(step);
            const livePartial = stepStatus === "running" && step.partialOutput ? step.partialOutput : null;
            const details = [
              step.input ? `input: ${step.input}` : "",
              step.partialOutput && !step.done ? `output (streaming):\n${step.partialOutput}` : "",
              step.result ? `result:\n${step.result}` : "",
              step.error ? `error:\n${step.error}` : "",
              step.exit !== undefined ? `exit: ${step.exit}` : "",
            ]
              .filter(Boolean)
              .join("\n");
            const nodeTone =
              stepStatus === "running"
                ? "is-running"
                : stepStatus === "failed"
                  ? "is-failed"
                  : stepStatus === "succeeded"
                    ? "is-ok"
                    : "is-incomplete";
            return (
              <div key={step.key} className={`ds-trace-step${stepStatus === "failed" ? " is-failed-card" : ""}`}>
                <span className={`ds-trace-step-node ${nodeTone}`} aria-hidden="true" />
                <div className="flex min-w-0 items-center gap-2">
                  {stepStatus === "succeeded" ? (
                    <Check size={11} className="shrink-0 text-[var(--badge-success)]" />
                  ) : stepStatus === "failed" ? (
                    <X size={11} className="shrink-0 text-[var(--badge-failed)]" />
                  ) : stepStatus === "incomplete" ? (
                    <WarningCircle size={11} className="shrink-0 text-amber-400" />
                  ) : stepStatus === "unloaded" ? (
                    <Clock size={11} className="shrink-0 text-[var(--muted)]" />
                  ) : (
                    <CircleNotch size={11} className="shrink-0 animate-spin text-[var(--badge-running)]" />
                  )}
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--text)]" title={headline}>
                    {headline}
                  </span>
                  {stepStatus === "incomplete" && (
                    <span className="shrink-0 font-mono text-[10px] text-amber-400/90">未收到结束回执</span>
                  )}
                  {stepStatus === "unloaded" && (
                    <span className="shrink-0 font-mono text-[10px] text-[var(--muted)]">待加载后续页</span>
                  )}
                  {step.exit !== undefined && (
                    <span className="font-mono text-[10px] text-[var(--muted)]">exit {step.exit}</span>
                  )}
                  {details && (
                    <>
                      <button
                        type="button"
                        title={isExpanded ? "收起工具详情" : "展开工具详情"}
                        aria-label={isExpanded ? "收起工具详情" : "展开工具详情"}
                        aria-expanded={isExpanded}
                        onClick={() => onToggleStep(step.key)}
                        className="shrink-0 rounded p-1 text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                      >
                        <CaretDown size={12} className={isExpanded ? "rotate-180" : ""} />
                      </button>
                      <CopyMorphButton
                        text={details}
                        ghost
                        copiedLabel=""
                        ariaLabel="复制工具详情"
                        title="复制工具详情"
                      />
                    </>
                  )}
                </div>
                {livePartial && !isExpanded && (
                  <pre className="ds-pi-tool-live-out">{livePartial}</pre>
                )}
                {isExpanded && details && (
                  <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words border-t border-[var(--line)] pt-2 font-mono text-[11px] leading-relaxed text-[var(--muted)]">
                    {details}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
