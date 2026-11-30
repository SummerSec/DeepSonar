/**
 * #1181：PTY 中断后的受治理自动恢复 —— 事实读取与一次性许可（第二片）。
 *
 * 第一片（`replay-licence.ts`）只给判据；这里把判据接到真实数据上：
 * - 「旧执行已退出」只认清理确认（`jobs.runtime_cleanup.state = 'confirmed'`）；
 * - 存在 `effect_pending` / `unknown` 效果视为未知外部效果；
 * - 许可只发一次：写 `job.recovery_resumed` 审计，已有该记录即拒绝。
 *
 * 本模块不重新入队、不改预算与截止时间；入队动作由后续片接入 Dispatcher。
 */
import type { sql } from "../../db.js";
import { decideReplay, replayRuleFor, type ReplayVerdict } from "./replay-licence.js";

export const RECOVERY_RESUMED_ACTION = "job.recovery_resumed";

export interface RecoveryFacts {
  type: string;
  oldExecutionExited: boolean;
  alreadyResumed: boolean;
  unknownExternalEffect: boolean;
}

interface FactRow {
  type: string;
  cleanup_state: string | null;
  attempt_no: number | null;
  unknown_effect: boolean;
  resumed: boolean;
}

export async function readRecoveryFacts(db: typeof sql, jobId: string): Promise<RecoveryFacts | null> {
  const [row] = await db<FactRow[]>`
    SELECT j.type,
           j.runtime_cleanup->>'state' AS cleanup_state,
           (SELECT max(attempt_no) FROM job_attempts WHERE job_id = j.id) AS attempt_no,
           EXISTS (SELECT 1 FROM job_attempt_effects e
                   WHERE e.job_id = j.id AND e.status IN ('effect_pending','unknown')) AS unknown_effect,
           EXISTS (SELECT 1 FROM audit_logs a
                   WHERE a.resource_type = 'job' AND a.resource_id = j.id::text
                     AND a.action = ${RECOVERY_RESUMED_ACTION} AND a.result = 'ok') AS resumed
    FROM jobs j WHERE j.id = ${jobId}`;
  if (!row) return null;
  const facts = row;
  return {
    type: String(facts.type),
    // 只有清理确认才算「旧执行已退出」；普通成功终态不足以证明宿主侧已退出。
    oldExecutionExited: String(facts.cleanup_state ?? "") === "confirmed",
    // 已经有过一次恢复许可，或者是第二次及以后的执行，都不再发许可。
    alreadyResumed: Boolean(facts.resumed) || Number(facts.attempt_no ?? 1) > 1,
    unknownExternalEffect: Boolean(facts.unknown_effect),
  };
}

export interface RecoveryDecision {
  verdict: ReplayVerdict;
  facts: RecoveryFacts;
}

/**
 * 判定并（仅当允许时）占位一次性许可。占位与判定在同一事务里完成，
 * 并发调用只会有一个拿到许可。
 */
export async function decideAndClaimRecovery(db: typeof sql, jobId: string): Promise<RecoveryDecision | null> {
  return db.begin(async (tx) => {
    // SAFETY: 事务句柄与连接句柄暴露同一套 tagged-template 接口，本函数只做只读查询。
    const facts = await readRecoveryFacts(tx as unknown as typeof sql, jobId);
    if (!facts) return null;
    const verdict = decideReplay(facts);
    if (verdict.action !== "resume_once") return { verdict, facts };

    const [claimed] = await tx`
      INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
      SELECT 'system', 'scheduler', ${RECOVERY_RESUMED_ACTION}, 'job', ${jobId}, 'ok',
             ${tx.json({ job_id: jobId, type: facts.type, rule: replayRuleFor(facts.type) })}
      WHERE NOT EXISTS (
        SELECT 1 FROM audit_logs
        WHERE resource_type = 'job' AND resource_id = ${jobId}
          AND action = ${RECOVERY_RESUMED_ACTION} AND result = 'ok')
      RETURNING id`;
    if (!claimed) {
      return { verdict: { action: "needs_human", reason: "该任务已接续过一次，不得再次重跑" }, facts };
    }
    return { verdict, facts };
  });
}