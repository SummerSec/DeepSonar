import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { PlanAuditRecordV2, SubmitPlanPayload } from "@deepsonar/shared-types";
import { config } from "./config.js";
import { ControlInputError } from "./control-input.js";
import { planObjectiveReadHandle } from "./graph.js";
import { MIGRATE_LOCK_ID, runMigrations, type MigrationConnection } from "./migration-runner.js";
import { rebuildSchemaOnReservedSession } from "./schema-rebuild.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import {
  PLAN_BINDING_ACTION,
  StoredPlanCriterionBinding,
  contentSha256,
  planCriteria,
} from "./domains/plan-protocol/criterion-model.js";
import { loadPlanCriteria } from "./domains/plan-protocol/criterion-projection.js";
import { loadCriterionSource } from "./domains/plan-protocol/criterion-source.js";
import { planCompletionBlockers, validatePlanDecision } from "./domains/plan-protocol/decision.js";
import { queryPlanGap } from "./domains/plan-protocol/gap-query.js";
import {
  applyPlanObjectivePatch,
  deriveDefaultPlanObjective,
  readPersistedPlanObjective,
} from "./domains/plan-protocol/objective.js";
import { taskInputSha256 } from "./domains/plan-protocol/task-input.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const BASELINES = [
  { label: "v0.8.3", commit: "92464ddaf46cb8c4b54467d15cd780e558a0aac2", version: 89 },
  { label: "v0.8.4", commit: "300d46be31b05a979b8b271752012478292e690e", version: 90 },
] as const;

function readBaselineSchema(commit: string): string {
  return execFileSync("git", ["show", `${commit}:database/schema.sql`], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function makeLegacyObjective(input: {
  objectiveId: string;
  revision: string;
  title: string;
  baseTarget: Record<string, unknown>;
  status: "active" | "completed" | "stopped";
  goal: string;
  description: string;
}) {
  return {
    v: 1 as const,
    objective_id: input.objectiveId,
    revision: input.revision,
    goal: input.goal,
    completion: { mode: "all_tasks" as const, description: input.description, required_outputs: [] as string[] },
    budget: { max_tasks: 4, max_rounds: 4, max_no_progress_rounds: 2, max_parallel_tasks: 1 },
    input_sha256: taskInputSha256(input.title, input.baseTarget),
    status: input.status,
    updated_at: "2026-12-13T00:00:00.000Z",
  };
}

function makeV2PlanSubmission(
  objective: ReturnType<typeof makeLegacyObjective>,
  planJobId: string,
  rootNodeId: string,
) {
  return SubmitPlanPayload.parse({
    plan: {
      v: 2,
      objective_id: objective.objective_id,
      objective_revision: objective.revision,
      route_revision: "1",
      goal: objective.goal,
      assumptions: [],
      tasks: [{
        id: "collect",
        title: "Collect retained evidence",
        role: "explore",
        description: "Execute bounded legacy collection step and retain output",
        prompt: "Read only the authorized legacy Canvas scope and retain verifiable evidence bytes.",
        from: [rootNodeId],
        depends_on: [],
        inputs: [],
        expected_outputs: ["retained output"],
      }],
      completion: objective.completion,
      budget: objective.budget,
      open_questions: [],
    },
    revision: {
      v: 2,
      kind: "execution_route",
      plan_job_id: planJobId,
      objective_id: objective.objective_id,
      expected_objective_revision: objective.revision,
      expected_route_revision: "0",
      expected_plan_sha256: null,
      rationale: "Seed legacy pre-v91 execution route",
    },
  });
}

function makeV2PlanAudit(plan: ReturnType<typeof makeV2PlanSubmission>["plan"]) {
  return PlanAuditRecordV2.parse({
    v: 2,
    source: "submit_plan",
    raw: plan,
    trimmed: plan,
    trim_reasons: [],
    result: null,
    termination_reason: null,
    updated_at: "2026-12-13T00:00:00.000Z",
  });
}

async function runSingleBaselineDrill(
  databaseUrl: string,
  baseline: (typeof BASELINES)[number],
): Promise<void> {
  const baselineSql = readBaselineSchema(baseline.commit);
  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = "/postgres";
  adminUrl.search = "";
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const dbName = `deepsonar_plan_obj_${baseline.version}_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const targetUrl = new URL(databaseUrl);
  targetUrl.pathname = `/${dbName}`;
  targetUrl.search = "";
  const blobDir = await mkdtemp(path.join(os.tmpdir(), `plan-obj-upgrade-${baseline.version}-`));
  const previousBlobDir = config.storage.blobDir;
  Reflect.set(config.storage, "blobDir", blobDir);

  await admin.unsafe(`CREATE DATABASE "${dbName}"`);
  const db = postgres(targetUrl.toString(), { max: 1 });
  try {
    await db.unsafe(baselineSql);
    const [beforeMeta] = await db`SELECT version FROM schema_meta WHERE id = 'global'`;
    assert.equal(Number(beforeMeta?.version), baseline.version, `${baseline.label} 基线版本必须是 ${baseline.version}`);

    const projectId = randomUUID();
    await db`INSERT INTO projects (id, name, config_json)
      VALUES (${projectId}, ${`${baseline.label} legacy plan project`}, ${db.json({ rules: { hubEnabled: false } })})`;

    // Case A: Completed pre-v91 DAG waiting for operator_attestation (MUST NOT downgrade to auto-complete).
    const unattestedCanvas = randomUUID();
    const unattestedRoot = randomUUID();
    const unattestedHub = randomUUID();
    const unattestedObjId = randomUUID();
    const unattestedBaseTarget = { content: "Legacy attested task scope", network_policy: { allow_egress: false } };
    const unattestedLegacyObj = makeLegacyObjective({
      objectiveId: unattestedObjId,
      revision: "1",
      title: "Legacy unattested objective",
      baseTarget: unattestedBaseTarget,
      status: "completed",
      goal: "Collect legacy evidence and wait for operator attestation",
      description: "Require explicit operator attestation before closing legacy task",
    });
    const unattestedSubmission = makeV2PlanSubmission(unattestedLegacyObj, unattestedHub, unattestedRoot);
    const unattestedPlan = unattestedSubmission.plan;
    const unattestedTarget = {
      ...unattestedBaseTarget,
      plan_objective: unattestedLegacyObj,
      plan_execution: {
        v: 1,
        objective_id: unattestedObjId,
        objective_revision: "1",
        plan_job_id: unattestedHub,
        route_revision: "1",
        lifetime_tasks_dispatched: 1,
        lifetime_rounds: 1,
        no_progress_rounds: 0,
        last_progress_at: "2026-12-13T00:00:00.000Z",
        stop_reason: "complete",
        stopped_at: "2026-12-13T00:00:00.000Z",
      },
    };
    await db`INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${unattestedCanvas}, ${projectId}, 'Legacy unattested objective', ${db.json(unattestedTarget as never)})`;
    await db`INSERT INTO canvas_nodes (id, canvas_id, node_type, title, status, body_json)
      VALUES (${unattestedRoot}, ${unattestedCanvas}, 'root', 'Legacy unattested objective', 'active', ${db.json({ target: unattestedTarget } as never)})`;
    await db`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
      VALUES (${unattestedHub}, ${projectId}, ${unattestedCanvas}, 'hub_reason', 'succeeded',
        ${db.json({ name: "hub_reason", role_kind: "hub" })},
        ${db.json({
          plan_protocol: makeV2PlanAudit(unattestedPlan),
          plan_input_sha256: unattestedLegacyObj.input_sha256,
        } as never)})`;
    await db`INSERT INTO events (job_id, event_id, job_seq, type, payload_json)
      VALUES (${unattestedHub}, ${randomUUID()}, 1, 'plan', ${db.json(unattestedSubmission as never)})`;
    await db`INSERT INTO audit_logs (project_id, actor_type, actor_id, action, resource_type, resource_id, after_json, result)
      VALUES (${projectId}, 'user', 'legacy-operator', 'task.plan_objective.update', 'canvas', ${unattestedCanvas},
        ${db.json({ plan_objective: unattestedLegacyObj } as never)}, 'ok')`;

    // Case B: Completed pre-v91 DAG with existing operator_attestation binding in audit_logs.
    const attestedCanvas = randomUUID();
    const attestedRoot = randomUUID();
    const attestedHub = randomUUID();
    const attestedWorker = randomUUID();
    const attestedAttempt = randomUUID();
    const attestedFact = randomUUID();
    const attestedArtifact = randomUUID();
    const attestedEvidence = randomUUID();
    const attestedEventId = randomUUID();
    const attestedObjId = randomUUID();
    const attestedBaseTarget = { content: "Legacy attested task with binding", network_policy: { allow_egress: false } };
    const attestedLegacyObj = makeLegacyObjective({
      objectiveId: attestedObjId,
      revision: "2",
      title: "Legacy attested objective",
      baseTarget: attestedBaseTarget,
      status: "completed",
      goal: "Preserve existing operator attestation across upgrade",
      description: "Existing operator attestation must remain valid after schema 91 rebuild",
    });
    const attestedSubmission = makeV2PlanSubmission(attestedLegacyObj, attestedHub, attestedRoot);
    const attestedPlan = attestedSubmission.plan;
    const attestedTarget = {
      ...attestedBaseTarget,
      plan_objective: attestedLegacyObj,
      plan_execution: {
        v: 1,
        objective_id: attestedObjId,
        objective_revision: "2",
        plan_job_id: attestedHub,
        route_revision: "1",
        lifetime_tasks_dispatched: 1,
        lifetime_rounds: 1,
        no_progress_rounds: 0,
        last_progress_at: "2026-12-13T00:00:00.000Z",
        stop_reason: "complete",
        stopped_at: "2026-12-13T00:00:00.000Z",
      },
    };
    const verificationEpoch = "2026-12-13T01:00:00.000Z";
    const evidenceBytes = Buffer.from(`legacy retained evidence for ${baseline.label}`);
    const evidenceSha = createHash("sha256").update(evidenceBytes).digest("hex");
    const evidenceUri = `attempts/${attestedAttempt}/legacy.txt`;
    await mkdir(path.dirname(path.join(blobDir, "jobs", attestedWorker, evidenceUri)), { recursive: true });
    await writeFile(path.join(blobDir, "jobs", attestedWorker, evidenceUri), evidenceBytes);
    await writeFile(
      path.join(blobDir, "jobs", attestedWorker, "manifest.json"),
      JSON.stringify({ job_id: attestedWorker, finalized_at: verificationEpoch, files: [{ path: evidenceUri, bytes: evidenceBytes.length, sha256: evidenceSha }] }),
    );
    await db`INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${attestedCanvas}, ${projectId}, 'Legacy attested objective', ${db.json(attestedTarget as never)})`;
    await db`INSERT INTO canvas_nodes (id, canvas_id, node_type, title, status, body_json)
      VALUES (${attestedRoot}, ${attestedCanvas}, 'root', 'Legacy attested objective', 'active', ${db.json({ target: attestedTarget } as never)})`;
    await db`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, payload_json)
      VALUES
        (${attestedHub}, ${projectId}, ${attestedCanvas}, 'hub_reason', 'succeeded',
          ${db.json({ name: "hub_reason", role_kind: "hub" })},
          ${db.json({
            plan_protocol: makeV2PlanAudit(attestedPlan),
            plan_input_sha256: attestedLegacyObj.input_sha256,
          } as never)}),
        (${attestedWorker}, ${projectId}, ${attestedCanvas}, 'explore', 'succeeded',
          ${db.json({ name: "explore", role_kind: "role" })}, '{}'::jsonb)`;
    await db`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase)
      VALUES (${attestedAttempt}, ${attestedWorker}, 1, 'succeeded', 'terminal')`;
    await db`INSERT INTO events (job_id, attempt_id, event_id, job_seq, type, payload_json)
      VALUES
        (${attestedHub}, NULL, ${randomUUID()}, 1, 'plan', ${db.json(attestedSubmission as never)}),
        (${attestedWorker}, ${attestedAttempt}, ${attestedEventId}, 1, 'fact', '{}'::jsonb)`;
    await db`INSERT INTO artifacts (id, project_id, canvas_id, job_id, node_id, artifact_key, kind, source_event_id, source_operation)
      VALUES (${attestedArtifact}, ${projectId}, ${attestedCanvas}, ${attestedWorker}, ${attestedFact}, ${`legacy/${attestedFact}`}, 'fact', ${attestedEventId}, 'emit_fact')`;
    await db`INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, status, verification_status, body_json)
      VALUES (${attestedFact}, ${attestedCanvas}, ${attestedWorker}, 'fact', 'Legacy verified fact', 'open', 'verified',
        ${db.json({ artifact_id: attestedArtifact, manual_verification: { updated_at: verificationEpoch } })})`;
    await db`INSERT INTO artifact_evidence (id, artifact_id, statement, uri, sha256)
      VALUES (${attestedEvidence}, ${attestedArtifact}, 'Legacy execution record', ${evidenceUri}, ${evidenceSha})`;
    const sourceBefore = await loadCriterionSource(db as never, attestedCanvas, projectId, attestedFact);
    assert.ok(sourceBefore && sourceBefore.eligible, "seeded legacy fact must be eligible before rebuild");
    const bindingId = randomUUID();
    const binding = StoredPlanCriterionBinding.parse({
      v: 1,
      authority: "operator_attestation",
      binding_id: bindingId,
      fact_id: attestedFact,
      plan_job_id: attestedHub,
      plan_sha256: contentSha256(attestedPlan),
      criterion_id: "completion",
      criterion_sha256: contentSha256(planCriteria(attestedPlan)[0]!),
      expected_source_sha256: sourceBefore.source_sha256,
      assessment: "satisfies",
      observation: "positive",
      rationale: "Operator attested legacy Plan criterion before schema 91 upgrade",
      verification_epoch: verificationEpoch,
      source: sourceBefore.source,
    });
    await db`INSERT INTO audit_logs (project_id, actor_type, actor_id, action, resource_type, resource_id, after_json, result)
      VALUES (${projectId}, 'user', 'legacy-operator', ${PLAN_BINDING_ACTION}, 'canvas_node', ${attestedFact}, ${db.json(binding as never)}, 'ok')`;

    // Case C: Corrupted plan_objective must stay un-repaired and fail closed.
    const corruptCanvas = randomUUID();
    await db`INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${corruptCanvas}, ${projectId}, 'Corrupt legacy objective', ${db.json({ plan_objective: { revision: "0" } })})`;

    // Case D: Ordinary Canvas without plan_objective must stay clean.
    const ordinaryCanvas = randomUUID();
    await db`INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${ordinaryCanvas}, ${projectId}, 'Ordinary legacy task', ${db.json({ content: "Ordinary scope" })})`;

    // Pre-rebuild: Scheduler must fail closed on old schema version before controlled rebuild.
    const preBoot = await db.reserve();
    await preBoot`SELECT pg_advisory_lock(${MIGRATE_LOCK_ID})`;
    try {
      await assert.rejects(runMigrations(preBoot as unknown as MigrationConnection));
    } finally {
      await preBoot`SELECT pg_advisory_unlock(${MIGRATE_LOCK_ID})`.catch(() => { /* best-effort: test fixture unlock */ });
      preBoot.release();
    }

    const rebuild = await rebuildSchemaOnReservedSession(
      () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>,
      { mode: "apply", dump: false, terminateScheduler: false },
    );
    assert.equal(rebuild.plan.currentVersion, baseline.version);
    assert.equal(rebuild.plan.targetVersion, SCHEMA_VERSION);
    assert.equal(rebuild.applied, true);

    const postBoot = await db.reserve();
    await postBoot`SELECT pg_advisory_lock(${MIGRATE_LOCK_ID})`;
    try {
      await runMigrations(postBoot as unknown as MigrationConnection);
    } finally {
      await postBoot`SELECT pg_advisory_unlock(${MIGRATE_LOCK_ID})`.catch(() => { /* best-effort: test fixture unlock */ });
      postBoot.release();
    }

    // Verify Case A: readable, strict operator_attestation retained, normal CAS works, audit preserved.
    const [rowA] = await db`SELECT title, target_json FROM canvases WHERE id = ${unattestedCanvas}`;
    const [rootA] = await db`SELECT body_json FROM canvas_nodes WHERE id = ${unattestedRoot}`;
    const objA = readPersistedPlanObjective(rowA.target_json);
    assert.ok(objA, "upgraded legacy plan_objective must be readable");
    assert.equal(objA.objective_id, unattestedObjId);
    assert.equal(objA.revision, "1");
    assert.equal(objA.origin, "user");
    assert.equal(objA.require_operator_attestation, true);
    assert.equal(objA.status, "completed");
    assert.equal(objA.input_sha256, unattestedLegacyObj.input_sha256);
    assert.deepEqual(readPersistedPlanObjective(rootA.body_json.target), objA);
    assert.deepEqual(planObjectiveReadHandle(rowA.target_json), {
      kind: "plan_objective",
      available: true,
      objective_id: unattestedObjId,
      revision: "1",
      origin: "user",
      require_operator_attestation: true,
      status: "completed",
    });
    assert.deepEqual(
      await planCompletionBlockers(db as never, unattestedCanvas),
      ["plan_criteria_unproven"],
      "unattested legacy task must never be downgraded to skip operator_attestation",
    );
    await assert.rejects(
      validatePlanDecision(
        db as never,
        unattestedHub,
        { project_id: projectId, canvas_id: unattestedCanvas },
        undefined,
        "hub_decision",
      ),
      (error: unknown) => error instanceof ControlInputError && error.code === "plan_context_required",
    );
    const casA = applyPlanObjectivePatch({
      title: String(rowA.title),
      target: rowA.target_json as Record<string, unknown>,
      patch: {
        expected_revision: "1",
        goal: "Revised legacy objective after schema 91 upgrade",
        completion: objA.completion,
        budget: objA.budget,
      },
    });
    assert.equal(casA.objective.objective_id, unattestedObjId);
    assert.equal(casA.objective.revision, "2");
    assert.equal(casA.objective.origin, "user");
    assert.equal(casA.objective.require_operator_attestation, true);
    assert.throws(
      () => applyPlanObjectivePatch({
        title: String(rowA.title),
        target: rowA.target_json as Record<string, unknown>,
        patch: { expected_revision: null, goal: "Stale writer rejected cleanly", completion: objA.completion, budget: objA.budget },
      }),
      (error: unknown) => error instanceof ControlInputError && error.code === "plan_stale_revision",
    );
    const [auditA] = await db`SELECT count(*)::int AS count FROM audit_logs WHERE project_id = ${projectId} AND resource_id = ${unattestedCanvas}`;
    assert.equal(Number(auditA?.count), 1, "legacy audit_logs history must survive rebuild intact");

    // Verify Case B: existing operator_attestation binding remains valid and satisfied.
    const [rowB] = await db`SELECT target_json FROM canvases WHERE id = ${attestedCanvas}`;
    const objB = readPersistedPlanObjective(rowB.target_json);
    assert.ok(objB && objB.origin === "user" && objB.require_operator_attestation === true);
    const sourceAfter = await loadCriterionSource(db as never, attestedCanvas, projectId, attestedFact);
    assert.equal(sourceAfter?.source_sha256, sourceBefore.source_sha256);
    const criteria = await loadPlanCriteria(db as never, attestedCanvas, projectId, attestedHub, attestedPlan);
    assert.equal(criteria[0]?.state, "satisfied");
    assert.equal(criteria[0]?.bindings[0]?.binding.binding_id, bindingId);
    const gap = await queryPlanGap(db as never, attestedHub, attestedCanvas, { kind: "plan_gap", ids: [attestedFact] });
    const gapItem = gap.items[0] as Record<string, unknown>;
    assert.equal(gapItem.origin, "user");
    assert.equal(gapItem.require_operator_attestation, true);
    assert.deepEqual(await planCompletionBlockers(db as never, attestedCanvas), []);

    // Verify Case C & D: corrupt stays fail-closed; ordinary stays clean without invented objective.
    const [rowC] = await db`SELECT target_json FROM canvases WHERE id = ${corruptCanvas}`;
    assert.equal(readPersistedPlanObjective(rowC.target_json), null);
    assert.deepEqual(planObjectiveReadHandle(rowC.target_json), {
      kind: "plan_objective",
      available: false,
      autonomous_allowed: false,
    });
    const [rowD] = await db`SELECT target_json FROM canvases WHERE id = ${ordinaryCanvas}`;
    assert.equal(readPersistedPlanObjective(rowD.target_json), null);
    assert.deepEqual(planObjectiveReadHandle(rowD.target_json), {
      kind: "plan_objective",
      available: false,
      autonomous_allowed: true,
    });

    // Idempotency: second rebuild on v91 must not overwrite explicit scheduler_default or user false flags.
    const autoCanvas = randomUUID();
    const autoObj = deriveDefaultPlanObjective({
      canvasId: autoCanvas,
      title: "Autonomous v91 canvas",
      target: { content: "Autonomous scope" },
      rules: { maxFollowupsPerJob: 6, maxHubRounds: 4, maxIntentsPerDecision: 2, maxNoProgressRounds: 1 },
    });
    await db`INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${autoCanvas}, ${projectId}, 'Autonomous v91 canvas', ${db.json({ content: "Autonomous scope", plan_objective: autoObj } as never)})`;
    const secondRebuild = await rebuildSchemaOnReservedSession(
      () => db.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>,
      { mode: "apply", force: true, dump: false, terminateScheduler: false },
    );
    assert.equal(secondRebuild.applied, true);
    const [rowAuto] = await db`SELECT target_json FROM canvases WHERE id = ${autoCanvas}`;
    assert.deepEqual(readPersistedPlanObjective(rowAuto.target_json), autoObj);
  } finally {
    Reflect.set(config.storage, "blobDir", previousBlobDir);
    await db.end().catch(() => { /* best-effort: test fixture db close */ });
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => { /* best-effort: test fixture db cleanup */ });
    await admin.end().catch(() => { /* best-effort: test fixture admin close */ });
    await rm(blobDir, { recursive: true, force: true }).catch(() => { /* best-effort: test fixture tmp cleanup */ });
  }
}

export async function runPlanObjectiveUpgradeTo91Fixtures(databaseUrl: string): Promise<void> {
  for (const baseline of BASELINES) {
    await runSingleBaselineDrill(databaseUrl, baseline);
  }
}
