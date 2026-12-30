import {
  OPENUI_REPORT_MAX_BYTES,
  type GoalAutopilotConfirmedFindingItem,
  type OpenUIReportVerdict,
  type ProjectAutodispatchDecisionItem,
  type ProjectGoalAutopilotResponse,
} from "@deepsonar/shared-types";
import {
  formatDecisionResultLabel,
  MODE_BADGE,
  OUTCOME_META,
  resolveDispatchedTasks,
  SIGNAL_LABELS,
} from "../goal-autopilot/goal-autopilot-view-model";
import { openuiQuote, serializeOpenUIObject, truncateOpenUIText, utf8ByteLength } from "./openui-lang-encode";

const MAX_DECISION_STEPS = 12;
const MAX_ACTION_ITEMS = 30;
const MAX_FINDING_ROWS = 20;
const LONG_GOAL_EXPAND_THRESHOLD = 240;
const LONG_EVAL_DETAIL_THRESHOLD = 180;

function resolveVerdict(data: ProjectGoalAutopilotResponse): OpenUIReportVerdict {
  if (data.ui_mode === "platform_blocked") return "high";
  if (data.ui_mode === "waiting_human") return "needs_review";
  if (data.ui_mode === "achieved") return "clean";
  return "low";
}

function resolveDecisionVerdict(
  data: ProjectGoalAutopilotResponse,
  decision: ProjectAutodispatchDecisionItem,
): OpenUIReportVerdict {
  if (decision.outcome === "failed" || decision.outcome === "suspended_platform") return "high";
  if (decision.outcome === "rejected_preflight") return "needs_review";
  if (decision.outcome === "slept" && decision.reason_code === "goal_achieved") return "clean";
  if (data.ui_mode === "waiting_human") return "needs_review";
  return "low";
}

function serializeMetric(
  label: string,
  value: string,
  tone: "neutral" | "info" | "success" | "warn" | "danger",
  hint?: string,
): string {
  return serializeOpenUIObject([
    ["label", openuiQuote(label)],
    ["value", openuiQuote(value)],
    ["tone", openuiQuote(tone)],
    ["hint", hint ? openuiQuote(hint) : undefined],
  ]);
}

function buildMetricsList(data: ProjectGoalAutopilotResponse): string[] {
  const fs = data.findings_summary;
  if (fs) {
    const activeHighCritical = fs.active_confirmed_by_severity.critical + fs.active_confirmed_by_severity.high;
    return [
      serializeMetric("有效高危/严重", String(activeHighCritical), activeHighCritical > 0 ? "danger" : "neutral"),
      serializeMetric("有效已确认簇", String(fs.active_confirmed_distinct_clusters), fs.active_confirmed_distinct_clusters > 0 ? "success" : "neutral"),
      ...(fs.current_round
        ? [serializeMetric("本轮新增有效簇", String(fs.current_round.active_confirmed_distinct_clusters), fs.current_round.active_confirmed_distinct_clusters > 0 ? "success" : "neutral")]
        : []),
      serializeMetric("待验证", String(fs.pending_or_verifying_count), fs.pending_or_verifying_count > 0 ? "warn" : "neutral"),
      serializeMetric("待人工", String(fs.needs_human_count + data.slots.waiting_human_count), fs.needs_human_count + data.slots.waiting_human_count > 0 ? "warn" : "neutral"),
      serializeMetric("在途任务", `${data.slots.occupied_slots}/${data.slots.project_limit}`, data.slots.occupied_slots >= data.slots.project_limit ? "warn" : "info"),
    ];
  }
  return [
    serializeMetric("在途任务", `${data.slots.occupied_slots}/${data.slots.project_limit}`, data.slots.occupied_slots >= data.slots.project_limit ? "warn" : "info"),
    serializeMetric("可补位", String(data.slots.free_slots), data.slots.free_slots > 0 ? "success" : "neutral"),
    serializeMetric("运行中", String(data.slots.running_count), data.slots.running_count > 0 ? "info" : "neutral"),
    serializeMetric("待人工", String(data.slots.waiting_human_count), data.slots.waiting_human_count > 0 ? "warn" : "neutral"),
    serializeMetric("已完成", String(data.slots.completed_count), data.slots.completed_count > 0 ? "success" : "neutral"),
    serializeMetric("失败", String(data.slots.failed_count), data.slots.failed_count > 0 ? "danger" : "neutral"),
  ];
}

function buildEvaluationMetricsList(data: ProjectGoalAutopilotResponse): string[] {
  const fs = data.findings_summary;
  if (fs) {
    const waitingTotal = fs.needs_human_count + data.slots.waiting_human_count;
    const activeHighCritical = fs.active_confirmed_by_severity.critical + fs.active_confirmed_by_severity.high;
    return [
      serializeMetric("有效高危/严重", String(activeHighCritical), activeHighCritical > 0 ? "danger" : "neutral"),
      serializeMetric(
        "有效已确认簇",
        String(fs.active_confirmed_distinct_clusters),
        fs.active_confirmed_distinct_clusters > 0 ? "success" : "neutral",
      ),
      ...(fs.current_round
        ? [serializeMetric("本轮新增有效簇", String(fs.current_round.active_confirmed_distinct_clusters), fs.current_round.active_confirmed_distinct_clusters > 0 ? "success" : "neutral")]
        : []),
      serializeMetric("待验证", String(fs.pending_or_verifying_count), fs.pending_or_verifying_count > 0 ? "warn" : "neutral"),
      serializeMetric("待人工", String(waitingTotal), waitingTotal > 0 ? "warn" : "neutral"),
    ];
  }
  return [
    serializeMetric("可补位", String(data.slots.free_slots), data.slots.free_slots > 0 ? "success" : "neutral"),
    serializeMetric("待人工", String(data.slots.waiting_human_count), data.slots.waiting_human_count > 0 ? "warn" : "neutral"),
    serializeMetric("已完成", String(data.slots.completed_count), data.slots.completed_count > 0 ? "success" : "neutral"),
    serializeMetric("失败", String(data.slots.failed_count), data.slots.failed_count > 0 ? "danger" : "neutral"),
  ];
}

function serializeFindingRows(findings: readonly GoalAutopilotConfirmedFindingItem[]): string[] {
  return findings.slice(0, MAX_FINDING_ROWS).map((item) =>
    serializeOpenUIObject([
      ["id", openuiQuote(item.id)],
      ["title", openuiQuote(truncateOpenUIText(item.title, 120))],
      ["severity", openuiQuote(item.severity || "info")],
      ["verifyStatus", openuiQuote("confirmed")],
      ["location", item.canvas_id ? openuiQuote(`任务 ${item.canvas_id.slice(0, 8)}`) : undefined],
      ["summary", item.cluster_confirmed_count > 1 ? openuiQuote(`同簇确认 ${item.cluster_confirmed_count} 条`) : undefined],
    ]),
  );
}

export function extractCompactSummary(detail: string | null | undefined, fallback: string): string {
  const normalized = (detail ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return fallback;
  if (normalized.length <= LONG_EVAL_DETAIL_THRESHOLD) return normalized;
  const sentenceEnd = normalized.search(/[。；！？]/);
  if (sentenceEnd >= 12 && sentenceEnd < LONG_EVAL_DETAIL_THRESHOLD) {
    return normalized.slice(0, sentenceEnd + 1);
  }
  return truncateOpenUIText(normalized, LONG_EVAL_DETAIL_THRESHOLD);
}

export function buildGoalAutopilotMarkdown(data: ProjectGoalAutopilotResponse): string {
  const round = data.current_round;
  const modeLabel = MODE_BADGE[data.ui_mode]?.label ?? data.ui_mode;
  const fs = data.findings_summary;
  const lines: string[] = [
    `# ${round ? `第 ${round.round_number} 轮项目目标推进简报` : "项目目标推进简报"}`,
    "",
    `- **当前状态**：${modeLabel}`,
    `- **在途任务**：${data.slots.occupied_slots} / ${data.slots.project_limit}（可补位 ${data.slots.free_slots}）`,
    `- **任务计数**：运行中 ${data.slots.running_count} · 待人工 ${data.slots.waiting_human_count} · 已完成 ${data.slots.completed_count} · 失败 ${data.slots.failed_count}`,
  ];
  if (fs) {
    const activeHighCritical = fs.active_confirmed_by_severity.critical + fs.active_confirmed_by_severity.high;
    const roundSuffix = fs.current_round
      ? ` · 本轮新增有效簇 ${fs.current_round.active_confirmed_distinct_clusters}`
      : "";
    lines.push(
      `- **发现统计**：有效高危/严重 ${activeHighCritical} · 有效已确认簇 ${fs.active_confirmed_distinct_clusters}${roundSuffix} · 已归档确认簇 ${fs.archived_confirmed_distinct_clusters} · 待验证 ${fs.pending_or_verifying_count} · 待人工 ${fs.needs_human_count}`,
    );
  }
  if (round) {
    lines.push("", "## 当前目标", "", round.goal_text);
  }
  const findings = data.recent_confirmed_findings ?? [];
  if (findings.length > 0) {
    lines.push("", "## 近期已确认发现", "");
    for (const item of findings.slice(0, MAX_FINDING_ROWS)) {
      lines.push(`- [${item.severity || "info"}] ${item.title}（${item.id.slice(0, 8)}）`);
    }
  }
  if (data.decisions.length > 0) {
    lines.push("", "## 近期调度决策轨迹", "");
    for (const decision of data.decisions.slice(0, MAX_DECISION_STEPS)) {
      const signal = SIGNAL_LABELS[decision.trigger_signal] ?? decision.trigger_signal;
      const outcome = OUTCOME_META[decision.outcome]?.label ?? decision.outcome;
      lines.push(`- **[${signal}] ${outcome}**：${decision.reason_detail || decision.decision_job_error || "无补充说明"}`);
    }
  }
  if (data.waiting_human_tasks.length > 0) {
    lines.push("", "## 待人工处理任务", "");
    for (const task of data.waiting_human_tasks) {
      lines.push(`- ${task.title}（${task.canvas_id.slice(0, 8)}）`);
    }
  }
  return lines.join("\n");
}

function buildSourceWithLimits(
  data: ProjectGoalAutopilotResponse,
  decisionLimit: number,
  findingLimit: number,
): string {
  const round = data.current_round;
  const modeLabel = MODE_BADGE[data.ui_mode]?.label ?? data.ui_mode;
  const verdict = resolveVerdict(data);

  const lines: string[] = [];
  const sectionRefs: string[] = ["metrics"];

  const metrics = buildMetricsList(data);
  lines.push(`metrics = MetricGrid([${metrics.join(", ")}])`);

  if (data.platform_blocker.active) {
    lines.push(
      `stateNotice = Callout("danger", ${openuiQuote(data.platform_blocker.cause_label || "平台暂不可用")}, ${openuiQuote(truncateOpenUIText(data.platform_blocker.detail || "平台恢复后自动继续推进。", 260))})`,
    );
    sectionRefs.push("stateNotice");
  } else if (data.ui_mode === "waiting_human") {
    lines.push(
      `stateNotice = Callout("warn", ${openuiQuote("等待人工处理")}, ${openuiQuote(truncateOpenUIText(round?.sleep_reason_detail || `有 ${data.waiting_human_tasks.length} 项任务等待人工回复。`, 260))})`,
    );
    sectionRefs.push("stateNotice");
  } else if (round?.sleep_reason_detail) {
    const tone = data.ui_mode === "achieved" ? "success" : "info";
    lines.push(
      `stateNotice = Callout(${openuiQuote(tone)}, ${openuiQuote(modeLabel)}, ${openuiQuote(truncateOpenUIText(round.sleep_reason_detail, 260))})`,
    );
    sectionRefs.push("stateNotice");
  }

  if (round) {
    const goalDefaultOpen = round.goal_text.length <= LONG_GOAL_EXPAND_THRESHOLD && !round.goal_text.includes("\n");
    lines.push(`goalBlock = MarkdownBlock(${openuiQuote(round.goal_text)})`);
    lines.push(
      `goalSec = Section(${openuiQuote("当前目标")}, ${openuiQuote(`第 ${round.round_number} 轮 · v${round.revision}`)}, ${goalDefaultOpen ? "true" : "false"}, [goalBlock])`,
    );
    sectionRefs.push("goalSec");
  }

  const findings = (data.recent_confirmed_findings ?? []).slice(0, findingLimit);
  if (findings.length > 0) {
    const rows = serializeFindingRows(findings);
    lines.push(`findingTable = FindingTable(${openuiQuote("近期已确认发现")}, [${rows.join(", ")}])`);
    lines.push(
      `findingSec = Section(${openuiQuote("近期已确认发现")}, ${openuiQuote(`${findings.length} 条`)}, false, [findingTable])`,
    );
    sectionRefs.push("findingSec");
  }

  const orderedDecisions = data.decisions.slice(0, decisionLimit).reverse();
  if (orderedDecisions.length > 0) {
    const steps = orderedDecisions.map((item) => {
      const signal = SIGNAL_LABELS[item.trigger_signal] ?? item.trigger_signal;
      const outcomeMeta = OUTCOME_META[item.outcome] ?? { label: item.outcome, tone: "muted" };
      const tasks = resolveDispatchedTasks(item);
      const taskSuffix = tasks.length > 0 ? `；派发 ${tasks.length} 项任务` : "";
      const detail = item.reason_detail || item.decision_job_error || `修订 v${item.goal_revision} 评估记录`;
      return serializeOpenUIObject([
        ["phase", openuiQuote(truncateOpenUIText(signal, 24))],
        ["title", openuiQuote(`${outcomeMeta.label} · v${item.goal_revision}`)],
        ["detail", openuiQuote(truncateOpenUIText(`${detail}${taskSuffix}`, 220))],
        ["evidenceRef", item.decision_job_id ? openuiQuote(item.decision_job_id) : undefined],
      ]);
    });
    lines.push(
      `decisionPath = AttackPath(${openuiQuote("调度决策时序（旧 → 新）")}, "", "", [${steps.join(", ")}])`,
    );
    lines.push(
      `decisionSec = Section(${openuiQuote("近期调度决策轨迹")}, ${openuiQuote(`${orderedDecisions.length} 条`)}, true, [decisionPath])`,
    );
    sectionRefs.push("decisionSec");
  }

  const actionItems: string[] = [];
  for (const task of data.waiting_human_tasks.slice(0, MAX_ACTION_ITEMS)) {
    actionItems.push(
      serializeOpenUIObject([
        ["priority", openuiQuote("p1")],
        ["title", openuiQuote(truncateOpenUIText(`回复任务：${task.title}`, 90))],
        ["target", openuiQuote(task.canvas_id.slice(0, 8))],
        ["action", openuiQuote("打开任务画布回复人工请求。")],
      ]),
    );
  }
  if (actionItems.length === 0 && (data.platform_blocker.active || data.slots.failed_count > 0)) {
    if (data.platform_blocker.active) {
      actionItems.push(
        serializeOpenUIObject([
          ["priority", openuiQuote("p0")],
          ["title", openuiQuote("排查平台阻塞原因")],
          ["target", openuiQuote(data.platform_blocker.cause_label || "平台状态")],
          ["action", openuiQuote(truncateOpenUIText(data.platform_blocker.detail || "等待平台恢复后复核目标驱动状态。", 180))],
        ]),
      );
    }
    if (data.slots.failed_count > 0) {
      actionItems.push(
        serializeOpenUIObject([
          ["priority", openuiQuote("p1")],
          ["title", openuiQuote(`复核 ${data.slots.failed_count} 项失败任务`)],
          ["target", openuiQuote("项目任务列表")],
          ["action", openuiQuote("打开任务查看失败日志。")],
        ]),
      );
    }
  }

  if (actionItems.length > 0) {
    lines.push(
      `actions = RemediationChecklist(${openuiQuote("待处理事项")}, [${actionItems.join(", ")}])`,
    );
    lines.push(
      `actionSec = Section(${openuiQuote("待处理与下一步")}, ${openuiQuote(`${actionItems.length} 项`)}, true, [actions])`,
    );
    sectionRefs.push("actionSec");
  }

  const title = round ? `第 ${round.round_number} 轮项目目标推进简报` : "项目目标推进简报";
  const subtitle = round
    ? `修订 v${round.revision} · ${modeLabel} · 并发任务上限 ${round.max_concurrent_tasks} 项`
    : modeLabel;
  const execSummary = round
    ? truncateOpenUIText(round.goal_text, 240)
    : "当前项目尚未设定目标驱动目标。";

  const rootLine = `root = ReportDocument(${openuiQuote(title)}, ${openuiQuote(subtitle)}, ${openuiQuote(verdict)}, ${openuiQuote(execSummary)}, [${sectionRefs.join(", ")}], ${openuiQuote(modeLabel)})`;
  return [rootLine, ...lines].join("\n");
}

export function buildGoalAutopilotOpenUI(data: ProjectGoalAutopilotResponse): string {
  const full = buildSourceWithLimits(data, MAX_DECISION_STEPS, MAX_FINDING_ROWS);
  if (utf8ByteLength(full) <= OPENUI_REPORT_MAX_BYTES) return full;
  for (const [dLimit, fLimit] of [[6, 10], [3, 5], [0, 5], [0, 0]] as const) {
    const candidate = buildSourceWithLimits(data, dLimit, fLimit);
    if (utf8ByteLength(candidate) <= OPENUI_REPORT_MAX_BYTES) return candidate;
  }
  return buildSourceWithLimits(data, 0, 0);
}

export function buildGoalEvaluationMarkdown(
  data: ProjectGoalAutopilotResponse,
  decision: ProjectAutodispatchDecisionItem,
): string {
  const round = data.current_round;
  const signal = SIGNAL_LABELS[decision.trigger_signal] ?? decision.trigger_signal;
  const detailText = (decision.reason_detail || decision.decision_job_error || "").trim();
  const fs = data.findings_summary;
  const lines: string[] = [
    `### ${formatDecisionResultLabel(decision)}`,
    "",
    `- **触发**：${signal} · 第 ${round?.round_number ?? 1} 轮 v${decision.goal_revision}`,
  ];
  if (fs) {
    const activeHighCritical = fs.active_confirmed_by_severity.critical + fs.active_confirmed_by_severity.high;
    const roundSuffix = fs.current_round
      ? ` · 本轮新增有效簇 ${fs.current_round.active_confirmed_distinct_clusters}`
      : "";
    lines.push(
      `- **发现统计**：有效高危/严重 ${activeHighCritical} · 有效已确认簇 ${fs.active_confirmed_distinct_clusters}${roundSuffix} · 已归档确认簇 ${fs.archived_confirmed_distinct_clusters} · 待验证 ${fs.pending_or_verifying_count} · 待人工 ${fs.needs_human_count}`,
    );
  } else {
    lines.push(
      `- **在途任务**：${data.slots.occupied_slots}/${data.slots.project_limit} · 运行中 ${data.slots.running_count} · 已完成 ${data.slots.completed_count}`,
    );
  }
  if (detailText) {
    lines.push("", detailText);
  }
  const findings = data.recent_confirmed_findings ?? [];
  if (findings.length > 0) {
    lines.push("", "## 近期已确认发现", "");
    for (const item of findings.slice(0, MAX_FINDING_ROWS)) {
      lines.push(`- [${item.severity || "info"}] ${item.title}（${item.id.slice(0, 8)}）`);
    }
  }
  return lines.join("\n");
}

function buildEvaluationSourceWithLimits(
  data: ProjectGoalAutopilotResponse,
  decision: ProjectAutodispatchDecisionItem,
  findingLimit: number,
): string {
  const round = data.current_round;
  const signal = SIGNAL_LABELS[decision.trigger_signal] ?? decision.trigger_signal;
  const verdict = resolveDecisionVerdict(data, decision);
  const outcomeMeta = OUTCOME_META[decision.outcome] ?? { label: decision.outcome, tone: "muted" };
  const verdictLabel = decision.outcome === "slept" && decision.reason_code === "goal_achieved"
    ? "本轮已达成"
    : outcomeMeta.label;
  const detailText = (decision.reason_detail || decision.decision_job_error || "").trim();
  const isLongDetail = detailText.length > LONG_EVAL_DETAIL_THRESHOLD || detailText.includes("\n");
  const title = formatDecisionResultLabel(decision);
  const subtitle = `触发：${signal} · 第 ${round?.round_number ?? 1} 轮 v${decision.goal_revision}`;
  const execSummary = extractCompactSummary(detailText, "本次评估已记录决策结果。");

  const lines: string[] = [];
  const sectionRefs: string[] = ["metrics"];

  const metrics = buildEvaluationMetricsList(data);
  lines.push(`metrics = MetricGrid([${metrics.join(", ")}])`);

  const normalizedDetail = detailText.replace(/\s+/g, " ").trim();
  if (detailText && isLongDetail) {
    lines.push(`evalDetail = MarkdownBlock(${openuiQuote(detailText)})`);
    lines.push(
      `evalDetailSec = Section(${openuiQuote("完整评估说明")}, ${openuiQuote(`${detailText.length} 字`)}, false, [evalDetail])`,
    );
    sectionRefs.push("evalDetailSec");
  } else if (detailText && normalizedDetail !== execSummary) {
    const tone = decision.outcome === "failed" || decision.outcome === "suspended_platform"
      ? "danger"
      : decision.outcome === "rejected_preflight"
        ? "warn"
        : decision.outcome === "dispatched" || (decision.outcome === "slept" && decision.reason_code === "goal_achieved")
          ? "success"
          : "info";
    lines.push(`evalNote = Callout(${openuiQuote(tone)}, ${openuiQuote("评估结论")}, ${openuiQuote(detailText)})`);
    sectionRefs.push("evalNote");
  }

  const findings = (data.recent_confirmed_findings ?? []).slice(0, findingLimit);
  if (findings.length > 0) {
    const rows = serializeFindingRows(findings);
    lines.push(`findingTable = FindingTable(${openuiQuote("近期已确认发现")}, [${rows.join(", ")}])`);
    lines.push(
      `findingSec = Section(${openuiQuote("近期已确认发现")}, ${openuiQuote(`${findings.length} 条`)}, false, [findingTable])`,
    );
    sectionRefs.push("findingSec");
  }

  const rootLine = `root = ReportDocument(${openuiQuote(title)}, ${openuiQuote(subtitle)}, ${openuiQuote(verdict)}, ${openuiQuote(execSummary)}, [${sectionRefs.join(", ")}], ${openuiQuote(verdictLabel)})`;
  return [rootLine, ...lines].join("\n");
}

export function buildGoalEvaluationOpenUI(
  data: ProjectGoalAutopilotResponse,
  decision: ProjectAutodispatchDecisionItem,
): string {
  const full = buildEvaluationSourceWithLimits(data, decision, MAX_FINDING_ROWS);
  if (utf8ByteLength(full) <= OPENUI_REPORT_MAX_BYTES) return full;
  for (const fLimit of [10, 5, 0] as const) {
    const candidate = buildEvaluationSourceWithLimits(data, decision, fLimit);
    if (utf8ByteLength(candidate) <= OPENUI_REPORT_MAX_BYTES) return candidate;
  }
  return buildEvaluationSourceWithLimits(data, decision, 0);
}
