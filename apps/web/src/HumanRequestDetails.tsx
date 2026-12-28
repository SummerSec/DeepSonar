import type { HumanRequestGuidance } from "@deepsonar/shared-types";
import { OpenUIHumanRequestBriefRenderer } from "./components/openui-human/OpenUIHumanRequestBriefRenderer";

export function HumanRequestDetails({
  reason,
  guidance,
  guidanceStatus,
  detailStatus,
  detailVersionMatches,
  detailError,
  subjectKind,
  defaultOpen = false,
  onRetry,
}: {
  reason: string;
  guidance: HumanRequestGuidance | null;
  guidanceStatus: "loading" | "error" | "available" | "missing";
  detailStatus: "loading" | "error" | "loaded";
  detailVersionMatches: boolean;
  detailError?: string;
  subjectKind?: string | null;
  defaultOpen?: boolean;
  onRetry?: () => void;
}) {
  const fullReasonLoaded = detailStatus === "loaded";

  return (
    <div className="mt-2 space-y-2 text-[12px] leading-5 text-[var(--muted)]">
      {detailStatus === "loading" && <p role="status">正在读取完整请求内容；当前仅显示最多 500 字的原因摘要。</p>}
      {detailStatus === "error" && (
        <p role="alert" className="text-[var(--badge-warn)]">
          完整请求读取失败{detailError ? `：${detailError}` : ""}；当前仅显示最多 500 字的原因摘要。
          {onRetry && <button type="button" className="ml-2 underline underline-offset-2" onClick={onRetry}>重试读取</button>}
        </p>
      )}
      {fullReasonLoaded && !detailVersionMatches && (
        <p role="status" className="text-[var(--badge-warn)]">请求详情版本与画布摘要不同，暂不允许按旧关联回复；等待列表同步最新状态。</p>
      )}
      {guidanceStatus === "missing" && <p>此请求未提供完整操作指引。</p>}
      {guidanceStatus === "error" && <p>尚未读取到完整操作指引。</p>}
      {guidanceStatus === "loading" && <p>正在读取完整操作指引。</p>}
      <details open={defaultOpen || undefined}>
        <summary className="cursor-pointer text-[12px] text-[var(--muted)] hover:text-[var(--text)]">
          {fullReasonLoaded ? "查看请求原文（未经核验）" : "查看请求摘要（未经核验，最多 500 字）"}
        </summary>
        <blockquote className="mt-2 border-l-2 border-[var(--line-strong)] pl-3">
          <OpenUIHumanRequestBriefRenderer
            reason={reason}
            guidance={guidance}
            subjectKind={subjectKind}
          />
        </blockquote>
      </details>
    </div>
  );
}
