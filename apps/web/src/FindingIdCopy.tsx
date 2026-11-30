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
      className="inline-flex items-center gap-1 rounded px-1 text-zinc-400 hover:text-acc-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc-400"
    >
      <span>#{findingId.slice(0, 8)}</span>
      {copied ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
    </button>
  );
}
