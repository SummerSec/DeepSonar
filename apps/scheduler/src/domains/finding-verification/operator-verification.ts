import type { FastifyRequest } from "fastify";
import { createHash } from "node:crypto";
import type { FindingInconclusiveBody, FindingVerificationControl, VulnologyOverrideBody } from "@deepsonar/shared-types";
import { recordDurableAudit } from "../../audit.js";
import { lockCanvasForConvergence } from "../../core.js";
import { sql } from "../../db.js";
import { asSqlExecutor } from "../../db-types.js";
import { asJsonRecord } from "../../json-record.js";
import { inc } from "../../metrics.js";
import { collectEvidenceSnapshot, factFirstRecordsFromSnapshot, resolveFindingSubjectRevision } from "../../verify.js";
import type { VulnologyGateStatus, VulnologyOverrideRecord } from "../../vulnology-gate.js";
import { redactJobHumanRequestText } from "../job-control/job-human-request.js";
import { strictUnsettledEffectConditionSql } from "../job-attempt/effect-status-predicates.js";

/** 调用方已持有同 scope Canvas/Finding 锁，状态和轮次必须一起读取。 */
async function readVerificationControl(db: typeof sql, finding: Record<string, unknown>): Promise<FindingVerificationControl> {
  const [latest] = await db`
    SELECT id FROM finding_verification_rounds WHERE finding_id = ${String(finding.id)}
    ORDER BY attempt DESC LIMIT 1`;
  const evidence = await collectEvidenceSnapshot(db, String(finding.id), String(finding.job_id));
  return {
    verify_status: String(finding.verify_status),
    subject_revision: resolveFindingSubjectRevision(finding, factFirstRecordsFromSnapshot(evidence)),
    latest_round_id: latest ? String(latest.id) : null,
  };
}

export async function readFindingVerificationSnapshot(id: string) {
  return sql.begin(async (transaction) => {
    const tx = asSqlExecutor(transaction);
    const [origin] = await tx`
      SELECT j.canvas_id FROM findings f JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      WHERE f.id = ${id}`;
    if (!origin) return null;
    const canvasId = origin.canvas_id ? String(origin.canvas_id) : null;
    if (canvasId && !(await lockCanvasForConvergence(tx, canvasId))) return null;
    const [finding] = await tx`
      SELECT f.*, p.name AS project_name, j.canvas_id, j.type AS source_job_type,
        j.status AS source_job_status, c.title AS canvas_title,
        EXISTS (SELECT 1 FROM jobs waiting_job WHERE waiting_job.canvas_id = j.canvas_id
          AND waiting_job.status = 'waiting_human' AND waiting_job.type = 'hub_reason') AS has_waiting_human
      FROM findings f JOIN projects p ON p.id = f.project_id
      JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      LEFT JOIN canvases c ON c.id = j.canvas_id AND c.project_id = f.project_id
      WHERE f.id = ${id} AND j.canvas_id IS NOT DISTINCT FROM ${canvasId}::text FOR UPDATE OF f`;
    if (!finding) return null;
    return { finding, control: canvasId ? await readVerificationControl(tx, finding) : null };
  });
}

function conflict(error_code: string, error: string) {
  return { status: 409, body: { error_code, error } };
}

/** Canvas 锁串行化管理动作与验证收敛，轮次保存幂等结果，审计失败回滚整笔。 */
export async function closeFindingInconclusive(req: FastifyRequest, id: string, input: FindingInconclusiveBody) {
  return sql.begin(async (transaction) => {
    const tx = asSqlExecutor(transaction);
    const [origin] = await tx`
      SELECT j.canvas_id FROM findings f JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      WHERE f.id = ${id}`;
    if (!origin) return { status: 404, body: { error_code: "FINDING_NOT_FOUND", error: "Finding 不存在" } };
    const canvasId = String(origin.canvas_id ?? "");
    if (!canvasId || !(await lockCanvasForConvergence(tx, canvasId))) {
      return conflict("FINDING_CANVAS_INVALID", "Finding 缺少有效画布");
    }
    const [finding] = await tx`
      SELECT f.* FROM findings f JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      WHERE f.id = ${id} AND j.canvas_id = ${canvasId} FOR UPDATE OF f`;
    if (!finding) return { status: 404, body: { error_code: "FINDING_NOT_FOUND", error: "Finding 不存在" } };
    const actor = { type: req.actor?.type ?? "anonymous", id: req.actor?.id ?? req.actor?.name ?? "anonymous" };
    const reason = String(redactJobHumanRequestText(input.reason));
    const reasonDigest = createHash("sha256").update(input.reason).digest("hex");
    const mutation = { reason, reason_sha256: reasonDigest, expected: input.expected, actor };
    const [previous] = await tx`
      SELECT id, requirements_json FROM finding_verification_rounds
      WHERE finding_id = ${id} AND requirements_json->'operator_decision'->>'mutation_id' = ${input.mutation_id}
      LIMIT 1`;
    if (previous) {
      const decision = asJsonRecord(asJsonRecord(previous.requirements_json).operator_decision);
      const decisionActor = asJsonRecord(decision.actor);
      const decisionExpected = asJsonRecord(decision.expected);
      // 比较明确字段，避免 JSON 对象键顺序影响重试。
      if (decision.reason_sha256 !== reasonDigest || decisionActor.type !== actor.type || decisionActor.id !== actor.id
        || decisionExpected.verify_status !== input.expected.verify_status
        || decisionExpected.subject_revision !== input.expected.subject_revision
        || decisionExpected.latest_round_id !== input.expected.latest_round_id) {
        return conflict("FINDING_MUTATION_CONFLICT", "同一个操作编号已用于另一项决定");
      }
      return { status: 200, body: decision.result };
    }
    const current = await readVerificationControl(tx, finding);
    if (current.verify_status !== input.expected.verify_status
      || current.subject_revision !== input.expected.subject_revision
      || current.latest_round_id !== input.expected.latest_round_id) {
      return conflict("FINDING_VERIFICATION_STALE", "技术状态、对象版本或验证轮次已变化，请刷新后重新决定");
    }
    if (current.verify_status !== "needs_human") {
      return conflict("FINDING_VERIFY_STATUS_NOT_CHANGEABLE", "仅等待人工决定的 Finding 可结束为无定论");
    }
    const jobs = await tx`
      SELECT id, status FROM jobs WHERE finding_id = ${id} OR id = ${String(finding.job_id)} FOR UPDATE`;
    if (jobs.some((job) => ["pending", "claimed", "provisioning", "running", "waiting_human"].includes(String(job.status)))) {
      return conflict("FINDING_VERIFICATION_ACTIVE", "该 Finding 仍有活动执行，请先处理当前执行");
    }
    const unresolved = await tx`
      SELECT e.id FROM job_attempt_effects e JOIN jobs j ON j.id = e.job_id
      WHERE (j.finding_id = ${id} OR j.id = ${String(finding.job_id)})
        AND ${strictUnsettledEffectConditionSql(tx)} FOR UPDATE OF e`;
    if (unresolved.length) return conflict("FINDING_EFFECT_UNRESOLVED", "执行效果尚未对账，当前不能人工结束验证");
    const activeAttempts = await tx`
      SELECT a.id FROM job_attempts a JOIN jobs j ON j.id = a.job_id
      WHERE (j.finding_id = ${id} OR j.id = ${String(finding.job_id)}) AND a.status IN ('active','unknown')
      FOR UPDATE OF a`;
    if (activeAttempts.length) return conflict("FINDING_VERIFICATION_ACTIVE", "该 Finding 的执行尚未可靠结束");
    const rounds = await tx`
      SELECT id, attempt, status FROM finding_verification_rounds WHERE finding_id = ${id} ORDER BY attempt DESC FOR UPDATE`;
    if (rounds.some((round) => ["pending", "running"].includes(String(round.status)))) {
      return conflict("FINDING_VERIFICATION_ACTIVE", "仍有未结束的验证轮次，请先处理当前轮次");
    }
    const [round] = await tx`
      INSERT INTO finding_verification_rounds
        (finding_id, attempt, status, final_outcome, summary, finished_at)
      VALUES (${id}, ${Number(rounds[0]?.attempt ?? 0) + 1}, 'inconclusive', 'inconclusive', ${reason}, now())
      RETURNING id`;
    const result = { finding_id: id, verify_status: "inconclusive", round_id: String(round.id), mutation_id: input.mutation_id };
    await tx`
      UPDATE finding_verification_rounds SET requirements_json = ${tx.json({
        operator_decision: { ...mutation, mutation_id: input.mutation_id, result },
      })}, evidence_snapshot_json = ${tx.json({ subject_revision: current.subject_revision, source_round_id: current.latest_round_id })}
      WHERE id = ${String(round.id)}`;
    await tx`
      UPDATE findings SET verify_status = 'inconclusive', updated_at = now(),
        raw_json = jsonb_set(COALESCE(raw_json, '{}'::jsonb), '{verification_state}',
          (CASE WHEN jsonb_typeof(raw_json->'verification_state') = 'object'
            THEN raw_json->'verification_state'
            ELSE '{}'::jsonb
          END) || ${tx.json({
            eligibility: "inconclusive", reason: "operator_inconclusive", subject_revision: current.subject_revision,
            operator_round_id: String(round.id), updated_at: new Date().toISOString(),
          })}) WHERE id = ${id}`;
    if (finding.node_id) await tx`UPDATE canvas_nodes SET status = 'inconclusive', updated_at = now() WHERE id = ${String(finding.node_id)}`;
    await tx`
      UPDATE canvas_nodes SET status = 'closed', updated_at = now(),
        body_json = body_json || ${tx.json({ resolved_by_round_id: String(round.id) })}
      WHERE canvas_id = ${canvasId} AND node_type = 'human'
        AND body_json->>'kind' = 'verification_blocker' AND body_json->>'finding_id' = ${id}`;
    await recordDurableAudit(req, {
      action: "finding.verify_status.inconclusive", projectId: String(finding.project_id), resourceType: "finding", resourceId: id,
      before: current, after: { ...result, actor_id: actor.id, subject_revision: current.subject_revision, reason },
    }, tx);
    return { status: 200, body: result };
  });
}

/**
 * 平台管理员记录 Vulnology 形式化验证复核备注（#1809）：
 * - 仅限持有 admin 权限的主体（普通 findings:write 不得调用），且必须提供与当前 Finding 一致的 subject_revision；
 * - 独立记录复核人、原因、时间与绑定修订版，并同事务写入 durable audit；
 * - 仅作只读可审计人工复核备注，绝不清除 blocking、绝不放宽自动形式化/完整性门禁、绝不把 formal_verified 伪造为 true，
 *   也不改写历史验证轮次或 verify_status，更不派生额外任务或对外操作。
 */
export async function overrideFindingVulnologyGate(
  req: FastifyRequest,
  id: string,
  input: VulnologyOverrideBody,
) {
  const actorScopes = req.actor?.scopes ?? [];
  const isAdminActor = req.actor?.role === "admin" || actorScopes.includes("admin");
  if (!isAdminActor) {
    return {
      status: 403,
      body: {
        error_code: "FORBIDDEN",
        error: "记录 Vulnology 人工复核备注仅限平台管理员（admin 权限），普通 findings:write 不可调用",
      },
    };
  }
  return sql.begin(async (transaction) => {
    const tx = asSqlExecutor(transaction);
    const [origin] = await tx`
      SELECT j.canvas_id FROM findings f JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      WHERE f.id = ${id}`;
    if (!origin) return { status: 404, body: { error_code: "FINDING_NOT_FOUND", error: "Finding 不存在" } };
    const canvasId = String(origin.canvas_id ?? "");
    if (!canvasId || !(await lockCanvasForConvergence(tx, canvasId))) {
      return conflict("FINDING_CANVAS_INVALID", "Finding 缺少有效画布");
    }
    const [finding] = await tx`
      SELECT f.* FROM findings f JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
      WHERE f.id = ${id} AND j.canvas_id = ${canvasId} FOR UPDATE OF f`;
    if (!finding) return { status: 404, body: { error_code: "FINDING_NOT_FOUND", error: "Finding 不存在" } };

    const current = await readVerificationControl(tx, finding);
    if (!current.subject_revision || input.subject_revision !== current.subject_revision) {
      return conflict("FINDING_VERIFICATION_STALE", "Finding 对象修订版缺失或已变化，请刷新后重试");
    }
    const rawJson = asJsonRecord(finding.raw_json);
    const prevState = asJsonRecord(rawJson.verification_state);
    const prevVuln = asJsonRecord(prevState.vulnology);
    const priorStatus = typeof prevVuln.status === "string" && prevVuln.status.trim()
      ? (prevVuln.status.trim() as VulnologyGateStatus)
      : null;
    const prevBlocking = prevVuln.blocking === true;
    const prevFormalVerified = prevVuln.formal_verified === true;

    const actorType = req.actor?.type ?? "anonymous";
    const actorId = req.actor?.id ?? req.actor?.name ?? "anonymous";
    const reason = String(redactJobHumanRequestText(input.reason));
    const override: VulnologyOverrideRecord = {
      actor_id: actorId,
      actor_type: actorType,
      reason,
      overridden_at: new Date().toISOString(),
      subject_revision: current.subject_revision,
      prior_status: priorStatus,
    };

    const nextVuln = Object.keys(prevVuln).length > 0
      ? {
          ...prevVuln,
          formal_verified: prevFormalVerified,
          blocking: prevBlocking,
          override,
        }
      : {
          status: "skipped_no_request",
          mode: "advisory",
          deduction_proved: false,
          independent_evidence_bound: false,
          sources_anchored: false,
          artifact_anchored: false,
          formal_verified: false,
          enforced: false,
          would_block: false,
          blocking: false,
          override,
          request_source: "none",
          source_fact_id: null,
          subject_revision: current.subject_revision,
          rule: null,
          verdict: null,
          reportable: null,
          claim_state: null,
          lifted_parents: [],
          failed_gates: [],
          axioms: [],
          verified_sources: [],
          elapsed_ms: null,
          error: null,
          reason: null,
          correction_hint: null,
        };

    const nextState = {
      ...prevState,
      vulnology: nextVuln,
      vulnology_override: override,
      updated_at: override.overridden_at,
    };

    await tx`
      UPDATE findings
         SET raw_json = jsonb_set(COALESCE(raw_json, '{}'::jsonb), '{verification_state}', ${tx.json(nextState)}),
             updated_at = now()
       WHERE id = ${id}`;

    await recordDurableAudit(req, {
      action: "finding.vulnology.override",
      projectId: String(finding.project_id),
      resourceType: "finding",
      resourceId: id,
      before: {
        verify_status: current.verify_status,
        subject_revision: current.subject_revision,
        vulnology_status: priorStatus,
        blocking: prevBlocking,
        formal_verified: prevFormalVerified,
      },
      after: {
        verify_status: current.verify_status,
        subject_revision: current.subject_revision,
        formal_verified: nextVuln.formal_verified,
        blocking: nextVuln.blocking,
        override,
      },
    }, tx);

    inc("deepsonar_vulnology_override_total", {
      prior_status: priorStatus ?? "none",
    });

    return {
      status: 200,
      body: {
        finding_id: id,
        verify_status: current.verify_status,
        formal_verified: nextVuln.formal_verified,
        blocking: nextVuln.blocking,
        override,
        vulnology: nextVuln,
      },
    };
  });
}
