import { Check, Copy } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { writeClipboard } from "../../clipboard";

export interface CopyMorphButtonProps {
  text: string;
  label?: string;
  copiedLabel?: string;
  ariaLabel?: string;
  title?: string;
  ghost?: boolean;
  className?: string;
  onResult?: (ok: boolean, error?: string) => void;
}

/** 瞬态复制形变胶囊：图标就地形变为对勾，减少多余弹窗通知。 */
export function CopyMorphButton({
  text,
  label,
  copiedLabel = "已复制",
  ariaLabel = "复制内容",
  title,
  ghost = false,
  className = "",
  onResult,
}: CopyMorphButtonProps) {
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  const trigger = async () => {
    try {
      await writeClipboard(text);
      setState("copied");
      onResult?.(true);
    } catch (error) {
      setState("error");
      onResult?.(false, error instanceof Error ? error.message : String(error));
    }
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 1600);
  };

  const visibleLabel = state === "copied" ? copiedLabel : state === "error" ? "复制失败" : label;

  return (
    <button
      type="button"
      title={title ?? ariaLabel}
      aria-label={ariaLabel}
      onClick={(event) => {
        event.stopPropagation();
        void trigger();
      }}
      className={`ds-copy-morph${ghost ? " is-ghost" : ""}${state === "copied" ? " is-copied" : ""}${state === "error" ? " is-error" : ""}${className ? ` ${className}` : ""}`}
    >
      {state === "copied" && <span className="ds-copy-morph-ripple" aria-hidden="true" />}
      <span className="ds-copy-morph-icon" aria-hidden="true">
        <Copy
          size={12}
          style={{
            opacity: state === "copied" ? 0 : 1,
            transform: state === "copied" ? "scale(0.55) rotate(-14deg)" : "scale(1)",
          }}
        />
        <Check
          size={12}
          weight="bold"
          style={{
            opacity: state === "copied" ? 1 : 0,
            transform: state === "copied" ? "scale(1)" : "scale(0.55) rotate(14deg)",
          }}
        />
      </span>
      {visibleLabel && <span>{visibleLabel}</span>}
    </button>
  );
}
