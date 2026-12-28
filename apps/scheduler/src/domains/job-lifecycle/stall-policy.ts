/** Chrome 长工具镜像的 stall 下限；不抬高全局 DEEPSONAR_JOB_STALL_SEC。 */
export const CHROME_JOB_STALL_SEC = Object.freeze({
  "deepsonar-chrome-audit": 5_400,
  "deepsonar-chrome-test": 5_400,
  "deepsonar-chrome-fuzz": 10_800,
  "deepsonar-chrome-asan": 5_400,
});

/** Hub 读大图时常 15 分钟内发不出 tool.call；心跳不算进度。 */
export const HUB_JOB_STALL_SEC = 5_400;

/**
 * #1086：in-flight tool 不再无条件豁免。per-image stall 下限只描述「事件静默」，
 * 而挂死的 bash（`python3 -` 等 stdin、`tee` 管道往死进程）在租约健康时能一直占槽。
 * 该豁免按同一 floor 派生的 in-flight 预算封顶：max(floor × 2, 3600)，既保留 chrome
 * 家族 1–3h 的合法长工具空间，又让基础镜像在 1h 内收口挂死工具。
 */
export const INFLIGHT_TOOL_BUDGET_MULTIPLIER = 2;
export const INFLIGHT_TOOL_BUDGET_MIN_SEC = 3_600;
/** 结算与审计可追溯的稳定原因码：in-flight tool 超出预算。 */
export const INFLIGHT_TOOL_STALL_REASON = "reaper_inflight_tool_stalled";
export const INFLIGHT_TOOL_STALL_ERROR = "in-flight tool 超出预算：工具未报告完成，事件静默超过时限。进程活性未知。";
/** #1543：软超时只预警档位（严格低于硬收口预算，仅观测不杀任务、不唤醒 Hub）。 */
export const TOOL_QUIET_ALERT_CODE = "tool_quiet";
export const TOOL_QUIET_ALERT_RATIO = 0.5;

const SPECIALIST_JOB_STALL_SEC = Object.freeze({
  ...CHROME_JOB_STALL_SEC,
});

export const TOOL_CALL_STARTED_PREFIX = "tool.call.started";
export const TOOL_CALL_COMPLETED_PREFIX = "tool.call.completed";

export type ToolCallPhase = "started" | "completed";

export function runtimeImageKeyFromSnapshot(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const value = snapshot as Record<string, unknown>;
  const runtimeImage = value.runtime_image;
  if (runtimeImage && typeof runtimeImage === "object" && !Array.isArray(runtimeImage)) {
    const key = (runtimeImage as Record<string, unknown>).image_key;
    if (typeof key === "string" && key.trim()) return key.trim();
  }
  return typeof value.runtime_image_key === "string" && value.runtime_image_key.trim()
    ? value.runtime_image_key.trim()
    : null;
}

export function resolveJobStallSec(imageKey: unknown, defaultStallSec: number, jobType?: unknown): number {
  if (!Number.isSafeInteger(defaultStallSec) || defaultStallSec <= 0) return 0;
  const key = typeof imageKey === "string" ? imageKey : "";
  const override = SPECIALIST_JOB_STALL_SEC[key as keyof typeof SPECIALIST_JOB_STALL_SEC] ?? 0;
  const typeFloor = jobType === "hub_reason" ? HUB_JOB_STALL_SEC : 0;
  return Math.max(defaultStallSec, override, typeFloor);
}

/** 单条 Shell 命令超时按镜像下限兜底：Chrome 长工具镜像沿用 CHROME_JOB_STALL_SEC，防止合法长编译/模糊测试被默认 300s 误杀。 */
export function resolveJobShellCommandTimeoutSec(imageKey: unknown, defaultShellCommandTimeoutSec: number): number {
  const base = Number.isSafeInteger(defaultShellCommandTimeoutSec) && defaultShellCommandTimeoutSec > 0 ? defaultShellCommandTimeoutSec : 300;
  const key = typeof imageKey === "string" ? imageKey : "";
  const override = SPECIALIST_JOB_STALL_SEC[key as keyof typeof SPECIALIST_JOB_STALL_SEC] ?? 0;
  return Math.max(base, override);
}

/** 同一 floor 派生出的 in-flight tool 时长预算（秒），与 stall 下限共用单一实现。 */
export function inflightToolBudgetSec(imageKey: unknown, defaultStallSec: number, jobType?: unknown): number {
  const floor = resolveJobStallSec(imageKey, defaultStallSec, jobType);
  if (floor <= 0) return 0;
  return Math.max(floor * INFLIGHT_TOOL_BUDGET_MULTIPLIER, INFLIGHT_TOOL_BUDGET_MIN_SEC);
}

/**
 * #1543：软超时预警阈值（秒），严格低于 inflightToolBudgetSec（硬收口阈值）。
 * 当 watchdog 关闭（defaultStallSec <= 0）时返回 0。
 */
export function toolQuietAlertSec(imageKey: unknown, defaultStallSec: number, jobType?: unknown): number {
  const budget = inflightToolBudgetSec(imageKey, defaultStallSec, jobType);
  if (budget <= 1) return 0;
  const floor = resolveJobStallSec(imageKey, defaultStallSec, jobType);
  const candidate = Math.max(floor, Math.floor(budget * TOOL_QUIET_ALERT_RATIO));
  return Math.min(candidate, budget - 1);
}

export interface ToolQuietAlertEvaluation {
  alert: boolean;
  code: typeof TOOL_QUIET_ALERT_CODE;
  quietSec: number;
  alertSec: number;
  budgetSec: number;
  inflightTool: string | null;
}

/**
 * #1543：评估处于运行中且有可信在飞工具的 Job 是否进入「软超时只预警（tool_quiet）」区间。
 * 严格约束：仅在 [toolQuietAlertSec, inflightToolBudgetSec) 区间内返回 alert=true；
 * 超过硬预算交给硬 Reaper 收口，绝不越权杀任务或唤醒 Hub。
 */
export function evaluateToolQuietAlert(input: {
  now: Date;
  startedAt: Date;
  lastEventAt?: Date | null;
  stallSec: number;
  imageKey?: unknown;
  jobType?: unknown;
  leaseExpiresAt?: Date | null;
  inflightTool?: string | null;
  markerAt?: Date | null;
  alreadyAlertedForSignal?: boolean;
}): ToolQuietAlertEvaluation {
  const budgetSec = inflightToolBudgetSec(input.imageKey, input.stallSec, input.jobType);
  const alertSec = toolQuietAlertSec(input.imageKey, input.stallSec, input.jobType);
  const tool = typeof input.inflightTool === "string" && input.inflightTool.trim() ? input.inflightTool.trim() : null;
  const lastActivity = input.lastEventAt && input.lastEventAt > input.startedAt ? input.lastEventAt : input.startedAt;
  const quietSec = Math.max(0, Math.floor((input.now.getTime() - lastActivity.getTime()) / 1000));
  const leaseLive = Boolean(input.leaseExpiresAt && input.leaseExpiresAt.getTime() > input.now.getTime());
  const markerTrusted = Boolean(
    input.markerAt
      && input.markerAt.getTime() >= input.startedAt.getTime()
      && input.markerAt.getTime() <= input.now.getTime(),
  );
  if (!alertSec || !budgetSec || !leaseLive || !tool || !markerTrusted || input.alreadyAlertedForSignal) {
    return { alert: false, code: TOOL_QUIET_ALERT_CODE, quietSec, alertSec, budgetSec, inflightTool: tool };
  }
  const markerQuietMs = input.now.getTime() - input.markerAt!.getTime();
  const activityQuietMs = input.now.getTime() - lastActivity.getTime();
  const inSoftWindow = markerQuietMs >= alertSec * 1000
    && activityQuietMs >= alertSec * 1000
    && markerQuietMs < budgetSec * 1000
    && activityQuietMs < budgetSec * 1000;
  return { alert: inSoftWindow, code: TOOL_QUIET_ALERT_CODE, quietSec, alertSec, budgetSec, inflightTool: tool };
}

export function toolCallProgressMessage(phase: ToolCallPhase, toolName: string): string {
  const prefix = phase === "started" ? TOOL_CALL_STARTED_PREFIX : TOOL_CALL_COMPLETED_PREFIX;
  const name = toolName.trim() || "tool";
  return `${prefix} ${name}`.slice(0, 2000);
}

export function toolCallActivityPatch(
  phase: ToolCallPhase,
  toolName: string,
  at = new Date(),
  seq?: number,
) {
  const name = (toolName.trim() || "tool").slice(0, 80);
  return {
    runtime_activity: {
      inflight_tool: phase === "started" ? name : null,
      phase,
      at: at.toISOString(),
      // #1304：Date 只有毫秒精度，同一毫秒内的 started/completed 无法靠时间戳分先后，
      // 因此再带一个单调序号；写入方与 Reaper 都只按 (at, seq) 比较。
      ...(seq === undefined ? {} : { seq }),
    },
  };
}

export function inflightToolFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const activity = (payload as Record<string, unknown>).runtime_activity;
  if (!activity || typeof activity !== "object" || Array.isArray(activity)) return null;
  const tool = (activity as Record<string, unknown>).inflight_tool;
  return typeof tool === "string" && tool.trim() ? tool.trim() : null;
}

export function toolCallPhaseFromProgressMessage(message: unknown): ToolCallPhase | null {
  if (typeof message !== "string") return null;
  if (message.startsWith(TOOL_CALL_STARTED_PREFIX)) return "started";
  if (message.startsWith(TOOL_CALL_COMPLETED_PREFIX)) return "completed";
  return null;
}

export function shouldReapStalledJob(input: {
  now: Date;
  startedAt: Date;
  lastEventAt?: Date | null;
  stallSec: number;
  imageKey?: unknown;
  jobType?: unknown;
  leaseExpiresAt?: Date | null;
  inflightTool?: string | null;
  latestToolCallPhase?: ToolCallPhase | null;
}): boolean {
  const stallSec = resolveJobStallSec(input.imageKey, input.stallSec, input.jobType);
  if (stallSec <= 0) return false;
  const lastActivity = input.lastEventAt && input.lastEventAt > input.startedAt
    ? input.lastEventAt
    : input.startedAt;
  if (lastActivity.getTime() + stallSec * 1000 >= input.now.getTime()) return false;
  const leaseLive = Boolean(input.leaseExpiresAt && input.leaseExpiresAt.getTime() > input.now.getTime());
  if (leaseLive && (Boolean(input.inflightTool) || input.latestToolCallPhase === "started")) {
    // #1086：在飞 tool 的豁免有上限；超龄的挂死工具按停滞收口。
    const budgetSec = inflightToolBudgetSec(input.imageKey, input.stallSec, input.jobType);
    return lastActivity.getTime() + budgetSec * 1000 < input.now.getTime();
  }
  return true;
}
