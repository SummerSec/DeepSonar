/**
 * #1181：PTY 中断后的受治理自动恢复 —— 事实读取与一次性许可（第二片）。
 *
 * 「旧执行已退出」只认 `destroyObservedRuntime` 真实写下的证据：
 * `job.runtime_cleanup` 审计，`outcome = 'confirmed'`，且 `attempt_id` 必须是
 * 当前最新 Attempt —— 别的执行的清理确认不能替这一次作证。
 *
 * 未知外部效果：该 Job 仍有 `effect_pending` / `unknown` 效果。
 *
 * 许可只发一次：事务内先取 advisory lock，再查已有 `job.recovery_resumed`
 * 审计，避免「先查后插」在并发下双发（不引入新唯一索引）。
 *
 * 本模块不重新入队、不改预算与截止时间；入队动作由后续片接入 Dispatcher。
 */
import type { sql } from "../../db.js";
import { requeueJob } from "../job-control/rerun.js";
import { decideReplay, replayRuleFor, type ReplayVerdict } from "./replay-licence.js";

export const RECOVERY_RESUMED_ACTION = "job.recovery_resumed";
/** 许可占位后入队被拒时写下的释放审计；只有它之后没有释放，许可才算已用。 */
export const RECOVERY_RELEASED_ACTION = "job.recovery_claim_released";

export interface RecoveryFacts {
  type: string;
  /** 当前最新 Attempt 有清理确认审计。 */
  oldExecutionExited: boolean;
  alreadyResumed: boolean;
  unknownExternalEffect: boolean;
}

interface FactRow {
  type: string;
  attempt_id: string | null;
  attempt_no: number | null;
  cleanup_confirmed: boolean;
  unknown_effect: boolean;
  resumed: boolean;
}

export async function readRecoveryFacts(db: typeof sql, jobId: string): Promise<RecoveryFacts | null> {
  const [row] = await db<FactRow[]>`
    WITH latest AS (
      SELECT id, attempt_no FROM job_attempts
      WHERE job_id = ${jobId} ORDER BY attempt_no DESC LIMIT 1
    )
    SELECT j.type,
           latest.id::text AS attempt_id,
           latest.attempt_no,
           (
             -- 路径一：destroyObservedRuntime 的 job.runtime_cleanup 审计。
             EXISTS (
               SELECT 1 FROM audit_logs a
               WHERE a.resource_type = 'job' AND a.resource_id = j.id::text
                 AND a.action = 'job.runtime_cleanup' AND a.result = 'ok'
                 AND a.after_json->>'outcome' = 'confirmed'
                 AND a.after_json->>'attempt_id' = latest.id::text
             )
             -- 路径二：dispatcher-human-wait 清理后写在 effect 上的 host_cleanup。
             OR EXISTS (
               SELECT 1 FROM job_attempt_effects e
               WHERE e.job_id = j.id AND e.attempt_id = latest.id
                 AND e.intent_json->'host_cleanup'->>'state' = 'confirmed'
                 AND COALESCE(e.intent_json->'host_cleanup'->>'attempt_id', latest.id::text) = latest.id::text
             )
           ) AS cleanup_confirmed,
           EXISTS (
             SELECT 1 FROM job_attempt_effects e
             WHERE e.job_id = j.id AND e.status IN ('effect_pending','unknown')
           ) AS unknown_effect,
           EXISTS (
             SELECT 1 FROM audit_logs a
             WHERE a.resource_type = 'job' AND a.resource_id = j.id::text
               AND a.action = ${RECOVERY_RESUMED_ACTION} AND a.result = 'ok'
               -- 入队被拒会写释放审计；有更新的释放就不算用过许可，允许后续重试。
               AND NOT EXISTS (
                 SELECT 1 FROM audit_logs r
                 WHERE r.resource_type = 'job' AND r.resource_id = j.id::text
                   AND r.action = ${RECOVERY_RELEASED_ACTION} AND r.id > a.id)
           ) AS resumed
    FROM jobs j LEFT JOIN latest ON true
    WHERE j.id = ${jobId}`;
  if (!row) return null;
  return {
    type: String(row.type),
    oldExecutionExited: Boolean(row.cleanup_confirmed),
    // 已用过许可，或已经是第二次及以后的执行。
    alreadyResumed: Boolean(row.resumed) || Number(row.attempt_no ?? 1) > 1,
    unknownExternalEffect: Boolean(row.unknown_effect),
  };
}

export interface RecoveryDecision {
  verdict: ReplayVerdict;
  facts: RecoveryFacts;
}

export async function decideAndClaimRecovery(db: typeof sql, jobId: string): Promise<RecoveryDecision | null> {
  return db.begin(async (raw) => {
    // SAFETY: 事务句柄与连接句柄暴露同一套 tagged-template 接口，本函数只做只读查询与一次审计写入。
    const tx = raw as unknown as typeof sql;
    // 同一 Job 的许可判定串行化；不依赖「先查后插」的时序。
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`recovery-licence:${jobId}`}))`;
    const facts = await readRecoveryFacts(tx, jobId);
    if (!facts) return null;
    const verdict = decideReplay(facts);
    if (verdict.action !== "resume_once") return { verdict, facts };

    const [claimed] = await tx`
      INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
      VALUES ('system', 'scheduler', ${RECOVERY_RESUMED_ACTION}, 'job', ${jobId}, 'ok',
              ${tx.json({ job_id: jobId, type: facts.type, rule: replayRuleFor(facts.type) })})
      RETURNING id`;
    if (!claimed) {
      return { verdict: { action: "needs_human", reason: "该任务已接续过一次，不得再次重跑" }, facts };
    }
    return { verdict, facts };
  });
}

export interface AutoRecoveryResult {
  resumed: boolean;
  reason: string;
}

/**
 * 拿到许可后按「同一 Job、原冻结快照」重新入队：沿用原画布、沿用原截止时间
 * （不重置预算），且只接续一次。没拿到许可就什么都不做，交给人工。
 */
export type RequeuePort = (jobId: string) => Promise<unknown>;

const defaultRequeue: RequeuePort = (jobId) =>
  requeueJob(jobId, "resume-frozen", undefined, { preserveDeadline: true });

export async function autoRecoverJob(
  db: typeof sql,
  jobId: string,
  requeue: RequeuePort = defaultRequeue,
): Promise<AutoRecoveryResult> {
  const decision = await decideAndClaimRecovery(db, jobId);
  if (!decision) return { resumed: false, reason: "任务不存在" };
  if (decision.verdict.action !== "resume_once") return { resumed: false, reason: decision.verdict.reason };
  try {
    await requeue(jobId);
    return { resumed: true, reason: decision.verdict.reason };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "重新入队失败";
    // 入队被拒绝不能报成恢复成功；同时释放这次占位，否则该 Job 会被永久判成
    // 「已接续过一次」而再也无法恢复，也遮住真实拒绝原因。
    await db.begin(async (raw) => {
      // SAFETY: 事务句柄与连接句柄暴露同一套 tagged-template 接口，这里只写一条释放审计。
      const tx = raw as unknown as typeof sql;
      await tx`
        INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
        VALUES ('system', 'scheduler', ${RECOVERY_RELEASED_ACTION}, 'job', ${jobId}, 'ok',
                ${tx.json({ job_id: jobId, reason: detail })})`;
    }).catch(() => undefined);
    return { resumed: false, reason: `入队被拒：${detail}` };
  }
}

/**
 * 对账式自动恢复（#1181 第四片）：Scheduler 侧只处理「已经收口且清理确认」的
 * 终态 Job——不做实时中断检测，也不替换既有 Reaper 判定。每个 Job 仍要过
 * 「清理证据属于当前执行 + 无未知外部效果 + 类型已声明 + 只接续一次」。
 */
export async function reconcileAutoRecovery(
  db: typeof sql,
  limit: number,
  requeue: RequeuePort = defaultRequeue,
): Promise<{ resumed: string[]; skipped: { jobId: string; reason: string }[] }> {
  const rows = await db<{ id: string }[]>`
    SELECT j.id::text AS id FROM jobs j
    WHERE j.status IN ('failed','timeout','orphan')
      AND EXISTS (
        SELECT 1 FROM job_attempts x WHERE x.job_id = j.id
          AND x.status IN ('failed','timeout','orphan','cancelled'))
      AND NOT EXISTS (
        SELECT 1 FROM audit_logs a WHERE a.resource_type = 'job'
          AND a.resource_id = j.id::text AND a.action = ${RECOVERY_RESUMED_ACTION} AND a.result = 'ok')
    ORDER BY j.finished_at DESC NULLS LAST
    LIMIT ${limit}`;
  const resumed: string[] = [];
  const skipped: { jobId: string; reason: string }[] = [];
  for (const row of rows) {
    const result = await autoRecoverJob(db, row.id, requeue).catch((error: unknown) => ({
      resumed: false,
      reason: error instanceof Error ? error.message : "自动恢复失败",
    }));
    if (result.resumed) resumed.push(row.id);
    else skipped.push({ jobId: row.id, reason: result.reason });
  }
  return { resumed, skipped };
}
