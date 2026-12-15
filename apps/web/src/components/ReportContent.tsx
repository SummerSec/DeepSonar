import { useEffect, useState } from "react";
import { Download, FileDown } from "kubai-icons-react";
import { api, AssetReadError } from "../api";
import { MarkdownView } from "../MarkdownView";
import { HistoricalFiles } from "./MessageAttachments";
import { ScrollSpyToc } from "./interactions/ScrollSpyToc";

export function ReportDownloads({ reportId, hasSarif = false }: { reportId: string; hasSarif?: boolean }) {
  const [downloading, setDownloading] = useState<"markdown" | "sarif" | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function download(format: "markdown" | "sarif") {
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
    <button type="button" onClick={() => void download("markdown")} aria-disabled={!!downloading} className="ds-chip-btn">
      <FileDown size={13} trigger="auto" /> {downloading === "markdown" ? "下载中…" : "下载 Markdown"}
    </button>
    {hasSarif && <button type="button" onClick={() => void download("sarif")} aria-disabled={!!downloading} className="ds-chip-btn">
      <Download size={13} trigger="auto" /> {downloading === "sarif" ? "下载中…" : "下载 SARIF"}
    </button>}
    {error && <div role="alert" className="ds-field-error basis-full break-words">{error}</div>}
  </>;
}

export function ReportContent({ reportId, scrollContainer }: { reportId: string; scrollContainer?: HTMLElement | null }) {
  return <>
    <ReportCitations key={`citations-${reportId}`} reportId={reportId} />
    <ReportText key={reportId} reportId={reportId} scrollContainer={scrollContainer} />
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
      .catch((reason) => { if (!controller.signal.aborted) setError(AssetReadError.from(reason)); });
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

function ReportText({ reportId, scrollContainer }: { reportId: string; scrollContainer?: HTMLElement | null }) {
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [error, setError] = useState<AssetReadError | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    api.reportMarkdown(reportId, controller.signal)
      .then(md => { if (!controller.signal.aborted) setMarkdown(md); })
      .catch((reason) => { if (!controller.signal.aborted) setError(AssetReadError.from(reason)); });
    return () => controller.abort();
  }, [reportId, retry]);

  if (error) return <div className="ds-attachment-alert" role="alert">
    {error.message} {error.action === "retry" && <button type="button" className="ds-chip-btn" onClick={() => setRetry(n => n + 1)}>重试读取正文</button>}
  </div>;
  if (markdown === null) return <p className="ds-field-hint" role="status">正在读取报告正文…</p>;
  if (scrollContainer === undefined) return <MarkdownView markdown={markdown} scrollable={false} />;
  const anchorPrefix = `report-${reportId.slice(0, 8)}`;
  const toc = <ScrollSpyToc markdown={markdown} anchorPrefix={anchorPrefix} scrollContainer={scrollContainer} />;
  return (
    <div className="flex min-w-0 flex-col gap-5 lg:flex-row lg:items-start">
      <div className="theme-surface min-w-0 flex-1 rounded-[24px] px-5 py-5 ring-1 sm:px-8 sm:py-7">
        <div className="lg:hidden">{toc}</div>
        <MarkdownView markdown={markdown} scrollable={false} headingAnchorPrefix={anchorPrefix} />
      </div>
      {toc}
    </div>
  );
}
