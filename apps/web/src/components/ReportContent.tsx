import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Code, Download, FileCode, FileDown, Globe, Sparkles } from "kubai-icons-react";
import { api, AssetReadError } from "../api";
import { MarkdownView } from "../MarkdownView";
import {
  disposedFindingLabel,
  formatCurrentDispositionLabel,
  projectTaskReportBody,
  type ReportDetail,
} from "../report-body-attention";
import type { ReportMetadata } from "../report-projection-data";
import { formatTime } from "../ui";
import { CopyMorphButton } from "./interactions/CopyMorphButton";
import { SlidingTabPill } from "./interactions/ActionPrimitives";
import { ScrollSpyToc } from "./interactions/ScrollSpyToc";
import { HistoricalFiles } from "./MessageAttachments";
import { OpenUIReportRenderer } from "./openui-report/OpenUIReportRenderer";

type DownloadFormat = "markdown" | "sarif" | "openui" | "html";
type ReportViewMode = "interactive" | "markdown" | "openui";
type MarkdownAttentionMode = "focus" | "full";

export function ReportDownloads({
  reportId,
  hasSarif = false,
  hasOpenUI = false,
  hasHtml = false,
}: {
  reportId: string;
  hasSarif?: boolean;
  hasOpenUI?: boolean;
  hasHtml?: boolean;
}) {
  const [downloading, setDownloading] = useState<DownloadFormat | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function download(format: DownloadFormat) {
    if (downloading) return;
    setError(null);
    setDownloading(format);
    try {
      await api.downloadReport(reportId, format);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "下载失败，请重试。");
    } finally {
      setDownloading(null);
    }
  }
  return <>
    {hasHtml && <button type="button" onClick={() => void download("html")} aria-disabled={!!downloading} className="ds-chip-btn">
      <Globe size={13} trigger="auto" /> {downloading === "html" ? "下载中…" : "下载离线 HTML"}
    </button>}
    {hasOpenUI && <button type="button" onClick={() => void download("openui")} aria-disabled={!!downloading} className="ds-chip-btn">
      <FileCode size={13} trigger="auto" /> {downloading === "openui" ? "下载中…" : "下载 OpenUI"}
    </button>}
    <button type="button" onClick={() => void download("markdown")} aria-disabled={!!downloading} className="ds-chip-btn">
      <FileDown size={13} trigger="auto" /> {downloading === "markdown" ? "下载中…" : "下载 Markdown"}
    </button>
    {hasSarif && <button type="button" onClick={() => void download("sarif")} aria-disabled={!!downloading} className="ds-chip-btn">
      <Download size={13} trigger="auto" /> {downloading === "sarif" ? "下载中…" : "下载 SARIF"}
    </button>}
    {error && <div role="alert" className="ds-field-error basis-full break-words">{error}</div>}
  </>;
}

export function ReportContent({
  reportId,
  scrollContainer,
  hasOpenUI = false,
  openuiSourceKind: _openuiSourceKind = null,
  reportKind,
  taskReport,
  snapshotAt = null,
  findingDispositions,
  onOpenFinding,
  onOpenFact,
}: {
  reportId: string;
  scrollContainer?: HTMLElement | null;
  hasOpenUI?: boolean;
  openuiSourceKind?: "agent" | "deterministic" | null;
  taskReport?: ReportMetadata;
  reportKind?: "task_report" | "finding_report";
  snapshotAt?: string | null;
  findingDispositions?: ReadonlyMap<string, string | null | undefined>;
  onOpenFinding?: (findingId: string) => void;
  onOpenFact?: (factId: string) => void;
}) {
  return <>
    <ReportCitations key={`citations-${reportId}`} reportId={reportId} />
    <ReportBody
      key={reportId}
      reportId={reportId}
      scrollContainer={scrollContainer}
      hasOpenUI={hasOpenUI}
      reportKind={reportKind}
      taskReport={taskReport?.id === reportId ? taskReport : undefined}
      snapshotAt={snapshotAt}
      findingDispositions={findingDispositions}
      onOpenFinding={onOpenFinding}
      onOpenFact={onOpenFact}
    />
  </>;
}

function ReportCitations({ reportId }: { reportId: string }) {
  const [list, setList] = useState<Awaited<ReturnType<typeof api.reportCitations>> | null>(null);
  const [error, setError] = useState<AssetReadError | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    api.reportCitations(reportId, controller.signal)
      .then((value) => { if (!controller.signal.aborted) setList(value); })
      .catch((reason) => {
        if (!controller.signal.aborted) {
          setList(null);
          setError(AssetReadError.from(reason));
        }
      });
    return () => controller.abort();
  }, [reportId, retry]);

  if (error) return <div className="ds-attachment-alert" role="alert">
    {error.message} {error.action === "retry" && <button type="button" className="ds-chip-btn" onClick={() => setRetry(n => n + 1)}>重试读取引用</button>}
  </div>;
  if (!list) return <div className="ds-field-hint" role="status">正在读取引用…</div>;
  if (!list.recorded) return <div className="ds-field-hint">引用版本未记录</div>;
  if (!list.items.length) return null;
  return (
    <section className="mb-2 min-w-0 text-[13px]" aria-label="报告引用的文件">
      <h3 className="font-medium text-[var(--text)]">引用的文件</h3>
      <HistoricalFiles owner={{ reportId }} files={list.items} />
    </section>
  );
}

function ReportDetailToggle({ title, note, json }: ReportDetail) {
  const [open, setOpen] = useState(false);
  return (
    <div className="attn-bucket">
      <button type="button" className="attn-bucket-toggle min-h-11 !-outline-offset-4" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={14} trigger="none" /> : <ChevronRight size={14} trigger="none" />}
        <span className="attn-bucket-title">{title}</span>
        <span className="attn-bucket-hint">原始 JSON</span>
      </button>
      {open && (
        <div className="attn-bucket-body">
          {note && <p className="mb-2 text-[13px]">{note}</p>}
          <pre tabIndex={0} aria-label={`${title}原始 JSON`} className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words font-mono text-[13px] leading-relaxed">{json}</pre>
        </div>
      )}
    </div>
  );
}

function ReportBody({
  reportId,
  scrollContainer,
  hasOpenUI,
  reportKind,
  taskReport,
  snapshotAt,
  findingDispositions,
  onOpenFinding,
  onOpenFact,
}: {
  reportId: string;
  scrollContainer?: HTMLElement | null;
  hasOpenUI: boolean;
  taskReport?: ReportMetadata;
  reportKind?: "task_report" | "finding_report";
  snapshotAt?: string | null;
  findingDispositions?: ReadonlyMap<string, string | null | undefined>;
  onOpenFinding?: (findingId: string) => void;
  onOpenFact?: (factId: string) => void;
}) {
  const [mode, setMode] = useState<ReportViewMode>(hasOpenUI ? "interactive" : "markdown");
  const [attnMode, setAttnMode] = useState<MarkdownAttentionMode>("focus");
  const [disposedBucketOpen, setDisposedBucketOpen] = useState(false);
  const [appendixBucketOpen, setAppendixBucketOpen] = useState(false);
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [mdError, setMdError] = useState<AssetReadError | null>(null);
  const [mdRetry, setMdRetry] = useState(0);

  const [openui, setOpenui] = useState<string | null>(null);
  const [openuiError, setOpenuiError] = useState<AssetReadError | null>(null);
  const [openuiRetry, setOpenuiRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setMdError(null);
    api.reportMarkdown(reportId, controller.signal)
      .then((md) => { if (!controller.signal.aborted) setMarkdown(md); })
      .catch((reason) => {
        if (!controller.signal.aborted) {
          setMarkdown(null);
          setMdError(AssetReadError.from(reason));
        }
      });
    return () => controller.abort();
  }, [reportId, mdRetry]);

  useEffect(() => {
    if (!hasOpenUI) return;
    const controller = new AbortController();
    setOpenuiError(null);
    api.reportOpenUI(reportId, controller.signal)
      .then((src) => { if (!controller.signal.aborted) setOpenui(src); })
      .catch((reason) => {
        if (!controller.signal.aborted) {
          setOpenui(null);
          setOpenuiError(AssetReadError.from(reason));
        }
      });
    return () => controller.abort();
  }, [reportId, hasOpenUI, openuiRetry]);

  const projection = useMemo(
    () => (reportKind === "task_report" && markdown !== null ? projectTaskReportBody(markdown, findingDispositions, taskReport) : null),
    [reportKind, markdown, findingDispositions, taskReport],
  );
  const canFocusMarkdown = Boolean(projection?.hasFoldedContent);
  const isFocused = canFocusMarkdown && attnMode === "focus";
  const displayedMarkdown = attnMode === "focus" && projection ? projection.primaryMarkdown : (markdown ?? "");
  const headingSlots = isFocused && projection
    ? new Map(projection.details.map((detail) => [detail.line, <ReportDetailToggle key={detail.id} {...detail} />]))
    : undefined;

  const foldedParts = projection?.details.map((detail) => detail.title) ?? [];
  if (projection && projection.disposedFindings.length > 0) {
    foldedParts.push(
      projection.disposedFindings.length !== projection.disposedUniqueCount
        ? `当前已人工处置 ${projection.disposedUniqueCount} 个唯一漏洞（${projection.disposedFindings.length} 条记录）`
        : `当前已人工处置 ${projection.disposedUniqueCount} 条`,
    );
  }
  if (projection?.historicalAppendix.length) foldedParts.push(`历史附注 ${projection.historicalAppendix.length} 节`);

  const renderMarkdownAttentionBar = () => {
    if (!canFocusMarkdown || !projection) return null;
    return (
      <div className="rpt-body-attn-bar" role="region" aria-label="报告正文视图">
        <div className="ds-segmented" role="group" aria-label="正文聚焦模式">
          <button
            type="button"
            className="ds-segmented-btn"
            aria-pressed={attnMode === "focus"}
            onClick={() => setAttnMode("focus")}
          >
            聚焦正文
          </button>
          <button
            type="button"
            className="ds-segmented-btn"
            aria-pressed={attnMode === "full"}
            onClick={() => setAttnMode("full")}
          >
            完整原文
          </button>
        </div>
        <div className="rpt-body-attn-summary">
          <span>
            正文为{snapshotAt ? ` ${formatTime(snapshotAt)} ` : ""}冻结的历史快照。
            {projection.disposedFindings.length > 0 && "当前人工处置状态按最新记录折叠。"}
          </span>
          {isFocused && foldedParts.length > 0 && (
            <span className="rpt-body-attn-muted">默认已收起：{foldedParts.join(" · ")}</span>
          )}
        </div>
      </div>
    );
  };

  const renderFoldedBodyBuckets = () => {
    if (!isFocused || !projection) return null;
    return (
      <div className="attn-buckets rpt-body-attn-buckets">
        {projection.disposedFindings.length > 0 && (
          <section className="attn-bucket" aria-label="当前已人工处置的漏洞条目">
            <button
              type="button"
              className="attn-bucket-toggle"
              aria-expanded={disposedBucketOpen}
              onClick={() => setDisposedBucketOpen((open) => !open)}
            >
              {disposedBucketOpen ? <ChevronDown size={14} trigger="none" /> : <ChevronRight size={14} trigger="none" />}
              <span className="attn-bucket-title">当前已人工处置</span>
              <span className="rpt-section-count tabular-nums">{projection.disposedUniqueCount}</span>
              <span className="attn-bucket-hint">
                {projection.disposedFindings.length !== projection.disposedUniqueCount
                  ? `历史报告快照中仍记录为已确认，当前已归档或确认误报（${projection.disposedFindings.length} 条记录）`
                  : "历史报告快照中仍记录为已确认，当前已归档或确认误报"}
              </span>
            </button>
            {disposedBucketOpen && (
              <div className="attn-bucket-body rpt-body-attn-list">
                {projection.disposedFindings.map((item) => (
                  <article key={item.blockKey} className="rpt-body-attn-item">
                    <div className="rpt-body-attn-item-head">
                      <span className="rpt-mini-badge">{disposedFindingLabel(item.disposition)}</span>
                      <span className="rpt-body-attn-item-meta">当前状态 · 快照内仍为已确认</span>
                    </div>
                    <MarkdownView markdown={item.markdown} scrollable={false} />
                  </article>
                ))}
              </div>
            )}
          </section>
        )}
        {projection.historicalAppendix.length > 0 && (
          <section className="attn-bucket" aria-label="报告历史附注章节">
            <button
              type="button"
              className="attn-bucket-toggle"
              aria-expanded={appendixBucketOpen}
              onClick={() => setAppendixBucketOpen((open) => !open)}
            >
              {appendixBucketOpen ? <ChevronDown size={14} trigger="none" /> : <ChevronRight size={14} trigger="none" />}
              <span className="attn-bucket-title">报告历史附注</span>
              <span className="rpt-section-count tabular-nums">{projection.historicalAppendix.length}</span>
              <span className="attn-bucket-hint">报告生成时快照（已排除 / 未证实 / 未自动验证）；当前人工状态单独展示，未知项保持未知，不视为已处理</span>
            </button>
            {appendixBucketOpen && (
              <div className="attn-bucket-body rpt-body-attn-list">
                {projection.historicalAppendix.map((sec) => (
                  <article key={sec.id} className="rpt-body-attn-item">
                    <div className="rpt-body-attn-item-head">
                      <span className="rpt-mini-badge">{sec.label}</span>
                      {sec.currentDispositions.length === 0 ? (
                        <span className="rpt-body-attn-item-meta">当前人工处置：未知</span>
                      ) : (
                        sec.currentDispositions.map((entry) => (
                          <span key={entry.findingId} className="rpt-body-attn-item-meta">
                            {entry.findingId} · 当前人工处置：{formatCurrentDispositionLabel(entry.disposition)}
                          </span>
                        ))
                      )}
                    </div>
                    <MarkdownView markdown={sec.markdown} scrollable={false} />
                  </article>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    );
  };

  const renderMarkdownPane = () => {
    if (mdError) return <div className="ds-attachment-alert" role="alert">
      {mdError.message} {mdError.action === "retry" && <button type="button" className="ds-chip-btn" onClick={() => setMdRetry((n) => n + 1)}>重试读取正文</button>}
    </div>;
    if (markdown === null) return <p className="ds-field-hint" role="status">正在读取报告正文…</p>;
    if (scrollContainer === undefined) {
      return (
        <div className="flex min-w-0 flex-col gap-3">
          {renderMarkdownAttentionBar()}
          <MarkdownView markdown={displayedMarkdown} sourceMarkdown={markdown} scrollable={false} headingSlots={headingSlots} />
          {renderFoldedBodyBuckets()}
        </div>
      );
    }
    const anchorPrefix = `report-${reportId.slice(0, 8)}`;
    const toc = <ScrollSpyToc markdown={displayedMarkdown} anchorPrefix={anchorPrefix} scrollContainer={scrollContainer} />;
    return (
      <div className="flex min-w-0 flex-col gap-4">
        {renderMarkdownAttentionBar()}
        <div className="flex min-w-0 flex-col gap-5 lg:flex-row lg:items-start">
          <div className="openui-report-card min-w-0 flex-1 rounded-[24px] border px-5 py-5 sm:px-8 sm:py-7">
            <div className="lg:hidden">{toc}</div>
            <MarkdownView markdown={displayedMarkdown} sourceMarkdown={markdown} scrollable={false} headingAnchorPrefix={anchorPrefix} headingSlots={headingSlots} />
          </div>
          {toc}
        </div>
        {renderFoldedBodyBuckets()}
      </div>
    );
  };

  if (!hasOpenUI) return renderMarkdownPane();

  const tabs: Array<{ key: ReportViewMode; label: string; icon: typeof Sparkles }> = [
    { key: "interactive", label: "交互报告", icon: Sparkles },
    { key: "markdown", label: "Markdown 原文", icon: FileDown },
    { key: "openui", label: "OpenUI 源码", icon: Code },
  ];
  const layoutId = `report-mode-pill-${reportId}`;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="报告视图模式"
          data-glass="thin"
          className="inline-flex flex-wrap items-center gap-1 rounded-full border p-1"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = mode === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setMode(tab.key)}
                className={`relative inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-medium transition-colors ${
                  active ? "text-[var(--text)]" : "text-[var(--muted)] hover:text-[var(--text)]"
                }`}
              >
                {active && <SlidingTabPill layoutId={layoutId} />}
                <span className="relative z-10 inline-flex items-center gap-1.5">
                  <Icon size={13} trigger="none" />
                  {tab.label}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {mode === "interactive" && (
        <div className="flex min-w-0 flex-col gap-3">
          {openuiError ? (
            <div className="flex min-w-0 flex-col gap-3">
              <div className="ds-attachment-alert flex flex-wrap items-center gap-2" role="alert">
                <span>{openuiError.message} 已切换到 Markdown 正文。</span>
                {openuiError.action === "retry" && (
                  <button type="button" className="ds-chip-btn" onClick={() => setOpenuiRetry((n) => n + 1)}>
                    重试加载交互视图
                  </button>
                )}
              </div>
              {renderMarkdownPane()}
            </div>
          ) : openui === null ? (
            <p className="ds-field-hint" role="status">正在加载交互报告…</p>
          ) : (
            <OpenUIReportRenderer
              source={openui}
              fallbackMarkdown={renderMarkdownPane()}
              header={canFocusMarkdown && (
                <div className="rpt-body-attn-bar" role="note" aria-label="交互式报告视图范围">
                  <div className="rpt-body-attn-summary">
                    <span>交互式报告显示完整快照。聚焦正文默认收起：{foldedParts.join(" · ")}</span>
                  </div>
                  <button type="button" className="ds-chip-btn" onClick={() => { setAttnMode("focus"); setMode("markdown"); }}>
                    切换到 Markdown 聚焦视图
                  </button>
                </div>
              )}
              onOpenFinding={onOpenFinding}
              onOpenFact={onOpenFact}
            />
          )}
        </div>
      )}

      {mode === "markdown" && renderMarkdownPane()}

      {mode === "openui" && (
        openuiError ? (
          <div className="ds-attachment-alert" role="alert">
            {openuiError.message}
            {openuiError.action === "retry" && (
              <button type="button" className="ds-chip-btn ml-2" onClick={() => setOpenuiRetry((n) => n + 1)}>
                重试读取源码
              </button>
            )}
          </div>
        ) : openui === null ? (
          <p className="ds-field-hint" role="status">正在读取 OpenUI 源码…</p>
        ) : (
          <div className="openui-report-card min-w-0 rounded-[20px] border p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="font-mono text-[11px]" style={{ color: "var(--muted)" }}>
                report.openui · {openui.length} 字符
              </span>
              <CopyMorphButton text={openui} label="复制源码" ariaLabel="复制 OpenUI 源码" />
            </div>
            <pre
              className="theme-input-surface max-h-[65vh] overflow-auto whitespace-pre-wrap break-words rounded-xl border p-4 font-mono text-[12px] leading-relaxed"
              style={{ borderColor: "var(--line)", color: "var(--text)" }}
            >
              {openui}
            </pre>
          </div>
        )
      )}
    </div>
  );
}
