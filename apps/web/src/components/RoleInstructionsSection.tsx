import { CaretDown } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { MarkdownView } from "../MarkdownView";
import {
  composePreviewInstructions,
  computeLineDiff,
  normalizeLineEndings,
  type RoleInstructionDiffLine,
} from "../role-instructions-diff";
import { HelpTip } from "../ui";

function DiffView({ lines, truncated }: { lines: RoleInstructionDiffLine[]; truncated: boolean }) {
  if (lines.length === 0) {
    return <p className="role-diff-empty">无文本差异。</p>;
  }
  return (
    <div className="role-diff-panel" role="region" aria-label="文本差异对比">
      {truncated && (
        <div className="role-diff-notice">文本较长，已切换为分段对比视图。</div>
      )}
      <pre className="role-diff-pre">
        {lines.map((line, index) => (
          <div key={`${index}-${line.beforeLine ?? "x"}-${line.afterLine ?? "y"}`} className={`role-diff-line is-${line.kind}`}>
            <span className="role-diff-gutter">
              {line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "}
            </span>
            <span className="role-diff-text">{line.text || " "}</span>
          </div>
        ))}
      </pre>
    </div>
  );
}

export interface RoleInstructionsSectionProps {
  isBuiltin: boolean;
  isProjectOverride: boolean;
  mode: "append" | "replace";
  markdown: string;
  builtinMarkdown: string | null;
  acknowledgedBuiltinMarkdown: string | null;
  baseLayerMarkdown: string | null;
  baselineStatus?: "current" | "updated" | "unacknowledged";
  hasBuiltinUpdate: boolean;
  actionBusy?: boolean;
  actionError?: string | null;
  canManageBaselineActions: boolean;
  alwaysOpen?: boolean;
  onModeChange: (mode: "append" | "replace") => void;
  onMarkdownChange: (value: string) => void;
  onAcknowledgeBuiltin?: () => Promise<void> | void;
  onResetInstructions?: () => Promise<void> | void;
}

export function RoleInstructionsSection({
  isBuiltin,
  isProjectOverride,
  mode,
  markdown,
  builtinMarkdown,
  acknowledgedBuiltinMarkdown,
  baseLayerMarkdown,
  baselineStatus,
  hasBuiltinUpdate,
  actionBusy = false,
  actionError = null,
  canManageBaselineActions,
  alwaysOpen = false,
  onModeChange,
  onMarkdownChange,
  onAcknowledgeBuiltin,
  onResetInstructions,
}: RoleInstructionsSectionProps) {
  const [confirmReset, setConfirmReset] = useState(false);
  const [baselineOpen, setBaselineOpen] = useState(false);
  const [baselineDiffOpen, setBaselineDiffOpen] = useState(false);
  const [effectiveDiffOpen, setEffectiveDiffOpen] = useState(false);
  const [effectivePreviewOpen, setEffectivePreviewOpen] = useState(false);

  const showBuiltinUi = isBuiltin && typeof builtinMarkdown === "string" && builtinMarkdown.length > 0;
  const effectiveStatus: "current" | "updated" | "unacknowledged" =
    baselineStatus ?? (hasBuiltinUpdate ? "updated" : "current");
  const showBanner = showBuiltinUi && effectiveStatus !== "current";
  const isUnacknowledged = effectiveStatus === "unacknowledged";
  const effectiveBase = isProjectOverride
    ? (baseLayerMarkdown ?? builtinMarkdown ?? "")
    : (builtinMarkdown ?? "");
  const effectivePreview = useMemo(
    () => composePreviewInstructions(effectiveBase, mode, markdown),
    [effectiveBase, mode, markdown],
  );
  const baselineChanged = showBuiltinUi
    && effectiveStatus !== "unacknowledged"
    && typeof acknowledgedBuiltinMarkdown === "string"
    && normalizeLineEndings(acknowledgedBuiltinMarkdown).trim() !== normalizeLineEndings(builtinMarkdown).trim();
  const baselineDiff = useMemo(
    () => (baselineDiffOpen && baselineChanged
      ? computeLineDiff(acknowledgedBuiltinMarkdown, builtinMarkdown)
      : null),
    [baselineDiffOpen, baselineChanged, acknowledgedBuiltinMarkdown, builtinMarkdown],
  );
  const blankReplaceWarning = showBuiltinUi && mode === "replace" && markdown.trim().length === 0;
  const hasCustomContent = mode === "replace" || markdown.trim().length > 0;
  const effectiveDiff = useMemo(
    () => (effectiveDiffOpen && showBuiltinUi && hasCustomContent
      ? computeLineDiff(effectiveBase, effectivePreview)
      : null),
    [effectiveDiffOpen, showBuiltinUi, hasCustomContent, effectiveBase, effectivePreview],
  );

  const body = (
    <div className="role-config-instructions-body space-y-3">
        {showBanner && (
          <div className="role-baseline-banner" role="status">
            <div className="min-w-0 flex-1">
              <strong>{isUnacknowledged ? "历史基线未确认" : "内置基线有更新"}</strong>
              <p>
                {isUnacknowledged
                  ? "当前自定义指令缺少历史内置基线确认记录，无法自动判定是否滞后于当前内置基线；请核对只读基线后按需标记已知悉。"
                  : "平台内置提示词已更新，当前自定义内容保持不变。"}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {!isUnacknowledged && baselineChanged && (
                <button
                  type="button"
                  className="role-inline-btn"
                  onClick={() => setBaselineDiffOpen((open) => !open)}
                >
                  {baselineDiffOpen ? "收起基线差异" : "查看基线差异"}
                </button>
              )}
              {canManageBaselineActions && onAcknowledgeBuiltin && (
                <button
                  type="button"
                  className="role-inline-btn is-accent"
                  disabled={actionBusy}
                  onClick={() => void onAcknowledgeBuiltin()}
                >
                  {actionBusy ? "处理中…" : "标记已知悉"}
                </button>
              )}
            </div>
          </div>
        )}

        {showBuiltinUi && baselineChanged && baselineDiffOpen && baselineDiff && (
          <div className="space-y-1.5">
            <div className="role-diff-caption">
              内置基线变化（新增 {baselineDiff.summary.added} 行，移除 {baselineDiff.summary.removed} 行）
            </div>
            <DiffView lines={baselineDiff.lines} truncated={baselineDiff.summary.truncated} />
          </div>
        )}

        {showBuiltinUi && (
          <div className="role-baseline-box">
            <button
              type="button"
              className="role-baseline-toggle"
              aria-expanded={baselineOpen}
              onClick={() => setBaselineOpen((open) => !open)}
            >
              <span>{isProjectOverride ? "继承基准（只读，含内置与全局层）" : "只读内置基线"}</span>
              <span className="role-baseline-toggle-meta">
                {baselineOpen ? "收起" : `展开预览 · ${effectiveBase.length} 字`}
              </span>
            </button>
            {baselineOpen && (
              <pre className="role-baseline-pre">{effectiveBase}</pre>
            )}
          </div>
        )}

        {showBuiltinUi && (
          <div className="space-y-2">
            <div className="role-mode-bar" role="group" aria-label="提示词叠加模式">
              <button
                type="button"
                aria-pressed={mode === "append"}
                className={`role-mode-btn${mode === "append" ? " is-active" : ""}`}
                onClick={() => onModeChange("append")}
              >
                追加到基准后
              </button>
              <button
                type="button"
                aria-pressed={mode === "replace"}
                className={`role-mode-btn${mode === "replace" ? " is-active" : ""}`}
                onClick={() => onModeChange("replace")}
              >
                替换基准
              </button>
              {mode === "replace" && builtinMarkdown && (
                <button
                  type="button"
                  className="role-inline-btn ml-auto"
                  onClick={() => onMarkdownChange(builtinMarkdown)}
                >
                  载入当前内置基线作为起点
                </button>
              )}
            </div>
            {blankReplaceWarning && (
              <p className="role-inline-error" role="alert">
                替换模式下正文不能为空。请填写自定义内容，或点击「载入当前内置基线作为起点」，或切回「追加到基准后」。
              </p>
            )}
          </div>
        )}

        <MarkdownView
          markdown={markdown}
          editable
          onChange={onMarkdownChange}
          rows={showBuiltinUi ? 9 : 12}
          placeholder={showBuiltinUi
            ? (mode === "append"
              ? "留空即直接使用当前内置基线；填写后将在基准末尾追加。支持 Markdown。"
              : "替换模式下将仅使用此处填写的全文。支持 Markdown。")
            : "每个任务会冻结并生成角色指令文件；请填写长期稳定的职责与方法。支持 Markdown。"}
          className="rounded-xl border border-ink-700 bg-ink-850/50 p-2.5"
        />

        {showBuiltinUi && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="role-inline-btn"
              aria-expanded={effectivePreviewOpen}
              onClick={() => setEffectivePreviewOpen((open) => !open)}
            >
              {effectivePreviewOpen ? "收起最终生效预览" : "查看最终生效预览"}
            </button>
            {hasCustomContent && (
              <button
                type="button"
                className="role-inline-btn"
                aria-expanded={effectiveDiffOpen}
                onClick={() => setEffectiveDiffOpen((open) => !open)}
              >
                {effectiveDiffOpen ? "收起生效差异" : "对比基准与当前生效"}
              </button>
            )}
            {baselineChanged && !hasBuiltinUpdate && (
              <button
                type="button"
                className="role-inline-btn"
                onClick={() => setBaselineDiffOpen((open) => !open)}
              >
                {baselineDiffOpen ? "收起基线差异" : "查看基线差异"}
              </button>
            )}
            {canManageBaselineActions && onResetInstructions && hasCustomContent && !confirmReset && (
              <button
                type="button"
                className="role-inline-btn is-danger ml-auto"
                disabled={actionBusy}
                onClick={() => setConfirmReset(true)}
              >
                重置为内置默认
              </button>
            )}
          </div>
        )}

        {showBuiltinUi && confirmReset && (
          <div className="role-reset-confirm" role="alertdialog" aria-label="确认重置提示词">
            <p>仅重置提示词层并清空当前自定义内容，平台工具、模块和模型偏好均会保留。</p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="role-inline-btn is-danger"
                disabled={actionBusy}
                onClick={async () => {
                  await onResetInstructions?.();
                  setConfirmReset(false);
                }}
              >
                {actionBusy ? "重置中…" : "确认重置"}
              </button>
              <button
                type="button"
                className="role-inline-btn"
                disabled={actionBusy}
                onClick={() => setConfirmReset(false)}
              >
                取消
              </button>
            </div>
          </div>
        )}

        {showBuiltinUi && hasCustomContent && effectiveDiffOpen && effectiveDiff && (
          <div className="space-y-1.5">
            <div className="role-diff-caption">
              当前基准 vs 生效指令（新增 {effectiveDiff.summary.added} 行，移除 {effectiveDiff.summary.removed} 行）
            </div>
            <DiffView lines={effectiveDiff.lines} truncated={effectiveDiff.summary.truncated} />
          </div>
        )}

        {showBuiltinUi && effectivePreviewOpen && (
          <div className="role-preview-panel" aria-label="最终生效预览">
            <div className="role-diff-caption">最终生效预览（{effectivePreview.length} 字）</div>
            <pre className="role-baseline-pre">{effectivePreview || "（空）"}</pre>
          </div>
        )}

        {actionError && (
          <p className="role-inline-error" role="alert">{actionError}</p>
        )}
      </div>
  );

  if (alwaysOpen) {
    return (
      <div className="role-config-instructions is-always-open">
        {body}
      </div>
    );
  }

  return (
    <details className="role-config-instructions" open={showBanner || hasCustomContent || !showBuiltinUi}>
      <summary className="role-config-instructions-summary">
        <span className="role-config-instructions-title">
          Worker 长期指令
          <HelpTip>
            平台会自动补充工作区、输入说明、运行时清单、可用工具与边界契约；此处维护角色长期职责与方法。
          </HelpTip>
        </span>
        <small>
          {showBuiltinUi
            ? (effectiveStatus === "updated"
              ? "内置基线有更新 · "
              : effectiveStatus === "unacknowledged"
                ? "历史基线未确认 · "
                : "") + (hasCustomContent ? (mode === "replace" ? "已替换" : "已追加") : "使用内置默认")
            : (markdown.trim() ? `${markdown.trim().length} 字` : "未填写")}
        </small>
        <CaretDown size={14} />
      </summary>
      {body}
    </details>
  );
}
