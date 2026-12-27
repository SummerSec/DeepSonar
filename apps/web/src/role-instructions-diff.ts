export type DiffLineKind = "equal" | "remove" | "add";

export interface RoleInstructionDiffLine {
  kind: DiffLineKind;
  text: string;
  beforeLine: number | null;
  afterLine: number | null;
}

export interface RoleInstructionDiffSummary {
  added: number;
  removed: number;
  unchanged: number;
  truncated: boolean;
}

const MAX_LCS_CELLS = 250_000;

export function normalizeLineEndings(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n/g, "\n");
}

function splitLines(value: string): string[] {
  const normalized = normalizeLineEndings(value);
  return normalized.length === 0 ? [] : normalized.split("\n");
}

/**
 * 零依赖行级 diff（基于 LCS 动态规划）。
 * 大文本（行数乘积超过 MAX_LCS_CELLS）退化为按行逐段删/增，防止浏览器卡顿。
 */
export function computeLineDiff(
  before: string | null | undefined,
  after: string | null | undefined,
): { lines: RoleInstructionDiffLine[]; summary: RoleInstructionDiffSummary } {
  const left = splitLines(before ?? "");
  const right = splitLines(after ?? "");

  if (left.length === 0 && right.length === 0) {
    return {
      lines: [],
      summary: { added: 0, removed: 0, unchanged: 0, truncated: false },
    };
  }

  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) {
    prefix += 1;
  }
  let leftEnd = left.length;
  let rightEnd = right.length;
  while (leftEnd > prefix && rightEnd > prefix && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd -= 1;
    rightEnd -= 1;
  }

  const lines: RoleInstructionDiffLine[] = [];
  for (let i = 0; i < prefix; i += 1) {
    lines.push({ kind: "equal", text: left[i]!, beforeLine: i + 1, afterLine: i + 1 });
  }

  const midLeft = left.slice(prefix, leftEnd);
  const midRight = right.slice(prefix, rightEnd);
  let truncated = false;

  if (midLeft.length * midRight.length > MAX_LCS_CELLS) {
    truncated = true;
    for (let i = 0; i < midLeft.length; i += 1) {
      lines.push({ kind: "remove", text: midLeft[i]!, beforeLine: prefix + i + 1, afterLine: null });
    }
    for (let j = 0; j < midRight.length; j += 1) {
      lines.push({ kind: "add", text: midRight[j]!, beforeLine: null, afterLine: prefix + j + 1 });
    }
  } else {
    const m = midLeft.length;
    const n = midRight.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const width = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i * width + j] = midLeft[i] === midRight[j]
          ? dp[(i + 1) * width + (j + 1)] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midLeft[i] === midRight[j]) {
        lines.push({
          kind: "equal",
          text: midLeft[i]!,
          beforeLine: prefix + i + 1,
          afterLine: prefix + j + 1,
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        lines.push({ kind: "remove", text: midLeft[i]!, beforeLine: prefix + i + 1, afterLine: null });
        i += 1;
      } else {
        lines.push({ kind: "add", text: midRight[j]!, beforeLine: null, afterLine: prefix + j + 1 });
        j += 1;
      }
    }
    while (i < m) {
      lines.push({ kind: "remove", text: midLeft[i]!, beforeLine: prefix + i + 1, afterLine: null });
      i += 1;
    }
    while (j < n) {
      lines.push({ kind: "add", text: midRight[j]!, beforeLine: null, afterLine: prefix + j + 1 });
      j += 1;
    }
  }

  for (let i = 0; i < left.length - leftEnd; i += 1) {
    lines.push({
      kind: "equal",
      text: left[leftEnd + i]!,
      beforeLine: leftEnd + i + 1,
      afterLine: rightEnd + i + 1,
    });
  }

  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const line of lines) {
    if (line.kind === "add") added += 1;
    else if (line.kind === "remove") removed += 1;
    else unchanged += 1;
  }
  return { lines, summary: { added, removed, unchanged, truncated } };
}

/** 前端即时预览合成：与后端 composeLayerInstructions 语义保持一致。 */
export function composePreviewInstructions(
  base: string | null | undefined,
  mode: "append" | "replace",
  custom: string | null | undefined,
): string {
  const baseText = normalizeLineEndings(base).trim();
  const customText = normalizeLineEndings(custom).trim();
  if (mode === "replace") return customText;
  if (!baseText) return customText;
  if (!customText) return baseText;
  return `${baseText}\n\n${customText}`;
}
