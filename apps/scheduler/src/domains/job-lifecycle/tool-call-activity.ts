import type { sql } from "../../db.js";
import { toolCallActivityPatch, toolCallProgressMessage, type ToolCallPhase } from "./stall-policy.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { withOperationConflictRetry } from "../../db-conflict-retry.js";

const PROGRESS_THROTTLE_MS = 20_000;

export interface ToolCallActivityOptions {
  db: typeof sql;
  jobId: string;
  /** 实时流投递；失败不阻塞工具执行。 */
  emit: (type: "progress", payload: { message: string }) => Promise<unknown> | unknown;
  /** 命令/参数脱敏；工具名只保留可安全展示的摘要。 */
  scrub: (toolName: string) => string;
  /** #1304：可注入时钟，回归里用来固定同毫秒写入顺序。 */
  clock?: () => Date;
}

/**
 * #1304：事件流必须成对。
 *
 * `started` 无条件投递，对应的 `completed` 也一定要投递——旧实现用
 * `phase === "started" || now - lastEmit > 20s` 同时压制 completed，实测
 * started 251,415 条 / completed 983 条（0.39%），Reaper 曾经依赖的
 * 「最后一条 tool.call.* 是否 started」因此对 97.7% 的 Job 永久点亮。
 *
 * 现在只对「同一 callId 的重复事件」去重，不再按相位压制；payload 的
 * runtime_activity 两相都写，供 Reaper 读取权威信号。
 */
export function createToolCallActivityRecorder(options: ToolCallActivityOptions) {
  const started = new Set<string>();
  let lastEmit = 0;
  let seq = 0;
  return (phase: ToolCallPhase, toolName: string, callId?: string | null): void => {
    const summary = options.scrub(toolName);
    const at = options.clock ? options.clock() : new Date();
    seq += 1;
    // #1304：写入是并发 fire-and-forget，先到的 started 可能后落库。加一条单调
    // 条件后只有「时间戳不早于已存时间戳」的写入生效，于是最后一对 completed
    // 一定赢，运行中标记会在结束时被清空（toolCallActivityPatch 始终写
    // toISOString()，定宽 UTC 字符串可直接按字典序比较）。
    // 单调比较用 (at, seq) 双键：同一毫秒内靠 seq 分先后，< 与 <= 都不会把后发的
    // completed 挡掉、也不会让早发的 started 覆盖它。
    const atText = at.toISOString();
    void withOperationConflictRetry("persist_runtime_activity", () => options.db`
      UPDATE jobs SET payload_json = payload_json || ${options.db.json(toolCallActivityPatch(phase, summary, at, seq) as never)}
      WHERE id = ${options.jobId} AND status = 'running'
        AND (
          COALESCE(payload_json #>> '{runtime_activity,at}', '') < ${atText}
          OR (
            COALESCE(payload_json #>> '{runtime_activity,at}', '') = ${atText}
            AND COALESCE(
              CASE WHEN payload_json #>> '{runtime_activity,seq}' ~ '^[0-9]{1,12}$'
                   THEN (payload_json #>> '{runtime_activity,seq}')::bigint END, 0) <= ${seq}
          )
        )`, { context: { jobId: options.jobId } }).catch((err) => warnSwallowedError("tool-call-activity", "persist_runtime_activity", err, { jobId: options.jobId, phase }));
    const key = callId && callId.trim() ? callId : toolName;
    const now = Date.now();
    // 同一 callId 的重复 started 只投递一次；没有 callId 时退回工具名，不能据此去重
    // （同一个工具会被连续调用多次），所以只有带 callId 才做重复判定。
    if (phase === "started" && callId && callId.trim() && started.has(key)) return;
    if (phase !== "started" && !started.has(key) && now - lastEmit <= PROGRESS_THROTTLE_MS) return;
    lastEmit = now;
    if (phase === "started") started.add(key); else started.delete(key);
    void Promise.resolve(options.emit("progress", { message: toolCallProgressMessage(phase, toolName) }))
      .catch((err) => warnSwallowedError("tool-call-activity", "emit_tool_progress", err, { jobId: options.jobId, phase }));
  };
}
