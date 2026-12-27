import {
  OPENUI_REPORT_MAX_BYTES,
  type DeliverySummaryResponse,
  type OpenUIReportVerdict,
} from "@deepsonar/shared-types";
import { BASELINE_STATUS_META, CITATION_SOURCE_LABELS, DELIVERY_VERDICT_META } from "../delivery-automation/delivery-automation-model";
import { openuiQuote, serializeOpenUIObject, truncateOpenUIText, utf8ByteLength } from "./openui-lang-encode";

const MAX_MATRIX_ROWS = 60;
const MAX_REMEDIATION_ITEMS = 30;

function formatExpectedBaseline(item: DeliverySummaryResponse["items"][number]): string {
  if (!item.expected_baseline.declared) return "未声明基线";
  return [
    item.expected_baseline.object_key ?? item.expected_baseline.target_asset_id ?? "未限定对象",
    item.expected_baseline.target_version ?? "",
  ].filter(Boolean).join(" · ");
}

function formatActualCitation(item: DeliverySummaryResponse["items"][number], assetsReadable: boolean): string {
  if (!assetsReadable) return "未获 assets:read 授权";
  if (!item.actual_citation.version_label) return "无固定版本引用";
  return [
    item.actual_citation.logical_key ?? item.actual_citation.asset_id ?? "未绑定资产",
    item.actual_citation.version_label,
    item.actual_citation.source ? `(${CITATION_SOURCE_LABELS[item.actual_citation.source] ?? item.actual_citation.source})` : "",
  ].filter(Boolean).join(" ");
}

function resolveVerdict(summary: DeliverySummaryResponse): OpenUIReportVerdict {
  const { counts } = summary;
  if (counts.total_tasks === 0) return summary.truncated ? "needs_review" : "clean";
  const hasActiveBlocker = summary.shared_blockers.some((g) => g.platform_status === "active");
  const mismatchTotal = counts.baseline_version_mismatch + counts.baseline_object_mismatch;
  const unverifiedTotal = counts.baseline_unverified_missing_version + counts.baseline_unverified_missing_baseline;
  if (hasActiveBlocker || mismatchTotal > 0 || counts.shared_blocker_still_blocked_tasks > 0) return "high";
  if (
    counts.verdict_needs_human > 0
    || counts.verdict_not_satisfied > 0
    || unverifiedTotal > 0
    || counts.verdict_insufficient_evidence > 0
  ) {
    return "needs_review";
  }
  if (counts.period_compliant === counts.total_tasks) return summary.truncated ? "needs_review" : "clean";
  return "low";
}

function resolveVerdictLabel(summary: DeliverySummaryResponse): string {
  const { counts } = summary;
  if (counts.total_tasks === 0) {
    return summary.truncated ? "已读取范围内未找到匹配任务" : "暂无活跃任务";
  }
  const hasActiveBlocker = summary.shared_blockers.some((g) => g.platform_status === "active");
  const mismatchTotal = counts.baseline_version_mismatch + counts.baseline_object_mismatch;
  const unverifiedTotal = counts.baseline_unverified_missing_version + counts.baseline_unverified_missing_baseline;
  if (hasActiveBlocker || mismatchTotal > 0 || counts.shared_blocker_still_blocked_tasks > 0) {
    return "存在阻塞或基线不符";
  }
  if (counts.verdict_needs_human > 0) return "待人工复核";
  if (counts.verdict_not_satisfied > 0) return "交付判据未满足";
  if (unverifiedTotal > 0) return "材料未核实";
  if (counts.verdict_insufficient_evidence > 0) return "材料已匹配 · 证据不足";
  if (counts.verdict_in_progress > 0 || counts.period_compliant < counts.total_tasks) {
    return "材料已匹配 · 验收进行中";
  }
  return summary.truncated ? "已读取的任务均达标（结果已截断）" : "本期基线达标";
}

interface RemediationEntry {
  priority: "p0" | "p1" | "p2";
  title: string;
  target: string;
  action: string;
}

function collectRemediationEntries(summary: DeliverySummaryResponse): RemediationEntry[] {
  const p0: RemediationEntry[] = [];
  const p1: RemediationEntry[] = [];
  const p2: RemediationEntry[] = [];

  for (const group of summary.shared_blockers) {
    if (group.still_blocked_count > 0) {
      p0.push({
        priority: "p0",
        title: `跟进滞留阻塞：${group.cause_label}`,
        target: `${group.still_blocked_count} 项仍受阻任务`,
        action: group.platform_status === "active"
          ? "平台受阻中，恢复后核对任务。"
          : "平台已恢复，核对滞留任务。",
      });
    }
  }

  for (const item of summary.items) {
    if (item.baseline_status === "version_mismatch" || item.baseline_status === "object_mismatch") {
      p0.push({
        priority: "p0",
        title: truncateOpenUIText(`基线不符：${item.title}`, 90),
        target: item.delivery_batch || item.canvas_id.slice(0, 8),
        action: truncateOpenUIText(item.baseline_reason || "核对本期基线与实际引用版本差异。", 180),
      });
    } else if (item.delivery_verdict === "needs_human") {
      p1.push({
        priority: "p1",
        title: truncateOpenUIText(`待人工决定：${item.title}`, 90),
        target: item.delivery_batch || item.canvas_id.slice(0, 8),
        action: truncateOpenUIText(item.needs_human_reason || item.verdict_reason || "打开任务工作台补充决策。", 180),
      });
    } else if (
      item.baseline_status === "unverified_missing_version"
      || item.baseline_status === "unverified_missing_baseline"
      || item.delivery_verdict === "insufficient_evidence"
    ) {
      p2.push({
        priority: "p2",
        title: truncateOpenUIText(`补充材料或证据：${item.title}`, 90),
        target: item.delivery_batch || item.canvas_id.slice(0, 8),
        action: truncateOpenUIText(item.verdict_reason || item.baseline_reason || "补齐版本引用或独立验收证据。", 180),
      });
    }
  }

  return [...p0, ...p1, ...p2].slice(0, MAX_REMEDIATION_ITEMS);
}

function collectMissingScopes(sourceAccess: DeliverySummaryResponse["source_access"]): string[] {
  const missingScopes: string[] = [];
  if (!sourceAccess.assets_readable) missingScopes.push("共享资产与版本引用（assets:read）");
  if (!sourceAccess.findings_readable) missingScopes.push("Finding 验证来源（findings:read）");
  if (!sourceAccess.platform_ops_readable) missingScopes.push("平台级共同阻塞状态");
  return missingScopes;
}

export function buildDeliverySummaryMarkdown(summary: DeliverySummaryResponse): string {
  const { counts } = summary;
  const mismatchTotal = counts.baseline_version_mismatch + counts.baseline_object_mismatch;
  const unverifiedTotal = counts.baseline_unverified_missing_version + counts.baseline_unverified_missing_baseline;
  const missingScopes = collectMissingScopes(summary.source_access);
  const lines: string[] = [
    `# 项目交付核对简报${summary.scope.delivery_batch ? `（批次 ${summary.scope.delivery_batch}）` : ""}`,
    "",
    `- **生成时间**：${summary.generated_at}`,
    `- **总体结论**：${resolveVerdictLabel(summary)}`,
    `- **任务总数**：${counts.total_tasks}${summary.truncated ? "（已达单次只读扫描上限，仅覆盖已读取范围）" : ""}`,
    `- **符合基线且已验收**：${counts.period_compliant}`,
    `- **版本或对象不符**：${mismatchTotal}`,
    `- **待人工决定**：${counts.verdict_needs_human}`,
    `- **材料未核实**：${unverifiedTotal}`,
    `- **平台阻塞仍滞留**：${counts.shared_blocker_still_blocked_tasks}`,
  ];
  if (missingScopes.length > 0) {
    lines.push(`- **来源权限受限**：未授权来源已跳过：${missingScopes.join("、")}。`);
  }
  if (summary.items.length > 0) {
    lines.push("", "## 逐任务基线与判据对照", "", "| 任务 | 批次 | 本期基线 | 实际引用 | 材料核对 | 交付判据 |", "| --- | --- | --- | --- | --- | --- |");
    for (const item of summary.items.slice(0, MAX_MATRIX_ROWS)) {
      lines.push(
        `| ${item.title} | ${item.delivery_batch ?? "—"} | ${formatExpectedBaseline(item)} | ${formatActualCitation(item, summary.source_access.assets_readable)} | ${BASELINE_STATUS_META[item.baseline_status].label} | ${DELIVERY_VERDICT_META[item.delivery_verdict].label} |`,
      );
    }
  }
  const fixes = collectRemediationEntries(summary);
  if (fixes.length > 0) {
    lines.push("", "## 优先处理与收口清单", "");
    for (const fix of fixes) {
      lines.push(`- **[${fix.priority.toUpperCase()}] ${fix.title}**（${fix.target}）：${fix.action}`);
    }
  }
  return lines.join("\n");
}

function buildSourceWithLimits(
  summary: DeliverySummaryResponse,
  rowLimit: number,
  fixLimit: number,
): string {
  const { counts, source_access: sourceAccess } = summary;
  const mismatchTotal = counts.baseline_version_mismatch + counts.baseline_object_mismatch;
  const unverifiedTotal = counts.baseline_unverified_missing_version + counts.baseline_unverified_missing_baseline;
  const verdict = resolveVerdict(summary);

  const lines: string[] = [];
  const sectionRefs: string[] = ["metrics"];

  const metrics = [
    serializeOpenUIObject([
      ["label", openuiQuote("符合基线且已验收")],
      ["value", openuiQuote(String(counts.period_compliant))],
      ["tone", openuiQuote(counts.period_compliant > 0 ? "success" : "neutral")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("版本或对象不符")],
      ["value", openuiQuote(String(mismatchTotal))],
      ["tone", openuiQuote(mismatchTotal > 0 ? "danger" : "neutral")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("待人工决定")],
      ["value", openuiQuote(String(counts.verdict_needs_human))],
      ["tone", openuiQuote(counts.verdict_needs_human > 0 ? "warn" : "neutral")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("材料未核实")],
      ["value", openuiQuote(String(unverifiedTotal))],
      ["tone", openuiQuote(unverifiedTotal > 0 ? "warn" : "neutral")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("平台阻塞仍滞留")],
      ["value", openuiQuote(String(counts.shared_blocker_still_blocked_tasks))],
      ["tone", openuiQuote(counts.shared_blocker_still_blocked_tasks > 0 ? "danger" : "neutral")],
    ]),
  ];
  lines.push(`metrics = MetricGrid([${metrics.join(", ")}])`);

  const missingScopes = collectMissingScopes(sourceAccess);
  if (missingScopes.length > 0) {
    lines.push(
      `scopeNotice = Callout("info", ${openuiQuote("来源权限范围受限")}, ${openuiQuote(`未授权来源已跳过：${missingScopes.join("、")}。`)})`,
    );
    sectionRefs.push("scopeNotice");
  }

  if (summary.shared_blockers.length > 0) {
    const activeCount = summary.shared_blockers.filter((g) => g.platform_status === "active").length;
    const tone = activeCount > 0 ? "danger" : counts.shared_blocker_still_blocked_tasks > 0 ? "warn" : "success";
    const body = summary.shared_blockers
      .slice(0, 5)
      .map((g) => `${g.cause_label}（${g.platform_status === "active" ? "平台当前受阻" : "平台服务已恢复"}：仍滞留 ${g.still_blocked_count}，已推进 ${g.resumed_count}）`)
      .join("；");
    lines.push(
      `blockerNotice = Callout(${openuiQuote(tone)}, ${openuiQuote(`共同平台阻塞归并（${summary.shared_blockers.length} 类）`)}, ${openuiQuote(truncateOpenUIText(body, 320))})`,
    );
    sectionRefs.push("blockerNotice");
  }

  const rows = summary.items.slice(0, rowLimit).map((item) => [
    truncateOpenUIText(item.title, 48),
    item.delivery_batch ?? "—",
    truncateOpenUIText(formatExpectedBaseline(item), 48),
    truncateOpenUIText(formatActualCitation(item, sourceAccess.assets_readable), 48),
    BASELINE_STATUS_META[item.baseline_status].label,
    DELIVERY_VERDICT_META[item.delivery_verdict].label,
  ]);
  if (summary.items.length === 0) {
    lines.push(
      summary.truncated
        ? `emptyNotice = Callout("warn", ${openuiQuote("已读取范围内未找到匹配任务")}, ${openuiQuote("已达单次只读扫描上限，当前筛选结果可能不完整。请缩小批次、关键词或状态范围后核对。")})`
        : `emptyNotice = Callout("info", ${openuiQuote("当前筛选范围内无交付任务")}, ${openuiQuote("清空筛选条件，或前往任务工作台创建任务。")})`,
    );
    sectionRefs.push("emptyNotice");
  }
  if (rows.length > 0) {
    const cols = ["任务", "批次", "本期基线", "实际引用", "材料核对", "交付判据"];
    const serializedRows = rows.map((row) => `[${row.map((cell) => openuiQuote(cell)).join(", ")}]`);
    const caption = rows.length < summary.items.length
      ? `展示前 ${rows.length} / ${summary.items.length} 项任务对照。`
      : `共 ${rows.length} 项任务对照。`;
    lines.push(
      `matrix = EvidenceMatrix(${openuiQuote("基线与判据对照表")}, [${cols.map(openuiQuote).join(", ")}], [${serializedRows.join(", ")}], ${openuiQuote(caption)})`,
    );
    lines.push(
      `matrixSec = Section(${openuiQuote("逐任务基线与判据对照")}, ${openuiQuote(`${rows.length} 项`)}, true, [matrix])`,
    );
    sectionRefs.push("matrixSec");
  }

  const fixes = collectRemediationEntries(summary).slice(0, fixLimit);
  if (fixes.length > 0) {
    const serializedFixes = fixes.map((fix) =>
      serializeOpenUIObject([
        ["priority", openuiQuote(fix.priority)],
        ["title", openuiQuote(truncateOpenUIText(fix.title, 90))],
        ["target", openuiQuote(truncateOpenUIText(fix.target, 60))],
        ["action", openuiQuote(truncateOpenUIText(fix.action, 180))],
      ]),
    );
    lines.push(
      `fixes = RemediationChecklist(${openuiQuote("收口行动项")}, [${serializedFixes.join(", ")}])`,
    );
    lines.push(
      `fixSec = Section(${openuiQuote("优先处理与收口清单")}, ${openuiQuote(`${fixes.length} 项`)}, true, [fixes])`,
    );
    sectionRefs.push("fixSec");
  }

  const title = summary.scope.delivery_batch
    ? `项目交付核对简报 · ${summary.scope.delivery_batch}`
    : "项目交付核对简报";
  const subtitle = `生成时间 ${summary.generated_at.slice(0, 19).replace("T", " ")}${summary.truncated ? " · 已达单次只读扫描上限" : ""}`;
  const execSummary = summary.truncated
    ? `当前筛选展示 ${counts.total_tasks} 项任务（已截断），其中 ${counts.period_compliant} 项符合基线且已验收。`
    : `当前筛选共 ${counts.total_tasks} 项任务，其中 ${counts.period_compliant} 项符合基线且已验收。`;

  const verdictLabel = resolveVerdictLabel(summary);
  const rootLine = `root = ReportDocument(${openuiQuote(truncateOpenUIText(title, 120))}, ${openuiQuote(subtitle)}, ${openuiQuote(verdict)}, ${openuiQuote(execSummary)}, [${sectionRefs.join(", ")}], ${openuiQuote(verdictLabel)})`;
  return [rootLine, ...lines].join("\n");
}

export function buildDeliverySummaryOpenUI(summary: DeliverySummaryResponse): string {
  const full = buildSourceWithLimits(summary, MAX_MATRIX_ROWS, MAX_REMEDIATION_ITEMS);
  if (utf8ByteLength(full) <= OPENUI_REPORT_MAX_BYTES) return full;
  for (const [rowLimit, fixLimit] of [[30, 20], [15, 10], [5, 5], [0, 5]] as const) {
    const candidate = buildSourceWithLimits(summary, rowLimit, fixLimit);
    if (utf8ByteLength(candidate) <= OPENUI_REPORT_MAX_BYTES) return candidate;
  }
  return buildSourceWithLimits(summary, 0, 0);
}
