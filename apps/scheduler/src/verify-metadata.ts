import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { SqlExecutor } from "./db-types.js";
import { insertAuditLog } from "./audit-write.js";
import { insertTerminalAudit } from "./domains/job-lifecycle/transition-audit.js";
import type { EvidenceSnapshot } from "./verify-evidence-state.js";

const id = z.string().uuid();
const fields = z.object({
  subject_revision: z.string().trim().min(1).max(500),
  scope: z.object({
    canvas_id: z.string().min(1), source_job_id: id,
    asset_version_ids: z.array(id).max(100),
  }).strict(),
  anchors: z.object({ review_fact_id: id, test_fact_id: id }).strict(),
}).strict();
const stored = z.object({ change_id: id, reversible: z.boolean(), fields: fields.nullable() }).strict();
export const VerificationMetadataChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("correct"), expected_change_id: id.nullable(), fields }).strict(),
  z.object({ action: z.literal("revert"), expected_change_id: id }).strict(),
]);

type Mutation = z.infer<typeof VerificationMetadataChange>;
type Source = { projectId: string; canvasId: string; findingId: string };
type Operator = { mutation: Mutation; actorType: string; actorId: string; requestId: string };
const correction = "finding.verification_metadata.correct";

// Re-read persisted evidence. A request can never supply a replacement fact,
// source job, frozen revision or a subset that hides a conflicting observation.
async function derive(tx: SqlExecutor, source: Source, origin: string, frozen: string | null) {
  const rows = await tx`
    SELECT n.id, n.verification_status, j.id AS job_id, j.type, j.finding_id, n.body_json->'verification' AS fact
    FROM canvas_nodes n JOIN jobs j ON j.id=n.job_id AND j.canvas_id=n.canvas_id
    WHERE n.canvas_id=${source.canvasId} AND n.node_type='fact'
      AND j.project_id=${source.projectId} AND j.status='succeeded' AND j.id<>${origin}
      AND n.body_json->'verification'->>'finding_id'=${source.findingId}
    ORDER BY n.created_at, n.id LIMIT 101 FOR SHARE OF n,j`;
  if (rows.length < 2 || rows.length > 100) return null;
  const revisions = new Set<string>();
  const outcomes = new Set<string>();
  let review: string | undefined;
  let test: string | undefined;
  for (const row of rows) {
    const fact = row.fact;
    if (!["unverified", "verified"].includes(row.verification_status) || fact?.content_readable === false) return null;
    if (row.type === "test" && (!Array.isArray(fact?.steps) || !fact.steps.length)) return null;
    if (row.finding_id && row.finding_id !== source.findingId) return null;
    if (!fact || typeof fact.subject_revision !== "string" || !fact.subject_revision.trim()
        || !["supports", "refutes"].includes(fact.outcome)
        || typeof fact.expected !== "string" || !fact.expected.trim()
        || typeof fact.actual !== "string" || !fact.actual.trim()
        || (fact.source_job_id && fact.source_job_id !== row.job_id)
        || (fact.source_role && fact.source_role !== row.type)) return null;
    revisions.add(fact.subject_revision.trim());
    outcomes.add(fact.outcome);
    if (row.type === "review" && fact.evidence_kind === "review") review ??= String(row.id);
    if (row.type === "test" && fact.evidence_kind === "test") test ??= String(row.id);
  }
  const [revision] = revisions;
  if (!review || !test || revisions.size !== 1 || outcomes.size !== 1 || (frozen && frozen !== revision)) return null;

  const assets = await tx`SELECT snapshot.version_id FROM job_shared_asset_versions snapshot
    JOIN shared_asset_versions v ON v.id=snapshot.version_id AND v.content_sha256=snapshot.content_sha256
    JOIN shared_assets a ON a.id=v.asset_id AND (a.scope_type='platform' OR a.project_id=${source.projectId})
    WHERE snapshot.job_id=${origin} ORDER BY snapshot.version_id LIMIT 101`;
  const result = fields.safeParse({
    subject_revision: revision,
    scope: { canvas_id: source.canvasId, source_job_id: origin, asset_version_ids: assets.map(a => a.version_id) },
    anchors: { review_fact_id: review, test_fact_id: test },
  });
  return result.success ? result.data : null;
}

// Caller owns the canvas convergence lock. Only the live descriptive projection
// changes. Never rewrite a verification gate, prior verdict, submitted evidence or disposition.
export async function changeVerificationMetadata(tx: SqlExecutor, source: Source, request: Operator | { jobId: string }) {
  const { projectId, canvasId, findingId } = source;
  const [finding] = await tx`SELECT f.job_id, f.raw_json->'verification_metadata' AS current,
      f.raw_json->'verification_state'->>'subject_revision' AS frozen
    FROM findings f JOIN jobs j ON j.id=f.job_id AND j.project_id=f.project_id
    WHERE f.id=${findingId} AND f.project_id=${projectId} AND j.canvas_id=${canvasId} FOR UPDATE OF f`;
  if (!finding) return null;
  const parsed = stored.nullable().safeParse(finding.current);
  if (!parsed.success) return null;
  const before = parsed.data;
  const command = "mutation" in request ? request.mutation : undefined;
  if (command && command.expected_change_id !== (before?.change_id ?? null)) return null;
  let next: z.infer<typeof fields> | null;
  if (command?.action === "revert") {
    if (!before?.reversible) return null;
    const [audit] = await tx`SELECT before_json,after_json FROM audit_logs
      WHERE project_id=${projectId} AND resource_type='finding' AND resource_id=${findingId}
        AND action=${correction} AND result='ok' AND after_json->>'change_id'=${before.change_id}
      ORDER BY id DESC LIMIT 1`;
    if (!audit || !isDeepStrictEqual(before, audit.after_json)) return null;
    const previous = stored.nullable().safeParse(audit.before_json);
    if (!previous.success) return null;
    next = previous.data?.fields ?? null;
  } else {
    // A human rollback is sticky. Only an explicit, revalidated correction can resume updates.
    if (!command && before && !before.reversible) return null;
    next = await derive(tx, source, String(finding.job_id), finding.frozen);
    if (!next || (command && !isDeepStrictEqual(command.fields, next))) return null;
    if (before?.reversible && isDeepStrictEqual(before.fields, next)) return before;
  }
  const after = { change_id: randomUUID(), reversible: command?.action !== "revert", fields: next };
  const updateMetadata = async (db: SqlExecutor) => {
    const [updated] = await db`UPDATE findings SET raw_json=jsonb_set(raw_json, '{verification_metadata}', ${db.json(after)}),
      updated_at=now() WHERE id=${findingId} AND project_id=${projectId} RETURNING id`;
    if (!updated) throw new Error("验证描述未写入");
  };
  const entry = { projectId, resourceType: "finding", resourceId: findingId, before, after };
  if ("mutation" in request) {
    await updateMetadata(tx);
    const audit = await insertAuditLog(tx, {
      ...entry, actorType: request.actorType, actorId: request.actorId, requestId: request.requestId,
      action: after.reversible ? correction : "finding.verification_metadata.revert",
    });
    if (!audit.id) throw new Error("人工验证描述变更缺少审计记录");
    return after;
  }
  const recorded = await insertTerminalAudit(tx, {
    ...entry, actorType: "system", actorId: "scheduler", action: correction, updateMetadata,
  }, { jobId: request.jobId, findingId, trigger: "verify_metadata" });
  return recorded ? after : null;
}

export async function syncVerificationMetadata(tx: SqlExecutor, finding: Record<string, unknown>, canvasId: string | null, evidence: EvidenceSnapshot, jobId: string) {
  if (!canvasId || !evidence.review.length || !evidence.test.length) return;
  await changeVerificationMetadata(tx, { projectId: String(finding.project_id), canvasId, findingId: String(finding.id) }, { jobId });
}
