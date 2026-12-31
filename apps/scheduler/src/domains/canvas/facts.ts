import type { FastifyInstance, FastifyReply } from "fastify";
import { attestPlanCriterion, CriterionBindingError, listFactPlanBindings } from "../plan-protocol/criterion-binding.js";
import { loadCriterionSource } from "../plan-protocol/criterion-source.js";
import { criterionEvidenceBudget } from "../plan-protocol/criterion-evidence.js";
import { loadPlanGoalReviewOptions } from "../plan-protocol/goal-review-binding.js";
import { loadFactDetailControlCheckDiagnosis } from "../../verify-control-check.js";
import { audit } from "../../audit.js";
import { sql } from "../../db.js";
import { decodeCursor, encodeCursor, page } from "../../pagination.js";
import { evaluateFactVerificationTransition } from "./fact-verification.js";
import { enrichFactUsageDetail, loadFactUsageBatch, type FactUsageInput } from "./fact-usage.js";
import { FactListQuery, FactVerificationPatch } from "./fact-contract.js";
import { fillCountBuckets } from "../finding-verification/project-findings-summary.js";
import { FactVerificationStatus } from "@deepsonar/shared-types";

type FactDatabase = typeof sql;

function invalidQuery(reply: FastifyReply) {
  return reply.code(400).send({ error: "Fact 查询参数无效", error_code: "INVALID_FACT_QUERY" });
}

async function loadFactSummary(db: FactDatabase, canvasId: string, nodeId: string) {
  const [fact] = await db`
    SELECT n.id, n.canvas_id, c.project_id AS source_project_id, n.title,
           LEFT(COALESCE(n.body_json->>'description', ''), 500) AS description,
           n.verification_status, n.job_id, n.created_at, n.updated_at,
           n.body_json->'quantities' AS quantities,
           n.body_json->'verification'->>'evidence_kind' AS usage_evidence_kind,
           CASE WHEN f.id IS NULL THEN NULL ELSE jsonb_build_object(
             'finding_id', f.id,
             'evidence_kind', n.body_json->'verification'->>'evidence_kind',
             'outcome', n.body_json->'verification'->>'outcome',
             'subject_revision', n.body_json->'verification'->>'subject_revision'
           ) END AS verification,
           CASE WHEN f.id IS NULL THEN NULL ELSE jsonb_build_object(
             'id', f.id, 'node_id', f.node_id, 'title', LEFT(f.title, 300),
             'severity', f.severity, 'verify_status', f.verify_status
           ) END AS finding,
           CASE WHEN source_job.id IS NULL THEN NULL ELSE jsonb_build_object(
             'id', source_job.id, 'type', source_job.type, 'status', source_job.status
           ) END AS job
    FROM canvas_nodes n
    JOIN canvases c ON c.id = n.canvas_id
    LEFT JOIN jobs source_job ON source_job.id = n.job_id
      AND source_job.canvas_id = c.id AND source_job.project_id = c.project_id
    LEFT JOIN LATERAL (
      SELECT finding.id, finding.node_id, finding.title, finding.severity, finding.verify_status
      FROM findings finding
      JOIN jobs origin ON origin.id = finding.job_id
      JOIN canvas_nodes source ON source.id = finding.node_id
      WHERE jsonb_typeof(n.body_json->'verification') = 'object'
        AND n.body_json->'verification'->>'finding_id' = finding.id::text
        AND n.body_json->'verification'->>'evidence_kind' IN ('review','test')
        AND n.body_json->'verification'->>'outcome' IN ('supports','refutes','inconclusive')
        AND char_length(trim(COALESCE(n.body_json->'verification'->>'subject_revision', ''))) BETWEEN 1 AND 500
        AND finding.project_id = c.project_id
        AND origin.project_id = c.project_id
        AND origin.canvas_id = c.id
        AND source.canvas_id = c.id
        AND source.node_type = 'finding'
        AND EXISTS (
          SELECT 1 FROM canvas_edges evidence_edge
          WHERE evidence_edge.canvas_id = c.id
            AND evidence_edge.from_node_id = source.id
            AND evidence_edge.to_node_id = n.id
            AND evidence_edge.edge_type = CASE n.body_json->'verification'->>'evidence_kind'
              WHEN 'review' THEN 'reviewed_by'
              WHEN 'test' THEN 'tested_by'
            END
        )
      LIMIT 1
    ) f ON true
    WHERE n.id = ${nodeId} AND n.canvas_id = ${canvasId} AND n.node_type = 'fact'`;
  if (!fact) return fact;
  const usageBatch = await loadFactUsageBatch(db, canvasId, String(fact.source_project_id), [fact as FactUsageInput]);
  const { source_project_id: _projectId, quantities: _quantities, usage_evidence_kind: _kind, ...summary } = fact;
  return { ...summary, usage: usageBatch.byFactId.get(String(fact.id)) };
}

/** 画布内 Fact 的有界列表、完整详情和人工验证动作。 */
export function registerCanvasFactRoutes(app: FastifyInstance): void {
  app.get("/canvases/:id/facts", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = FactListQuery.safeParse(req.query);
    if (!parsed.success) return invalidQuery(reply);
    const query = parsed.data;
    const cursor = query.after ? decodeCursor(query.after, "facts") : null;
    if (query.after && (!cursor?.created_at || !cursor.id)) {
      return reply.code(400).send({ error: "Fact 游标无效", error_code: "INVALID_CURSOR" });
    }
    const limit = query.limit ?? 50;
    const verificationStatuses = query.verification_status ?? [];
    const evidenceKinds = query.evidence_kind ?? [];
    const findingIds = query.finding_id ?? [];
    const jobIds = query.job_id ?? [];
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${id}`;
    if (!canvas) {
      return reply.code(404).send({ error: "canvas not found", error_code: "CANVAS_NOT_FOUND" });
    }

    const rows = await sql`
      SELECT n.id, n.canvas_id, n.title,
             LEFT(COALESCE(n.body_json->>'description', ''), 500) AS description,
             n.verification_status, n.job_id, n.created_at, n.updated_at,
             to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
             n.body_json->'quantities' AS quantities,
             n.body_json->'verification'->>'evidence_kind' AS usage_evidence_kind,
             CASE WHEN f.id IS NULL THEN NULL ELSE jsonb_build_object(
               'finding_id', f.id,
               'evidence_kind', n.body_json->'verification'->>'evidence_kind',
               'outcome', n.body_json->'verification'->>'outcome',
               'subject_revision', n.body_json->'verification'->>'subject_revision'
             ) END AS verification,
             CASE WHEN f.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', f.id, 'node_id', f.node_id, 'title', LEFT(f.title, 300),
               'severity', f.severity, 'verify_status', f.verify_status
             ) END AS finding,
             CASE WHEN source_job.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', source_job.id, 'type', source_job.type, 'status', source_job.status
             ) END AS job
      FROM canvas_nodes n
      JOIN canvases c ON c.id = n.canvas_id
      LEFT JOIN jobs source_job ON source_job.id = n.job_id
        AND source_job.canvas_id = c.id AND source_job.project_id = c.project_id
      LEFT JOIN LATERAL (
        SELECT finding.id, finding.node_id, finding.title, finding.severity, finding.verify_status
        FROM findings finding
        JOIN jobs origin ON origin.id = finding.job_id
        JOIN canvas_nodes source ON source.id = finding.node_id
        WHERE jsonb_typeof(n.body_json->'verification') = 'object'
          AND n.body_json->'verification'->>'finding_id' = finding.id::text
          AND n.body_json->'verification'->>'evidence_kind' IN ('review','test')
          AND n.body_json->'verification'->>'outcome' IN ('supports','refutes','inconclusive')
          AND char_length(trim(COALESCE(n.body_json->'verification'->>'subject_revision', ''))) BETWEEN 1 AND 500
          AND finding.project_id = c.project_id
          AND origin.project_id = c.project_id
          AND origin.canvas_id = c.id
          AND source.canvas_id = c.id
          AND source.node_type = 'finding'
          AND EXISTS (
            SELECT 1 FROM canvas_edges evidence_edge
            WHERE evidence_edge.canvas_id = c.id
              AND evidence_edge.from_node_id = source.id
              AND evidence_edge.to_node_id = n.id
              AND evidence_edge.edge_type = CASE n.body_json->'verification'->>'evidence_kind'
                WHEN 'review' THEN 'reviewed_by'
                WHEN 'test' THEN 'tested_by'
              END
          )
        LIMIT 1
      ) f ON true
      WHERE n.canvas_id = ${id}
        AND n.node_type = 'fact'
        AND (${verificationStatuses.length} = 0 OR n.verification_status = ANY(${verificationStatuses}::text[]))
        AND (${evidenceKinds.length} = 0 OR (
          f.id IS NOT NULL AND n.body_json->'verification'->>'evidence_kind' = ANY(${evidenceKinds}::text[])
        ))
        AND (${findingIds.length} = 0 OR f.id = ANY(${findingIds}::uuid[]))
        AND (${jobIds.length} = 0 OR source_job.id = ANY(${jobIds}::uuid[]))
        AND (${cursor?.created_at ?? null}::text::timestamptz IS NULL
          OR n.created_at < ${cursor?.created_at ?? null}::text::timestamptz
          OR (n.created_at = ${cursor?.created_at ?? null}::text::timestamptz AND n.id < ${cursor?.id ?? null}::uuid))
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT ${limit + 1}`;
    const items = rows.slice(0, limit);
    const usageBatch = await loadFactUsageBatch(sql, id, String(canvas.project_id), items as FactUsageInput[]);
    const projectedItems = items.map((row) => {
      const { quantities: _quantities, usage_evidence_kind: _kind, cursor_created_at: _cursorCreatedAt, ...item } = row;
      return { ...item, usage: usageBatch.byFactId.get(String(row.id)) };
    });
    const last = items.at(-1);
    const hasMore = rows.length > limit;
    return page(projectedItems, {
      after: query.after ?? null,
      nextCursor: hasMore && last
        ? encodeCursor({ kind: "facts", id: String(last.id), created_at: String(last.cursor_created_at) })
        : null,
      hasMore,
      live: false,
    });
  });

  app.get("/canvases/:id/facts/summary", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [canvas] = await sql`SELECT id, project_id FROM canvases WHERE id = ${id}`;
    if (!canvas) {
      return reply.code(404).send({ error: "canvas not found", error_code: "CANVAS_NOT_FOUND" });
    }
    const [statusRows, [conflictRow]] = await Promise.all([
      sql<{ key: string; count: number }[]>`
        SELECT n.verification_status AS key, COUNT(*)::int AS count
        FROM canvas_nodes n
        WHERE n.canvas_id = ${id}
          AND n.node_type = 'fact'
        GROUP BY n.verification_status`,
      sql<{ conflict_count: number; latest_updated_at: string | Date | null }[]>`
        WITH task_facts AS (
          SELECT n.id, n.body_json, COALESCE(n.updated_at, n.created_at) AS activity_at, c.project_id
          FROM canvas_nodes n
          JOIN canvases c ON c.id = n.canvas_id
          WHERE n.canvas_id = ${id}
            AND n.node_type = 'fact'
        ),
        canonical_outcomes AS (
          SELECT finding.id AS finding_id, tf.body_json->'verification'->>'outcome' AS outcome
          FROM task_facts tf
          JOIN findings finding
            ON jsonb_typeof(tf.body_json->'verification') = 'object'
           AND tf.body_json->'verification'->>'finding_id' = finding.id::text
           AND tf.body_json->'verification'->>'evidence_kind' IN ('review','test')
           AND tf.body_json->'verification'->>'outcome' IN ('supports','refutes')
           AND char_length(trim(COALESCE(tf.body_json->'verification'->>'subject_revision', ''))) BETWEEN 1 AND 500
           AND finding.project_id = tf.project_id
          JOIN jobs origin
            ON origin.id = finding.job_id
           AND origin.project_id = tf.project_id
           AND origin.canvas_id = ${id}
          JOIN canvas_nodes source
            ON source.id = finding.node_id
           AND source.canvas_id = ${id}
           AND source.node_type = 'finding'
          WHERE EXISTS (
            SELECT 1 FROM canvas_edges evidence_edge
            WHERE evidence_edge.canvas_id = ${id}
              AND evidence_edge.from_node_id = source.id
              AND evidence_edge.to_node_id = tf.id
              AND evidence_edge.edge_type = CASE tf.body_json->'verification'->>'evidence_kind'
                WHEN 'review' THEN 'reviewed_by'
                WHEN 'test' THEN 'tested_by'
              END
          )
        ),
        conflicts AS (
          SELECT finding_id
          FROM canonical_outcomes
          GROUP BY finding_id
          HAVING BOOL_OR(outcome = 'supports') AND BOOL_OR(outcome = 'refutes')
        )
        SELECT
          (SELECT COUNT(*)::int FROM conflicts) AS conflict_count,
          (SELECT MAX(activity_at) FROM task_facts) AS latest_updated_at`,
    ]);
    const verificationStatus = fillCountBuckets(FactVerificationStatus.options, statusRows);
    const total = verificationStatus.reduce((sum, bucket) => sum + bucket.count, 0);
    const latest = conflictRow?.latest_updated_at
      ? new Date(conflictRow.latest_updated_at).toISOString()
      : null;
    return {
      canvas_id: id,
      total,
      verification_status: verificationStatus,
      conflict_count: Number(conflictRow?.conflict_count ?? 0),
      latest_updated_at: latest,
    };
  });

  app.get("/canvases/:id/facts/:nodeId", async (req, reply) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    const [fact] = await sql`
      SELECT n.id, n.canvas_id, c.project_id AS source_project_id, n.title,
             COALESCE(n.body_json->>'description', '') AS description,
             n.body_json, n.verification_status, n.job_id, n.created_at, n.updated_at,
             n.body_json->'quantities' AS quantities,
             n.body_json->'verification'->>'evidence_kind' AS usage_evidence_kind,
             CASE WHEN f.id IS NULL THEN NULL ELSE jsonb_build_object(
               'finding_id', f.id,
               'evidence_kind', n.body_json->'verification'->>'evidence_kind',
               'outcome', n.body_json->'verification'->>'outcome',
               'subject_revision', n.body_json->'verification'->>'subject_revision'
             ) END AS verification,
             CASE WHEN f.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', f.id, 'node_id', f.node_id, 'title', f.title,
               'severity', f.severity, 'verify_status', f.verify_status
             ) END AS finding,
             CASE WHEN source_job.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', source_job.id, 'type', source_job.type, 'status', source_job.status
             ) END AS job
      FROM canvas_nodes n
      JOIN canvases c ON c.id = n.canvas_id
      LEFT JOIN jobs source_job ON source_job.id = n.job_id
        AND source_job.canvas_id = c.id AND source_job.project_id = c.project_id
      LEFT JOIN LATERAL (
        SELECT finding.id, finding.node_id, finding.title, finding.severity, finding.verify_status
        FROM findings finding
        JOIN jobs origin ON origin.id = finding.job_id
        JOIN canvas_nodes source ON source.id = finding.node_id
        WHERE jsonb_typeof(n.body_json->'verification') = 'object'
          AND n.body_json->'verification'->>'finding_id' = finding.id::text
          AND n.body_json->'verification'->>'evidence_kind' IN ('review','test')
          AND n.body_json->'verification'->>'outcome' IN ('supports','refutes','inconclusive')
          AND char_length(trim(COALESCE(n.body_json->'verification'->>'subject_revision', ''))) BETWEEN 1 AND 500
          AND finding.project_id = c.project_id
          AND origin.project_id = c.project_id
          AND origin.canvas_id = c.id
          AND source.canvas_id = c.id
          AND source.node_type = 'finding'
          AND EXISTS (
            SELECT 1 FROM canvas_edges evidence_edge
            WHERE evidence_edge.canvas_id = c.id
              AND evidence_edge.from_node_id = source.id
              AND evidence_edge.to_node_id = n.id
              AND evidence_edge.edge_type = CASE n.body_json->'verification'->>'evidence_kind'
                WHEN 'review' THEN 'reviewed_by'
                WHEN 'test' THEN 'tested_by'
              END
          )
        LIMIT 1
      ) f ON true
      WHERE n.id = ${nodeId} AND n.canvas_id = ${id} AND n.node_type = 'fact'`;
    if (!fact) {
      return reply.code(404).send({ error: "Fact not found", error_code: "FACT_NOT_FOUND" });
    }
    const [traceNodes, traceEdges] = await Promise.all([
      sql`
        SELECT DISTINCT adjacent.id, adjacent.node_type, LEFT(adjacent.title, 300) AS title,
               adjacent.status, adjacent.verification_status, adjacent.job_id
        FROM canvas_nodes adjacent
        WHERE adjacent.canvas_id = ${id}
          AND (
            adjacent.id = ${nodeId}::uuid
            OR adjacent.id IN (
              SELECT CASE WHEN edge.from_node_id = ${nodeId}::uuid THEN edge.to_node_id ELSE edge.from_node_id END
              FROM canvas_edges edge
              WHERE edge.canvas_id = ${id}
                AND (${nodeId}::uuid = edge.from_node_id OR ${nodeId}::uuid = edge.to_node_id)
              ORDER BY edge.created_at, edge.id
              LIMIT 100
            )
          )
        ORDER BY adjacent.id
        LIMIT 101`,
      sql`
        SELECT id, from_node_id, to_node_id, edge_type
        FROM canvas_edges
        WHERE canvas_id = ${id}
          AND (${nodeId}::uuid = from_node_id OR ${nodeId}::uuid = to_node_id)
        ORDER BY created_at, id
        LIMIT 100`,
    ]);
    const evidenceBudget = criterionEvidenceBudget();
    const plan_criterion_source = await loadCriterionSource(sql, id, String(fact.source_project_id), nodeId, evidenceBudget);
    const plan_bindings = await listFactPlanBindings(sql, String(fact.source_project_id), nodeId);
    const goal_review_options = await loadPlanGoalReviewOptions(sql, String(fact.source_project_id), id, nodeId, evidenceBudget);
    const usageBatch = await loadFactUsageBatch(sql, id, String(fact.source_project_id), [fact as FactUsageInput]);
    const usage = await enrichFactUsageDetail(
      sql, id, String(fact.source_project_id), String(fact.id),
      usageBatch.byFactId.get(String(fact.id))!, usageBatch, evidenceBudget,
    );
    const control_check_diagnosis = await loadFactDetailControlCheckDiagnosis(
      sql,
      { nodeId: String(fact.id), canvasId: id, projectId: String(fact.source_project_id), bodyJson: fact.body_json },
      evidenceBudget,
    );
    const { finding, job, source_project_id, quantities: _quantities, usage_evidence_kind: _kind, ...factBody } = fact;
    return { fact: { ...factBody, usage }, finding, job, plan_criterion_source, plan_bindings, goal_review_options, control_check_diagnosis, trace: { nodes: traceNodes, edges: traceEdges } };
  });

  app.patch("/canvases/:id/facts/:nodeId/verification", async (req, reply) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    const parsed = FactVerificationPatch.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Fact 验证请求无效", error_code: "INVALID_FACT_VERIFICATION" });
    }
    const actor = req.actor?.name ?? "anonymous";
    const result = await sql.begin(async (txRaw) => {
      const tx = txRaw as unknown as typeof sql;
      // Every trust mutation serializes with report freezing and event ingestion.
      await tx`SELECT id FROM canvases WHERE id = ${id} FOR UPDATE`;
      if (parsed.data.plan_binding) {
        // Canvas → Plan Job → Fact.
        await tx`SELECT id FROM jobs WHERE id = ${parsed.data.plan_binding.plan_job_id}
          AND canvas_id = ${id} FOR SHARE`;
      }
      const [node] = await tx`
        SELECT n.id, n.node_type, n.verification_status, n.body_json, c.project_id
        FROM canvas_nodes n
        JOIN canvases c ON c.id = n.canvas_id
        WHERE n.id = ${nodeId} AND n.canvas_id = ${id}
        FOR UPDATE OF n`;
      if (!node) return { kind: "not_found" as const };
      if (node.node_type !== "fact") return { kind: "not_fact" as const };
      const beforeStatus = String(node.verification_status);
      const decision = evaluateFactVerificationTransition(beforeStatus, parsed.data.status);
      if (!decision.ok) return { kind: "illegal" as const, error: decision.error, error_code: decision.error_code };
      if (decision.idempotent && !parsed.data.plan_binding) {
        return {
          kind: "ok" as const,
          fact: await loadFactSummary(tx, id, nodeId),
          projectId: String(node.project_id),
          beforeStatus,
          idempotent: true,
        };
      }
      const previousManual = (node.body_json as { manual_verification?: { updated_at?: string } } | null)?.manual_verification;
      const manualVerification = {
        note: parsed.data.note ?? null,
        actor,
        updated_at: beforeStatus === "verified" && parsed.data.plan_binding && previousManual?.updated_at
          ? previousManual.updated_at : new Date(Math.max(Date.now(), (Date.parse(previousManual?.updated_at ?? "") || 0) + 1)).toISOString(),
      };
      if (parsed.data.plan_binding) {
        await attestPlanCriterion(tx, req, id, String(node.project_id), nodeId, parsed.data.plan_binding, manualVerification.updated_at, parsed.data.note!);
      }
      await tx`
        UPDATE canvas_nodes
        SET verification_status = ${parsed.data.status},
            body_json = jsonb_set(body_json, '{manual_verification}', ${tx.json(manualVerification)}, true),
            updated_at = now()
        WHERE id = ${nodeId} AND canvas_id = ${id} AND node_type = 'fact'`;
      return {
        kind: "ok" as const,
        fact: await loadFactSummary(tx, id, nodeId),
        projectId: String(node.project_id),
        beforeStatus,
        idempotent: false,
      };
    }).catch((error: unknown) => {
      if (error instanceof CriterionBindingError) return { kind: "binding_conflict" as const, code: error.code };
      throw error;
    });
    if (result.kind === "binding_conflict") {
      return reply.code(409).send({ error: "判据或证据来源已变化、不可用或修订冲突，请重新读取。", error_code: result.code });
    }
    if (result.kind === "not_found") {
      return reply.code(404).send({ error: "canvas node not found", error_code: "NODE_NOT_FOUND" });
    }
    if (result.kind === "not_fact") {
      return reply.code(409).send({ error: "仅 Fact 节点可人工验证", error_code: "FACT_NODE_REQUIRED" });
    }
    if (result.kind === "illegal") {
      return reply.code(409).send({ error: result.error, error_code: result.error_code });
    }
    if (!result.idempotent) {
      await audit(req, {
        action: "canvas.fact.verification",
        projectId: result.projectId,
        resourceType: "canvas_fact",
        resourceId: nodeId,
        before: { status: result.beforeStatus },
        after: { status: parsed.data.status, note_present: parsed.data.note !== undefined },
      });
    }
    return { fact: result.fact };
  });
}
