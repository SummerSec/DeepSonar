import { changeVerificationMetadata, VerificationMetadataChange } from "../../verify-metadata.js";
import { actorHasScope } from "../../auth.js";
import { readEscalations } from "../../verify-escalation.js";
import { readCandidatePage } from "../project-finding-research/candidate-read.js";
import { FindingVerifyStatusBody, VulnologyOverrideBody } from "@deepsonar/shared-types";
import { DeviceNotAuthorizedError, freezeSnapshotDeviceRequirement } from "../device/index.js";
import { closeFindingInconclusive, overrideFindingVulnologyGate, readFindingVerificationSnapshot } from "./operator-verification.js";
import { searchFindingLexical } from "../project-finding-research/lexical-search.js";
import { readFeatureStatus } from "../project-finding-research/store.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { freezeJobRuntimeConfiguration } from "../../job-runtime-freeze.js";
import { audit } from "../../audit.js";
import {
  fixedPriorityForJob,
  lockCanvasForConvergence,
  normalizePendingJobPriority,
  resolveAgentSnapshotForJob,
  rulesForProject,
} from "../../core.js";
import { projectCredentialProviderError, projectJobEventPayload, projectJobPayload } from "../../credentials.js";
import { sql } from "../../db.js";
import { asSqlExecutor } from "../../db-types.js";
import { projectFindingEvidence, restrictedFindingJobPayload } from "../../finding-evidence.js";
import { loadFindingTrace } from "../../finding-trace.js";
import { loadFactEvidenceTrace } from "../../fact-evidence-trace.js";
import { loadDerivedFromFindings } from "../../finding-derivation.js";
import { FINDINGS_LIST_WINDOW } from "../../finding-disposition.js";
import { isUuid } from "../../project-scope.js";
import { decodeCursor, encodeCursor, page, pageLimit, QueryParameterError, CursorError, cursorErrorHttpStatus } from "../../pagination.js";
import { createVerifyRound, markFindingNeedsHuman } from "../../verify.js";
import { findingQueryPredicate, parseFindingQuery } from "./finding-query.js";
import { effectiveGlobalMinVerifySeverity } from "./attention-scope.js";
import { loadProjectFindingsSummary } from "./project-findings-summary.js";
import { projectFindingResearch } from "../finding-research/index.js";
import { createSqlJobLifecycleApplication } from "../job-lifecycle/index.js";
import { freezeAgentSnapshotNetworkPolicy } from "../role-runtime-snapshot/index.js";
import { recordSnapshotSharedAssets, upsertSharedAssetFrozenCatalog, type SharedAssetSelection } from "../shared-assets/index.js";

const ManualVerifyBody = z
  .object({ reason: z.string().trim().min(1).max(2000).optional() })
  .strict();

const EvidenceJobBody = z
  .object({ role: z.enum(["review", "test"]) })
  .strict();

class FindingHumanResumeConflict extends Error {
  readonly code = "finding_human_resume_conflict";

  constructor() {
    super("人工收口时恢复 Hub Job 失败，状态未改变。");
  }
}

async function resumeWaitingHumanHub(tx: typeof sql, canvasId: string, notification: string): Promise<string | null> {
  const [waitingHub] = await tx`
    SELECT id
    FROM jobs
    WHERE canvas_id = ${canvasId}
      AND status = 'waiting_human'
      AND type = 'hub_reason'
    ORDER BY created_at DESC, id DESC
    LIMIT 1
    FOR UPDATE`;
  if (!waitingHub) return null;
  const resumed = await createSqlJobLifecycleApplication(tx).transitionJob(
    waitingHub.id as string,
    "pending",
    {
      error: null,
      lease_expires_at: null,
      claimed_at: null,
      started_at: null,
      finished_at: null,
      heartbeat_at: null,
    },
  );
  if (!resumed) throw new FindingHumanResumeConflict();
  await normalizePendingJobPriority(waitingHub.id as string, tx);
  await tx`
    UPDATE canvas_nodes SET status = 'pending', updated_at = now()
    WHERE job_id = ${waitingHub.id as string} AND node_type IN ('job', 'intent')`;
  await tx`SELECT pg_notify('deepsonar_jobs', ${notification})`;
  return waitingHub.id as string;
}

/** Finding/verification 路由注册。 */
export function registerFindingVerificationRoutes(app: FastifyInstance): void {
  app.get("/findings", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const filters = parseFindingQuery({ ...q, project_id: q.project_id || req.actor?.projectId }, "list");
    const after = q.cursor ?? q.after ?? null;
    const paginated = Boolean(filters.canvas_id || after || q.limit || q.cursor);
    const cursor = after ? decodeCursor(after, "findings") : null;
    if (after && (!cursor?.created_at || !cursor.id)) {
      return reply.code(400).send({ error: "invalid findings cursor", error_code: "INVALID_CURSOR" });
    }
    const limit = paginated ? pageLimit(q.limit) : FINDINGS_LIST_WINDOW;
    const globalMinSeverity = await effectiveGlobalMinVerifySeverity(sql);
    const grouped = filters.group === "fingerprint";
    const matches = sql`
      SELECT ${grouped ? sql`DISTINCT ON (f.project_id, f.fingerprint)
             (count(*) OVER (PARTITION BY f.project_id, f.fingerprint))::int AS group_count,` : sql``}
             f.id, f.project_id, f.job_id, f.node_id, f.fingerprint, f.title, f.severity,
             f.profile, f.category, f.tags_json, f.evidence_refs_json, f.scoring_json,
             to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
             f.location, f.summary, f.verify_status, f.disposition, f.duplicate_of, f.disposition_note,
             f.disposition_by, f.disposition_at, f.created_at, f.updated_at,
             p.name AS project_name, j.canvas_id, c.title AS canvas_title,
             r.dedupe_cluster_id, r.canonical_finding_id, r.is_canonical, r.dedupe_reason,
             r.priority_score, r.priority_reason, r.priority_model, r.priority_prompt_revision,
             r.last_run_id,
             EXISTS (
               SELECT 1 FROM jobs waiting_job
               WHERE waiting_job.canvas_id = j.canvas_id
                 AND waiting_job.status = 'waiting_human'
                 AND waiting_job.type = 'hub_reason'
             ) AS has_waiting_human
      FROM findings f
      JOIN projects p ON p.id = f.project_id
      JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      JOIN canvases c ON c.id = j.canvas_id AND c.project_id = f.project_id
      LEFT JOIN finding_research r ON r.finding_id = f.id
      WHERE ${findingQueryPredicate(filters, { globalMinSeverity })}
      ${grouped ? sql`ORDER BY f.project_id, f.fingerprint, f.created_at DESC, f.id DESC` : sql``}`;
    // 游标只截取代表记录，不能让上一页的组以旧成员再次出现。
    const rows = await sql`
      SELECT * FROM (${matches}) f
      WHERE (${cursor?.created_at ?? null}::text::timestamptz IS NULL
          OR f.created_at < ${cursor?.created_at ?? null}::text::timestamptz
          OR (f.created_at = ${cursor?.created_at ?? null}::text::timestamptz AND f.id < ${cursor?.id ?? null}::uuid))
      ORDER BY f.created_at DESC, f.id DESC
      LIMIT ${paginated ? limit + 1 : limit}`;
    const { findings } = await projectFindingEvidence(sql, req.actor, rows.slice(0, limit));
    const items = findings.map(({ cursor_created_at: _cursorCreatedAt, ...row }) => ({
      ...row,
      research: projectFindingResearch(row as Record<string, unknown>),
    }));
    if (!paginated) return items;
    const last = rows[Math.min(rows.length, limit) - 1];
    const hasMore = rows.length > limit;
    return page(items, {
      after,
      nextCursor: hasMore && last ? encodeCursor({ kind: "findings", id: String(last.id), created_at: String(last.cursor_created_at) }) : null,
      hasMore,
      live: false,
    });
  });

  app.get("/projects/:id/findings/summary", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) {
      return reply.code(400).send({ error: "invalid project id", error_code: "INVALID_ID" });
    }
    const filters = parseFindingQuery({ ...(req.query as Record<string, unknown>), project_id: id });
    const summary = await loadProjectFindingsSummary(id, filters);
    if (!summary) return reply.code(404).send({ error: "project not found", error_code: "NOT_FOUND" });
    if ((req.query as { include_verification_escalations?: string }).include_verification_escalations === "true") {
      if (req.actor?.projectId && req.actor.projectId !== id) return reply.code(403).send({ error: "project scope denied" });
      return { ...summary, verification_escalations: await readEscalations(sql, id) };
    }
    return summary;
  });

  app.post("/findings/:id/verification-metadata", async (req, reply) => {
    const actor = req.actor;
    if (!actor || !actorHasScope(actor, "findings:write") || !actorHasScope(actor, "findings:read")) {
      return reply.code(403).send({ error_code: "FINDING_METADATA_DENIED" });
    }
    const { id } = req.params as { id: string };
    const command = VerificationMetadataChange.safeParse(req.body);
    if (!isUuid(id) || !command.success) return reply.code(400).send({ error_code: "INVALID_VERIFICATION_METADATA" });
    return sql.begin(async transaction => {
      const tx = asSqlExecutor(transaction);
      const [origin] = await tx`SELECT f.project_id,j.canvas_id FROM findings f
        JOIN jobs j ON j.id=f.job_id AND j.project_id=f.project_id WHERE f.id=${id}
        AND (${actor.projectId}::uuid IS NULL OR f.project_id=${actor.projectId}::uuid)`;
      if (!origin?.canvas_id || !await lockCanvasForConvergence(tx, origin.canvas_id)) {
        reply.code(404);
        return { error_code: "FINDING_NOT_FOUND" };
      }
      const result = await changeVerificationMetadata(tx, {
        projectId: origin.project_id, canvasId: origin.canvas_id, findingId: id,
      }, { actorType: actor.type, actorId: actor.id ?? actor.name, requestId: req.id, mutation: command.data });
      if (result) return result;
      reply.code(409);
      return { error_code: "VERIFICATION_METADATA_CONFLICT", error: "当前版本或证据与更正请求不一致，请刷新后再核对。" };
    });
  });

  app.patch("/findings/:id/verify-status", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = FindingVerifyStatusBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "人工验证收口请求无效",
        error_code: "FINDING_VERIFY_STATUS_INVALID",
      });
    }
    if (parsed.data.verify_status === "inconclusive") {
      const result = await closeFindingInconclusive(req, id, parsed.data);
      return reply.code(result.status).send(result.body);
    }
    const reason = parsed.data.reason ?? "人工收口";
    let result;
    try {
      result = await sql.begin(async (txRaw) => {
        const tx = asSqlExecutor(txRaw);
        const [initialFinding] = await tx`
          SELECT f.id, f.project_id, f.verify_status, f.node_id, origin.canvas_id
          FROM findings f
          JOIN jobs origin ON origin.id = f.job_id AND origin.project_id = f.project_id
          WHERE f.id = ${id}`;
        if (!initialFinding) return { kind: "not_found" as const };
        if (initialFinding.verify_status === "confirmed") return { kind: "confirmed" as const };
        if (![
          "pending",
          "verifying",
          "false_positive",
          "needs_human",
        ].includes(String(initialFinding.verify_status))) {
          return { kind: "invalid_status" as const, verify_status: String(initialFinding.verify_status) };
        }
        const canvasId = (initialFinding.canvas_id as string | null) ?? null;
        if (!canvasId || !(await lockCanvasForConvergence(tx, canvasId))) {
          return { kind: "not_waiting_human" as const };
        }
        const [finding] = await tx`
          SELECT f.id, f.project_id, f.verify_status, f.node_id, origin.canvas_id
          FROM findings f
          JOIN jobs origin ON origin.id = f.job_id AND origin.project_id = f.project_id
          WHERE f.id = ${id}
          FOR UPDATE`;
        if (!finding || finding.canvas_id !== canvasId) return { kind: "not_waiting_human" as const };
        if (finding.verify_status === "confirmed") return { kind: "confirmed" as const };
        if (!["pending", "verifying", "false_positive", "needs_human"].includes(String(finding.verify_status))) {
          return { kind: "invalid_status" as const, verify_status: String(finding.verify_status) };
        }
        const [waitingHub] = await tx`
          SELECT id
          FROM jobs
          WHERE canvas_id = ${canvasId}
            AND status = 'waiting_human'
            AND type = 'hub_reason'
          ORDER BY created_at DESC, id DESC
          LIMIT 1
          FOR UPDATE`;
        if (!waitingHub) return { kind: "not_waiting_human" as const };
        const before = String(finding.verify_status);
        const updated = await markFindingNeedsHuman(
          tx,
          finding.id as string,
          reason,
          { requireWaitingHumanHub: true },
        );
        if (!updated) return { kind: "not_waiting_human" as const };
        const resumed = await createSqlJobLifecycleApplication(tx).transitionJob(
          waitingHub.id as string,
          "pending",
          {
            error: null,
            lease_expires_at: null,
            claimed_at: null,
            started_at: null,
            finished_at: null,
            heartbeat_at: null,
          },
        );
        if (!resumed) throw new FindingHumanResumeConflict();
        await normalizePendingJobPriority(waitingHub.id as string, asSqlExecutor(tx));
        await tx`
          UPDATE canvas_nodes SET status = 'pending', updated_at = now()
          WHERE job_id = ${waitingHub.id as string} AND node_type IN ('job', 'intent')`;
        await tx`SELECT pg_notify('deepsonar_jobs', 'finding_needs_human')`;
        const [after] = await tx`
          SELECT id, project_id, node_id, verify_status, updated_at
          FROM findings
          WHERE id = ${finding.id as string}`;
        return {
          kind: "updated" as const,
          project_id: finding.project_id as string,
          finding: after,
          before,
          resumed_job_id: waitingHub.id as string,
        };
      });
    } catch (error) {
      if (error instanceof FindingHumanResumeConflict) {
        return reply.code(409).send({ error: "人工收口恢复 Hub 失败，状态未改变。", error_code: error.code });
      }
      throw error;
    }
    if (result.kind === "not_found") return reply.code(404).send({ error: "Finding 不存在", error_code: "FINDING_NOT_FOUND" });
    if (result.kind === "confirmed") {
      return reply.code(409).send({
        error: "该 Finding 已确认，技术状态只能由 Scheduler 收口",
        error_code: "FINDING_CONFIRMED_SCHEDULER_OWNED",
        verify_status: "confirmed",
      });
    }
    if (result.kind === "invalid_status") {
      return reply.code(409).send({
        error: "该 Finding 当前技术状态不可人工收口",
        error_code: "FINDING_VERIFY_STATUS_NOT_CHANGEABLE",
        verify_status: result.verify_status,
      });
    }
    if (result.kind === "not_waiting_human") {
      return reply.code(409).send({ error: "当前画布没有等待人工的 Hub Job", error_code: "FINDING_NOT_WAITING_HUMAN" });
    }
    await audit(req, {
      action: "finding.verify_status.needs_human",
      projectId: result.project_id,
      resourceType: "finding",
      resourceId: id,
      before: { verify_status: result.before },
      after: { verify_status: "needs_human" },
    });
    return { ...result.finding, resumed_job_id: result.resumed_job_id };
  });

  app.post("/findings/:id/vulnology/override", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = VulnologyOverrideBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "形式化复核备注请求无效，必须填写具体原因和当前 subject_revision",
        error_code: "VULNOLOGY_OVERRIDE_INVALID",
      });
    }
    const result = await overrideFindingVulnologyGate(req, id, parsed.data);
    return reply.code(result.status).send(result.body);
  });

  app.post("/findings/:id/verify", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = ManualVerifyBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "手动 Verify 请求无效", error_code: "INVALID_MANUAL_VERIFY" });
    }
    const reason = parsed.data.reason ?? "operator_force_verify";
    const result = await sql.begin(async (txRaw) => {
      const tx = asSqlExecutor(txRaw);
      const [initial] = await tx`
        SELECT f.id, origin.canvas_id
        FROM findings f
        JOIN jobs origin ON origin.id = f.job_id AND origin.project_id = f.project_id
        WHERE f.id = ${id}`;
      if (!initial) return { kind: "not_found" as const };
      const canvasId = initial.canvas_id as string | null;
      if (!canvasId || !(await lockCanvasForConvergence(tx, canvasId))) {
        return { kind: "invalid_canvas" as const };
      }
      const [finding] = await tx`
        SELECT f.*, origin.canvas_id, origin.followup_depth
        FROM findings f
        JOIN jobs origin ON origin.id = f.job_id AND origin.project_id = f.project_id
        JOIN canvas_nodes source ON source.id = f.node_id
          AND source.canvas_id = ${canvasId}
          AND source.node_type = 'finding'
        WHERE f.id = ${id} AND origin.canvas_id = ${canvasId}
        FOR UPDATE OF f`;
      if (!finding) return { kind: "invalid_canvas" as const };
      if (["confirmed", "needs_human", "refuted", "inconclusive"].includes(String(finding.verify_status))) {
        return { kind: "terminal" as const, verify_status: String(finding.verify_status) };
      }
      const created = await createVerifyRound(tx, {
        projectId: finding.project_id as string,
        canvasId,
        finding,
        parentJobId: finding.job_id as string,
        followupDepth: Number(finding.followup_depth ?? 0) + 1,
        priorityBase: 0,
        reason,
        manualOverride: true,
      });
      if (!created) {
        const [active] = await tx`
          SELECT id FROM jobs
          WHERE finding_id = ${id} AND type = 'verify_finding'
            AND status IN ('pending','claimed','provisioning','running','waiting_human')
          ORDER BY created_at DESC LIMIT 1`;
        return { kind: "not_created" as const, active_job_id: active?.id as string | undefined };
      }
      const resumedJobId = await resumeWaitingHumanHub(tx, canvasId, `manual_verify:${id}`);
      if (!resumedJobId) await tx`SELECT pg_notify('deepsonar_jobs', ${`manual_verify:${id}`})`;
      return {
        kind: "created" as const,
        project_id: finding.project_id as string,
        finding_id: id,
        verify_job_id: created.jobId,
        round_id: created.roundId,
        attempt: created.attempt,
        resumed_job_id: resumedJobId,
      };
    });
    if (result.kind === "not_found") {
      return reply.code(404).send({ error: "Finding 不存在", error_code: "FINDING_NOT_FOUND" });
    }
    if (result.kind === "invalid_canvas") {
      return reply.code(409).send({ error: "Finding 缺少同项目、同画布 canonical 节点", error_code: "FINDING_CANVAS_INVALID" });
    }
    if (result.kind === "terminal") {
      return reply.code(409).send({
        error: "终态 Finding 不可强制 Verify；重新打开必须使用独立产品动作",
        error_code: "FINDING_VERIFY_TERMINAL",
        verify_status: result.verify_status,
      });
    }
    if (result.kind === "not_created") {
      return reply.code(409).send({
        error: result.active_job_id ? "该 Finding 已有活动 Verify" : "已达到 Verify 轮次或深度上限",
        error_code: result.active_job_id ? "ACTIVE_VERIFY_EXISTS" : "VERIFY_LIMIT_REACHED",
        active_job_id: result.active_job_id ?? null,
      });
    }
    await audit(req, {
      action: "finding.verify.manual",
      projectId: result.project_id,
      resourceType: "finding",
      resourceId: id,
      after: { reason_present: parsed.data.reason !== undefined, verify_job_id: result.verify_job_id, round_id: result.round_id },
    });
    return reply.code(202).send({
      finding_id: result.finding_id,
      verify_job_id: result.verify_job_id,
      round_id: result.round_id,
      attempt: result.attempt,
      resumed_job_id: result.resumed_job_id,
    });
  });

  app.post("/findings/:id/evidence-jobs", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = EvidenceJobBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "补证 Job 请求无效", error_code: "INVALID_EVIDENCE_JOB" });
    }
    const role = parsed.data.role;
    const result = await sql.begin(async (txRaw) => {
      const tx = asSqlExecutor(txRaw);
      const [initial] = await tx`
        SELECT f.id, origin.canvas_id
        FROM findings f
        JOIN jobs origin ON origin.id = f.job_id AND origin.project_id = f.project_id
        WHERE f.id = ${id}`;
      if (!initial) return { kind: "not_found" as const };
      const canvasId = initial.canvas_id as string | null;
      if (!canvasId || !(await lockCanvasForConvergence(tx, canvasId))) {
        return { kind: "invalid_canvas" as const };
      }
      const [finding] = await tx`
        SELECT f.*, origin.canvas_id, origin.followup_depth, source.x, source.y
        FROM findings f
        JOIN jobs origin ON origin.id = f.job_id AND origin.project_id = f.project_id
        JOIN canvas_nodes source ON source.id = f.node_id
          AND source.canvas_id = ${canvasId}
          AND source.node_type = 'finding'
        WHERE f.id = ${id} AND origin.canvas_id = ${canvasId}
        FOR UPDATE OF f`;
      if (!finding) return { kind: "invalid_canvas" as const };
      if (["confirmed", "needs_human", "refuted", "inconclusive"].includes(String(finding.verify_status))) {
        return { kind: "terminal" as const, verify_status: String(finding.verify_status) };
      }
      const rules = await rulesForProject(tx, finding.project_id as string);
      const followupDepth = Number(finding.followup_depth ?? 0) + 1;
      if (followupDepth >= rules.maxFollowupDepth) {
        return { kind: "depth_limit" as const };
      }
      const [activeEvidenceJob] = await tx`
        SELECT id FROM jobs
        WHERE canvas_id = ${canvasId}
          AND finding_id = ${id}
          AND type = ${role}
          AND status IN ('pending','claimed','provisioning','running','waiting_human')
          AND payload_json->'verification_followup'->>'scheduler_owned' = 'true'
        ORDER BY created_at DESC, id DESC
        LIMIT 1`;
      if (activeEvidenceJob) {
        return { kind: "active_exists" as const, active_job_id: activeEvidenceJob.id as string };
      }
      const deferredFrozenCatalog: { value: { revision: string; assets: readonly SharedAssetSelection[] } | null } = { value: null };
      let snapshot = await freezeAgentSnapshotNetworkPolicy(
        tx,
        canvasId,
        await resolveAgentSnapshotForJob(
          tx,
          finding.project_id as string,
          role,
          [id],
          role === "review"
            ? {
                sharedAssetIsolationMode: "independent_review",
                isolatedMakerJobIds: finding.job_id ? [String(finding.job_id)] : undefined,
                canvasId,
                persistFrozenCatalog: false,
                onFrozenCatalogResolved: (catalog) => {
                  deferredFrozenCatalog.value = catalog;
                },
              }
            : {
                canvasId,
                persistFrozenCatalog: false,
                onFrozenCatalogResolved: (catalog) => {
                  deferredFrozenCatalog.value = catalog;
                },
              },
        ),
      );
      try {
        snapshot = await freezeSnapshotDeviceRequirement(tx, String(finding.project_id), canvasId, snapshot);
      } catch (error) {
        if (error instanceof DeviceNotAuthorizedError) return { kind: "device_denied" as const };
        throw error;
      }
      if (deferredFrozenCatalog.value && deferredFrozenCatalog.value.assets.length > 0 && snapshot.shared_assets_catalog_ref === deferredFrozenCatalog.value.revision) {
        await upsertSharedAssetFrozenCatalog(tx, String(finding.project_id), deferredFrozenCatalog.value.revision, deferredFrozenCatalog.value.assets);
      }
      const { snapshotWithKnobs: runtimeSnapshot, knobs } = await freezeJobRuntimeConfiguration(
        tx, { projectId: String(finding.project_id), type: role }, snapshot);
      const description = role === "review" ? "人工发起独立复核" : "人工发起运行实测";
      const prompt = role === "review"
        ? `对 Finding ${id} 做独立复核。核对其证据、可达路径与反例；通过 emit_fact 提交 verification.evidence_kind=review 的结构化证据，必须绑定该 finding_id 与实际 subject_revision。`
        : `对 Finding ${id} 做隔离运行实测。记录步骤、预期与实际结果；通过 emit_fact 提交 verification.evidence_kind=test 的结构化证据，必须绑定该 finding_id 与实际 subject_revision。`;
      const [job] = await tx`
        INSERT INTO jobs ${tx({
          project_id: finding.project_id as string,
          canvas_id: canvasId,
          parent_job_id: finding.job_id as string,
          finding_id: id,
          type: role,
          priority: fixedPriorityForJob({ type: role, purpose: "convergence_evidence" }),
          payload_json: {
            scheduling_purpose: "convergence_evidence",
            intent: { description, prompt, from: [finding.node_id] },
            verification_followup: {
              finding_id: id,
              required_evidence: [role],
              scheduler_owned: true,
              manual_override: true,
            },
          } as never,
          agent_snapshot_json: runtimeSnapshot as never,
          timeout_sec: knobs.timeoutSec,
          followup_depth: followupDepth,
        })}
        RETURNING id`;
      await recordSnapshotSharedAssets(tx, job.id as string, runtimeSnapshot);
      const [{ next_y }] = await tx<[{ next_y: number }]>`
        SELECT COALESCE(MAX(y), 60) + 140 AS next_y
        FROM canvas_nodes WHERE canvas_id = ${canvasId} AND node_type = 'intent'`;
      const [intentNode] = await tx`
        INSERT INTO canvas_nodes ${tx({
          canvas_id: canvasId,
          job_id: job.id as string,
          node_type: "intent",
          title: `${description}：${String(finding.title).slice(0, 90)}`,
          body_json: {
            role,
            description,
            finding_id: id,
            manual_override: true,
            ...(snapshot.ui_color ? { ui_color: snapshot.ui_color } : {}),
          } as never,
          x: 1220,
          y: next_y,
          status: "pending",
        })}
        RETURNING id`;
      await tx`
        UPDATE jobs SET payload_json = payload_json || ${tx.json({ intent_node_id: intentNode.id })}
        WHERE id = ${job.id as string}`;
      await tx`
        INSERT INTO canvas_edges (canvas_id, from_node_id, to_node_id, edge_type)
        SELECT ${canvasId}, ${finding.node_id as string}, ${intentNode.id as string}, 'from'
        WHERE NOT EXISTS (
          SELECT 1 FROM canvas_edges
          WHERE canvas_id = ${canvasId}
            AND from_node_id = ${finding.node_id as string}
            AND to_node_id = ${intentNode.id as string}
            AND edge_type = 'from'
        )`;
      const resumedJobId = await resumeWaitingHumanHub(tx, canvasId, `manual_evidence:${id}`);
      if (!resumedJobId) await tx`SELECT pg_notify('deepsonar_jobs', ${`manual_evidence:${id}`})`;
      return {
        kind: "created" as const,
        project_id: finding.project_id as string,
        finding_id: id,
        job_id: job.id as string,
        role,
        resumed_job_id: resumedJobId,
      };
    });
    if (result.kind === "not_found") {
      return reply.code(404).send({ error: "Finding 不存在", error_code: "FINDING_NOT_FOUND" });
    }
    if (result.kind === "device_denied") {
      return reply.code(403).send({ error: "画布设备要求尚未获得平台授权，请由管理员核对设备接入配置。", error_code: "device_not_authorized" });
    }
    if (result.kind === "invalid_canvas") {
      return reply.code(409).send({ error: "Finding 缺少同项目、同画布 canonical 节点", error_code: "FINDING_CANVAS_INVALID" });
    }
    if (result.kind === "terminal") {
      return reply.code(409).send({
        error: "终态 Finding 不可派生补证 Job；重新打开必须使用独立产品动作",
        error_code: "FINDING_VERIFY_TERMINAL",
        verify_status: result.verify_status,
      });
    }
    if (result.kind === "depth_limit") {
      return reply.code(409).send({ error: "已达到最大补证深度", error_code: "FOLLOWUP_DEPTH_LIMIT" });
    }
    if (result.kind === "active_exists") {
      return reply.code(409).send({
        error: "该 Finding 已有同角色的活动人工补证 Job",
        error_code: "ACTIVE_EVIDENCE_JOB_EXISTS",
        active_job_id: result.active_job_id,
      });
    }
    await audit(req, {
      action: "finding.evidence_job.manual",
      projectId: result.project_id,
      resourceType: "finding",
      resourceId: id,
      after: { job_id: result.job_id, role: result.role },
    });
    return reply.code(202).send({
      finding_id: result.finding_id,
      job_id: result.job_id,
      role: result.role,
      resumed_job_id: result.resumed_job_id,
    });
  });

  app.get("/findings/:id/candidates", async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = req.query as Record<string, unknown>;
    if (Object.keys(query).some((key) => key !== "cursor")) throw new QueryParameterError("query");
    reply.header("Cache-Control", "no-store");
    try {
      const result = await readCandidatePage(id, query.cursor, undefined, req.actor?.projectId);
      if (!result) return reply.code(404).send({ error: "finding not found" });
      return result;
    } catch (error) {
      if (error instanceof CursorError) {
        return reply.code(cursorErrorHttpStatus(error.code)).send({ error: "candidate inputs changed; restart query", error_code: error.code });
      }
      if ((error as { code?: string }).code === "57014") {
        return reply.code(503).send({ error: "candidate query exceeded statement budget", error_code: "CANDIDATE_QUERY_BUDGET_EXCEEDED" });
      }
      throw error;
    }
  });

  app.get("/findings/:id/lexical-search", async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = req.query as Record<string, unknown>;
    if (Object.keys(query).some((key) => key !== "cursor")) throw new QueryParameterError("query");
    reply.header("Cache-Control", "no-store");
    try {
      const result = await searchFindingLexical(id, query.cursor, undefined, req.actor?.projectId);
      if (!result) return reply.code(404).send({ error: "finding not found" });
      return result;
    } catch (error) {
      if (error instanceof CursorError) {
        return reply.code(cursorErrorHttpStatus(error.code)).send({ error: "lexical search cursor changed; restart search", error_code: error.code });
      }
      if ((error as { code?: string }).code === "57014") {
        return reply.code(503).send({ error: "lexical search exceeded query budget", error_code: "SEARCH_BUDGET_EXCEEDED" });
      }
      throw error;
    }
  });

  app.get("/findings/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const view = (req.query as { view?: string } | undefined)?.view;
    if (view !== undefined && view !== "full" && view !== "trace") {
      return reply.code(400).send({ error: "invalid view parameter", error_code: "INVALID_FINDING_VIEW" });
    }
    if (view === "trace") {
      const traceResult = await sql.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async (transaction) => {
        const tx = asSqlExecutor(transaction);
        const [finding] = await tx`
          SELECT f.id, f.job_id, f.node_id, f.created_at,
                 j.canvas_id, j.type AS source_job_type, j.status AS source_job_status
          FROM findings f
          JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
          WHERE f.id = ${id}`;
        if (!finding) return null;
        const verification_rounds = await tx`
          SELECT id, attempt, verify_job_id, status, proposed_verdict, final_outcome,
                 requirements_json, evidence_snapshot_json, summary, created_at, finished_at
          FROM finding_verification_rounds WHERE finding_id = ${id} ORDER BY attempt LIMIT 1001`;
        return { trace: await loadFindingTrace(tx, finding, verification_rounds) };
      });
      if (!traceResult) return reply.code(404).send({ error: "finding not found" });
      return traceResult;
    }
    const snapshot = await readFindingVerificationSnapshot(id);
    if (!snapshot) return reply.code(404).send({ error: "finding not found" });
    const { finding, control } = snapshot;
    const [
      verification_jobs,
      source_events,
      comments,
      links,
      verification_rounds,
      researchRow,
      derived_from_findings,
      project_research_features,
      evidence,
    ] = await Promise.all([
      sql`SELECT id, type, status, error, started_at, finished_at, created_at, payload_json
          FROM jobs WHERE finding_id = ${id} ORDER BY created_at`,
      sql`SELECT id, job_seq, type, payload_json, created_at
          FROM events WHERE job_id = ${finding.job_id as string} ORDER BY id LIMIT 1000`,
      sql`SELECT id, finding_id, body, author_type, author_id, author_name, created_at
          FROM finding_comments WHERE finding_id = ${id} ORDER BY created_at`,
      sql`SELECT id, finding_id, url, title, link_type, created_by, created_at
          FROM finding_links WHERE finding_id = ${id} ORDER BY created_at`,
      sql`SELECT id, attempt, verify_job_id, status, proposed_verdict, final_outcome,
                 requirements_json, evidence_snapshot_json, summary, error, created_at, finished_at
          FROM finding_verification_rounds WHERE finding_id = ${id} ORDER BY attempt LIMIT 1001`,
      sql`
        SELECT dedupe_cluster_id, canonical_finding_id, is_canonical, dedupe_reason,
               priority_score, priority_reason, priority_model, priority_prompt_revision, last_run_id
        FROM finding_research WHERE finding_id = ${id}`,
      loadDerivedFromFindings(sql, {
        findingId: id,
        projectId: String(finding.project_id),
        artifactId: finding.artifact_id == null ? null : String(finding.artifact_id),
        rawJson: finding.raw_json,
        actor: req.actor,
      }),
      readFeatureStatus(id, String(finding.project_id)),
      projectFindingEvidence(sql, req.actor, [finding]),
    ]);
    const research = projectFindingResearch((researchRow[0] ?? {}) as Record<string, unknown>);
    const [clusterMembers, lastRunRows, trace, fact_evidence_trace, history] = await Promise.all([
      research?.dedupe_cluster_id
        ? sql`
            SELECT r.finding_id, r.is_canonical, r.canonical_finding_id, r.dedupe_reason,
                   r.priority_score, f.title, f.verify_status, f.severity, f.job_id
            FROM finding_research r
            JOIN findings f ON f.id = r.finding_id
            WHERE r.dedupe_cluster_id = ${research.dedupe_cluster_id}
            ORDER BY r.is_canonical DESC, f.created_at`
        : Promise.resolve([]),
      research?.last_run_id
        ? sql`
            SELECT id, kind, status, model, prompt_revision, error, created_at, finished_at
            FROM finding_research_runs WHERE id = ${research.last_run_id}`
        : Promise.resolve([]),
      loadFindingTrace(sql, finding, verification_rounds),
      loadFactEvidenceTrace(sql, finding, verification_rounds),
      evidence.canReadHistory ? readHumanDispositionHistory(finding) : null,
    ]);
    const [lastRun] = lastRunRows;
    return {
      finding: { ...evidence.findings[0], ...research },
      verification_control: control,
      project_research_features,
      research,
      cluster_members: clusterMembers,
      last_research_run: lastRun ?? null,
      derived_from_findings,
      verification_jobs: verification_jobs.map((verificationJob) => ({
        ...verificationJob,
        error: projectCredentialProviderError(verificationJob.error),
        payload_json: projectJobPayload(evidence.canReadHistory
          ? verificationJob.payload_json
          : restrictedFindingJobPayload(verificationJob.payload_json, evidence.hiddenByFinding.get(String(finding.id)))),
      })),
      source_events: source_events.map((event) => ({
        ...event,
        payload_json: projectJobEventPayload(event.payload_json),
      })),
      comments,
      links,
      verification_rounds: verification_rounds.slice(0, 1000),
      trace,
      fact_evidence_trace,
      ...(history ? { disposition_history: history } : {}),
    };
  });

  /** Read-only Fact↔Evidence traceability for a confirmed Finding (#577). Scope: findings:read. */
  app.get("/findings/:id/evidence-trace", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [finding] = await sql`
      SELECT f.*, j.canvas_id
      FROM findings f
      JOIN jobs j ON j.id = f.job_id
      WHERE f.id = ${id}`;
    if (!finding) return reply.code(404).send({ error: "finding not found" });
    const verification_rounds = await sql`
      SELECT id, attempt, verify_job_id, status, proposed_verdict, final_outcome,
             requirements_json, evidence_snapshot_json, summary, error, created_at, finished_at
      FROM finding_verification_rounds WHERE finding_id = ${id} ORDER BY attempt LIMIT 1001`;
    const fact_evidence_trace = await loadFactEvidenceTrace(sql, finding, verification_rounds);
    const raw = (finding.raw_json ?? {}) as Record<string, unknown>;
    const state = (raw.verification_state ?? {}) as Record<string, unknown>;
    const confirm_trace = state.confirm_trace ?? {
      content_integrity_digest: state.content_integrity_digest ?? null,
      used_fact_replay: state.used_fact_replay ?? null,
    };
    return {
      finding_id: finding.id,
      project_id: finding.project_id,
      canvas_id: finding.canvas_id ?? null,
      verify_status: finding.verify_status,
      subject_revision: state.subject_revision ?? null,
      confirm_trace,
      fact_evidence_trace,
    };
  });
  /**
   * 跨 canvas 重复候选（#1206 R1）：只读，不合并、不改写任何 finding。
   * 同 project 内按 fingerprint 精确匹配与 location 前缀匹配取并集，
   * 另附同 canvas research cluster 成员；只标注命中原因，不承诺自动判重。
   */
  app.get("/findings/:id/duplicates", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "invalid finding id", error_code: "INVALID_ID" });
    const q = req.query as Record<string, string | undefined>;
    const [source] = await sql`
      SELECT id, project_id, fingerprint, location FROM findings WHERE id = ${id}`;
    if (!source) return reply.code(404).send({ error: "finding not found", error_code: "NOT_FOUND" });
    // 去重需求不放宽数据边界：显式跨 project 查询必须拒绝。
    const requestedProject = q.project_id?.trim();
    if (requestedProject && requestedProject !== String(source.project_id)) {
      return reply.code(403).send({
        error: "duplicate candidates are limited to the finding project",
        error_code: "CROSS_PROJECT_DUPLICATE_QUERY",
        project_id: source.project_id,
      });
    }
    const rawLimit = Number(q.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 50;
    const location = typeof source.location === "string" && source.location.trim() ? source.location.trim() : null;
    const items = await sql`
      WITH source AS (
        SELECT ${id}::uuid AS id,
               ${source.project_id}::uuid AS project_id,
               ${source.fingerprint}::text AS fingerprint,
               ${location}::text AS location
      ), source_cluster AS (
        SELECT r.dedupe_cluster_id FROM finding_research r, source s WHERE r.finding_id = s.id
      )
      SELECT f.id, f.project_id, f.job_id, f.fingerprint, f.title, f.severity, f.location, f.summary,
             f.verify_status, f.disposition, f.duplicate_of,
             to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
             j.canvas_id, c.title AS canvas_title,
             r.dedupe_cluster_id, r.canonical_finding_id, r.is_canonical, r.dedupe_reason,
             CASE
               WHEN f.fingerprint = s.fingerprint THEN 'fingerprint_equal'
               WHEN s.location IS NOT NULL AND f.location IS NOT NULL
                 AND (starts_with(f.location, s.location) OR starts_with(s.location, f.location))
                 THEN 'location_prefix'
               ELSE 'same_research_cluster'
             END AS match_reason
      FROM findings f
      CROSS JOIN source s
      JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      JOIN canvases c ON c.id = j.canvas_id AND c.project_id = f.project_id
      LEFT JOIN finding_research r ON r.finding_id = f.id
      WHERE f.project_id = s.project_id AND f.id <> s.id
        AND (
          f.fingerprint = s.fingerprint
          OR (s.location IS NOT NULL AND f.location IS NOT NULL
              AND (starts_with(f.location, s.location) OR starts_with(s.location, f.location)))
          OR (r.dedupe_cluster_id IS NOT NULL AND r.dedupe_cluster_id IN (SELECT dedupe_cluster_id FROM source_cluster))
        )
      ORDER BY (f.fingerprint = s.fingerprint) DESC, f.created_at DESC, f.id DESC
      LIMIT ${limit}`;
    return {
      finding_id: source.id,
      project_id: source.project_id,
      match_reasons: ["fingerprint_equal", "location_prefix", "same_research_cluster"],
      limit,
      items,
    };
  });
}

interface FindingEvidenceTarget {
  evidence_id: string;
  artifact_id: string;
  job_id: string;
  canvas_id: string | null;
  statement: string | null;
  kind: string;
}

interface DispositionHistoryEntry {
  disposition: string;
  duplicate_of: string | null;
  by: string;
  at: string;
  note: string | null;
  evidence: FindingEvidenceTarget[];
}

const EVIDENCE_LINK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** 时间轴只展示最近的处置。操作者和时间以审计列为准，不从决定内容推断。 */
async function readHumanDispositionHistory(
  finding: Record<string, unknown>,
): Promise<DispositionHistoryEntry[] | null> {
  const findingId = String(finding.id);
  const projectId = String(finding.project_id);
  const decisions = await sql<{
    actor_id: string;
    at: Date;
    disposition: string | null;
    duplicate_of: string | null;
    note: string | null;
    evidence_refs: unknown;
  }[]>`
    SELECT a.actor_id, a.at, a.after_json->>'disposition' AS disposition,
           a.after_json->>'note' AS note, a.after_json->'evidence_refs' AS evidence_refs,
           target.id AS duplicate_of
    FROM audit_logs a
    LEFT JOIN findings target ON target.project_id = a.project_id AND target.id <> ${findingId}
      AND a.after_json->>'disposition' = 'duplicate'
      AND target.id = CASE WHEN a.after_json->>'duplicate_of' ~* ${EVIDENCE_LINK_ID.source}
                           THEN (a.after_json->>'duplicate_of')::uuid END
    WHERE a.action = 'finding.disposition' AND lower(a.resource_id) = ${findingId} AND a.project_id = ${projectId}
    ORDER BY a.id DESC LIMIT 10`;
  if (!decisions.length) return null;
  const humanRefs = new Set(decisions.flatMap((decision) => stringList(decision.evidence_refs)));
  const wanted = [...humanRefs].filter((ref) => EVIDENCE_LINK_ID.test(ref)).slice(0, 50);
  const targets = new Map<string, FindingEvidenceTarget>();
  if (wanted.length > 0) {
    const rows = await sql`
      SELECT e.id::text AS evidence_id, a.id::text AS artifact_id, a.job_id::text AS job_id,
             j.canvas_id, e.statement, e.kind
      FROM artifact_evidence e
      JOIN artifacts a ON a.id = e.artifact_id
      JOIN jobs j ON j.id = a.job_id
      WHERE e.id = ANY(${wanted}::uuid[]) AND j.project_id = ${projectId}`;
    for (const row of rows) {
      targets.set(String(row.evidence_id), {
        evidence_id: String(row.evidence_id),
        artifact_id: String(row.artifact_id),
        job_id: String(row.job_id),
        canvas_id: row.canvas_id ? String(row.canvas_id) : null,
        statement: typeof row.statement === "string" ? row.statement : null,
        kind: String(row.kind),
      });
    }
  }
  return decisions.map((decision) => ({
    disposition: String(decision.disposition ?? ""),
    duplicate_of: decision.duplicate_of,
    by: decision.actor_id,
    at: decision.at.toISOString(),
    note: decision.note,
    evidence: stringList(decision.evidence_refs)
      .map((ref) => targets.get(ref))
      .filter((target): target is FindingEvidenceTarget => Boolean(target)),
  }));
}
