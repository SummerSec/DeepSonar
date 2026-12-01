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
/** requeueJob 的常规拒绝是「返回值」而不是异常，端口必须按返回值判定。 */
export type RequeueOutcome = { kind?: string } & Record<string, unknown>;
export type RequeuePort = (jobId: string) => Promise<RequeueOutcome | void>;

const defaultRequeue: RequeuePort = async (jobId) =>
  // SAFETY: requeueJob 的返回是带 kind 的判别式结果，端口按同一形状消费。
  (await requeueJob(jobId, "resume-frozen", undefined, { preserveDeadline: true })) as RequeueOutcome;

/** 明确拒绝的 kind：事务已回滚，可以安全释放这次许可占位。 */
// requeueJob 的生产返回值：ok 成功；not_found / not_resumable / snapshot_stale /
// target_authorization_blocked 是「没有入队」的拒绝（事务已回滚，可释放许可）。
const REJECTED_KINDS = new Set(["not_found", "not_resumable", "snapshot_stale", "target_authorization_blocked"]);

export async function autoRecoverJob(
  db: typeof sql,
  jobId: string,
  requeue: RequeuePort = defaultRequeue,
): Promise<AutoRecoveryResult> {
  const decision = await decideAndClaimRecovery(db, jobId);
  if (!decision) return { resumed: false, reason: "任务不存在" };
  if (decision.verdict.action !== "resume_once") return { resumed: false, reason: decision.verdict.reason };
  const releaseClaim = async (detail: string) => {
    await db.begin(async (raw) => {
      // SAFETY: 事务句柄与连接句柄暴露同一套 tagged-template 接口，这里只写一条释放审计。
      const tx = raw as unknown as typeof sql;
      await tx`
        INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, result, after_json)
        VALUES ('system', 'scheduler', ${RECOVERY_RELEASED_ACTION}, 'job', ${jobId}, 'ok',
                ${tx.json({ job_id: jobId, reason: detail })})`;
    }).catch(() => undefined);
  };
  let outcome: RequeueOutcome | void;
  try {
    outcome = await requeue(jobId);
  } catch (error) {
    // 异常不能证明「入队没有发生」（可能是提交结果不明）：既不报成功，也不解除
    // 一次性保护，交给人工确认。
    const detail = error instanceof Error ? error.message : "重新入队异常";
    return { resumed: false, reason: `结果不明，需人工确认：${detail}` };
  }
  const kind = outcome?.kind;
  if (kind && REJECTED_KINDS.has(kind)) {
    const detail = typeof outcome?.error_code === "string" ? outcome.error_code : kind;
    // 明确拒绝意味着事务已回滚，可以安全释放占位，避免该 Job 被永久判成已接续。
    await releaseClaim(detail);
    return { resumed: false, reason: `入队被拒：${detail}` };
  }
  if (kind !== "ok") {
    // 无法证明真的入队（未返回判别式结果，或未知的 kind）：按结果不明处理，
    // 不报成功、不释放许可，交人工。
    return { resumed: false, reason: "结果不明，需人工确认：返回不是 kind=ok" };
  }
  return { resumed: true, reason: decision.verdict.reason };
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
      -- #1336：候选必须绑定已记录的 PTY 传输中断；非 PTY 终止、未知原因保持原终态。
      AND (COALESCE(j.error,'') LIKE '%OPENSANDBOX_PTY_%'
           OR EXISTS (
             SELECT 1 FROM job_attempts p WHERE p.job_id = j.id
               AND (COALESCE(p.error,'') LIKE '%OPENSANDBOX_PTY_%'
                    OR COALESCE(p.outcome_json->>'reason','') LIKE '%OPENSANDBOX_PTY_%')))
      -- 与 readRecoveryFacts 同口径：许可之后若有释放审计，说明上次入队被拒，仍可再试。
      AND NOT EXISTS (
        SELECT 1 FROM audit_logs a WHERE a.resource_type = 'job'
          AND a.resource_id = j.id::text AND a.action = ${RECOVERY_RESUMED_ACTION} AND a.result = 'ok'
          AND NOT EXISTS (
            SELECT 1 FROM audit_logs r WHERE r.resource_type = 'job'
              AND r.resource_id = j.id::text AND r.action = ${RECOVERY_RELEASED_ACTION} AND r.id > a.id))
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
