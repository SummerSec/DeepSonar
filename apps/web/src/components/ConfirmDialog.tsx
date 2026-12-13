import { WarningCircle, X } from "@phosphor-icons/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export interface ConfirmDialogOptions {
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "danger";
  /** 高危不可逆操作启用二步解锁，防止习惯性误点。 */
  requireTwoStep?: boolean;
  twoStepHint?: string;
  signal?: AbortSignal;
}

type PendingConfirmation = ConfirmDialogOptions & {
  resolve: (confirmed: boolean) => void;
  returnFocus: HTMLElement | null;
};

const ConfirmDialogContext = createContext<((options: ConfirmDialogOptions) => Promise<boolean>) | null>(null);

export function ConfirmDialogProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<PendingConfirmation | null>(null);
  const [armed, setArmed] = useState(false);
  const pendingRef = useRef<PendingConfirmation | null>(null);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const armButtonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  const finish = useCallback((confirmed: boolean) => {
    const current = pendingRef.current;
    if (!current) return;
    pendingRef.current = null;
    setArmed(false);
    setPending(null);
    current.resolve(confirmed);
    window.setTimeout(() => current.returnFocus?.focus(), 0);
  }, []);

  const confirm = useCallback((options: ConfirmDialogOptions) => new Promise<boolean>((resolve) => {
    if (options.signal?.aborted) { resolve(false); return; }
    if (pendingRef.current) pendingRef.current.resolve(false);
    const onAbort = () => { if (pendingRef.current === next) finish(false); };
    const next: PendingConfirmation = {
      ...options,
      resolve: value => {
        options.signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      returnFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    pendingRef.current = next;
    setArmed(false);
    setPending(next);
  }), [finish]);

  useEffect(() => {
    if (!pending) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (pending.requireTwoStep) armButtonRef.current?.focus();
    else confirmButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      finish(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [finish, pending]);

  return (
    <ConfirmDialogContext.Provider value={confirm}>
      {children}
      {pending && createPortal(
        <div
          className="theme-overlay fixed inset-0 z-[90] grid place-items-center p-4 backdrop-blur-[3px]"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) finish(false);
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
            className="theme-drawer flex max-h-[calc(100dvh-2rem)] min-w-0 w-full max-w-[440px] flex-col overflow-y-auto overscroll-contain rounded-lg border border-[var(--line-strong)] shadow-2xl"
          >
            <div className="theme-drawer-header flex items-start gap-3 border-b px-5 py-4">
              <span className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full ${pending.tone === "danger" ? "bg-red-500/10 text-red-300" : "bg-acc-500/10 text-acc-300"}`}>
                <WarningCircle size={18} weight="fill" />
              </span>
              <div className="min-w-0 flex-1">
                <h2 id={titleId} className="break-words text-[15px] font-medium text-zinc-100">{pending.title}</h2>
                <p id={descriptionId} className="mt-1 break-words whitespace-pre-line text-[12px] leading-5 text-zinc-500">
                  {pending.description}
                </p>
                {pending.requireTwoStep && (
                  <div className={`ds-danger-arm${armed ? " is-armed" : ""}`}>
                    <span className="text-[11px] leading-4 text-[var(--text)]">
                      {pending.twoStepHint ?? "此操作不可恢复。先解锁再执行确认。"}
                    </span>
                    <button
                      ref={armButtonRef}
                      type="button"
                      aria-pressed={armed}
                      onClick={() => setArmed((current) => !current)}
                      className="ds-danger-arm-switch shrink-0"
                    >
                      {armed ? "已解锁" : "步骤 1：解锁"}
                    </button>
                  </div>
                )}
              </div>
              <button
                type="button"
                title="关闭"
                aria-label="关闭确认对话框"
                onClick={() => finish(false)}
                className="flex size-8 shrink-0 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/[.05] hover:text-zinc-200"
              >
                <X size={16} />
              </button>
            </div>
            <div className="flex shrink-0 flex-wrap justify-end gap-2 px-5 py-4">
              <button
                type="button"
                onClick={() => finish(false)}
                className="min-h-9 break-words rounded-md border border-[var(--line)] px-4 text-[12px] text-zinc-300 transition-colors hover:bg-white/[.04]"
              >
                {pending.cancelLabel ?? "取消"}
              </button>
              <button
                ref={confirmButtonRef}
                type="button"
                disabled={Boolean(pending.requireTwoStep && !armed)}
                onClick={() => finish(true)}
                className={`min-h-9 break-words rounded-md px-4 text-[12px] font-medium text-white transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${pending.tone === "danger" ? "bg-red-600 hover:bg-red-500" : "bg-acc-500 hover:bg-acc-400"}`}
              >
                {pending.requireTwoStep ? `步骤 2：${pending.confirmLabel ?? "确认"}` : (pending.confirmLabel ?? "确认")}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </ConfirmDialogContext.Provider>
  );
}

export function useConfirmDialog() {
  const confirm = useContext(ConfirmDialogContext);
  if (!confirm) throw new Error("useConfirmDialog must be used within ConfirmDialogProvider");
  return confirm;
}
