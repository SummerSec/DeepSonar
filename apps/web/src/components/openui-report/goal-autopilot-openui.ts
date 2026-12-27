import {
  OPENUI_REPORT_MAX_BYTES,
  type OpenUIReportVerdict,
  type ProjectGoalAutopilotResponse,
} from "@deepsonar/shared-types";
import { MODE_BADGE, OUTCOME_META, resolveDispatchedTasks, SIGNAL_LABELS } from "../goal-autopilot/goal-autopilot-view-model";
import { openuiQuote, serializeOpenUIObject, truncateOpenUIText, utf8ByteLength } from "./openui-lang-encode";

const MAX_DECISION_STEPS = 12;
const MAX_ACTION_ITEMS = 30;

function resolveVerdict(data: ProjectGoalAutopilotResponse): OpenUIReportVerdict {
  if (data.ui_mode === "platform_blocked") return "high";
  if (data.ui_mode === "waiting_human") return "needs_review";
  if (data.ui_mode === "achieved") return "clean";
  return "low";
}

export function buildGoalAutopilotMarkdown(data: ProjectGoalAutopilotResponse): string {
  const round = data.current_round;
  const modeLabel = MODE_BADGE[data.ui_mode]?.label ?? data.ui_mode;
  const lines: string[] = [
    `# ${round ? `第 ${round.round_number} 轮项目目标推进简报` : "项目目标推进简报"}`,
    "",
    `- **当前状态**：${modeLabel}`,
    `- **并发槽位**：${data.slots.occupied_slots} / ${data.slots.project_limit}（空闲 ${data.slots.free_slots}）`,
    `- **任务计数**：运行中 ${data.slots.running_count} · 待人工 ${data.slots.waiting_human_count} · 已完成 ${data.slots.completed_count} · 失败 ${data.slots.failed_count}`,
  ];
  if (round) {
    lines.push(`- **目标内容**：${round.goal_text}`);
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
): string {
  const round = data.current_round;
  const modeLabel = MODE_BADGE[data.ui_mode]?.label ?? data.ui_mode;
  const verdict = resolveVerdict(data);

  const lines: string[] = [];
  const sectionRefs: string[] = ["metrics"];

  const metrics = [
    serializeOpenUIObject([
      ["label", openuiQuote("槽位占用")],
      ["value", openuiQuote(`${data.slots.occupied_slots}/${data.slots.project_limit}`)],
      ["tone", openuiQuote(data.slots.occupied_slots >= data.slots.project_limit ? "warn" : "info")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("空闲槽位")],
      ["value", openuiQuote(String(data.slots.free_slots))],
      ["tone", openuiQuote(data.slots.free_slots > 0 ? "success" : "neutral")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("运行中")],
      ["value", openuiQuote(String(data.slots.running_count))],
      ["tone", openuiQuote(data.slots.running_count > 0 ? "info" : "neutral")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("待人工")],
      ["value", openuiQuote(String(data.slots.waiting_human_count))],
      ["tone", openuiQuote(data.slots.waiting_human_count > 0 ? "warn" : "neutral")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("已完成")],
      ["value", openuiQuote(String(data.slots.completed_count))],
      ["tone", openuiQuote(data.slots.completed_count > 0 ? "success" : "neutral")],
    ]),
    serializeOpenUIObject([
      ["label", openuiQuote("失败")],
      ["value", openuiQuote(String(data.slots.failed_count))],
      ["tone", openuiQuote(data.slots.failed_count > 0 ? "danger" : "neutral")],
    ]),
  ];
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
        ["action", openuiQuote("前往该任务画布处理人工介入请求，完成后自动唤醒下一轮评估。")],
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
          ["action", openuiQuote(truncateOpenUIText(data.platform_blocker.detail || "等待平台恢复后复核自动推进状态。", 180))],
        ]),
      );
    }
    if (data.slots.failed_count > 0) {
      actionItems.push(
        serializeOpenUIObject([
          ["priority", openuiQuote("p1")],
          ["title", openuiQuote(`复核 ${data.slots.failed_count} 项失败任务`)],
          ["target", openuiQuote("项目任务列表")],
          ["action", openuiQuote("核查失败日志，判断是否需要补充信息或重新发起评估。")],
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
    ? `修订 v${round.revision} · ${modeLabel} · 每次最多派发 ${round.max_dispatch_per_wake} 项`
    : modeLabel;
  const execSummary = round
    ? truncateOpenUIText(round.goal_text, 240)
    : "当前项目尚未设定自动推进目标。";

  const rootLine = `root = ReportDocument(${openuiQuote(title)}, ${openuiQuote(subtitle)}, ${openuiQuote(verdict)}, ${openuiQuote(execSummary)}, [${sectionRefs.join(", ")}], ${openuiQuote(modeLabel)})`;
  return [rootLine, ...lines].join("\n");
}

export function buildGoalAutopilotOpenUI(data: ProjectGoalAutopilotResponse): string {
  const full = buildSourceWithLimits(data, MAX_DECISION_STEPS);
  if (utf8ByteLength(full) <= OPENUI_REPORT_MAX_BYTES) return full;
  for (const limit of [6, 3, 0]) {
    const candidate = buildSourceWithLimits(data, limit);
    if (utf8ByteLength(candidate) <= OPENUI_REPORT_MAX_BYTES) return candidate;
  }
  return buildSourceWithLimits(data, 0);
}
