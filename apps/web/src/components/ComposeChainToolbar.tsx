import { GitMerge } from "kubai-icons-react";
import {
  isComposeChainSelectionValid,
  MAX_COMPOSE_CHAIN_SEEDS,
  MIN_COMPOSE_CHAIN_SEEDS,
} from "../composeTaskModel";

export interface ComposeChainToolbarProps {
  selectedCount: number;
  selectableCount: number;
  allSelectableChecked: boolean;
  onToggleAll: () => void;
  onClear?: () => void;
  onLaunchChain: () => void;
  onLaunchCompose?: () => void;
  disabled?: boolean;
  selectAllLabel?: string;
}

/**
 * 显式按需串链组合入口工具条：
 * - 仅由具备 tasks:write 与 findings:read 权限的调用方渲染；
 * - 勾选 2–8 条符合 COMPOSE_SEED_DISPOSITIONS 的发现后可点击「发起串链组合任务」；
 * - 只跳转并预填 compose 表单，绝不自动触发执行。
 */
export function ComposeChainToolbar({
  selectedCount,
  selectableCount,
  allSelectableChecked,
  onToggleAll,
  onClear,
  onLaunchChain,
  onLaunchCompose,
  disabled = false,
  selectAllLabel = `选择当前可代入发现（最多 ${MAX_COMPOSE_CHAIN_SEEDS} 条，含未确认）`,
}: ComposeChainToolbarProps) {
  const chainReady = !disabled && isComposeChainSelectionValid(selectedCount);
  const composeReady = !disabled && selectedCount >= 1 && selectedCount <= MAX_COMPOSE_CHAIN_SEEDS;
  const chainHint = selectedCount === 0
    ? `勾选 ${MIN_COMPOSE_CHAIN_SEEDS}–${MAX_COMPOSE_CHAIN_SEEDS} 条可代入发现后可发起串链组合任务`
    : selectedCount < MIN_COMPOSE_CHAIN_SEEDS
      ? `还需再选 ${MIN_COMPOSE_CHAIN_SEEDS - selectedCount} 条可代入发现才可发起串链组合任务`
      : `已选 ${selectedCount} 条发现，点击后将预填组合任务表单，不会自动执行`;

  return (
    <div
      className="theme-divider mb-4 flex flex-wrap items-center justify-between gap-2.5 border-y py-2.5"
      role="region"
      aria-label="显式串链组合任务操作栏"
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--muted)]">
          <input
            type="checkbox"
            checked={selectableCount > 0 && allSelectableChecked}
            disabled={selectableCount === 0}
            onChange={onToggleAll}
            className="accent-[var(--accent)] disabled:opacity-40"
          />
          <span>{selectAllLabel}</span>
        </label>
        <span className="ds-pill font-mono text-[11px] tabular-nums">
          {selectedCount} / {MAX_COMPOSE_CHAIN_SEEDS}
        </span>
        <span className="text-[11px] text-[var(--muted)]">{chainHint}</span>
        {onClear && selectedCount > 0 && (
          <button
            type="button"
            onClick={onClear}
            className="ds-field-link text-[11px]"
          >
            清空勾选
          </button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {onLaunchCompose && (
          <button
            type="button"
            disabled={!composeReady}
            onClick={onLaunchCompose}
            className="theme-surface inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-[12px] font-medium text-[var(--text)] ring-1 hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <GitMerge size={14} trigger="auto" />
            用这些开组合任务
          </button>
        )}
        <button
          type="button"
          disabled={!chainReady}
          onClick={onLaunchChain}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-2 text-[12px] font-medium text-[var(--bg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <GitMerge size={14} trigger="auto" />
          发起串链组合任务
        </button>
      </div>
    </div>
  );
}
