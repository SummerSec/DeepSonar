import { validateOpenUIReportSource } from "@deepsonar/shared-types";
import { Renderer, type OpenUIError } from "@openuidev/react-lang";
import { TriangleAlert } from "kubai-icons-react";
import { Component, useCallback, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { writeClipboard } from "../../clipboard";
import { MarkdownView } from "../../MarkdownView";
import { openuiReportWebLibrary } from "./library";

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class OpenUIRenderBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-w-0 flex-col gap-3">
          <div className="ds-attachment-alert flex items-start gap-2" role="alert">
            <TriangleAlert size={15} trigger="none" className="mt-0.5 shrink-0" />
            <span className="break-words">
              交互报告渲染异常，已切换到 Markdown 正文。
              {this.state.message ? `（${this.state.message}）` : ""}
            </span>
          </div>
          {this.props.fallback}
        </div>
      );
    }
    return this.props.children;
  }
}

export interface OpenUIReportRendererProps {
  source: string;
  fallbackMarkdown?: string | ReactElement | null;
  header?: ReactNode;
  onOpenFinding?: (findingId: string) => void;
  onOpenFact?: (factId: string) => void;
}

/**
 * 安全渲染 OpenUI 声明式报告：
 * - 先经共享 validator 校验组件白名单与根节点；
 * - 动作严格限制为只读导航/复制（open_finding / open_fact / copy_text）；
 * - 任意校验失败、解析错误或运行时异常均自动降级为 Markdown 正文，严禁白屏。
 */
export function OpenUIReportRenderer({
  source,
  fallbackMarkdown,
  header,
  onOpenFinding,
  onOpenFact,
}: OpenUIReportRendererProps) {
  const [fatalError, setFatalError] = useState<string | null>(null);

  const validation = useMemo(() => validateOpenUIReportSource(source), [source]);

  const handleError = useCallback((errors: OpenUIError[]) => {
    const fatal = errors.find((err) => err.severity !== "warning");
    if (fatal) setFatalError(fatal.message || fatal.code || "未知解析错误");
    else setFatalError(null);
  }, []);

  const handleAction = useCallback(
    (event: { type?: string; params?: Record<string, unknown> }) => {
      const actionType = event?.type;
      const params = event?.params ?? {};
      if (actionType === "open_finding" && typeof params.findingId === "string" && params.findingId) {
        onOpenFinding?.(params.findingId);
        return;
      }
      if (actionType === "open_fact" && typeof params.factId === "string" && params.factId) {
        onOpenFact?.(params.factId);
        return;
      }
      if (actionType === "copy_text" && typeof params.text === "string") {
        void writeClipboard(params.text).catch(() => undefined);
      }
    },
    [onOpenFinding, onOpenFact],
  );

  const fallbackNode = typeof fallbackMarkdown === "string" && fallbackMarkdown ? (
    <MarkdownView markdown={fallbackMarkdown} scrollable={false} />
  ) : fallbackMarkdown || (
    <p className="ds-field-hint">当前未获取到可回退的 Markdown 原文，请切换到「Markdown 原文」重试。</p>
  );

  if (!validation.ok) {
    const detail = validation.errors.slice(0, 3).map((err) => err.message).join("；");
    return (
      <div className="flex min-w-0 flex-col gap-3">
        <div className="ds-attachment-alert flex items-start gap-2" role="alert">
          <TriangleAlert size={15} trigger="none" className="mt-0.5 shrink-0" />
          <span className="break-words">
            交互报告格式校验未通过，已切换到 Markdown 正文。{detail ? `（${detail}）` : ""}
          </span>
        </div>
        {fallbackNode}
      </div>
    );
  }

  if (fatalError) {
    return (
      <div className="flex min-w-0 flex-col gap-3">
        <div className="ds-attachment-alert flex items-start gap-2" role="alert">
          <TriangleAlert size={15} trigger="none" className="mt-0.5 shrink-0" />
          <span className="break-words">交互报告解析失败，已切换到 Markdown 正文。（{fatalError}）</span>
        </div>
        {fallbackNode}
      </div>
    );
  }

  return (
    <OpenUIRenderBoundary key={source.slice(0, 64) + source.length} fallback={fallbackNode}>
      {header}
      <Renderer
        response={source}
        library={openuiReportWebLibrary}
        onAction={handleAction}
        onError={handleError}
      />
    </OpenUIRenderBoundary>
  );
}
