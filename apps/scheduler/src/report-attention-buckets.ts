import {
  isDismissedOrArchivedFinding,
  meetsMinVerifySeverity,
  type ReportInput,
  type ReportInputFinding,
} from "./report-attention-types.js";
export type { FindingAttentionBucket } from "@deepsonar/shared-types";

export interface PartitionedReportFindings {
  confirmed: ReportInputFinding[];
  needsHuman: ReportInputFinding[];
  inconclusive: ReportInputFinding[];
  refuted: ReportInputFinding[];
  excluded: ReportInputFinding[];
  excludedOrArchived: ReportInputFinding[];
}

/**
 * 按 #2011 阶段 1 三互斥口径切分任务报告发现：
 * - excludedOrArchived：已驳回（refuted/false_positive）、归档（archived）或确认误报（rejected_fp）；
 * - excluded：未驳回/归档但低于所属项目有效 minVerifySeverity（或被标记为 below_min_verify_severity）；
 * - confirmed / needsHuman / inconclusive：达标活跃项，仅这三类在报告正文展开。
 */
export function partitionReportFindings(
  items: readonly ReportInputFinding[],
  minVerifySeverity: string,
): PartitionedReportFindings {
  const confirmed: ReportInputFinding[] = [];
  const needsHuman: ReportInputFinding[] = [];
  const inconclusive: ReportInputFinding[] = [];
  const refuted: ReportInputFinding[] = [];
  const excluded: ReportInputFinding[] = [];
  const excludedOrArchived: ReportInputFinding[] = [];

  for (const item of items) {
    if (isDismissedOrArchivedFinding(item)) {
      excludedOrArchived.push(item);
      if (item.verify_status === "refuted") refuted.push(item);
      continue;
    }
    const belowThreshold =
      item.verification_policy?.eligibility === "below_min_verify_severity"
      || !meetsMinVerifySeverity(item.severity, minVerifySeverity);
    if (belowThreshold) {
      excluded.push(item);
      continue;
    }
    if (item.verify_status === "confirmed") confirmed.push(item);
    else if (item.verify_status === "needs_human") needsHuman.push(item);
    else if (item.verify_status === "inconclusive") inconclusive.push(item);
  }

  return { confirmed, needsHuman, inconclusive, refuted, excluded, excludedOrArchived };
}

function compactFindingLine(f: ReportInputFinding): string {
  const sev = f.severity ?? "未评分";
  const status = f.verify_status || "unknown";
  const disp = f.disposition && f.disposition !== "open" ? ` / ${f.disposition}` : "";
  return `- [${sev}] ${f.title}（\`${f.id}\`，${status}${disp}）`;
}

/** 生成文末紧凑附录：折叠展示低于门槛原语及已驳回/归档/确认误报记录，避免正文展开噪音。 */
export function renderTaskReportAppendix(input: Pick<ReportInput, "excluded_findings" | "excluded_or_archived_findings" | "refuted_findings">): string[] {
  const excluded = input.excluded_findings ?? [];
  const dismissed = input.excluded_or_archived_findings ?? input.refuted_findings ?? [];
  if (excluded.length === 0 && dismissed.length === 0) return [];

  const lines: string[] = ["## 附录：未展开记录汇总", ""];
  if (excluded.length > 0) {
    lines.push(`<details><summary>低于门槛的原语（${excluded.length} 条）</summary>`, "");
    for (const f of excluded) lines.push(compactFindingLine(f));
    lines.push("", "</details>", "");
  }
  if (dismissed.length > 0) {
    lines.push(`<details><summary>已驳回 / 归档 / 确认误报（${dismissed.length} 条）</summary>`, "");
    for (const f of dismissed) lines.push(compactFindingLine(f));
    lines.push("", "</details>", "");
  }
  return lines;
}

/** 剥离模型正文中可能自写且不完整的同名附录节，避免与平台权威附录重复。 */
export function stripUntrustedTaskReportAppendix(markdown: string): string {
  return markdown.replace(/(?:^|\r?\n)## 附录：未展开记录汇总[ \t]*(?:\r?\n|$)[\s\S]*?(?=\r?\n## |\s*$)/gu, "").trim();
}

/** 构造执行摘要中的次级计数短句（仅在存在次级项时补充）。 */
export function formatReportSecondarySummarySuffix(stats: {
  excluded_count?: number;
  excluded_or_archived_count?: number;
}): string {
  const parts: string[] = [];
  if ((stats.excluded_count ?? 0) > 0) parts.push(`低于门槛原语 ${stats.excluded_count} 条`);
  if ((stats.excluded_or_archived_count ?? 0) > 0) parts.push(`已驳回 / 归档 / 确认误报 ${stats.excluded_or_archived_count} 条`);
  return parts.length > 0 ? ` 另收存${parts.join("、")}，详见文末附录。` : "";
}
