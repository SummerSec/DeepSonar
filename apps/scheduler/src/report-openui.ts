import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  buildOpenUIReportPrompt,
  OPENUI_REPORT_COMPONENT_NAMES,
  openuiReportLibrary,
  validateOpenUIReportSource,
} from "@deepsonar/shared-types";
import { createParser } from "@openuidev/lang-core";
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
    `任务 ${input.task.canvas_id} · 共 ${stats.findings_total} 项发现`,
    180,
  );
  const execSummary = stats.confirmed_count > 0
    ? `本次确认 ${stats.confirmed_count} 项漏洞，${stats.needs_human_count} 项待人工确认，${stats.excluded_count} 项未自动验证（严重度策略）。`
    : `本次未形成已确认漏洞；${stats.needs_human_count} 项待人工确认，${stats.excluded_count} 项未自动验证（严重度策略）。`;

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
      ["label", q("已排除")],
      ["value", q(String(stats.refuted_count))],
      ["tone", q("neutral")],
    ]),
    serializeObject([
      ["label", q("未证实")],
      ["value", q(String(stats.inconclusive_count))],
      ["tone", q("info")],
    ]),
    serializeObject([
      ["label", q("未自动验证")],
      ["value", q(String(stats.excluded_count))],
      ["tone", q("neutral")],
      ["hint", q("低于任务自动验证阈值")],
    ]),
  ];
  lines.push(`metrics = MetricGrid([${metrics.join(", ")}])`);

  if (stats.confirmed_count === 0) {
    sectionRefs.push("cleanCallout");
    lines.push(
      `cleanCallout = Callout("info", ${q("结论边界")}, ${q("本次未形成已确认漏洞。未证实不等于已排除，策略排除项不等于误报。")})`,
    );
  }

  const allFindings = [
    ...input.confirmed_findings,
    ...input.needs_human_findings,
    ...input.inconclusive_findings,
    ...input.refuted_findings,
    ...input.excluded_findings,
  ];
  if (allFindings.length > 0) {
    sectionRefs.push("findingsSec");
    lines.push(
      `findingsSec = Section(${q("发现清单与验证状态")}, ${q(`${allFindings.length} 项`)}, true, [findingsTbl])`,
    );
    lines.push(
      `findingsTbl = FindingTable(${q("全量发现明细")}, [${allFindings.map(formatFindingEntry).join(", ")}])`,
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

  if (input.excluded_findings.length > 0) {
    sectionRefs.push("policyNote");
    lines.push(
      `policyNote = Callout("warn", ${q("未自动验证说明")}, ${q(`共 ${input.excluded_findings.length} 项发现低于任务自动验证阈值，未占用验证资源，不等于误报或待人工结论。`)})`,
    );
  }

  lines.unshift(
    `root = ReportDocument(${q(title)}, ${q(subtitle)}, ${q(verdict)}, ${q(execSummary)}, [${sectionRefs.join(", ")}])`,
  );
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

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

/**
 * 生成零外部 CDN 依赖的单文件离线交互 HTML 报告。
 * 服务端解析 OpenUI Lang 为 AST JSON，客户端以安全 DOM API 渲染交互视图，
 * 同时支持切换 Markdown 原文、OpenUI 源码与浅/深色外观。
 */
export function renderOfflineInteractiveReportHtml(params: {
  reportId: string;
  title: string;
  version: number;
  generatedAt: string;
  markdown: string;
  openuiSource: string;
  markdownSha256?: string | null;
  openuiSha256?: string | null;
}): string {
  let parsedRoot: unknown = null;
  const trimmedOpenUI = params.openuiSource?.trim() ?? "";
  if (trimmedOpenUI && validateOpenUIReportSource(trimmedOpenUI).ok) {
    try {
      const parser = createParser(openuiReportLibrary.toJSONSchema());
      const parsed = parser.parse(trimmedOpenUI);
      parsedRoot = parsed.root ?? null;
    } catch {
      parsedRoot = null;
    }
  }
  const payload = safeJsonForInlineScript({
    reportId: params.reportId,
    title: params.title,
    version: params.version,
    generatedAt: params.generatedAt,
    markdown: params.markdown,
    openui: params.openuiSource,
    markdownSha256: params.markdownSha256 ?? null,
    openuiSha256: params.openuiSha256 ?? null,
    parsedRoot,
  });
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(params.title)} · v${params.version}</title>
<style>
  :root {
    color-scheme: dark light;
    --bg:#0b0f17; --bg-glow:rgba(56,139,253,.14); --panel:rgba(22,27,36,.88); --panel-alt:rgba(30,37,49,.72);
    --line:rgba(255,255,255,.11); --text:#eef2f7; --muted:#97a3b6; --acc:#58a6ff; --acc-soft:rgba(88,166,255,.15);
    --danger:#f87171; --danger-soft:rgba(248,113,113,.14);
    --warn:#fbbf24; --warn-soft:rgba(251,191,36,.14);
    --ok:#34d399; --ok-soft:rgba(52,211,153,.14);
    --info:#60a5fa; --info-soft:rgba(96,165,250,.14);
    --code-bg:#0d131f;
  }
  @media (prefers-color-scheme: light) {
    :root:not([data-theme="dark"]) {
      --bg:#f2f5fa; --bg-glow:rgba(11,107,203,.1); --panel:rgba(255,255,255,.92); --panel-alt:rgba(241,245,249,.9);
      --line:rgba(15,23,42,.12); --text:#101828; --muted:#475467; --acc:#0b6bcb; --acc-soft:rgba(11,107,203,.1);
      --danger:#dc2626; --danger-soft:rgba(220,38,38,.09);
      --warn:#b45309; --warn-soft:rgba(180,83,9,.1);
      --ok:#047857; --ok-soft:rgba(4,120,87,.1);
      --info:#1d4ed8; --info-soft:rgba(29,78,216,.09);
      --code-bg:#eef2f7;
    }
  }
  :root[data-theme="light"] {
    color-scheme: light;
    --bg:#f2f5fa; --bg-glow:rgba(11,107,203,.1); --panel:rgba(255,255,255,.92); --panel-alt:rgba(241,245,249,.9);
    --line:rgba(15,23,42,.12); --text:#101828; --muted:#475467; --acc:#0b6bcb; --acc-soft:rgba(11,107,203,.1);
    --danger:#dc2626; --danger-soft:rgba(220,38,38,.09);
    --warn:#b45309; --warn-soft:rgba(180,83,9,.1);
    --ok:#047857; --ok-soft:rgba(4,120,87,.1);
    --info:#1d4ed8; --info-soft:rgba(29,78,216,.09);
    --code-bg:#eef2f7;
  }
  * { box-sizing:border-box; }
  body {
    margin:0; font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC",sans-serif;
    background:radial-gradient(960px 480px at 82% -10%, var(--bg-glow), transparent 68%), var(--bg);
    color:var(--text); min-height:100vh;
  }
  .wrap { max-width:1120px; margin:0 auto; padding:24px 20px 64px; }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:20px; padding:18px 22px; margin-top:16px; }
  .head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; flex-wrap:wrap; }
  .title { margin:0; font-size:22px; font-weight:650; line-height:1.3; }
  .subtitle { margin:6px 0 0; font-size:13px; color:var(--muted); }
  .meta { color:var(--muted); font-size:12px; display:flex; gap:10px; flex-wrap:wrap; margin-top:10px; align-items:center; }
  .pill { display:inline-flex; align-items:center; gap:4px; padding:2px 10px; border-radius:999px; border:1px solid var(--line); font-size:11px; color:var(--muted); background:var(--panel-alt); }
  .pill.danger { color:var(--danger); border-color:var(--danger); background:var(--danger-soft); }
  .pill.warn { color:var(--warn); border-color:var(--warn); background:var(--warn-soft); }
  .pill.ok { color:var(--ok); border-color:var(--ok); background:var(--ok-soft); }
  .pill.info { color:var(--info); border-color:var(--info); background:var(--info-soft); }
  .toolbar { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-top:16px; }
  .tabs { display:inline-flex; gap:4px; padding:4px; border-radius:999px; border:1px solid var(--line); background:var(--panel); }
  .tab { border:0; background:transparent; color:var(--muted); border-radius:999px; padding:6px 14px; cursor:pointer; font-size:13px; font-weight:500; }
  .tab.active { color:var(--text); background:var(--acc-soft); box-shadow:inset 0 0 0 1px var(--acc); }
  .btn { border:1px solid var(--line); background:var(--panel); color:var(--text); border-radius:999px; padding:6px 12px; cursor:pointer; font-size:12px; }
  .btn:hover { border-color:var(--acc); }
  .hidden { display:none !important; }
  .banner { background:var(--panel); border:1px solid var(--line); border-radius:20px; padding:20px 22px; }
  .banner-top { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
  .banner-summary { margin:10px 0 0; font-size:14px; color:var(--text); opacity:.92; }
  .section { background:var(--panel); border:1px solid var(--line); border-radius:20px; margin-top:16px; overflow:hidden; }
  .section-btn { width:100%; display:flex; align-items:center; justify-content:space-between; gap:12px; padding:14px 20px; border:0; background:transparent; color:var(--text); cursor:pointer; font-size:15px; font-weight:600; text-align:left; }
  .section-btn:hover { background:var(--panel-alt); }
  .section-body { padding:0 20px 18px; display:flex; flex-direction:column; gap:14px; }
  .kpi-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; }
  .kpi { border:1px solid var(--line); border-radius:16px; padding:14px 16px; background:var(--panel-alt); }
  .kpi-label { font-size:12px; color:var(--muted); }
  .kpi-val { margin-top:4px; font-size:24px; font-weight:700; font-variant-numeric:tabular-nums; }
  .kpi-val.danger { color:var(--danger); }
  .kpi-val.warn { color:var(--warn); }
  .kpi-val.ok { color:var(--ok); }
  .kpi-val.info { color:var(--info); }
  .kpi-hint { margin-top:2px; font-size:11px; color:var(--muted); }
  .callout { border:1px solid var(--line); border-left-width:4px; border-radius:14px; padding:12px 16px; background:var(--panel-alt); }
  .callout.danger { border-left-color:var(--danger); background:var(--danger-soft); }
  .callout.warn { border-left-color:var(--warn); background:var(--warn-soft); }
  .callout.ok { border-left-color:var(--ok); background:var(--ok-soft); }
  .callout.info { border-left-color:var(--info); background:var(--info-soft); }
  .callout-title { font-weight:600; font-size:13px; }
  .callout-body { margin-top:4px; font-size:13px; opacity:.92; }
  .filters { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:12px; }
  .search { border:1px solid var(--line); background:var(--code-bg); color:var(--text); border-radius:10px; padding:6px 10px; font-size:13px; min-width:200px; flex:1; max-width:320px; }
  .chip { border:1px solid var(--line); background:var(--panel-alt); color:var(--muted); border-radius:999px; padding:4px 10px; cursor:pointer; font-size:12px; }
  .chip.active { color:var(--text); border-color:var(--acc); background:var(--acc-soft); }
  .table-wrap { overflow-x:auto; border:1px solid var(--line); border-radius:14px; }
  table { width:100%; border-collapse:collapse; font-size:13px; text-align:left; }
  th, td { padding:10px 12px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { font-size:12px; color:var(--muted); font-weight:600; background:var(--panel-alt); white-space:nowrap; }
  tr:last-child td { border-bottom:0; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
  .path-card { border:1px solid var(--line); border-radius:16px; padding:14px 16px; background:var(--panel-alt); }
  .steps { margin:12px 0 0; padding:0; list-style:none; border-left:2px solid var(--line); padding-left:16px; display:flex; flex-direction:column; gap:12px; }
  .step-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-weight:600; font-size:13px; }
  .step-detail { margin:4px 0 0; font-size:13px; color:var(--muted); }
  pre { margin:0; white-space:pre-wrap; word-break:break-word; font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace; overflow-x:auto; background:var(--code-bg); border:1px solid var(--line); border-radius:12px; padding:12px; }
  .check-list { display:flex; flex-direction:column; gap:10px; }
  .check-item { display:flex; gap:10px; align-items:flex-start; border:1px solid var(--line); border-radius:14px; padding:12px 14px; background:var(--panel-alt); }
  .check-item.done { opacity:.68; }
  .check-item.done .check-title { text-decoration:line-through; }
  .progress { height:6px; border-radius:999px; background:var(--line); overflow:hidden; margin-bottom:12px; }
  .progress > div { height:100%; background:var(--acc); transition:width .18s ease; }
  .empty { padding:18px; text-align:center; color:var(--muted); font-size:13px; }
  @media (prefers-reduced-motion: reduce) { .progress > div { transition:none; } }
  @media (max-width:640px) { .wrap { padding:16px 12px 48px; } .card, .section-body { padding:14px; } }
</style>
</head>
<body>
<main class="wrap">
  <header class="card">
    <div class="head">
      <div>
        <h1 class="title">${escapeHtml(params.title)}</h1>
        <div class="meta">
          <span class="pill">版本 v${params.version}</span>
          <span class="pill info">离线交互报告（零外链）</span>
          <span>报告 ID：${escapeHtml(params.reportId)}</span>
          <span>生成时间：${escapeHtml(params.generatedAt)}</span>
          ${params.markdownSha256 ? `<span class="mono">MD ${escapeHtml(params.markdownSha256.slice(0, 12))}…</span>` : ""}
          ${params.openuiSha256 ? `<span class="mono">OpenUI ${escapeHtml(params.openuiSha256.slice(0, 12))}…</span>` : ""}
        </div>
      </div>
      <button id="theme-toggle" class="btn" type="button">切换浅/深色</button>
    </div>
  </header>
  <div class="toolbar">
    <nav class="tabs" role="tablist" aria-label="报告视图模式">
      <button class="tab active" type="button" data-tab="interactive">交互报告</button>
      <button class="tab" type="button" data-tab="md">Markdown 原文</button>
      <button class="tab" type="button" data-tab="openui">OpenUI 源码</button>
    </nav>
    <span id="view-note" class="pill hidden"></span>
  </div>
  <section id="pane-interactive" style="margin-top:16px;"></section>
  <section id="pane-md" class="card hidden"><h2 style="margin:0 0 10px;font-size:16px;">Markdown 交付底稿</h2><pre id="md-body"></pre></section>
  <section id="pane-openui" class="card hidden"><h2 style="margin:0 0 10px;font-size:16px;">OpenUI 声明式报告源码</h2><pre id="openui-body"></pre></section>
</main>
<script id="ds-report-data" type="application/json">${payload}</script>
<script>
(function(){
  var data = JSON.parse(document.getElementById("ds-report-data").textContent || "{}");
  var SEV_LABEL = { critical:"严重", high:"高危", medium:"中危", low:"低危", info:"提示", clean:"无已确认漏洞", needs_review:"待人工确认" };
  var STATUS_LABEL = { confirmed:"已确认", refuted:"已排除", inconclusive:"未证实", needs_human:"待人工确认", excluded:"未自动验证" };
  var TONE_MAP = { danger:"danger", warn:"warn", success:"ok", info:"info", neutral:"" };

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function(k){
        var v = attrs[k];
        if (v === undefined || v === null || v === false) return;
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = String(v);
        else if (k.indexOf("on") === 0 && typeof v === "function") node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? "" : String(v));
      });
    }
    if (Array.isArray(children)) {
      children.forEach(function(c){
        if (c === null || c === undefined || c === false) return;
        node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
      });
    }
    return node;
  }

  function toneClass(tone) { return TONE_MAP[String(tone || "neutral")] || ""; }
  function sevClass(sev) {
    var s = String(sev || "").toLowerCase();
    if (s === "critical" || s === "high") return "danger";
    if (s === "medium") return "warn";
    if (s === "clean") return "ok";
    if (s === "low" || s === "info" || s === "needs_review") return "info";
    return "";
  }

  function renderMetricGrid(p) {
    var items = Array.isArray(p.items) ? p.items : [];
    return el("div", { class:"kpi-grid" }, items.map(function(item){
      var t = toneClass(item.tone);
      return el("div", { class:"kpi" }, [
        el("div", { class:"kpi-label", text:item.label || "" }),
        el("div", { class:"kpi-val" + (t ? " " + t : ""), text:item.value || "—" }),
        item.hint ? el("div", { class:"kpi-hint", text:item.hint }) : null
      ]);
    }));
  }

  function renderCallout(p) {
    var t = toneClass(p.tone || "info");
    return el("div", { class:"callout" + (t ? " " + t : "") }, [
      el("div", { class:"callout-title", text:p.title || "" }),
      el("div", { class:"callout-body", text:p.body || "" })
    ]);
  }

  function renderFindingTable(p) {
    var all = Array.isArray(p.items) ? p.items : [];
    var sev = "all";
    var q = "";
    var wrap = el("div", {});
    var sevs = ["all","critical","high","medium","low","info"];
    var chips = el("div", { class:"filters" }, []);
    var search = el("input", { class:"search", type:"search", placeholder:"搜索漏洞标题、ID、位置…", "aria-label":"搜索漏洞" });
    var countEl = el("span", { class:"pill", text:"共 " + all.length + " 项" });
    var tbody = el("tbody", {});
    var emptyEl = el("div", { class:"empty hidden", text:"没有符合筛选条件的发现。" });

    function update() {
      var kw = q.trim().toLowerCase();
      var rows = all.filter(function(item){
        if (sev !== "all" && String(item.severity || "").toLowerCase() !== sev) return false;
        if (kw) {
          var hay = [item.id, item.title, item.location, item.summary].join(" ").toLowerCase();
          if (hay.indexOf(kw) === -1) return false;
        }
        return true;
      });
      countEl.textContent = "显示 " + rows.length + " / " + all.length + " 项";
      while (tbody.firstChild) tbody.removeChild(tbody.firstChild);
      emptyEl.classList.toggle("hidden", rows.length > 0);
      rows.forEach(function(item){
        var sKey = String(item.severity || "info").toLowerCase();
        tbody.appendChild(el("tr", {}, [
          el("td", {}, [el("span", { class:"pill " + sevClass(sKey), text:SEV_LABEL[sKey] || sKey })]),
          el("td", {}, [
            el("div", { style:"font-weight:600;", text:item.title || item.id }),
            item.summary ? el("div", { style:"font-size:12px;color:var(--muted);margin-top:2px;", text:item.summary }) : null
          ]),
          el("td", { text:STATUS_LABEL[item.verifyStatus] || item.verifyStatus || "—" }),
          el("td", { class:"mono", text:item.location || "—" }),
          el("td", { class:"mono", text:item.cvss || "—" })
        ]));
      });
    }

    sevs.forEach(function(k){
      var btn = el("button", { type:"button", class:"chip" + (k === "all" ? " active" : ""), text:k === "all" ? "全部" : (SEV_LABEL[k] || k) });
      btn.addEventListener("click", function(){
        sev = k;
        chips.querySelectorAll(".chip").forEach(function(c){ c.classList.toggle("active", c === btn); });
        update();
      });
      chips.appendChild(btn);
    });
    chips.appendChild(search);
    chips.appendChild(countEl);
    search.addEventListener("input", function(){ q = search.value; update(); });

    if (p.title) wrap.appendChild(el("div", { style:"font-weight:600;margin-bottom:8px;", text:p.title }));
    wrap.appendChild(chips);
    wrap.appendChild(el("div", { class:"table-wrap" }, [
      el("table", {}, [
        el("thead", {}, [el("tr", {}, ["级别","发现与影响","验证状态","位置","CVSS"].map(function(h){ return el("th", { text:h }); }))]),
        tbody
      ]),
      emptyEl
    ]));
    update();
    return wrap;
  }

  function renderAttackPath(p) {
    var steps = Array.isArray(p.steps) ? p.steps : [];
    return el("div", { class:"path-card" }, [
      el("div", { class:"banner-top" }, [
        p.severity ? el("span", { class:"pill " + sevClass(p.severity), text:SEV_LABEL[p.severity] || p.severity }) : null,
        el("strong", { text:p.title || "" }),
        p.findingId ? el("span", { class:"pill mono", text:p.findingId }) : null
      ]),
      el("ol", { class:"steps" }, steps.map(function(st){
        var codeBox = null;
        if (st.codeSnippet) {
          var pre = el("pre", { class:"hidden", style:"margin-top:8px;", text:st.codeSnippet });
          var toggle = el("button", { type:"button", class:"btn", text:"展开片段" });
          var copy = el("button", { type:"button", class:"btn", text:"复制" });
          toggle.addEventListener("click", function(){
            var hidden = pre.classList.toggle("hidden");
            toggle.textContent = hidden ? "展开片段" : "收起片段";
          });
          copy.addEventListener("click", function(){
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(st.codeSnippet).then(function(){ copy.textContent = "已复制"; setTimeout(function(){ copy.textContent = "复制"; }, 1400); });
            }
          });
          codeBox = el("div", { style:"margin-top:6px;" }, [el("div", { style:"display:flex;gap:6px;" }, [toggle, copy]), pre]);
        }
        return el("li", {}, [
          el("div", { class:"step-head" }, [
            el("span", { class:"pill info", text:st.phase || "" }),
            el("span", { text:st.title || "" }),
            st.evidenceRef ? el("span", { class:"pill mono", text:st.evidenceRef }) : null
          ]),
          el("p", { class:"step-detail", text:st.detail || "" }),
          codeBox
        ]);
      }))
    ]);
  }

  function renderEvidenceMatrix(p) {
    var cols = Array.isArray(p.columns) ? p.columns : [];
    var rows = Array.isArray(p.rows) ? p.rows : [];
    return el("div", {}, [
      p.title ? el("div", { style:"font-weight:600;margin-bottom:8px;", text:p.title }) : null,
      el("div", { class:"table-wrap" }, [
        el("table", {}, [
          el("thead", {}, [el("tr", {}, cols.map(function(c){ return el("th", { text:c }); }))]),
          el("tbody", {}, rows.map(function(r){
            return el("tr", {}, (Array.isArray(r) ? r : []).map(function(cell){ return el("td", { class:"mono", text:cell }); }));
          }))
        ])
      ]),
      p.caption ? el("div", { style:"margin-top:6px;font-size:12px;color:var(--muted);", text:p.caption }) : null
    ]);
  }

  function renderRemediation(p) {
    var items = Array.isArray(p.items) ? p.items : [];
    var done = 0;
    var bar = el("div", { style:"width:0%;" });
    var stat = el("span", { class:"pill", text:"已复核 0 / " + items.length + " 项" });
    var list = el("div", { class:"check-list" }, items.map(function(item){
      var cb = el("input", { type:"checkbox", style:"margin-top:4px;cursor:pointer;" });
      var row = el("label", { class:"check-item", style:"cursor:pointer;" }, [
        cb,
        el("div", { style:"min-width:0;flex:1;" }, [
          el("div", { class:"banner-top" }, [
            el("span", { class:"pill " + (item.priority === "p0" ? "danger" : item.priority === "p1" ? "warn" : "info"), text:String(item.priority || "p2").toUpperCase() }),
            el("span", { class:"check-title", style:"font-weight:600;", text:item.title || "" }),
            item.effort ? el("span", { class:"pill", text:"工作量：" + item.effort }) : null
          ]),
          el("div", { class:"mono", style:"font-size:12px;color:var(--muted);margin-top:4px;", text:item.target || "" }),
          el("div", { style:"font-size:13px;margin-top:4px;", text:item.action || "" })
        ])
      ]);
      cb.addEventListener("change", function(){
        done += cb.checked ? 1 : -1;
        row.classList.toggle("done", cb.checked);
        stat.textContent = "已复核 " + done + " / " + items.length + " 项";
        bar.style.width = (items.length ? Math.round((done / items.length) * 100) : 0) + "%";
      });
      return row;
    }));
    return el("div", {}, [
      el("div", { class:"banner-top", style:"justify-content:space-between;margin-bottom:8px;" }, [
        el("strong", { text:p.title || "修复清单" }),
        stat
      ]),
      el("div", { class:"progress" }, [bar]),
      list
    ]);
  }

  function renderNode(node) {
    if (!node || typeof node !== "object") return null;
    var type = node.typeName;
    var p = node.props || {};
    if (type === "MetricGrid") return renderMetricGrid(p);
    if (type === "Callout") return renderCallout(p);
    if (type === "FindingTable") return renderFindingTable(p);
    if (type === "AttackPath") return renderAttackPath(p);
    if (type === "EvidenceMatrix") return renderEvidenceMatrix(p);
    if (type === "RemediationChecklist") return renderRemediation(p);
    if (type === "MarkdownBlock") return el("pre", { text:p.content || "" });
    if (type === "Section") {
      var isOpen = p.defaultOpen !== false;
      var body = el("div", { class:"section-body" + (isOpen ? "" : " hidden") }, (Array.isArray(p.children) ? p.children : []).map(renderNode));
      var caret = el("span", { class:"pill", text:isOpen ? "收起" : "展开" });
      var head = el("button", { type:"button", class:"section-btn", "aria-expanded":String(isOpen) }, [
        el("span", { class:"banner-top" }, [el("span", { text:p.title || "" }), p.badge ? el("span", { class:"pill", text:p.badge }) : null]),
        caret
      ]);
      head.addEventListener("click", function(){
        isOpen = !isOpen;
        body.classList.toggle("hidden", !isOpen);
        head.setAttribute("aria-expanded", String(isOpen));
        caret.textContent = isOpen ? "收起" : "展开";
      });
      return el("section", { class:"section" }, [head, body]);
    }
    if (type === "ReportDocument") {
      var v = String(p.verdict || "needs_review");
      return el("div", {}, [
        el("div", { class:"banner" }, [
          el("div", { class:"banner-top" }, [
            el("span", { class:"pill " + sevClass(v), text:SEV_LABEL[v] || v }),
            el("strong", { style:"font-size:17px;", text:p.title || data.title || "" })
          ]),
          p.subtitle ? el("div", { class:"subtitle", text:p.subtitle }) : null,
          el("p", { class:"banner-summary", text:p.executiveSummary || "" })
        ]),
        el("div", {}, (Array.isArray(p.sections) ? p.sections : []).map(renderNode))
      ]);
    }
    return null;
  }

  document.getElementById("md-body").textContent = data.markdown || "";
  document.getElementById("openui-body").textContent = data.openui || "（此版本未生成 OpenUI 源码）";
  var interactive = document.getElementById("pane-interactive");
  var viewNote = document.getElementById("view-note");
  if (data.parsedRoot) {
    interactive.appendChild(renderNode(data.parsedRoot));
  } else {
    viewNote.textContent = "交互视图未解析，已回退显示 Markdown 原文";
    viewNote.classList.remove("hidden");
    interactive.appendChild(el("div", { class:"card" }, [
      el("div", { class:"callout warn", style:"margin-bottom:12px;" }, [
        el("div", { class:"callout-title", text:"OpenUI 交互视图暂不可用" }),
        el("div", { class:"callout-body", text:"当前版本未包含有效 OpenUI 源码，已自动展示 Markdown 原文。" })
      ]),
      el("pre", { text:data.markdown || "" })
    ]));
  }

  var tabs = document.querySelectorAll(".tab");
  tabs.forEach(function(btn){
    btn.addEventListener("click", function(){
      var target = btn.getAttribute("data-tab");
      tabs.forEach(function(t){ t.classList.toggle("active", t === btn); });
      document.getElementById("pane-interactive").classList.toggle("hidden", target !== "interactive");
      document.getElementById("pane-md").classList.toggle("hidden", target !== "md");
      document.getElementById("pane-openui").classList.toggle("hidden", target !== "openui");
    });
  });

  document.getElementById("theme-toggle").addEventListener("click", function(){
    var root = document.documentElement;
    var cur = root.getAttribute("data-theme");
    if (!cur) cur = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    root.setAttribute("data-theme", cur === "dark" ? "light" : "dark");
  });
})();
</script>
</body>
</html>`;
}
