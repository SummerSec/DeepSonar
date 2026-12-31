import { Check, CircleNotch } from "@phosphor-icons/react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  type ButtonHTMLAttributes,
  type MouseEventHandler,
  type ReactNode,
} from "react";

export type SemanticTone = "neutral" | "running" | "success" | "warn" | "danger";
export type ActionButtonVariant = "primary" | "secondary" | "ghost" | "success" | "warn" | "danger";
export type ActionButtonSize = "xs" | "sm" | "md";

/**
 * 语义状态胶囊（吸收 affectui/badge 的 tone + live dot 模式，统一绑定 DeepSonar 主题令牌）。
 * 传入 onClick 时渲染为可交互下钻按钮，否则渲染为静态状态胶囊。
 */
export function SemanticChip({
  label,
  value,
  tone = "neutral",
  dot = false,
  live = false,
  compact = false,
  title,
  onClick,
  ariaLabel,
  className = "",
}: {
  label?: ReactNode;
  value: ReactNode;
  tone?: SemanticTone;
  dot?: boolean;
  live?: boolean;
  compact?: boolean;
  title?: string;
  onClick?: MouseEventHandler<HTMLButtonElement>;
  ariaLabel?: string;
  className?: string;
}) {
  const cls = [
    "ds-sem-chip",
    compact ? "is-compact" : "",
    onClick ? "is-interactive" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const content = (
    <>
      {dot && (
        <span
          className={`ds-sem-chip-dot${live ? " deepsonar-live-dot" : ""}`}
          aria-hidden="true"
        />
      )}
      {label !== undefined && label !== null && label !== "" && (
        <span className="ds-sem-chip-label">{label}</span>
      )}
      <span className="ds-sem-chip-value">{value}</span>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        data-tone={tone}
        title={title}
        aria-label={ariaLabel}
        onClick={onClick}
        className={cls}
      >
        {content}
      </button>
    );
  }
  return (
    <span data-tone={tone} title={title} aria-label={ariaLabel} className={cls}>
      {content}
    </span>
  );
}

/**
 * 统一语义动作按钮（吸收 affectui/button 的平滑宽度形变与按压微反馈，遵循 prefers-reduced-motion）。
 */
export function ActionButton({
  variant = "secondary",
  size = "sm",
  busy = false,
  busyLabel,
  icon,
  iconRight,
  children,
  className = "",
  disabled,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ActionButtonVariant;
  size?: ActionButtonSize;
  busy?: boolean;
  busyLabel?: string;
  icon?: ReactNode;
  iconRight?: ReactNode;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const lastWidthRef = useRef(0);
  const labelText = busy && busyLabel ? busyLabel : children;
  const morphKey = `${busy ? "1" : "0"}|${typeof labelText === "string" ? labelText : ""}`;
  const lastKeyRef = useRef(morphKey);

  useLayoutEffect(() => {
    const el = btnRef.current;
    if (!el || typeof window === "undefined") return;
    const width = el.getBoundingClientRect().width;
    const prevWidth = lastWidthRef.current;
    const changed = lastKeyRef.current !== morphKey;
    lastWidthRef.current = width;
    lastKeyRef.current = morphKey;
    if (!changed || !prevWidth || Math.abs(prevWidth - width) < 0.5) return;
    if (typeof el.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    el.animate([{ width: `${prevWidth}px` }, { width: `${width}px` }], {
      duration: 240,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    });
  }, [morphKey]);

  return (
    <button
      ref={btnRef}
      type={type}
      disabled={busy || disabled}
      data-variant={variant}
      data-size={size}
      data-busy={busy ? "true" : undefined}
      className={`ds-action-btn ${className}`.trim()}
      {...rest}
    >
      {busy ? (
        <CircleNotch size={size === "xs" ? 11 : 13} className="shrink-0 animate-spin" aria-hidden="true" />
      ) : (
        icon && <span className="ds-action-btn-icon" aria-hidden="true">{icon}</span>
      )}
      {labelText !== undefined && labelText !== null && labelText !== "" && (
        <span className="ds-action-btn-label">{labelText}</span>
      )}
      {!busy && iconRight && <span className="ds-action-btn-icon" aria-hidden="true">{iconRight}</span>}
    </button>
  );
}

/**
 * AI Agent 阶段状态胶囊（吸收 affectui/thinking-loader 的阶段提示与收敛对勾模式）。
 */
export function ThinkingPill({
  label,
  done = false,
  compact = false,
  className = "",
}: {
  label: string;
  done?: boolean;
  compact?: boolean;
  className?: string;
}) {
  return (
    <span
      className={`ds-thinking-pill${done ? " is-done" : " is-active"}${compact ? " is-compact" : ""} ${className}`.trim()}
      role="status"
      aria-live="polite"
    >
      {done ? (
        <Check size={compact ? 10 : 11} weight="bold" className="shrink-0 text-[var(--badge-success)]" aria-hidden="true" />
      ) : (
        <CircleNotch size={compact ? 10 : 11} className="shrink-0 animate-spin text-[var(--badge-running)]" aria-hidden="true" />
      )}
      <span className="ds-thinking-pill-text">{label}</span>
    </span>
  );
}

function canAnimateInDom(): boolean {
  return typeof window !== "undefined" && typeof Element !== "undefined";
}

/**
 * 基于 motion/react 的平滑折叠容器：
 * - initial={false} 保证首屏和 SSR 静态渲染直接呈现已展开内容，无闪烁。
 * - 自动遵循用户 prefers-reduced-motion 设置，并在缺少全局 Element 的精简测试 DOM 中安全退化。
 */
export function SmoothCollapse({
  open,
  children,
  className = "",
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  const reduceMotion = useReducedMotion();
  if (reduceMotion || !canAnimateInDom()) {
    return open ? <div className={className}>{children}</div> : null;
  }
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          key="collapse-body"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          className={`overflow-hidden ${className}`.trim()}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** 共享布局滑块承托层（复用全局无回弹弹簧）。 */
export function SlidingTabPill({
  layoutId,
  className = "",
}: {
  layoutId: string;
  className?: string;
}) {
  if (!canAnimateInDom()) {
    return <span aria-hidden="true" className={`ds-sliding-tab-bg ${className}`.trim()} />;
  }
  return (
    <motion.span
      layoutId={layoutId}
      aria-hidden="true"
      className={`ds-sliding-tab-bg ${className}`.trim()}
    />
  );
}

/**
 * 统一右滑抽屉外壳：提供遮罩柔和显现与抽屉无回弹滑入（遵循 prefers-reduced-motion）。
 */
export function MotionDrawerShell({
  "aria-label": ariaLabel,
  maxWidthClass = "max-w-[1040px]",
  onClose,
  children,
}: {
  "aria-label": string;
  maxWidthClass?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const reduceMotion = useReducedMotion();
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      ) return;
      // ConfirmDialog is portaled; let it handle Escape before closing this drawer.
      if (document.querySelector('[role="alertdialog"]')) return;
      const targetDialog = typeof Element !== "undefined" && event.target instanceof Element
        ? event.target.closest('[role="dialog"][aria-modal="true"]')
        : null;
      if (targetDialog && dialogRef.current && targetDialog !== dialogRef.current) return;
      const openDialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      const topmost = openDialogs[openDialogs.length - 1];
      if (dialogRef.current && topmost && topmost !== dialogRef.current) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  if (!canAnimateInDom()) {
    return (
      <div
        ref={dialogRef}
        className="theme-overlay fixed inset-0 z-50 flex justify-end backdrop-blur-[2px]"
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        onMouseDown={(event) => event.target === event.currentTarget && onClose()}
      >
        <aside className={`theme-drawer flex h-full min-h-0 min-w-0 w-full ${maxWidthClass} flex-col border-l`}>
          {children}
        </aside>
      </div>
    );
  }
  return (
    <motion.div
      ref={dialogRef}
      initial={reduceMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
      className="theme-overlay fixed inset-0 z-50 flex justify-end backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <motion.aside
        initial={reduceMotion ? false : { x: 32, opacity: 0.92 }}
        animate={{ x: 0, opacity: 1 }}
        transition={{ type: "spring", stiffness: 480, damping: 42 }}
        className={`theme-drawer flex h-full min-h-0 min-w-0 w-full ${maxWidthClass} flex-col border-l`}
      >
        {children}
      </motion.aside>
    </motion.div>
  );
}
