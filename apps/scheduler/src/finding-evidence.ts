import { actorHasScope, type Actor } from "./auth.js";
import type { SqlExecutor } from "./db-types.js";
import { isJsonRecord } from "./json-record.js";

/** 同一 Finding 上只要有人工引用记录，就保守隐藏，包括原有证据被再次引用的情况。 */
export function isHumanEvidenceRef(ref: unknown, hidden: ReadonlySet<string>): boolean {
  const uri = isJsonRecord(ref) ? ref.uri : ref;
  return typeof uri === "string" && hidden.has(uri.trim().toLowerCase());
}

/** 独立 Verify、单项报告和受限响应共用。只投影副本，不改写原始证据或历史快照。 */
export async function withoutHumanEvidence<T extends Record<string, unknown>>(db: SqlExecutor, findings: readonly T[]) {
  const hiddenByFinding = new Map<string, Set<string>>();
  if (!findings.length) return { findings, hiddenByFinding };
  const projectIds = [...new Set(findings.map((row) => String(row.project_id)))];
  const findingIds = findings.map((row) => String(row.id));
  // 历史审计的路径 UUID 大小写不定。即使当前引用为空，历史 Job 里也可能还有人工引用。
  const hidden = await db<{ finding_id: string; refs: string[] }[]>`
    SELECT lower(resource_id) AS finding_id, array_agg(DISTINCT lower(ref)) AS refs
    FROM audit_logs
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(after_json->'evidence_refs') = 'array'
        THEN after_json->'evidence_refs' ELSE '[]'::jsonb END
    ) AS evidence(ref)
    WHERE action = 'finding.disposition' AND ref IS NOT NULL
      AND project_id = ANY(${projectIds}::uuid[])
      AND lower(resource_id) = ANY(${findingIds}::text[])
    GROUP BY lower(resource_id)`;
  for (const { finding_id, refs } of hidden) hiddenByFinding.set(finding_id, new Set(refs));
  return {
    hiddenByFinding,
    findings: findings.map((row) => {
      const refs = hiddenByFinding.get(String(row.id));
      if (!refs || !Array.isArray(row.evidence_refs_json)) return row;
      return { ...row, evidence_refs_json: row.evidence_refs_json.filter((ref) => !isHumanEvidenceRef(ref, refs)) };
    }),
  };
}

/** 列表、详情与处置回包共用同一个权限判断。 */
export async function projectFindingEvidence<T extends Record<string, unknown>>(
  db: SqlExecutor,
  actor: Actor | undefined,
  findings: readonly T[],
) {
  if (actor && actorHasScope(actor, "tasks:read")) return { findings, canReadHistory: true as const };
  return { ...await withoutHumanEvidence(db, findings), canReadHistory: false as const };
}

/** 旧报告输入是完整冻结字节，不能当成普通字段下发或改写后沿用原摘要。 */
export function restrictedFindingJobPayload(value: unknown, hidden: ReadonlySet<string> | undefined) {
  if (!isJsonRecord(value)) return value;
  const { report_input_json: _input, ...payload } = value;
  const subject = payload.finding;
  if (!hidden || !isJsonRecord(subject) || !Array.isArray(subject.artifact_refs)) return payload;
  const artifact_refs = subject.artifact_refs.filter((ref) => !isHumanEvidenceRef(ref, hidden));
  return { ...payload, finding: { ...subject, artifact_refs } };
}
