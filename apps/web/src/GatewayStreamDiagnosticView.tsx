export interface GatewayStreamFailureDiagnostic {
  match_status: "matched" | "unknown";
  attempt_id: string;
  effect_id: string | null;
  request_no: number | null;
  workload: "main" | "observational_memory" | "unknown";
  http_status: number | null;
  gateway_reason: string;
  category: "upstream_queue_reported" | "upstream_error" | "stream_truncated" | "malformed_json" | "other_stream_diagnostic" | "unknown";
  protocol: string | null;
  sse: boolean | null;
  observed_bytes: number | null;
  scanned_frames: number | null;
  final_usage_seen: boolean | null;
  stopped_early: boolean | null;
  effect_status: string | null;
  ledger_settlement_status: string | null;
  client_error_category: "malformed_sse_json" | "compaction_failed" | "runner_error" | "none";
  observed_at: string | null;
  unmatched_reason?: "no_attempt_gateway_request" | "no_matching_gateway_diagnostic" | "ambiguous_gateway_diagnostic";
}

const CATEGORY_LABELS: Record<GatewayStreamFailureDiagnostic["category"], string> = {
  upstream_queue_reported: "上游提示排队，执行情况未知",
  upstream_error: "上游报错",
  stream_truncated: "流截断",
  malformed_json: "非法 JSON",
  other_stream_diagnostic: "其他流异常",
  unknown: "未知",
};

const CLIENT_ERROR_LABELS: Record<GatewayStreamFailureDiagnostic["client_error_category"], string> = {
  malformed_sse_json: "客户端 SSE JSON 解析失败",
  compaction_failed: "客户端上下文压缩失败",
  runner_error: "客户端运行错误",
  none: "无客户端错误文本",
};

const UNMATCHED_LABELS: Record<NonNullable<GatewayStreamFailureDiagnostic["unmatched_reason"]>, string> = {
  no_attempt_gateway_request: "无法确认当前执行的末次主请求",
  no_matching_gateway_diagnostic: "末次主请求未匹配到网关流诊断",
  ambiguous_gateway_diagnostic: "末次主请求的身份或网关诊断记录存在冲突",
};

const WORKLOAD_LABELS: Record<GatewayStreamFailureDiagnostic["workload"], string> = {
  main: "主会话",
  observational_memory: "观察记忆",
  unknown: "未知",
};

export function GatewayStreamDiagnosticView({ diagnostic }: { diagnostic?: GatewayStreamFailureDiagnostic | null }) {
  if (!diagnostic) return null;
  const matched = diagnostic.match_status === "matched";
  const categoryLabel = matched ? CATEGORY_LABELS[diagnostic.category] : CATEGORY_LABELS.unknown;
  const clientLabel = CLIENT_ERROR_LABELS[diagnostic.client_error_category];
  const unmatchedLabel = diagnostic.unmatched_reason ? UNMATCHED_LABELS[diagnostic.unmatched_reason] : "无法唯一匹配当前执行的末次主请求";

  return (
    <details className="theme-surface rounded-xl px-4 py-3 text-[12px] text-zinc-400 ring-1">
      <summary className="cursor-pointer font-mono text-[11px] text-zinc-300">
        网关流诊断 · {categoryLabel}（{matched ? diagnostic.gateway_reason : "unknown"}）
      </summary>
      <div className="mt-2 space-y-1.5 break-all">
        <p className="text-zinc-300">
          {matched
            ? `已唯一关联当前执行的${diagnostic.workload === "main" ? "末次主请求" : "模型请求"}。${categoryLabel}（${diagnostic.gateway_reason}）。`
            : `关联状态：未知（${unmatchedLabel}）。不挪用其他请求的诊断原因。`}
        </p>
        <p>客户端错误类别：{clientLabel}（{diagnostic.client_error_category}）</p>
        {matched && (
          <>
            <p>
              工作负载：{WORKLOAD_LABELS[diagnostic.workload]} · 协议：{diagnostic.protocol ?? "未记录"}
              {diagnostic.sse === true ? "（SSE）" : diagnostic.sse === false ? "（非 SSE）" : ""}
              {diagnostic.http_status !== null ? ` · 网关收到 HTTP ${diagnostic.http_status}` : ""}
              {diagnostic.request_no !== null ? ` · 第 ${diagnostic.request_no} 次请求` : ""}
            </p>
            <p>
              脱敏计数：{diagnostic.observed_bytes !== null ? `观测 ${diagnostic.observed_bytes} 字节` : "观测字节未记录"}
              {" · "}
              {diagnostic.scanned_frames !== null ? `扫描 ${diagnostic.scanned_frames} 帧` : "扫描帧数未记录"}
              {" · "}
              {diagnostic.final_usage_seen === null
                ? "终态用量未记录"
                : diagnostic.final_usage_seen ? "终态用量已观测" : "终态用量未观测"}
              {" · "}
              {diagnostic.stopped_early === null
                ? "扫描停止状态未记录"
                : diagnostic.stopped_early ? "提前中止扫描" : "扫描至流结束"}
            </p>
          </>
        )}
        <p>
          Attempt {diagnostic.attempt_id}
          {diagnostic.effect_id ? ` · Effect ${diagnostic.effect_id}` : ""}
          {diagnostic.effect_status ? ` · 效果 ${diagnostic.effect_status}` : ""}
          {diagnostic.ledger_settlement_status ? ` · 账本 ${diagnostic.ledger_settlement_status}` : ""}
        </p>
        {diagnostic.observed_at && <p>观测时间：{diagnostic.observed_at}</p>}
        <p className="text-[11px] text-zinc-500">
          仅作只读脱敏关联诊断，不含响应正文，不推断任务失败根因，也不触发自动重放。
        </p>
      </div>
    </details>
  );
}
