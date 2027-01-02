import { OPENUI_REPORT_MAX_BYTES, type OpenUIReportTone, type OpenUIReportVerdict } from "@deepsonar/shared-types";
import type { FindingDetail } from "../../api";
import { FINDING_TRACE_GAP_LABELS } from "../../finding-handoff";
import { FINDING_DISPOSITION_LABELS, FINDING_VERIFY_LABELS } from "../../finding-verification";
import { openuiQuote, serializeOpenUIObject, truncateOpenUIText, utf8ByteLength } from "./openui-lang-encode";

const FLOW_NODE_LABEL: Record<string, string> = {
  intent: "Intent",
  fact: "Fact",
  finding: "Finding",
  job: "Job",
  hub: "Hub",
};

const FLOW_EDGE_LABEL: Record<string, string> = {
  produces: "产出",
  evidences: "佐证",
  verifies: "验证",
  triggers: "触发",
  depends_on: "依赖",
  derived_from: "衍生",
};

const SEVERITY_LABELS: Record<string, string> = {
  critical: "严重",
  high: "高危",
  medium: "中危",
  low: "低危",
  info: "提示",
};

const MAX_ATTACK_STEPS = 12;
const MAX_MATRIX_ROWS = 60;

function shortId(id: string): string {
  return id.slice(0, 8);
}

function resolveVerdict(detail: FindingDetail): OpenUIReportVerdict {
  const { verify_status: verifyStatus, severity } = detail.finding;
  if (verifyStatus === "refuted") return "clean";
  if (verifyStatus === "needs_human") return "needs_review";
  if (severity === "critical" || severity === "high" || severity === "medium" || severity === "low") {
    return severity;
  }
  return "needs_review";
}

function severityTone(severity: string | null): OpenUIReportTone {
  if (severity === "critical" || severity === "high") return "danger";
  if (severity === "medium") return "warn";
  if (severity === "low" || severity === "info") return "info";
  return "neutral";
}

function formatSeverityLabel(severity: string | null): string {
  if (!severity) return "未分级";
  return SEVERITY_LABELS[severity] ?? severity;
}

function verifyTone(verifyStatus: string): OpenUIReportTone {
  if (verifyStatus === "confirmed") return "success";
  if (verifyStatus === "refuted") return "neutral";
  if (verifyStatus === "needs_human") return "warn";
  if (verifyStatus === "inconclusive") return "warn";
  return "info";
}

interface TraceStep {
  phase: string;
  title: string;
  detail: string;
  evidenceRef?: string;
}

function collectTraceSteps(detail: FindingDetail): { steps: TraceStep[]; total: number } {
  const all: TraceStep[] = [];
  const { trace } = detail;

  all.push({
    phase: "发现",
    title: `${trace.source.job_type} 产生 Finding`,
    detail: `来源任务状态：${trace.source.job_status}（${trace.source.at.slice(0, 19).replace("T", " ")}）`,
    evidenceRef: trace.source.node_id ?? trace.source.job_id,
  });

  for (const item of trace.evidence.review) {
    all.push({
      phase: "独立复核",
      title: truncateOpenUIText(item.title, 90) || `${item.job_type} 复核`,
      detail: `结果：${item.outcome || item.job_status}（Job #${shortId(item.job_id)}）`,
      evidenceRef: item.node_id,
    });
  }

  for (const item of trace.evidence.test) {
    all.push({
      phase: "运行实测",
      title: truncateOpenUIText(item.title, 90) || `${item.job_type} 实测`,
      detail: `结果：${item.outcome || item.job_status}（Job #${shortId(item.job_id)}）`,
      evidenceRef: item.node_id,
    });
  }

  for (const round of trace.rounds) {
    const missingText = round.missing.length > 0 ? `；缺口：${round.missing.join("、")}` : "";
    all.push({
      phase: `Verify #${round.attempt}`,
      title: truncateOpenUIText(round.summary || round.outcome || round.proposed_verdict || "等待验证", 90),
      detail: `状态：${round.outcome || round.status}${missingText}`,
      evidenceRef: round.verify_job_id ?? undefined,
    });
  }

  for (const hub of trace.hubs) {
    all.push({
      phase: "Hub",
      title: `结构化触发：${hub.trigger_kind}`,
      detail: `状态：${hub.status}（Hub Job #${shortId(hub.job_id)}）`,
      evidenceRef: hub.node_id ?? hub.job_id,
    });
  }

  return {
    steps: all.slice(0, MAX_ATTACK_STEPS),
    total: all.length,
  };
}

function collectFlowRows(detail: FindingDetail): { rows: string[][]; truncated: boolean } {
  const flowNodes = new Map(detail.trace.flow.nodes.map((node) => [node.node_id, node]));
  const linkedIds = new Set(
    detail.trace.flow.edges.flatMap((edge) => [edge.from_node_id, edge.to_node_id]),
  );
  const all: string[][] = detail.trace.flow.edges.map((edge) => {
    const from = flowNodes.get(edge.from_node_id);
    const to = flowNodes.get(edge.to_node_id);
    const fromLabel = `${FLOW_NODE_LABEL[from?.node_type ?? ""] ?? from?.node_type ?? "节点"} · ${truncateOpenUIText(from?.title || shortId(edge.from_node_id), 48)}`;
    const toLabel = `${FLOW_NODE_LABEL[to?.node_type ?? ""] ?? to?.node_type ?? "节点"} · ${truncateOpenUIText(to?.title || shortId(edge.to_node_id), 48)}`;
    return [fromLabel, FLOW_EDGE_LABEL[edge.edge_type] ?? edge.edge_type, toLabel];
  });

  const unlinkedIntents = detail.trace.flow.nodes.filter(
    (node) => node.node_type === "intent" && !linkedIds.has(node.node_id),
  );
  for (const intent of unlinkedIntents) {
    const prefix = intent.role ? `${intent.role} · ` : "";
    all.push([
      `Intent · ${prefix}${truncateOpenUIText(intent.title, 48)}`,
      "未形成结构化边",
      "—",
    ]);
  }

  return {
    rows: all.slice(0, MAX_MATRIX_ROWS),
    truncated: all.length > MAX_MATRIX_ROWS,
  };
}

export function buildFindingEvidenceMarkdown(detail: FindingDetail): string {
  const f = detail.finding;
  const verifyLabel = FINDING_VERIFY_LABELS[f.verify_status] ?? f.verify_status;
  const sevLabel = formatSeverityLabel(f.severity);
  const { steps, total } = collectTraceSteps(detail);
  const lines: string[] = [
    `# ${f.title}`,
    "",
    `- **严重度**：${sevLabel}（${f.severity}）`,
    `- **技术验证**：${verifyLabel}`,
    `- **位置**：${f.location || "未记录位置"}`,
    `- **追踪节点**：${detail.trace.node_ids.length} · **验证轮次**：${detail.trace.rounds.length} · **结构化流向边**：${detail.trace.flow.edges.length}`,
    "",
    "## 验证与证据追踪链",
    "",
  ];
  if (total > steps.length) {
    lines.push(`> 仅展示前 ${steps.length} / ${total} 步关键追踪记录。`, "");
  }
  for (const step of steps) {
    lines.push(`- **[${step.phase}] ${step.title}**：${step.detail}${step.evidenceRef ? `（${step.evidenceRef}）` : ""}`);
  }
  if (showGaps(detail)) {
    lines.push("", "## 当前证据缺口", "");
    for (const gap of detail.trace.gaps) {
      lines.push(`- ${FINDING_TRACE_GAP_LABELS[gap] ?? gap}`);
    }
  }
  return lines.join("\n");
}

function showGaps(detail: FindingDetail): boolean {
  return detail.trace.gaps.length > 0 && (detail.trace.rounds.length > 0 || detail.finding.verify_status !== "pending");
}

function resolveVerdictLabel(detail: FindingDetail): string {
  const f = detail.finding;
  const verifyLabel = FINDING_VERIFY_LABELS[f.verify_status] ?? f.verify_status;
  const sevLabel = formatSeverityLabel(f.severity);
  if (f.verify_status === "refuted") return "已排除";
  if (f.verify_status === "needs_human") return "待人工确认";
  return `${verifyLabel} · ${sevLabel}`;
}

function buildSourceWithRowLimit(detail: FindingDetail, flowRowLimit: number): string {
  const f = detail.finding;
  const verifyLabel = FINDING_VERIFY_LABELS[f.verify_status] ?? f.verify_status;
  const sevLabel = formatSeverityLabel(f.severity);
  const verdict = resolveVerdict(detail);
  const verdictLabel = resolveVerdictLabel(detail);
  const hasVisibleGaps = showGaps(detail);
  const { steps, total: totalSteps } = collectTraceSteps(detail);
  const flow = collectFlowRows(detail);
  const flowRows = flow.rows.slice(0, flowRowLimit);

  const lines: string[] = [];
  const sectionRefs: string[] = ["metrics"];

  const summaryParts = [
    `技术验证：${verifyLabel}`,
    `人工处置：${FINDING_DISPOSITION_LABELS[f.disposition || "open"] ?? "未记录"}`,
    `Verify ${detail.trace.rounds.length} 轮`,
    `流向边 ${detail.trace.flow.edges.length} 条`,
  ];
  if (hasVisibleGaps) {
    summaryParts.push(`缺口 ${detail.trace.gaps.length} 项`);
  }

  const metricItems = [
    serializeOpenUIObject([
      ["label", openuiQuote("严重度")],
      ["value", openuiQuote(sevLabel)],
      ["tone", openuiQuote(severityTone(f.severity))],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("技术验证")],
      ["value", openuiQuote(verifyLabel)],
      ["tone", openuiQuote(verifyTone(f.verify_status))],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("验证轮次")],
      ["value", openuiQuote(String(detail.trace.rounds.length))],
      ["tone", openuiQuote(detail.trace.rounds.length > 0 ? "info" : "neutral")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("追踪节点")],
      ["value", openuiQuote(String(detail.trace.node_ids.length))],
      ["tone", openuiQuote("neutral")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("结构化流向边")],
      ["value", openuiQuote(String(detail.trace.flow.edges.length))],
      ["tone", openuiQuote(detail.trace.flow.edges.length > 0 ? "info" : "neutral")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("待补缺口")],
      ["value", openuiQuote(String(detail.trace.gaps.length))],
      ["tone", openuiQuote(hasVisibleGaps ? "warn" : detail.trace.gaps.length === 0 ? "success" : "neutral")],
    ]),
  ];
  lines.push(`metrics = MetricGrid([${metricItems.join(", ")}])`);

  if (hasVisibleGaps) {
    const gapText = detail.trace.gaps.map((gap) => FINDING_TRACE_GAP_LABELS[gap] ?? gap).join("、");
    lines.push(
      `gapNotice = Callout("warn", ${openuiQuote(`当前存在 ${detail.trace.gaps.length} 项证据缺口`)}, ${openuiQuote(truncateOpenUIText(gapText, 300))})`,
    );
    sectionRefs.push("gapNotice");
  }

  const serializedSteps = steps.map((step) =>
    serializeOpenUIObject([
      ["phase", openuiQuote(truncateOpenUIText(step.phase, 28))],
      ["title", openuiQuote(truncateOpenUIText(step.title, 100))],
      ["detail", openuiQuote(truncateOpenUIText(step.detail, 240))],
      ["evidenceRef", step.evidenceRef ? openuiQuote(truncateOpenUIText(step.evidenceRef, 80)) : undefined],
    ]),
  );
  const pathBadge = totalSteps > steps.length ? `${steps.length}/${totalSteps} 步` : `${steps.length} 步`;
  lines.push(
    `tracePath = AttackPath(${openuiQuote("证据链时序")}, ${openuiQuote(f.severity ?? "")}, "", [${serializedSteps.join(", ")}])`,
  );
  lines.push(
    `traceSec = Section(${openuiQuote("验证与证据追踪链")}, ${openuiQuote(pathBadge)}, true, [tracePath])`,
  );
  sectionRefs.push("traceSec");

  if (flowRows.length > 0) {
    const serializedRows = flowRows.map(
      (row) => `[${row.map((cell) => openuiQuote(truncateOpenUIText(cell, 80))).join(", ")}]`,
    );
    const caption = flow.truncated || flowRows.length < flow.rows.length
      ? `仅展示前 ${flowRows.length} 条结构化流向记录。`
      : `共 ${flowRows.length} 条结构化流向记录。`;
    lines.push(
      `flowMatrix = EvidenceMatrix(${openuiQuote("Fact / Intent 流向矩阵")}, [${openuiQuote("来源节点")}, ${openuiQuote("关系")}, ${openuiQuote("目标节点")}], [${serializedRows.join(", ")}], ${openuiQuote(caption)})`,
    );
    lines.push(
      `flowSec = Section(${openuiQuote("Fact / Intent 结构化流向")}, ${openuiQuote(`${flowRows.length} 条`)}, true, [flowMatrix])`,
    );
    sectionRefs.push("flowSec");
  }

  const subtitle = `${f.profile} · ${f.location?.trim() || "未记录位置"} · ID ${shortId(f.id)}`;
  const rootLine = `root = ReportDocument(${openuiQuote(truncateOpenUIText(f.title, 160))}, ${openuiQuote(truncateOpenUIText(subtitle, 180))}, ${openuiQuote(verdict)}, ${openuiQuote(summaryParts.join(" · "))}, [${sectionRefs.join(", ")}], ${openuiQuote(verdictLabel)})`;
  return [rootLine, ...lines].join("\n");
}

export function buildFindingEvidenceOpenUI(detail: FindingDetail): string {
  const full = buildSourceWithRowLimit(detail, MAX_MATRIX_ROWS);
  if (utf8ByteLength(full) <= OPENUI_REPORT_MAX_BYTES) return full;
  for (const limit of [30, 15, 5, 0]) {
    const candidate = buildSourceWithRowLimit(detail, limit);
    if (utf8ByteLength(candidate) <= OPENUI_REPORT_MAX_BYTES) return candidate;
  }
  return buildSourceWithRowLimit(detail, 0);
}
