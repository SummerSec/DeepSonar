/**
 * #1589 旧库升级回填（schema <= 90 -> 91）：
 * 把 pre-v91 合法持久化的用户 `plan_objective`（缺少 `origin` 与 `require_operator_attestation`）
 * 原子补齐为 `origin="user"`、`require_operator_attestation=true`。
 *
 * 纪律：
 * - 单条原子 `DO $$` 语句，不发额外 `COMMIT`（保持 #1002 ACL 发布事务边界）；
 * - 只命中严格符合 pre-v91 九键结构的合法记录（不含未知键、且同时缺少 `origin` 与 `require_operator_attestation`）；
 * - 完整保留原有 `objective_id`、`revision`、`goal`、`completion`、`budget`、`input_sha256`、`status`、`updated_at`；
 * - 畸形记录（如 `{ status: "stopped" }`、`revision: "0"`）不静默修补，维持运行期 fail closed；
 * - 已含新字段的 v91+ 记录（包括 `scheduler_default` 或用户显式关闭签收门）原样跳过，二次重建幂等；
 * - 同步补齐 `canvas_nodes`（`node_type = 'root'`）中的 `body_json.target.plan_objective`，保持与 `canvases.target_json` 一致。
 */

export const LEGACY_PLAN_OBJECTIVE_KEYS = [
  "v",
  "objective_id",
  "revision",
  "goal",
  "completion",
  "budget",
  "input_sha256",
  "status",
  "updated_at",
] as const;

function legacyPlanObjectivePredicate(expr: string): string {
  const keysSql = `ARRAY[${LEGACY_PLAN_OBJECTIVE_KEYS.map((key) => `'${key}'`).join(", ")}]`;
  return [
    `jsonb_typeof(${expr}) = 'object'`,
    `AND NOT (${expr} ? 'origin')`,
    `AND NOT (${expr} ? 'require_operator_attestation')`,
    `AND (${expr} ?& ${keysSql})`,
    `AND (${expr} - ${keysSql}) = '{}'::jsonb`,
    `AND (${expr}->'v') = '1'::jsonb`,
    `AND jsonb_typeof(${expr}->'objective_id') = 'string'`,
    `AND (${expr}->>'objective_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
    `AND jsonb_typeof(${expr}->'revision') = 'string'`,
    `AND (${expr}->>'revision') ~ '^[1-9][0-9]{0,19}$'`,
    `AND jsonb_typeof(${expr}->'goal') = 'string'`,
    `AND length(trim(${expr}->>'goal')) > 0`,
    `AND jsonb_typeof(${expr}->'completion') = 'object'`,
    `AND jsonb_typeof(${expr}->'budget') = 'object'`,
    `AND jsonb_typeof(${expr}->'input_sha256') = 'string'`,
    `AND (${expr}->>'input_sha256') ~ '^[a-f0-9]{64}$'`,
    `AND jsonb_typeof(${expr}->'status') = 'string'`,
    `AND (${expr}->>'status') IN ('active', 'stopped', 'completed')`,
    `AND jsonb_typeof(${expr}->'updated_at') = 'string'`,
    `AND length(trim(${expr}->>'updated_at')) > 0`,
  ].join("\n    ");
}

export function legacyPlanObjectiveBackfillSql(): string {
  const canvasObj = "(target_json->'plan_objective')";
  const rootObj = "(body_json->'target'->'plan_objective')";
  const patch = `'{"origin":"user","require_operator_attestation":true}'::jsonb`;
  return `DO $$
BEGIN
  UPDATE canvases
  SET target_json = jsonb_set(
        target_json,
        '{plan_objective}',
        ${canvasObj} || ${patch},
        false
      )
  WHERE jsonb_typeof(target_json) = 'object'
    AND target_json ? 'plan_objective'
    AND ${legacyPlanObjectivePredicate(canvasObj)};

  UPDATE canvas_nodes
  SET body_json = jsonb_set(
        body_json,
        '{target,plan_objective}',
        ${rootObj} || ${patch},
        false
      )
  WHERE node_type = 'root'
    AND jsonb_typeof(body_json) = 'object'
    AND jsonb_typeof(body_json->'target') = 'object'
    AND (body_json->'target') ? 'plan_objective'
    AND ${legacyPlanObjectivePredicate(rootObj)};
END $$;`;
}
