import { Eye, EyeSlash } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { CopyMorphButton } from "./CopyMorphButton";
import { startUiClock } from "../../polling";

export interface SecretRevealRowProps {
  value: string;
  maskedValue: string;
  label?: string;
  defaultRevealed?: boolean;
  autoRemaskSec?: number;
  /** 每次生成/轮换结果对应的非敏感身份键，变化时按初始策略重置显示与倒计时。 */
  resetKey?: string | number;
  copyAriaLabel?: string;
}

/** 环境变量密钥揭秘条：默认遮罩分段展示，点击揭秘后限时可见并自动回遮。 */
export function SecretRevealRow({
  value,
  maskedValue,
  label,
  defaultRevealed = false,
  autoRemaskSec = 15,
  resetKey,
  copyAriaLabel = "复制密钥",
}: SecretRevealRowProps) {
  const [revealed, setRevealed] = useState(defaultRevealed);
  const [leftSec, setLeftSec] = useState(autoRemaskSec);

  useEffect(() => {
    setRevealed(defaultRevealed);
    setLeftSec(autoRemaskSec);
  }, [resetKey, defaultRevealed, autoRemaskSec]);

  useEffect(() => {
    if (!revealed || autoRemaskSec <= 0) return;
    const expiresAt = Date.now() + autoRemaskSec * 1000;
    setLeftSec(autoRemaskSec);
    let stop: (() => void) | null = null;
    const syncRemaining = () => {
      const remainingMs = expiresAt - Date.now();
      if (remainingMs <= 0) {
        stop?.();
        setRevealed(false);
        setLeftSec(autoRemaskSec);
        return;
      }
      setLeftSec(Math.ceil(remainingMs / 1000));
    };
    stop = startUiClock(syncRemaining, 1000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        syncRemaining();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      stop?.();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [revealed, autoRemaskSec, value, resetKey]);

  const progress = autoRemaskSec > 0 ? Math.max(0, Math.min(100, (leftSec / autoRemaskSec) * 100)) : 0;

  return (
    <div className="ds-secret-row">
      {label && <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--muted)]">{label}</div>}
      <div className="ds-secret-main">
        <code className={`ds-secret-code${revealed ? "" : " is-masked"}`}>
          {revealed ? value : maskedValue}
        </code>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setRevealed((current) => !current)}
            aria-pressed={revealed}
            aria-label={revealed ? "立即遮罩密钥" : "临时显示密钥"}
            className="inline-flex min-h-7 items-center gap-1 rounded-full border border-[var(--line)] bg-[var(--surface-control)] px-2.5 text-[11px] text-[var(--muted)] transition-colors hover:border-[var(--line-strong)] hover:text-[var(--text)]"
          >
            {revealed ? <EyeSlash size={13} /> : <Eye size={13} />}
            <span>{revealed ? "遮罩" : "揭秘"}</span>
          </button>
          <CopyMorphButton text={value} label="复制" copiedLabel="已复制" ariaLabel={copyAriaLabel} />
        </div>
      </div>
      {revealed && autoRemaskSec > 0 && (
        <>
          <div className="ds-secret-timer-track" aria-hidden="true">
            <div className="ds-secret-timer-fill" style={{ width: `${progress}%` }} />
          </div>
          <div className="ds-secret-meta">
            <span>明文已临时展开</span>
            <span>{leftSec} 秒后自动回遮</span>
          </div>
        </>
      )}
    </div>
  );
}
