/**
 * Frontend RepairFeedback projection (#449 / #446).
 * Historical diagnostics are distinct from host-authorized current actions.
 */

import { effectKindLabel } from "../effect-labels";
import type { GatewayStreamFailureDiagnostic } from "../GatewayStreamDiagnosticView";

export const REPAIR_CATEGORIES = [
  "model_correctable",
  "transient_retryable",
  "unknown_external_effect",
  "permanent_failure",
] as const;

export type RepairCategory = (typeof REPAIR_CATEGORIES)[number];

export interface RepairUnknownEffect {
  effect_id: string | null;
  effect_kind: string | null;
  status: string | null;
  summary: string;
}

export interface RepairFeedback {
  summary: string;
  category: RepairCategory;
  stage: string | null;
  field_path: string | null;
  expected: string | null;
  observed: string | null;
  accepted_effects: string[];
  unknown_effects: RepairUnknownEffect[];
  alternatives: string[];
  remaining_budget: string | null;
  next_step: string;
  source_error: string | null;
}

export const REPAIR_CATEGORY_META: Record<
  RepairCategory,
  { label: string; tone: string; confirmRequired: boolean; allowUnconditionalRetry: boolean }
> = {
  model_correctable: {
    label: "可交回模型修复",
    tone: "#38bdf8",
    confirmRequired: false,
    allowUnconditionalRetry: false,
  },
  transient_retryable: {
    label: "可申请重新执行",
    tone: "#e8bd70",
    confirmRequired: false,
    allowUnconditionalRetry: false,
  },
  unknown_external_effect: {
    label: "需要确认",
    tone: "#e8bd70",
    confirmRequired: true,
    allowUnconditionalRetry: false,
  },
  permanent_failure: {
    label: "运行已结束或无法继续",
    tone: "#ed6a7f",
    confirmRequired: true,
    allowUnconditionalRetry: false,
  },
};

const FIELD_PATH = /(?:field|path|at)\s+[`'"]?([A-Za-z_][\w.[\]]*)|[A-Za-z_][\w]*\[[0-9]+\](?:\.[A-Za-z_][\w]*)+/;

export function parseErrorCode(error: string | null | undefined): { code: string | null; message: string } {
  const raw = typeof error === "string" ? error.trim() : "";
  if (!raw) return { code: null, message: "" };
  const match = /^([A-Z][A-Z0-9_]{2,})[:：]\s*(.*)$/s.exec(raw);
  if (match) return { code: match[1], message: match[2].trim() || raw };
  return { code: null, message: raw };
}

export function extractFieldPath(error: string | null | undefined): string | null {
  const text = typeof error === "string" ? error : "";
  const match = FIELD_PATH.exec(text);
  return match?.[1] ?? match?.[0] ?? null;
}

export function describeUnknownEffect(
  kind: string | null | undefined,
  options?: { usageAwaitingVerification?: boolean },
): string {
  const normalized = (kind ?? "").trim();
  if (normalized === "provision") return "沙箱创建结果未确认，可能残留沙箱，请谨慎确认后再重试";
  if (normalized === "agent_run" || normalized === "agent_resume") return "进程可能已产生影响，请人工判断";
  if (normalized === "gateway_model_request") {
    return options?.usageAwaitingVerification
      ? "模型请求完整用量尚未核实，不阻塞业务完成；原账本保持 unknown 且不得重放"
      : "模型请求结果未确认，请核对网关账本与效果记录，不得自动重放";
  }
  return "未决外部效果，请人工判断";
}

export function aggregateSettledEffects(
  effects: readonly { effect_kind?: string | null; status?: string | null }[],
): string[] {
  const counts = new Map<string, number>();
  for (const effect of effects) {
    if (effect.status !== "settled") continue;
    const kind = effectKindLabel((effect.effect_kind ?? "").trim());
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts.entries()].map(([kind, count]) => `${kind} ×${count}`);
}

export function classifyRepairCategory(input: {
  status?: string | null;
  error?: string | null;
  hasUnknownEffects?: boolean;
  hasEffectLedger?: boolean;
  canCorrect?: boolean;
  canRecover?: boolean;
}): RepairCategory {
  if (input.hasUnknownEffects) return "unknown_external_effect";
  if (input.canCorrect && input.status === "running") return "model_correctable";
  if (input.canRecover) return "transient_retryable";
  return "permanent_failure";
}

function gatewayObservation(error: string, diagnostic?: GatewayStreamFailureDiagnostic | null): string | null {
  const main = diagnostic?.match_status === "matched" && diagnostic.workload === "main" ? diagnostic : null;
  if (main?.category === "upstream_queue_reported") {
    return "上游提示模型正在排队。是否已执行或计费仍未知，请让管理员在提供方核对原请求，平台不会自动重发。";
  }
  if (main?.http_status === 406) {
    return "网关收到 HTTP 406 拒绝，未确认排队。请核对模型和请求格式，再向提供方确认是否执行或计费。";
  }
  // Older attempts have no structured status. Describe the client observation
  // separately, without upgrading its message to a gateway or billing fact.
  if (main?.http_status == null && /DevEco Code: .{0,160}in position [0-9]{1,10} of the queue[.].{0,100}\(HTTP 406\)/iu.test(error)) {
    return "客户端提示模型排队（HTTP 406），网关未确认排队状态。请让管理员核对原请求的执行和计费记录。";
  }
  if (diagnostic?.client_error_category !== "malformed_sse_json" && !/malformed server-sent event JSON/iu.test(error)) return null;
  const observed = main?.category === "stream_truncated" ? "网关收到的响应提前结束。"
    : main?.category === "upstream_error" ? "网关在末次主请求中记录到上游报错。"
    : main?.category === "malformed_json" ? "网关也检测到无效 JSON。"
    : "网关没有可确认的对应原因。";
  return "客户端无法解析模型返回的数据流。" + observed + "请先核对原请求的输出和用量，避免重复执行。";
}

export function projectRepairFeedback(input: {
  gatewayDiagnostic?: GatewayStreamFailureDiagnostic | null;
  status?: string | null;
  error?: string | null;
  stage?: string | null;
  unknownEffects?: readonly { effect_kind?: string | null; effect_id?: string | null; status?: string | null; usage_awaiting_verification?: boolean }[];
  acceptedEffects?: readonly { effect_kind?: string | null; effect_id?: string | null; status?: string | null }[];
  remainingBudget?: string | null;
  hasEffectLedger?: boolean;
  currentState?: { authority: "scheduler"; status: string; allowed_actions: readonly string[]; blocker: string | null } | null;
}): RepairFeedback {
  const unknownEffects = input.unknownEffects ?? [];
  const hasUnknownEffects = unknownEffects.length > 0;
  const current = input.currentState?.authority === "scheduler" && input.currentState.status === input.status
    ? input.currentState : null;
  const category = classifyRepairCategory({
    status: input.status,
    error: input.error,
    hasUnknownEffects: hasUnknownEffects || current?.allowed_actions.includes("reconcile_effects"),
    hasEffectLedger: input.hasEffectLedger,
    canCorrect: current?.allowed_actions.includes("correct_proposal"),
    canRecover: current?.allowed_actions.includes("request_recovery"),
  });
  const { code, message } = parseErrorCode(input.error);
  const observation = input.status === "failed" ? gatewayObservation(message, input.gatewayDiagnostic) : null;
  const unknownViews: RepairUnknownEffect[] = unknownEffects.map((effect) => ({
    effect_id: effect.effect_id ?? null,
    effect_kind: effect.effect_kind ?? null,
    status: effect.status ?? "unknown",
    summary: describeUnknownEffect(effect.effect_kind, {
      usageAwaitingVerification: effect.usage_awaiting_verification === true,
    }),
  }));
  return {
    summary: observation ?? (hasUnknownEffects || current?.allowed_actions.includes("reconcile_effects")
      ? "这次运行还有未核实的执行结果，需要维护者检查。"
      : input.status === "running" && current?.allowed_actions.includes("correct_proposal") ? "当前执行可以提交修正。"
      : input.status === "timeout" ? "这次运行因超时结束。"
      : input.status === "orphan" ? "这次运行失去连接，已经结束。"
      : ["failed", "cancelled", "succeeded"].includes(input.status ?? "") ? "这次运行已结束。"
      : "当前执行遇到了问题，请查看运行记录。"),
    category,
    stage: input.stage ?? (input.status ? `job.${input.status}` : null),
    field_path: observation ? null : extractFieldPath(input.error),
    expected: expectedShape(category, code),
    observed: observation ? null : message || null,
    accepted_effects: aggregateSettledEffects(input.acceptedEffects ?? []),
    unknown_effects: unknownViews,
    alternatives: alternativesFor(category),
    remaining_budget: input.remainingBudget ?? null,
    next_step: nextStepFor(category, unknownViews),
    source_error: observation ? null : input.error ?? null,
  };
}

export function repairAllowsUnconditionalRetry(feedback: RepairFeedback | null | undefined): boolean {
  return Boolean(feedback && REPAIR_CATEGORY_META[feedback.category].allowUnconditionalRetry);
}

function expectedShape(category: RepairCategory, code: string | null): string | null {
  if (category === "model_correctable") {
    return code ? `符合 ${code} 对应契约的输入` : "符合当前控制契约的结构化输入";
  }
  if (category === "unknown_external_effect") return "外部效果已确认或已显式忽略";
  return null;
}

function alternativesFor(category: RepairCategory): string[] {
  switch (category) {
    case "model_correctable":
      return ["按宿主当前许可修正字段和提案"];
    case "transient_retryable":
      return ["读取宿主恢复投影；效果已结算仍须重新检查生命周期和授权"];
    case "unknown_external_effect":
      return [];
    case "permanent_failure":
      return ["转人工判断", "补充要求后另开一轮"];
  }
}

function nextStepFor(category: RepairCategory, unknownEffects: readonly RepairUnknownEffect[] = []): string {
  switch (category) {
    case "model_correctable":
      return "把出错字段、期望形状和当前观测发回模型，不要无上下文重放。";
    case "transient_retryable":
      return "先读取宿主当前允许动作；历史错误和已结算账本均不授予同会话重试权限。";
    case "unknown_external_effect":
      if (unknownEffects.length > 0 && unknownEffects.every((effect) => effect.effect_kind === "provision")) {
        return "沙箱创建处于未知窗口，可能已有残留。先确认外部状态再决定是否重跑，不要当成无外部后果。";
      }
      return "先确认未决外部效果。未确认前不能当作普通失败，也不能无条件重试。";
    case "permanent_failure":
      return "读取宿主当前状态，区分平台恢复阻塞与真正需要人的决策；不自动换配置重跑。";
  }
}
