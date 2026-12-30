import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  buildOpenUIReportPrompt,
  OPENUI_REPORT_COMPONENT_NAMES,
  OPENUI_REPORT_MAX_BYTES,
  validateOpenUIReportSource,
} from "@deepsonar/shared-types";
import { ControlInputError } from "./control-input.js";
import type { sql } from "./db.js";
import { checkReportNumericFidelity, type DeclaredQuantity } from "./report-numeric-fidelity.js";
import type { FindingReportInput, ReportInput, ReportInputFinding } from "./report.js";

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function escapeOpenUIString(raw: unknown): string {
  const s = String(raw ?? "");
  return s
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\r\n", "\\n")
    .replaceAll("\r", "\\n")
    .replaceAll("\n", "\\n");
}

function q(raw: unknown): string {
  return `"${escapeOpenUIString(raw)}"`;
}

function truncateText(raw: unknown, max: number): string {
  const s = String(raw ?? "").trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

function highestVerdict(bySeverity: Record<string, number>, needsHumanCount: number): string {
  for (const level of ["critical", "high", "medium", "low"] as const) {
    if ((bySeverity[level] ?? 0) > 0) return level;
  }
  return needsHumanCount > 0 ? "needs_review" : "clean";
}

function severityTone(severity?: string | null): "danger" | "warn" | "info" | "neutral" {
  const s = (severity ?? "").toLowerCase();
  if (s === "critical" || s === "high") return "danger";
  if (s === "medium") return "warn";
  if (s === "low" || s === "info") return "info";
  return "neutral";
}

function serializeObject(fields: Array<[string, string | undefined]>): string {
  const entries = fields.filter((pair): pair is [string, string] => pair[1] !== undefined);
  return `{${entries.map(([k, v]) => `${k}: ${v}`).join(", ")}}`;
}

function formatFindingEntry(f: ReportInputFinding): string {
  const score = f.scoring && typeof f.scoring.base_score !== "undefined" ? String(f.scoring.base_score) : undefined;
  return serializeObject([
    ["id", q(f.id)],
    ["title", q(truncateText(f.title || f.id, 180))],
    ["severity", q(f.severity ?? "info")],
    ["verifyStatus", q(f.verify_status || "unknown")],
    ["location", f.location ? q(truncateText(f.location, 180)) : undefined],
    ["summary", f.summary ? q(truncateText(f.summary, 280)) : undefined],
    ["cvss", score ? q(score) : undefined],
  ]);
}

export const REPORT_OPENUI_TASK_PROMPT_NOTE = buildOpenUIReportPrompt("task_report");
export const REPORT_OPENUI_FINDING_PROMPT_NOTE = buildOpenUIReportPrompt("finding_report");

/**
 * 接纳回执前和结算事务中校验 mark_job_done.openui。
 * 非报告作业或 OpenUI Lang 语法/组件不合法时抛出可修正 ControlInputError。
 */
export async function resolveReportOpenUI(
  db: typeof sql,
  jobId: string,
  rawOpenUI: string,
): Promise<string> {
  const [job] = await db`SELECT id, type FROM jobs WHERE id = ${jobId}`;
  if (!job || job.type !== "report") {
    throw new ControlInputError("invalid_done", "仅报告作业可提交 openui，请移除此字段。", "openui");
  }
  const validation = validateOpenUIReportSource(rawOpenUI);
  if (!validation.ok) {
    const summary = validation.errors.slice(0, 6).map((err) => `${err.code}: ${err.message}`).join("；");
    throw new ControlInputError(
      "invalid_done",
      `mark_job_done.openui 校验未通过：${summary}。允许组件：${OPENUI_REPORT_COMPONENT_NAMES.join("、")}。根节点必须为 root = ReportDocument(...)。`,
      "openui",
    );
  }
  return rawOpenUI.trim();
}

export function buildDeterministicTaskReportOpenUI(input: ReportInput): string {
  const stats = input.statistics;
  const verdict = highestVerdict(stats.confirmed_by_severity, stats.needs_human_count);
  const title = truncateText(`${input.task.title} 安全审计报告`, 160);
  const subtitle = truncateText(
    `任务 ${input.task.canvas_id} · 达标活跃 ${stats.findings_total} 项`,
    180,
  );
  const dismissedCount = stats.excluded_or_archived_count ?? stats.refuted_count;
  const execSummary = stats.confirmed_count > 0
    ? `本次确认 ${stats.confirmed_count} 项漏洞，${stats.needs_human_count} 项待人工确认，${stats.inconclusive_count} 项未证实；另收存低于门槛原语 ${stats.excluded_count} 项、已驳回 / 归档 / 误报 ${dismissedCount} 项。`
    : `本次未形成已确认漏洞；${stats.needs_human_count} 项待人工确认，${stats.inconclusive_count} 项未证实；另收存低于门槛原语 ${stats.excluded_count} 项、已驳回 / 归档 / 误报 ${dismissedCount} 项。`;

  const lines: string[] = [];
  const sectionRefs: string[] = ["metrics"];

  const metrics: string[] = [
    serializeObject([
      ["label", q("已确认漏洞")],
      ["value", q(String(stats.confirmed_count))],
      ["tone", q(stats.confirmed_count > 0 ? "danger" : "success")],
    ]),
    serializeObject([
      ["label", q("待人工确认")],
      ["value", q(String(stats.needs_human_count))],
      ["tone", q(stats.needs_human_count > 0 ? "warn" : "neutral")],
    ]),
    serializeObject([
      ["label", q("未证实")],
      ["value", q(String(stats.inconclusive_count))],
      ["tone", q("info")],
    ]),
    serializeObject([
      ["label", q("低于门槛原语")],
      ["value", q(String(stats.excluded_count))],
      ["tone", q("neutral")],
      ["hint", q("附录收存")],
    ]),
    serializeObject([
      ["label", q("已驳回 / 归档 / 误报")],
      ["value", q(String(dismissedCount))],
      ["tone", q("neutral")],
      ["hint", q("附录收存")],
    ]),
  ];
  lines.push(`metrics = MetricGrid([${metrics.join(", ")}])`);

  if (stats.confirmed_count === 0) {
    sectionRefs.push("cleanCallout");
    lines.push(
      `cleanCallout = Callout("info", ${q("结论边界")}, ${q("达标活跃范围内未形成已确认漏洞。")})`,
    );
  }

  const primaryFindings = [
    ...input.confirmed_findings,
    ...input.needs_human_findings,
    ...input.inconclusive_findings,
  ];
  if (primaryFindings.length > 0) {
    sectionRefs.push("findingsSec");
    lines.push(
      `findingsSec = Section(${q("达标活跃发现清单")}, ${q(`${primaryFindings.length} 项`)}, true, [findingsTbl])`,
    );
    lines.push(
      `findingsTbl = FindingTable(${q("活跃发现明细")}, [${primaryFindings.map(formatFindingEntry).join(", ")}])`,
    );
  }

  const confirmedWithDetails = input.confirmed_findings.slice(0, 6);
  if (confirmedWithDetails.length > 0) {
    const pathRefs: string[] = [];
    confirmedWithDetails.forEach((f, idx) => {
      const refName = `path${idx + 1}`;
      pathRefs.push(refName);
      const steps: string[] = [
        serializeObject([
          ["phase", q("定位")],
          ["title", q(truncateText(f.location || f.profile || "目标入口", 120))],
          ["detail", q(truncateText(f.summary || f.title, 260))],
          ["evidenceRef", q(f.id)],
        ]),
        serializeObject([
          ["phase", q("验证")],
          ["title", q("独立验证已确认")],
          ["detail", q(`验证轮次：review=${f.review_evidence?.length ?? 0}，test=${f.test_evidence?.length ?? 0}`)],
          ["evidenceRef", q(f.id)],
        ]),
      ];
      const fAny = f as ReportInputFinding & { details?: Record<string, unknown> };
      const repro = fAny.details && typeof fAny.details.reproduction === "string" ? fAny.details.reproduction : undefined;
      if (repro) {
        steps.push(
          serializeObject([
            ["phase", q("复现")],
            ["title", q("关键复现证据")],
            ["detail", q(truncateText(repro, 260))],
            ["evidenceRef", q(f.id)],
          ]),
        );
      }
      lines.push(
        `${refName} = AttackPath(${q(truncateText(f.title, 120))}, ${q(f.severity ?? "high")}, ${q(f.id)}, [${steps.join(", ")}])`,
      );
    });
    sectionRefs.push("pathsSec");
    lines.push(
      `pathsSec = Section(${q("已确认攻击路径")}, ${q(`${pathRefs.length} 条`)}, true, [${pathRefs.join(", ")}])`,
    );
  }

  const matrixRows: string[] = [];
  for (const finding of input.confirmed_findings ?? []) {
    for (const qty of finding.quantities ?? []) {
      matrixRows.push(
        `[${q(truncateText(`漏洞：${finding.title}`, 80))}, ${q(String(qty.value))}, ${q(qty.unit)}, ${q(qty.basis)}]`,
      );
    }
  }
  for (const fact of input.facts ?? []) {
    for (const qty of fact.quantities ?? []) {
      matrixRows.push(
        `[${q(truncateText(`事实：${fact.title}`, 80))}, ${q(String(qty.value))}, ${q(qty.unit)}, ${q(qty.basis)}]`,
      );
    }
  }
  if (matrixRows.length > 0) {
    sectionRefs.push("matrixSec");
    lines.push(
      `matrixSec = Section(${q("数值口径矩阵")}, ${q(`${matrixRows.length} 项`)}, false, [matrixTbl])`,
    );
    lines.push(
      `matrixTbl = EvidenceMatrix(${q("冻结漏洞与事实数值口径")}, [${q("来源标题")}, ${q("数值")}, ${q("单位")}, ${q("口径说明")}], [${matrixRows.slice(0, 40).join(", ")}], ${q("数值、单位与口径与冻结输入逐字一致。")})`,
    );
  }

  const fixes = input.confirmed_findings.slice(0, 12).map((f, idx) => {
    const fAny = f as ReportInputFinding & { details?: Record<string, unknown> };
    const remediation = fAny.details && typeof fAny.details.remediation === "string"
      ? truncateText(fAny.details.remediation, 260)
      : "核对影响范围并补齐输入校验、权限校验与回归测试。";
    const priority = f.severity === "critical" || f.severity === "high" ? "p0" : f.severity === "medium" ? "p1" : "p2";
    return serializeObject([
      ["priority", q(priority)],
      ["title", q(truncateText(`修复：${f.title}`, 120))],
      ["target", q(truncateText(f.location || f.profile || `Finding ${idx + 1}`, 120))],
      ["action", q(remediation)],
      ["findingId", q(f.id)],
    ]);
  });
  if (fixes.length > 0) {
    sectionRefs.push("fixSec");
    lines.push(`fixSec = Section(${q("修复清单")}, ${q(`${fixes.length} 项`)}, true, [fixes])`);
    lines.push(`fixes = RemediationChecklist(${q("建议修复动作")}, [${fixes.join(", ")}])`);
  }

  const excluded = input.excluded_findings ?? [];
  const dismissed = input.excluded_or_archived_findings ?? input.refuted_findings ?? [];
  const appendRootLine = (refs: string[]) => `root = ReportDocument(${q(title)}, ${q(subtitle)}, ${q(verdict)}, ${q(execSummary)}, [${refs.join(", ")}])`;
  if (excluded.length > 0 || dismissed.length > 0) {
    const MAX_APPENDIX_ROWS_PER_TABLE = 50;
    const BYTE_RESERVE = 1024;
    const baseBytes = () => Buffer.byteLength([appendRootLine([...sectionRefs, "appendixSec"]), ...lines].join("\n"), "utf8");
    const appendixCompactEntry = (f: ReportInputFinding): string => serializeObject([
      ["id", q(f.id)],
      ["title", q(truncateText(f.title || f.id, 120))],
      ["severity", q(f.severity ?? "info")],
      ["verifyStatus", q(f.verify_status || "unknown")],
      ["location", f.location ? q(truncateText(f.location, 80)) : undefined],
    ]);
    const takeWithinBudget = (
      items: readonly ReportInputFinding[],
      usedBytes: number,
    ): { entries: string[]; usedBytes: number } => {
      const entries: string[] = [];
      let total = usedBytes;
      const limit = Math.min(items.length, MAX_APPENDIX_ROWS_PER_TABLE);
      for (let i = 0; i < limit; i += 1) {
        const entry = appendixCompactEntry(items[i]!);
        const addBytes = Buffer.byteLength(entry, "utf8") + 2;
        if (total + addBytes + BYTE_RESERVE > OPENUI_REPORT_MAX_BYTES) break;
        entries.push(entry);
        total += addBytes;
      }
      return { entries, usedBytes: total };
    };
    const appendixChildRefs: string[] = [];
    const appendixLines: string[] = [];
    let runningBytes = baseBytes() + 260;
    const below = takeWithinBudget(excluded, runningBytes);
    runningBytes = below.usedBytes;
    const dismissedTake = takeWithinBudget(dismissed, runningBytes);
    if (below.entries.length > 0) {
      appendixChildRefs.push("belowTbl");
      appendixLines.push(`belowTbl = FindingTable(${q("低于门槛的原语")}, [${below.entries.join(", ")}])`);
    }
    if (dismissedTake.entries.length > 0) {
      appendixChildRefs.push("dismissedTbl");
      appendixLines.push(`dismissedTbl = FindingTable(${q("已驳回 / 归档 / 误报记录")}, [${dismissedTake.entries.join(", ")}])`);
    }
    const belowTruncated = below.entries.length < excluded.length;
    const dismissedTruncated = dismissedTake.entries.length < dismissed.length;
    if (belowTruncated || dismissedTruncated) {
      appendixChildRefs.push("appendixTruncated");
      appendixLines.push(
        `appendixTruncated = Callout("info", ${q("附录清单已按体积截断")}, ${q(`交互视图展示低于门槛原语 ${below.entries.length}/${excluded.length} 条、已驳回 / 归档 / 误报 ${dismissedTake.entries.length}/${dismissed.length} 条，完整清单见同报告 Markdown 附录。`)})`,
      );
    }
    if (appendixChildRefs.length > 0) {
      sectionRefs.push("appendixSec");
      lines.push(
        `appendixSec = Section(${q("附录：未展开记录汇总")}, ${q(`${excluded.length + dismissed.length} 项`)}, false, [${appendixChildRefs.join(", ")}])`,
      );
      lines.push(...appendixLines);
    }
  }

  lines.unshift(appendRootLine(sectionRefs));
  return lines.join("\n");
}

export function buildDeterministicFindingReportOpenUI(input: FindingReportInput): string {
  const f = input.finding;
  const sev = f.severity ?? "info";
  const verdict = ["critical", "high", "medium", "low"].includes(sev) ? sev : "needs_review";
  const lines: string[] = [];
  const sectionRefs: string[] = ["metrics"];

  const metrics: string[] = [
    serializeObject([["label", q("严重度")], ["value", q(sev)], ["tone", q(severityTone(sev))]]),
    serializeObject([["label", q("验证状态")], ["value", q("confirmed")], ["tone", q("success")]]),
    serializeObject([["label", q("验证轮次")], ["value", q(String(input.verification_rounds.length))], ["tone", q("info")]]),
    serializeObject([["label", q("证据快照")], ["value", q(`review=${input.evidence.review.length} / test=${input.evidence.test.length}`)], ["tone", q("neutral")]]),
  ];
  lines.push(`metrics = MetricGrid([${metrics.join(", ")}])`);

  const steps = input.verification_rounds.map((r) =>
    serializeObject([
      ["phase", q(`第 ${r.attempt} 轮`)],
      ["title", q(r.final_outcome ?? r.status)],
      ["detail", q(truncateText(r.summary || r.error || "已完成验证记录。", 260))],
      ["evidenceRef", q(f.id)],
    ]),
  );
  if (steps.length > 0) {
    sectionRefs.push("pathSec");
    lines.push(`pathSec = Section(${q("验证与利用证据链")}, ${q(`${steps.length} 轮`)}, true, [path1])`);
    lines.push(`path1 = AttackPath(${q(truncateText(f.title, 120))}, ${q(sev)}, ${q(f.id)}, [${steps.join(", ")}])`);
  }

  const remediation = typeof f.details.remediation === "string" ? f.details.remediation : "根据根因补齐安全边界并完成回归验证。";
  sectionRefs.push("fixSec");
  lines.push(`fixSec = Section(${q("修复建议")}, ${q("P0")}, true, [fixes])`);
  lines.push(
    `fixes = RemediationChecklist(${q("整改项")}, [${serializeObject([
      ["priority", q(sev === "critical" || sev === "high" ? "p0" : "p1")],
      ["title", q(truncateText(`修复：${f.title}`, 120))],
      ["target", q(truncateText(f.location || f.profile, 120))],
      ["action", q(truncateText(remediation, 260))],
      ["findingId", q(f.id)],
    ])}])`,
  );

  lines.unshift(
    `root = ReportDocument(${q(truncateText(`[${sev}] ${f.title}`, 160))}, ${q(`Finding ID: ${f.id} · v${input.report_version}`)}, ${q(verdict)}, ${q(truncateText(f.summary || "该漏洞已完成独立验证。", 260))}, [${sectionRefs.join(", ")}])`,
  );
  return lines.join("\n");
}

export async function finalizeTaskReportOpenUI(params: {
  dir: string;
  safeCanvasId: string;
  version: number;
  input: ReportInput;
  agentOpenUI?: string | null;
  usedDefaultMarkdown: string | null;
  declaredQuantities: readonly DeclaredQuantity[];
}): Promise<{
  openui: string;
  openuiUri: string;
  openuiSha256: string;
  openuiSource: "agent" | "deterministic";
}> {
  let openuiSource: "agent" | "deterministic" = "deterministic";
  let openui = "";
  const candidate = params.agentOpenUI?.trim();
  if (candidate && params.usedDefaultMarkdown === null) {
    const syntax = validateOpenUIReportSource(candidate);
    const numeric = syntax.ok
      ? checkReportNumericFidelity(params.declaredQuantities, { markdown: candidate })
      : { ok: false };
    if (syntax.ok && numeric.ok) {
      openui = candidate;
      openuiSource = "agent";
    } else {
      console.warn(`[report-openui] 任务报告 v${params.version} 模型 OpenUI 未通过校验，回退确定性模板`);
    }
  }
  if (!openui) openui = buildDeterministicTaskReportOpenUI(params.input);
  await writeFile(path.join(params.dir, "report.openui"), openui, "utf8");
  return {
    openui,
    openuiUri: path.posix.join("reports", params.safeCanvasId, `v${params.version}`, "report.openui"),
    openuiSha256: sha256(openui),
    openuiSource,
  };
}

export async function finalizeFindingReportOpenUI(params: {
  dir: string;
  input: FindingReportInput;
  agentOpenUI?: string | null;
  usedDefaultMarkdown: string | null;
  declaredQuantities: readonly DeclaredQuantity[];
}): Promise<{
  openui: string;
  openuiUri: string;
  openuiSha256: string;
  openuiSource: "agent" | "deterministic";
}> {
  let openuiSource: "agent" | "deterministic" = "deterministic";
  let openui = "";
  const candidate = params.agentOpenUI?.trim();
  if (candidate && params.usedDefaultMarkdown === null) {
    const syntax = validateOpenUIReportSource(candidate);
    const numeric = syntax.ok
      ? checkReportNumericFidelity(params.declaredQuantities, { markdown: candidate })
      : { ok: false };
    if (syntax.ok && numeric.ok) {
      openui = candidate;
      openuiSource = "agent";
    } else {
      console.warn(`[report-openui] Finding 报告 v${params.input.report_version} 模型 OpenUI 未通过校验，回退确定性模板`);
    }
  }
  if (!openui) openui = buildDeterministicFindingReportOpenUI(params.input);
  await writeFile(path.join(params.dir, "report.openui"), openui, "utf8");
  return {
    openui,
    openuiUri: path.posix.join("finding-reports", params.input.finding.id, `v${params.input.report_version}`, "report.openui"),
    openuiSha256: sha256(openui),
    openuiSource,
  };
}

export { renderOfflineInteractiveReportHtml } from "@deepsonar/shared-types";
