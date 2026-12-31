/**
 * 人工处置写入（#1264）：处置、证据追加与审计必须落在同一个事务里。
 *
 * 证据列只追加：合并与去重直接写进 UPDATE 的 SET 表达式，由数据库读取最新行，
 * 因此并发的两笔追加都会保留，也没有「先读后写」的旧快照覆盖问题。
 * 审计 before 来自事务内 FOR UPDATE 读到的行，确保记录的是这次真正覆盖的状态。
 */
import type { FastifyRequest } from "fastify";
import type { sql } from "../../db.js";
import { recordDurableAudit } from "../../audit.js";
import { projectFindingEvidence } from "../../finding-evidence.js";

export interface HumanDispositionInput {
  findingId: string;
  disposition: string;
  note?: string | null;
  duplicateOf: string | null;
  actorName: string;
  evidenceRefs: readonly string[];
}

export async function applyHumanDisposition(
  req: FastifyRequest,
  db: typeof sql,
  input: HumanDispositionInput,
): Promise<Record<string, unknown> | null> {
  // 遵循 Canvas → Job → Finding 锁序：事务前先定位 canvas_id，事务内先锁 Canvas 再锁 Finding。
  const [loc] = await db<Array<{ canvas_id: string | null }>>`
    SELECT j.canvas_id
    FROM findings f
    LEFT JOIN jobs j ON j.id = f.job_id
    WHERE f.id = ${input.findingId}`;
  const initialCanvasId = loc?.canvas_id ? String(loc.canvas_id) : null;

  return db.begin(async (tx) => {
    if (initialCanvasId) {
      await tx`SELECT 1 FROM canvases WHERE id = ${initialCanvasId} FOR UPDATE`;
    }
    const [current] = await tx`
      SELECT f.id, f.node_id, f.disposition, f.verify_status, f.project_id, j.canvas_id
      FROM findings f
      LEFT JOIN jobs j ON j.id = f.job_id
      WHERE f.id = ${input.findingId}
      FOR UPDATE OF f`;
    if (!current) return null;
    const canvasId = current.canvas_id ? String(current.canvas_id) : null;
    if (canvasId && canvasId !== initialCanvasId) {
      await tx`SELECT 1 FROM canvases WHERE id = ${canvasId} FOR UPDATE`;
    }
    const [row] = await tx`
      UPDATE findings SET
        disposition = ${input.disposition},
        disposition_note = ${input.note ?? null},
        disposition_by = ${input.actorName},
        disposition_at = now(),
        duplicate_of = ${input.duplicateOf},
        updated_at = now(),
        evidence_refs_json = CASE
          WHEN ${input.evidenceRefs.length} = 0 THEN evidence_refs_json
          ELSE (
            SELECT COALESCE(jsonb_agg(DISTINCT merged.value), '[]'::jsonb)
            FROM jsonb_array_elements_text(evidence_refs_json || ${tx.json(input.evidenceRefs as never)}::jsonb) AS merged(value)
          )
        END
      WHERE id = ${input.findingId}
      RETURNING *`;
    const findingId = String(row.id);
    // #1580：推进画布 revision 并写入 meta(finding_disposition) 变更行（不含 id 字段，不影响 Web L0 canvas meta），
    // 确保只改人工处置时 graph_query(kind="delta") 也能感知处置状态变化。
    if (canvasId) {
      await tx`
        SELECT deepsonar_canvas_append_change(
          ${canvasId},
          'meta',
          ${findingId},
          'upsert',
          ${tx.json({
            kind: "finding_disposition",
            finding_id: findingId,
            node_id: row.node_id ? String(row.node_id) : null,
            disposition: input.disposition,
            verify_status: String(row.verify_status ?? ""),
          } as never)}
        )`;
    }
    // SAFETY: TransactionSql 与 Sql 只差事务句柄，仍是同一个连接上的同一个标签函数。
    await recordDurableAudit(req, {
      action: "finding.disposition",
      resourceType: "finding",
      resourceId: findingId,
      projectId: row.project_id as string,
      before: { disposition: current.disposition, verify_status: current.verify_status },
      after: {
        disposition: input.disposition,
        disposition_source: "human",
        note: input.note ?? null,
        duplicate_of: input.duplicateOf,
        evidence_refs: [...input.evidenceRefs],
        verify_status: row.verify_status,
      },
    }, tx as unknown as typeof sql);
    // 同一事务内投影，确保本次追加的证据也受权限约束。
    const { findings } = await projectFindingEvidence(tx, req.actor, [row]);
    return findings[0];
  });
}
