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

export type TaskReportBodyProjection = {
  rawMarkdown: string;
  primaryMarkdown: string;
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
  const lines = text.split("\n");
  const preambleLines: string[] = [];
  const sections: Array<{ heading: string; rawHeadingLine: string; bodyLines: string[] }> = [];
  let activeFence: { char: "`" | "~"; len: number } | null = null;
  let current: { heading: string; rawHeadingLine: string; bodyLines: string[] } | null = null;

  for (const line of lines) {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch && line.length - trimmed.length <= 3) {
      const marker = fenceMatch[1];
      const char = marker[0] as "`" | "~";
      if (!activeFence) {
        activeFence = { char, len: marker.length };
      } else if (activeFence.char === char && marker.length >= activeFence.len && trimmed.slice(marker.length).trim() === "") {
        activeFence = null;
      }
    }

    if (!activeFence && line.startsWith(prefix)) {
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

export function projectTaskReportBody(
  markdown: string,
  findingDispositions?: ReadonlyMap<string, string | null | undefined>,
): TaskReportBodyProjection {
  const { preamble, sections } = splitByHeading(markdown, 2);
  if (sections.length === 0) {
    return {
      rawMarkdown: markdown,
      primaryMarkdown: markdown,
      disposedFindings: [],
      disposedUniqueCount: 0,
      historicalAppendix: [],
      hasFoldedContent: false,
    };
  }

  const primaryParts: string[] = [];
  if (preamble.trim()) primaryParts.push(preamble.trimEnd());

  const disposedFindings: DisposedFindingBlock[] = [];
  const historicalAppendix: HistoricalAppendixSection[] = [];

  for (const sec of sections) {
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
  const hasFoldedContent = disposedFindings.length > 0 || historicalAppendix.length > 0;
  return {
    rawMarkdown: markdown,
    primaryMarkdown: hasFoldedContent ? primaryParts.join("\n\n") : markdown,
    disposedFindings,
    disposedUniqueCount,
    historicalAppendix,
    hasFoldedContent,
  };
}
