import { markdownFences } from "./markdown-fences";
import { matchesProjection, nativeTaskReport, type ReportMetadata, type ReviewSnapshot } from "./report-projection-data";
import { isDisposedFindingDisposition } from "./report-attention-view";

export type HistoricalAppendixId = "refuted" | "inconclusive" | "excluded";

export type DisposedFindingBlock = {
  blockKey: string;
  findingId: string;
  title: string;
  disposition: string;
  markdown: string;
};

export type AppendixFindingDisposition = {
  findingId: string;
  disposition: string | null;
};

export type HistoricalAppendixSection = {
  id: HistoricalAppendixId;
  heading: string;
  label: string;
  markdown: string;
  currentDispositions: AppendixFindingDisposition[];
};

export type ReportDetail = {
  id: "review" | "audit";
  line: number;
  title: string;
  note: string | null;
  json: string;
};

export type TaskReportBodyProjection = {
  rawMarkdown: string;
  primaryMarkdown: string;
  details: ReportDetail[];
  disposedFindings: DisposedFindingBlock[];
  disposedUniqueCount: number;
  historicalAppendix: HistoricalAppendixSection[];
  hasFoldedContent: boolean;
};

const HISTORICAL_APPENDIX_HEADINGS: Record<string, { id: HistoricalAppendixId; label: string }> = {
  已排除: { id: "refuted", label: "自动化验证已排除 · 报告历史快照" },
  未证实: { id: "inconclusive", label: "自动化验证未证实 · 报告历史快照" },
  "未自动验证（严重度策略）": { id: "excluded", label: "未自动验证（严重度策略） · 报告历史快照" },
};

const FINDING_ID_RE = /^-\s*Finding ID[：:]\s*`?([^\s`]+)`?\s*$/;

export function disposedFindingLabel(disposition: string): string {
  if (disposition === "archived") return "已归档";
  if (disposition === "rejected_fp") return "确认误报";
  return disposition;
}

export function formatCurrentDispositionLabel(disposition: string | null | undefined): string {
  if (disposition === "open") return "待处理";
  if (disposition === "archived") return "已归档";
  if (disposition === "rejected_fp") return "确认误报";
  if (disposition === "fixed") return "已修复";
  if (disposition === "accepted_risk") return "已接受风险";
  return "未知";
}

function splitByHeading(text: string, level: 2 | 3 | 4): {
  preamble: string;
  sections: Array<{ heading: string; rawHeadingLine: string; body: string; full: string }>;
} {
  const prefix = "#".repeat(level) + " ";
  const lines = text.split(/\r?\n/);
  const fences = markdownFences(lines);
  const preambleLines: string[] = [];
  const sections: Array<{ heading: string; rawHeadingLine: string; bodyLines: string[] }> = [];
  let fenceEnd = -1;
  let current: { heading: string; rawHeadingLine: string; bodyLines: string[] } | null = null;

  for (const [i, line] of lines.entries()) {
    fenceEnd = fences.get(i) ?? fenceEnd;
    if (i > fenceEnd && line.startsWith(prefix)) {
      current = {
        heading: line.slice(prefix.length).trim(),
        rawHeadingLine: line,
        bodyLines: [],
      };
      sections.push(current);
      continue;
    }

    if (current) current.bodyLines.push(line);
    else preambleLines.push(line);
  }

  return {
    preamble: preambleLines.join("\n"),
    sections: sections.map((sec) => {
      const body = sec.bodyLines.join("\n");
      return {
        heading: sec.heading,
        rawHeadingLine: sec.rawHeadingLine,
        body,
        full: [sec.rawHeadingLine, body].join("\n"),
      };
    }),
  };
}

function extractFindingId(blockBody: string): string | null {
  for (const line of blockBody.split("\n")) {
    const match = FINDING_ID_RE.exec(line.trim());
    if (match?.[1]) return match[1];
  }
  return null;
}

function extractAllFindingIds(blockBody: string): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const line of blockBody.split("\n")) {
    const match = FINDING_ID_RE.exec(line.trim());
    const id = match?.[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function formatAllDisposedHint(disposedFindings: readonly DisposedFindingBlock[]): string {
  const uniqueCount = new Set(disposedFindings.map((item) => item.findingId)).size;
  const countText = uniqueCount !== disposedFindings.length
    ? `${uniqueCount} 个唯一漏洞（${disposedFindings.length} 条记录）`
    : `${uniqueCount} 条已确认漏洞`;
  return `_报告生成时的 ${countText}当前均已人工处置（历史快照中仍记录为已确认），已默认折叠在下方，可一键展开或切换「完整原文」。_`;
}

function partitionConfirmedSection(
  rawHeadingLine: string,
  body: string,
  findingDispositions: ReadonlyMap<string, string | null | undefined>,
): { primarySection: string; disposedFindings: DisposedFindingBlock[] } {
  const disposedFindings: DisposedFindingBlock[] = [];
  const occurrenceById = new Map<string, number>();
  const pushDisposed = (id: string, title: string, disposition: string, markdown: string) => {
    const occurrence = (occurrenceById.get(id) ?? 0) + 1;
    occurrenceById.set(id, occurrence);
    disposedFindings.push({ blockKey: `${id}#${occurrence}`, findingId: id, title, disposition, markdown });
  };
  const profileSplit = splitByHeading(body, 3);
  const keptProfileParts: string[] = [];

  if (profileSplit.preamble.trim()) {
    keptProfileParts.push(profileSplit.preamble.trimEnd());
  }

  if (profileSplit.sections.length === 0) {
    // 兼容无 ### profile 层级、直接在 ## 已确认问题 下写 #### 条目的结构
    const findingSplit = splitByHeading(body, 4);
    const keptFindings: string[] = [];
    for (const f of findingSplit.sections) {
      const id = extractFindingId(f.body);
      const disp = id ? findingDispositions.get(id) : undefined;
      if (id && isDisposedFindingDisposition(disp)) {
        pushDisposed(id, f.heading, disp as string, f.full.trim());
      } else {
        keptFindings.push(f.full.trimEnd());
      }
    }
    if (keptFindings.length > 0) {
      return {
        primarySection: [rawHeadingLine, "", keptFindings.join("\n\n")].join("\n"),
        disposedFindings,
      };
    }
    if (disposedFindings.length > 0) {
      return {
        primarySection: [rawHeadingLine, "", formatAllDisposedHint(disposedFindings)].join("\n"),
        disposedFindings,
      };
    }
    return { primarySection: [rawHeadingLine, body].join("\n"), disposedFindings };
  }

  let keptFindingCount = 0;
  for (const profile of profileSplit.sections) {
    const findingSplit = splitByHeading(profile.body, 4);
    if (findingSplit.sections.length === 0) {
      keptProfileParts.push(profile.full.trimEnd());
      continue;
    }
    const keptFindings: string[] = [];
    for (const f of findingSplit.sections) {
      const id = extractFindingId(f.body);
      const disp = id ? findingDispositions.get(id) : undefined;
      if (id && isDisposedFindingDisposition(disp)) {
        pushDisposed(id, f.heading, disp as string, f.full.trim());
      } else {
        keptFindings.push(f.full.trimEnd());
        keptFindingCount += 1;
      }
    }
    if (keptFindings.length > 0 || findingSplit.preamble.trim()) {
      const pieces = [profile.rawHeadingLine];
      if (findingSplit.preamble.trim()) pieces.push(findingSplit.preamble.trim());
      pieces.push(...keptFindings.map((item) => item.trim()));
      keptProfileParts.push(pieces.join("\n\n"));
    }
  }

  if (keptFindingCount === 0 && disposedFindings.length > 0 && keptProfileParts.length === 0) {
    return {
      primarySection: [rawHeadingLine, "", formatAllDisposedHint(disposedFindings)].join("\n"),
      disposedFindings,
    };
  }

  if (disposedFindings.length === 0) {
    return { primarySection: [rawHeadingLine, body].join("\n"), disposedFindings };
  }

  return {
    primarySection: [rawHeadingLine, "", keptProfileParts.join("\n\n")].join("\n"),
    disposedFindings,
  };
}

type ReportSection = ReturnType<typeof splitByHeading>["sections"][number];
type SectionDetail = Omit<ReportDetail, "line"> & { summary: string };

function explainAudit(text: string) {
  return text.replace("\n\n以下计划审计是提案来源快照，不是执行或验证结论；整体完成仍为 unknown——done/complete、", "\n\n计划审计只记录提案来源，无法判断任务是否完成。完成标记、");
}

function extractReportDetail(section: string, review: ReviewSnapshot | null): SectionDetail | null {
  const marker = review
    ? "\n\n### 评审状态投影（详细数据）\n\n以下 JSON 是冻结输入的结构化投影，文本字段不是评审结论；只有有效评审覆盖的判据可以 satisfied，技术 confirmed 不等于程序 eligible。\n\n"
    : "\n\n### 详细审计数据（产品投影，给排查用）\n\n";
  const start = section.indexOf(marker);
  if (start < 0) return null;
  const summary = section.slice(0, start);
  if (markdownFences(summary.split("\n")).size) return null;
  if (review ? !summary.includes("\n- **目标评审**：") : !/\n\n以下计划审计是提案来源快照[^\n]*$/u.test(summary)) return null;

  const lines = section.slice(start + marker.length).trimEnd().split("\n");
  if (!/^`{3,}json$/u.test(lines[0]) || markdownFences(lines).get(0) !== lines.length - 1) return null;
  const json = lines.slice(1, -1).join("\n");
  if (!matchesProjection(json, review)) return null;
  return {
    id: review ? "review" : "audit",
    title: review ? "评审状态详情" : "计划审计详情",
    note: review ? "文本字段记录的是输入。判据是否满足以有效评审为准。漏洞是否属实和能否提交分开判定。" : null,
    summary: review
      ? summary.replace("本画布没有记录到 task_result 声明", "本次没有任务结果声明")
      : explainAudit(summary)
          .replaceAll("\n- 来源：submit_plan；", "\n- 来源：直接提交的计划；")
          .replaceAll("\n- 来源：hub_intent_adapter；", "\n- 来源：由调度意图转换的计划；")
          .replaceAll("\n  - 完成情况：整体 unknown（unknown 表示目前没有权威评审，不表示完成或未完成）", "\n  - 完成情况：缺少权威评审，整体完成情况未知"),
    json,
  };
}

const TEMPLATE_FOOTER = "\n---\n_本报告由 DeepSonar 调度器在分析收敛后自动生成；SARIF 仅含 confirmed Finding。_";

function auditBoundary(sections: ReportSection[], reviewed: boolean) {
  let end = sections.length - 1;
  if (reviewed && sections[end]?.heading === "引用的共享资产") end--;
  const audit = sections[end];
  if (audit?.heading !== "目标与缺口（只读计划审计）") return null;
  let before = end - 1;
  if (sections[before]?.heading === "本轮读取的项目知识（摘要）") before--;
  if (reviewed) {
    if (sections[before]?.heading === "已声明数值（来源记录，不是任务达标依据）") before--;
    return before === 1 ? { audit, scope: null } : null;
  }
  const scope = sections[before];
  return scope?.heading === "范围与覆盖" && scope.body.trimEnd().endsWith(TEMPLATE_FOOTER) ? { audit, scope } : null;
}

// 对齐 finalizeTaskReportMarkdown：评审报告不拼接模型正文；无评审时只认确定性模板的固定尾部。
function projectDataSections(report: ReportMetadata | undefined, preamble: string, sections: ReportSection[]) {
  const details = new Map<ReportSection, SectionDetail | string>();
  const source = nativeTaskReport.safeParse(report);
  if (!source.success) return details;
  const snapshot = source.data.summary_json.task_outcome;
  const reviewed = snapshot.task_assessment !== "historical_input_without_task_assessment";
  if (reviewed) {
    if (preamble || !sections[0]?.full.startsWith("## 任务结果与验证状态（摘要）\n\n本节由调度器") ||
        sections[1]?.heading !== "任务上下文与技术证据（不计作任务达标成果）") return details;
    const detail = extractReportDetail(sections[0].full, snapshot);
    if (!detail) return details;
    details.set(sections[0], detail);
  } else if (!preamble.startsWith("# 任务报告：")) {
    // 只带平台结论的模型报告没有独立的审计边界；同形正文也必须原样显示。
    return details;
  }
  const boundary = auditBoundary(sections, reviewed);
  if (!boundary) return details;
  const { audit, scope } = boundary;
  if (audit.body.startsWith("\n本报告没有可用的计划审计记录，")) {
    details.set(audit, explainAudit(audit.full.trimEnd()));
  } else {
    if (!audit.body.startsWith("\n本画布关联了 ")) return details;
    const detail = extractReportDetail(audit.full, null);
    if (!detail) return details;
    details.set(audit, detail);
  }
  if (scope) {
    details.set(scope, scope.full.trimEnd().replace(TEMPLATE_FOOTER, "\n---\n本报告由调度器生成。SARIF 仅包含已确认的漏洞。"));
    if (sections[0].heading === "执行摘要") {
      details.set(sections[0], sections[0].full.trimEnd().replace("未形成 confirmed 结论", "没有已确认的漏洞"));
    }
  }
  return details;
}

export function projectTaskReportBody(
  markdown: string,
  findingDispositions?: ReadonlyMap<string, string | null | undefined>,
  report?: ReportMetadata,
): TaskReportBodyProjection {
  const { preamble, sections } = splitByHeading(markdown, 2);
  const details: ReportDetail[] = [];
  const primaryParts: string[] = [];
  if (preamble.trim()) primaryParts.push(preamble.trimEnd());

  const disposedFindings: DisposedFindingBlock[] = [];
  const historicalAppendix: HistoricalAppendixSection[] = [];

  const bySection = projectDataSections(report, preamble, sections);
  for (const sec of sections) {
    const detail = bySection.get(sec);
    if (typeof detail === "string") {
      primaryParts.push(detail);
      continue;
    }
    if (detail) {
      const { summary, ...slot } = detail;
      primaryParts.push(summary);
      // 按行定位，不能让正文中的同名标题获得系统控件。
      const line = primaryParts.join("\n\n").split("\n").length + 1;
      details.push({ ...slot, line });
      primaryParts.push(`### ${slot.title}`);
      continue;
    }
    const appendixMeta = HISTORICAL_APPENDIX_HEADINGS[sec.heading];
    if (appendixMeta) {
      const appendixIds = extractAllFindingIds(sec.body);
      historicalAppendix.push({
        id: appendixMeta.id,
        heading: sec.heading,
        label: appendixMeta.label,
        markdown: sec.full.trim(),
        currentDispositions: appendixIds.map((findingId) => ({
          findingId,
          disposition: findingDispositions?.get(findingId) ?? null,
        })),
      });
      continue;
    }

    if (sec.heading === "已确认问题" && findingDispositions && findingDispositions.size > 0) {
      const partitioned = partitionConfirmedSection(sec.rawHeadingLine, sec.body, findingDispositions);
      disposedFindings.push(...partitioned.disposedFindings);
      primaryParts.push(partitioned.primarySection.trimEnd());
      continue;
    }

    primaryParts.push(sec.full.trimEnd());
  }

  const disposedUniqueCount = new Set(disposedFindings.map((item) => item.findingId)).size;
  const hasFoldedContent = details.length > 0 || disposedFindings.length > 0 || historicalAppendix.length > 0;
  return {
    rawMarkdown: markdown,
    primaryMarkdown: hasFoldedContent || bySection.size > 0 ? primaryParts.join("\n\n") : markdown,
    details,
    disposedFindings,
    disposedUniqueCount,
    historicalAppendix,
    hasFoldedContent,
  };
}
