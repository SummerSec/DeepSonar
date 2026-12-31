import { actorHasScope, type Actor } from "./auth.js";
import type { SqlExecutor } from "./db-types.js";

/** 列表、详情与处置回包共用。按 Finding 汇总全部人工引用，不受时间轴展示条数影响。 */
export async function projectFindingEvidence<T extends Record<string, unknown>>(
  db: SqlExecutor,
  actor: Actor | undefined,
  findings: readonly T[],
) {
  const canReadHistory = Boolean(actor && actorHasScope(actor, "tasks:read"));
  if (canReadHistory) return { findings, canReadHistory };

  const candidates = findings.filter((row) => Array.isArray(row.evidence_refs_json) && row.evidence_refs_json.length > 0);
  if (!candidates.length) return { findings, canReadHistory };
  const projectIds = [...new Set(candidates.map((row) => String(row.project_id)))];
  const findingIds = candidates.map((row) => String(row.id));
  // 历史审计按请求路径保存 UUID，大小写未必与数据库返回值一致。
  const hidden = await db<{ finding_id: string; refs: string[] }[]>`
    SELECT lower(resource_id) AS finding_id, array_agg(DISTINCT ref) AS refs
    FROM audit_logs
    CROSS JOIN LATERAL jsonb_array_elements_text(after_json->'evidence_refs') AS evidence(ref)
    WHERE action = 'finding.disposition'
      AND project_id = ANY(${projectIds}::uuid[])
      AND lower(resource_id) = ANY(${findingIds}::text[])
    GROUP BY lower(resource_id)`;
  const hiddenByFinding = new Map(hidden.map(({ finding_id, refs }) => [finding_id, new Set(refs)]));
  return {
    canReadHistory,
    findings: findings.map((row) => {
      const refs = hiddenByFinding.get(String(row.id));
      if (!refs || !Array.isArray(row.evidence_refs_json)) return row;
      return { ...row, evidence_refs_json: row.evidence_refs_json.filter((ref) => !refs.has(ref)) };
    }),
  };
}
