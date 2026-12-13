import { Brain, CaretDown, Check, CircleNotch, Wrench, X } from "@phosphor-icons/react";
import { useState } from "react";
import type { StreamBlock, StreamKindFilter } from "../../LiveStream";
import { MarkdownView } from "../../MarkdownView";
import { CopyMorphButton } from "./CopyMorphButton";

export type ToolStreamBlock = Extract<StreamBlock, { kind: "tool" }>;
export type TextStreamBlock = Extract<StreamBlock, { kind: "text" }>;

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
  let meta = 0;
  let failedTools = 0;
  for (const block of blocks) {
    if (block.kind === "text") {
      if (block.reasoning) reasoning += 1;
      else text += 1;
    } else if (block.kind === "tool") {
      tool += 1;
      if (block.failed) failedTools += 1;
    } else {
      meta += 1;
    }
  }
  return { all: blocks.length, text, reasoning, tool, meta, failedTools };
}

/** 思考链折叠展开胶囊：默认收起为单行摘要，点击展开带左侧冷蓝纵轨的完整思考文本。 */
export function ReasoningAccordionCard({
  block,
  expanded,
  onToggle,
}: {
  block: TextStreamBlock;
  expanded: boolean;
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
        <span className="shrink-0 text-[var(--text)]">思考摘要</span>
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

/** 智能体工具调用折叠条：收敛连续工具调用链，运行中节点旋转，结束后收敛为成功或失败标记。 */
export function ToolTraceGroupCard({
  steps,
  expandedStepKeys,
  onToggleStep,
}: {
  steps: readonly ToolStreamBlock[];
  expandedStepKeys: ReadonlySet<string>;
  onToggleStep: (key: string) => void;
}) {
  const runningCount = steps.filter((step) => !step.done).length;
  const failedCount = steps.filter((step) => step.done && step.failed).length;
  const doneCount = steps.length - runningCount;
  const [groupOpen, setGroupOpen] = useState(() => steps.length === 1 || runningCount > 0 || failedCount > 0);
  const latest = steps[steps.length - 1];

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
        ) : (
          <Check size={13} className="shrink-0 text-[var(--badge-success)]" />
        )}
        <Wrench size={12} className="shrink-0 text-[var(--muted)]" />
        <span className="font-mono text-[11px] font-medium text-[var(--text)]">
          {runningCount > 0
            ? `工具调用进行中（${doneCount}/${steps.length}）`
            : `工具调用链（${steps.length} 步${failedCount > 0 ? ` · ${failedCount} 失败` : ""}）`}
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
          {steps.map((step) => {
            const isExpanded = expandedStepKeys.has(step.key);
            const details = [
              step.input ? `input: ${step.input}` : "",
              step.result ? `result: ${step.result}` : "",
              step.error ? `error: ${step.error}` : "",
              step.exit !== undefined ? `exit: ${step.exit}` : "",
            ]
              .filter(Boolean)
              .join("\n");
            const nodeTone = !step.done ? "is-running" : step.failed ? "is-failed" : "is-ok";
            return (
              <div key={step.key} className="ds-trace-step">
                <span className={`ds-trace-step-node ${nodeTone}`} aria-hidden="true" />
                <div className="flex min-w-0 items-center gap-2">
                  {step.done ? (
                    step.failed ? (
                      <X size={11} className="shrink-0 text-[var(--badge-failed)]" />
                    ) : (
                      <Check size={11} className="shrink-0 text-[var(--badge-success)]" />
                    )
                  ) : (
                    <CircleNotch size={11} className="shrink-0 animate-spin text-[var(--badge-running)]" />
                  )}
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--text)]">
                    {step.action || step.name}
                  </span>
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
                {isExpanded && details && (
                  <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words border-t border-[var(--line)] pt-2 font-mono text-[11px] leading-relaxed text-[var(--muted)]">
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
