import { Check, Copy } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";

import { writeClipboard } from "./clipboard";

/** 头部短 ID 保持视觉不变；点击复制完整 UUID，便于直接查 Control API。 */
export function FindingIdCopy({ findingId, onResult }: { findingId: string; onResult: (message: string) => void }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  const copy = async () => {
    try {
      await writeClipboard(findingId);
      setCopied(true);
      onResult("已复制 Finding ID");
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    } catch (error) {
      setCopied(false);
      onResult(`复制失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <button
      type="button"
      title="复制完整 Finding ID"
      aria-label="复制完整 Finding ID"
      onClick={() => void copy()}
      className={`ds-copy-morph is-ghost${copied ? " is-copied" : ""}`}
    >
      {copied && <span className="ds-copy-morph-ripple" aria-hidden="true" />}
      <span>#{findingId.slice(0, 8)}</span>
      <span className="ds-copy-morph-icon" aria-hidden="true">
        <Copy
          size={11}
          style={{
            opacity: copied ? 0 : 1,
            transform: copied ? "scale(0.55) rotate(-14deg)" : "scale(1)",
          }}
        />
        <Check
          size={11}
          weight="bold"
          style={{
            opacity: copied ? 1 : 0,
            transform: copied ? "scale(1)" : "scale(0.55) rotate(14deg)",
          }}
        />
      </span>
    </button>
  );
}
