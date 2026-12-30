import type { ReportInput } from "./report.js";

const STATUS_HEADINGS: Record<string, string> = {
  "confirmed": "confirmed",
  "confirmed findings": "confirmed",
  "confirmed issues": "confirmed",
  "refuted": "refuted",
  "refuted findings": "refuted",
  "inconclusive": "inconclusive",
  "inconclusive findings": "inconclusive",
  "needs human": "needs_human",
  "needs_human": "needs_human",
  "awaiting human confirmation": "needs_human",
  "not automatically verified": "excluded",
  "not automatically verified (severity policy)": "excluded",
  "已确认": "confirmed",
  "已确认问题": "confirmed",
  "已排除": "refuted",
  "未证实": "inconclusive",
  "待人工确认": "needs_human",
  "待人工确认 / 验证限制": "needs_human",
  "未自动验证": "excluded",
  "未自动验证（严重度策略）": "excluded",
  "附录：未展开记录汇总": "appendix",
  "appendix": "appendix",
};

const MAIN_SECTIONS = new Set(["confirmed", "inconclusive", "needs_human"]);

/**
 * 正文覆盖核对（#2011 阶段 1）：
 * - 达标活跃三类（confirmed / inconclusive / needs_human）每条 ID 必须在对应主章节恰好出现一次；
 * - 低于门槛原语与已驳回/归档/确认误报不强制出现在正文，若出现在附录内放行，但不得混入主章节。
 */
export function taskReportCoverageOk(
  input: Pick<ReportInput, "findings"> & Partial<Pick<ReportInput, "confirmed_findings" | "inconclusive_findings" | "needs_human_findings" | "excluded_findings" | "excluded_or_archived_findings" | "refuted_findings">>,
  markdown: string,
): boolean {
  const hasPartitionedBuckets = Array.isArray(input.confirmed_findings)
    && Array.isArray(input.inconclusive_findings)
    && Array.isArray(input.needs_human_findings);
  const findings = new Map(input.findings.map((finding) => [finding.id, finding]));
  if (findings.size !== input.findings.length) return false;

  const requiredIds = new Set<string>();
  const expectedSection = new Map<string, string>();
  const foldedIds = new Set<string>();

  if (hasPartitionedBuckets) {
    for (const f of input.confirmed_findings!) {
      requiredIds.add(f.id);
      expectedSection.set(f.id, "confirmed");
    }
    for (const f of input.inconclusive_findings!) {
      requiredIds.add(f.id);
      expectedSection.set(f.id, "inconclusive");
    }
    for (const f of input.needs_human_findings!) {
      requiredIds.add(f.id);
      expectedSection.set(f.id, "needs_human");
    }
    for (const f of input.excluded_findings ?? []) {
      if (!requiredIds.has(f.id)) {
        foldedIds.add(f.id);
        expectedSection.set(f.id, "excluded");
      }
    }
    for (const f of input.excluded_or_archived_findings ?? input.refuted_findings ?? []) {
      if (!requiredIds.has(f.id)) {
        foldedIds.add(f.id);
        expectedSection.set(f.id, f.verify_status === "refuted" ? "refuted" : "appendix");
      }
    }
  } else {
    for (const f of input.findings) {
      requiredIds.add(f.id);
      expectedSection.set(
        f.id,
        f.verification_policy?.eligibility === "below_min_verify_severity"
          ? "excluded"
          : f.verify_status,
      );
    }
  }

  const counts = new Map<string, number>();
  let section: string | undefined;
  let fence: string | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1]!;
      else if (fenceMatch[1]![0] === fence[0] && fenceMatch[1]!.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence) continue;
    const heading = line.match(/^\s{0,3}(#{1,2})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      section = heading[1] === "##" ? STATUS_HEADINGS[heading[2]!.toLowerCase()] : undefined;
      continue;
    }
    for (const id of line.match(/[\p{L}\p{N}_-]+/gu) ?? []) {
      if (!findings.has(id)) continue;
      if (foldedIds.has(id)) {
        // 被折叠的次级/排除项允许不出现或仅出现在附录/兼容旧章；禁止混入正文三主栏。
        if (section && MAIN_SECTIONS.has(section)) return false;
        continue;
      }
      const expected = expectedSection.get(id);
      if (section !== expected) return false;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return [...requiredIds].every((id) => counts.get(id) === 1);
}
