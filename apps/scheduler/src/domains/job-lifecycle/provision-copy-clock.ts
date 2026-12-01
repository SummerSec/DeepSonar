/**
 * provision 阶段的拷贝时钟（#1315 r19）。
 *
 * 延时依据只来自**当前 active Attempt 的宿主专用记录**（`job_attempts.state_json`），
 * 不看 `jobs.payload_json`——后者由业务创建入口写入，不能作为宿主来源。
 *
 * 规则：
 * - 有效进度（`provision_progress_at`）必须是可解析时刻、介于 claimed_at 与 now 之间；
 * - 拷贝进行中（`provision_copy_active_at` 有效）时预算放宽到 2×；只放宽、不推起点；
 * - 硬上限仍是 `claimed_at + 2 × 预算`，卡住的准备不能靠刷标记无限续期。
 */
const ISO = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T/u;

const instant = (value: unknown, claimedAt: Date, now: Date): Date | null => {
  if (typeof value !== "string" || !ISO.test(value)) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  if (parsed.getTime() < claimedAt.getTime() || parsed.getTime() > now.getTime()) return null;
  return parsed;
};

export type ProvisionCopyClockInput = {
  claimedAt: Date | null;
  /** 当前 active Attempt 的 state_json（宿主写入）；没有 active Attempt 时为 null。 */
  attemptState: Record<string, unknown> | null;
  budgetSec: number;
  now?: Date;
};

export function provisionCopyDue(input: ProvisionCopyClockInput): boolean {
  const { claimedAt, attemptState } = input;
  if (!claimedAt || Number.isNaN(claimedAt.getTime())) return false;
  const now = input.now ?? new Date();
  const budget = Number.isSafeInteger(input.budgetSec) && input.budgetSec > 0 ? input.budgetSec : 300;
  const budgetMs = budget * 1000;
  const state = attemptState ?? {};
  const progress = instant(state.provision_progress_at, claimedAt, now);
  const copying = instant(state.provision_copy_active_at, claimedAt, now) !== null;
  const start = progress && progress.getTime() > claimedAt.getTime() ? progress : claimedAt;
  const deadline = start.getTime() + budgetMs * (copying ? 2 : 1);
  if (now.getTime() >= deadline) return true;
  return now.getTime() >= claimedAt.getTime() + 2 * budgetMs;
}
