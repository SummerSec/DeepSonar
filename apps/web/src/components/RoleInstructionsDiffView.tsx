import { useMemo, useState } from "react";
import {
  DEFAULT_DIFF_CONTEXT_LINES,
  buildCollapsedDiffBlocks,
  buildSplitDiffBlocks,
  type RoleInstructionDiffLine,
  type RoleInstructionDiffSummary,
} from "../role-instructions-diff";

export interface RoleInstructionsDiffViewProps {
  title: string;
  beforeLabel: string;
  afterLabel: string;
  lines: RoleInstructionDiffLine[];
  summary: RoleInstructionDiffSummary;
  unavailableReason?: string | null;
  defaultMode?: "unified" | "split";
}

function lineAriaLabel(line: RoleInstructionDiffLine): string {
  if (line.kind === "add") return `新增第 ${line.afterLine ?? "?"} 行`;
  if (line.kind === "remove") return `移除第 ${line.beforeLine ?? "?"} 行`;
  return `未改动第 ${line.beforeLine ?? line.afterLine ?? "?"} 行`;
}

function markerSymbol(kind: RoleInstructionDiffLine["kind"]): string {
  if (kind === "add") return "+";
  if (kind === "remove") return "−";
  return " ";
}

function SplitCell({
  line,
  side,
}: {
  line: RoleInstructionDiffLine | null;
  side: "left" | "right";
}) {
  if (!line) {
    return (
      <div className="role-diff-split-cell is-empty" aria-hidden="true">
        <span className="role-diff-num" />
        <span className="role-diff-gutter" />
        <span className="role-diff-text" />
      </div>
    );
  }
  const lineNumber = side === "left" ? line.beforeLine : line.afterLine;
  const marker = line.kind === "equal" ? " " : markerSymbol(line.kind);
  return (
    <div
      className={`role-diff-split-cell is-${line.kind}`}
      aria-label={lineAriaLabel(line)}
    >
      <span className="role-diff-num" aria-hidden="true">{lineNumber ?? ""}</span>
      <span className="role-diff-gutter" aria-hidden="true">{marker}</span>
      <span className="role-diff-text">{line.text || " "}</span>
    </div>
  );
}

export function RoleInstructionsDiffView({
  title,
  beforeLabel,
  afterLabel,
  lines,
  summary,
  unavailableReason = null,
  defaultMode = "unified",
}: RoleInstructionsDiffViewProps) {
  const [viewMode, setViewMode] = useState<"unified" | "split">(defaultMode);
  const [expandedBlockIds, setExpandedBlockIds] = useState<Set<string>>(() => new Set());

  const hasChanges = summary.added > 0 || summary.removed > 0;

  // 用于统计当前存在的可折叠块 ID（不传入 expandedBlockIds）
  const collapsibleBlockIds = useMemo(() => {
    if (unavailableReason || !hasChanges) return [];
    return buildCollapsedDiffBlocks(lines, { contextLines: DEFAULT_DIFF_CONTEXT_LINES })
      .filter((block): block is Extract<typeof block, { type: "collapsed" }> => block.type === "collapsed")
      .map((block) => block.id);
  }, [unavailableReason, hasChanges, lines]);

  const allExpanded = collapsibleBlockIds.length > 0
    && collapsibleBlockIds.every((id) => expandedBlockIds.has(id));

  const unifiedBlocks = useMemo(
    () => (unavailableReason || !hasChanges
      ? []
      : buildCollapsedDiffBlocks(lines, {
        contextLines: DEFAULT_DIFF_CONTEXT_LINES,
        expandedBlockIds,
      })),
    [unavailableReason, hasChanges, lines, expandedBlockIds],
  );

  const splitBlocks = useMemo(
    () => (unavailableReason || !hasChanges || viewMode !== "split"
      ? []
      : buildSplitDiffBlocks(lines, {
        contextLines: DEFAULT_DIFF_CONTEXT_LINES,
        expandedBlockIds,
      })),
    [unavailableReason, hasChanges, viewMode, lines, expandedBlockIds],
  );

  const expandBlock = (id: string) => {
    setExpandedBlockIds((current) => {
      const next = new Set(current);
      next.add(id);
      return next;
    });
  };

  const toggleExpandAll = () => {
    if (allExpanded) {
      setExpandedBlockIds(new Set());
      return;
    }
    setExpandedBlockIds(new Set(collapsibleBlockIds));
  };

  return (
    <div className="role-diff-panel" role="region" aria-label={`${title}（只读）`}>
      <div className="role-diff-header">
        <div className="role-diff-meta">
          <div className="role-diff-title-row">
            <strong className="role-diff-title">{title}</strong>
            {!unavailableReason && (
              <span
                className="role-diff-stats"
                aria-label={`新增 ${summary.added} 行，移除 ${summary.removed} 行`}
              >
                <span className="role-diff-stat-add">+{summary.added}</span>
                <span className="role-diff-stat-remove">−{summary.removed}</span>
              </span>
            )}
          </div>
          <div className="role-diff-versions">
            <span>{beforeLabel}</span>
            <span aria-hidden="true">→</span>
            <span>{afterLabel}</span>
          </div>
        </div>

        {!unavailableReason && hasChanges && (
          <div className="role-diff-toolbar">
            {collapsibleBlockIds.length > 0 && (
              <button
                type="button"
                className="role-inline-btn"
                onClick={toggleExpandAll}
              >
                {allExpanded ? "折叠未改动行" : "展开全部隐藏行"}
              </button>
            )}
            <div className="role-diff-mode-switch" role="group" aria-label="差异展示模式">
              <button
                type="button"
                aria-pressed={viewMode === "unified"}
                className={`role-diff-mode-btn${viewMode === "unified" ? " is-active" : ""}`}
                onClick={() => setViewMode("unified")}
              >
                统一视图
              </button>
              <button
                type="button"
                aria-pressed={viewMode === "split"}
                className={`role-diff-mode-btn${viewMode === "split" ? " is-active" : ""}`}
                onClick={() => setViewMode("split")}
              >
                分栏视图
              </button>
            </div>
          </div>
        )}
      </div>

      {unavailableReason ? (
        <div className="role-diff-unavailable" role="note">
          {unavailableReason}
        </div>
      ) : !hasChanges ? (
        <p className="role-diff-empty">两个版本内容完全一致，无文本差异。</p>
      ) : (
        <>
          {summary.truncated && (
            <div className="role-diff-notice">文本较长，已切换为分段对比视图（只读）。</div>
          )}

          {viewMode === "unified" ? (
            <div className="role-diff-unified-scroll">
              <div className="role-diff-unified" role="table" aria-label="统一差异视图">
                {unifiedBlocks.map((block) => {
                  if (block.type === "collapsed") {
                    return (
                      <div key={block.id} className="role-diff-fold-row" role="row">
                        <button
                          type="button"
                          className="role-diff-fold-btn"
                          onClick={() => expandBlock(block.id)}
                        >
                          展开隐藏的 {block.hiddenCount} 行未改动内容
                        </button>
                      </div>
                    );
                  }
                  const { line, index } = block;
                  return (
                    <div
                      key={`${index}-${line.beforeLine ?? "x"}-${line.afterLine ?? "y"}`}
                      className={`role-diff-line is-${line.kind}`}
                      role="row"
                      aria-label={lineAriaLabel(line)}
                    >
                      <span className="role-diff-num" aria-hidden="true">{line.beforeLine ?? ""}</span>
                      <span className="role-diff-num" aria-hidden="true">{line.afterLine ?? ""}</span>
                      <span className="role-diff-gutter" aria-hidden="true">{markerSymbol(line.kind)}</span>
                      <span className="role-diff-text">{line.text || " "}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="role-diff-split-scroll">
              <div className="role-diff-split" role="table" aria-label="分栏差异视图">
                <div className="role-diff-split-head" role="row">
                  <div className="role-diff-split-head-cell" role="columnheader">{beforeLabel}</div>
                  <div className="role-diff-split-head-cell" role="columnheader">{afterLabel}</div>
                </div>
                {splitBlocks.map((block) => {
                  if (block.type === "collapsed") {
                    return (
                      <div key={block.id} className="role-diff-fold-row" role="row">
                        <button
                          type="button"
                          className="role-diff-fold-btn"
                          onClick={() => expandBlock(block.id)}
                        >
                          展开隐藏的 {block.hiddenCount} 行未改动内容
                        </button>
                      </div>
                    );
                  }
                  return (
                    <div key={`split-${block.index}`} className="role-diff-split-row" role="row">
                      <SplitCell line={block.row.left} side="left" />
                      <SplitCell line={block.row.right} side="right" />
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
