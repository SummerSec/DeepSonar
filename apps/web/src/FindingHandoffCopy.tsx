import { Clipboard, ClipboardCheck } from "kubai-icons-react";
import { useEffect, useRef, useState } from "react";
import type { FindingDetail } from "./api";
import { writeClipboard } from "./clipboard";
import { formatFindingHandoffSummary } from "./finding-handoff";

export interface HandoffFallbackState {
  markdown: string;
  trigger: HTMLButtonElement;
}

/** 放在 FindingIdCopy 旁的一键复制交接摘要入口；保留原有复制 ID 行为不变。 */
export function FindingHandoffCopy({
  detail,
  onResult,
  onFallback,
}: {
  detail: FindingDetail;
  onResult: (message: string) => void;
  onFallback: (fallback: HandoffFallbackState | null) => void;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeFindingIdRef = useRef(detail.finding.id);
  const copySeqRef = useRef(0);
  activeFindingIdRef.current = detail.finding.id;

  useEffect(() => {
    copySeqRef.current += 1;
    setCopied(false);
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, [detail.finding.id]);

  useEffect(() => () => {
    copySeqRef.current += 1;
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  const copy = async (trigger: HTMLButtonElement) => {
    const targetFindingId = detail.finding.id;
    const seq = ++copySeqRef.current;
    const origin = typeof window !== "undefined" ? window.location.origin : null;
    const markdown = formatFindingHandoffSummary(detail, { origin });
    try {
      await writeClipboard(markdown);
      if (seq !== copySeqRef.current || activeFindingIdRef.current !== targetFindingId) return;
      setCopied(true);
      onFallback(null);
      onResult("已复制交接摘要");
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      if (seq !== copySeqRef.current || activeFindingIdRef.current !== targetFindingId) return;
      setCopied(false);
      onFallback({ markdown, trigger });
    }
  };

  return (
    <button
      type="button"
      title="复制 Finding 交接摘要（Markdown）"
      aria-label="复制交接摘要"
      onClick={event => void copy(event.currentTarget)}
      className={`ds-copy-morph${copied ? " is-copied" : ""}`}
    >
      {copied && <span className="ds-copy-morph-ripple" aria-hidden="true" />}
      <span className="ds-copy-morph-icon" aria-hidden="true">
        <Clipboard
          size={12}
          trigger="none"
          style={{
            opacity: copied ? 0 : 1,
            transform: copied ? "scale(0.55) rotate(-14deg)" : "scale(1)",
          }}
        />
        <ClipboardCheck
          size={12}
          trigger="none"
          style={{
            opacity: copied ? 1 : 0,
            transform: copied ? "scale(1)" : "scale(0.55) rotate(14deg)",
          }}
        />
      </span>
      <span>{copied ? "已复制交接摘要" : "复制交接摘要"}</span>
    </button>
  );
}

/** 剪贴板写入失败时的就地手动选择降级面板，呈现与剪贴板尝试写入完全一致的文本。 */
export function FindingHandoffFallback({
  fallback,
  onClose,
}: {
  fallback: HandoffFallbackState;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    // 剪贴板可能延迟拒绝，用户已移到其他控件时保持其当前焦点。
    if (document.activeElement === fallback.trigger) textareaRef.current?.focus({ preventScroll: true });
  }, [fallback]);

  const close = () => {
    if (panelRef.current?.contains(document.activeElement)) fallback.trigger.focus({ preventScroll: true });
    onClose();
  };

  const selectAll = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.select();
  };

  return (
    <section
      ref={panelRef}
      aria-label="手动复制交接摘要"
      data-testid="finding-handoff-fallback"
      className="theme-surface mt-3 rounded-xl px-3.5 py-3 ring-1"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] font-medium" style={{ color: "var(--text)" }}>
          剪贴板不可用，请手动复制以下交接摘要
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={selectAll}
            className="theme-input-surface rounded-md border px-2.5 py-1 text-[11px] hover:opacity-90"
            style={{ color: "var(--text)", borderColor: "var(--line)" }}
          >
            全选
          </button>
          <button
            type="button"
            onClick={close}
            className="theme-input-surface rounded-md border px-2.5 py-1 text-[11px] hover:opacity-90"
            style={{ color: "var(--muted)", borderColor: "var(--line)" }}
          >
            收起
          </button>
        </div>
      </div>
      <textarea
        ref={textareaRef}
        readOnly
        value={fallback.markdown}
        rows={8}
        aria-label="交接摘要 Markdown 文本"
        onFocus={(event) => event.currentTarget.select()}
        className="theme-input-surface mt-2.5 w-full resize-y rounded-lg border px-3 py-2 font-mono text-[11px] leading-5 outline-none focus:border-acc-500"
        style={{ color: "var(--text)", borderColor: "var(--line)" }}
      />
    </section>
  );
}
