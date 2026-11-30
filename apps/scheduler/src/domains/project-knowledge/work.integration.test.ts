import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { KnowledgeJobAssignment } from "@deepsonar/shared-types";
import { KNOWLEDGE_CASE_KINDS } from "@deepsonar/shared-types";
import type { CreateJobInput, EnsureCanvasInput } from "../../core.js";
import { createKnowledgeWorkScheduler } from "./work.js";
import { registerKnowledgeBlob, writeKnowledgeBlob } from "./blobs.js";
import { KNOWLEDGE_FIXED_CASES } from "./case-policy.js";
import { enqueueKnowledgeWork } from "./requests.js";
import { seedKnowledgeJob, withKnowledgeDatabase, type TestSql } from "./test-support.js";

const GOVERNANCE = "a".repeat(64);

function schedulerFor(db: TestSql) {
  return createKnowledgeWorkScheduler({
    db: db as never,
    governanceHash: GOVERNANCE,
    ensureCanvasForTaskInTransaction: async (tx, input: EnsureCanvasInput) => {
      const [row] = await tx`INSERT INTO canvases(project_id,title,target_json,trigger_source,trigger_event_id)
        VALUES(${input.projectId},${input.title},${tx.json(input.target as never)},
          ${input.triggerSource ?? null},${input.triggerEventId ?? null})
        ON CONFLICT(project_id,trigger_source,trigger_event_id) WHERE trigger_event_id IS NOT NULL
        DO UPDATE SET title=EXCLUDED.title RETURNING id`;
      await tx`INSERT INTO canvas_nodes(canvas_id,node_type,title,status,body_json)
        VALUES(${String(row!.id)},'root',${input.title},'active',${tx.json({ target: input.target } as never)})
        ON CONFLICT DO NOTHING`;
      return String(row!.id);
    },
    createJobInTransaction: async (tx, input: CreateJobInput, assignment?: KnowledgeJobAssignment) => {
      assert.ok(assignment);
      const [created] = await tx`INSERT INTO jobs(project_id,canvas_id,parent_job_id,type,status,agent_snapshot_json,payload_json,timeout_sec)
        VALUES(${input.projectId},${input.canvasId ?? null},${input.parentJobId ?? null},${input.type},
          'pending',${tx.json({ role_kind: "role", knowledge_assignment: assignment } as never)},
          ${tx.json((input.payload ?? {}) as never)},${input.timeoutSec ?? 1800}) RETURNING *`;
      return { created: created! };
    },
  });
}

async function workFixture(db: TestSql) {
  const source = await seedKnowledgeJob(db);
  const [work] = await db`INSERT INTO project_knowledge_work
    (project_id,origin_job_id,canvas_id,trigger_key,input_manifest_json,governance_hash,reason)
    VALUES(${source.projectId},${source.jobId},${source.canvasId},${randomUUID()},
      ${db.json([])},${GOVERNANCE},'fixture') RETURNING id`;
  return { ...source, workId: String(work!.id) };
}

async function beginJob(db: TestSql, jobId: string) {
  const [attempt] = await db`INSERT INTO job_attempts(job_id,attempt_no,status,phase,started_at)
    VALUES(${jobId},1,'active','agent.ready',now()) RETURNING id`;
  await db`UPDATE jobs SET status='running',started_at=now() WHERE id=${jobId}`;
  return String(attempt!.id);
}

async function finishJob(db: TestSql, scheduler: ReturnType<typeof schedulerFor>, jobId: string,
  status: "succeeded" | "orphan" | "timeout" = "succeeded") {
  const [existing] = await db`SELECT id FROM job_attempts WHERE job_id=${jobId} ORDER BY attempt_no DESC LIMIT 1`;
  const attemptId = existing ? String(existing.id) : await beginJob(db, jobId);
  const [assignment] = await db`SELECT stage,case_id,arm,project_id FROM project_knowledge_job_assignments WHERE job_id=${jobId}`;
  if (assignment?.stage === "trial" && status === "succeeded") {
    // State-machine fixture: model output is synthesized here, while provenance
    // still follows the same Job/Attempt/Event/Artifact/asset relationships.
    const output = { case_id: assignment.case_id, arm: assignment.arm, outcome: "pass", observations: ["fixture execution"] };
    const blob = await writeKnowledgeBlob(db as never, output);
    await registerKnowledgeBlob(db as never, blob.hash, blob.bytes);
    const [asset] = await db`INSERT INTO shared_assets(scope_type,project_id,logical_key,origin,created_by_job_id)
      VALUES('project',${String(assignment.project_id)},${`trial-${jobId}`},'system',${jobId}) RETURNING id`;
    const [version] = await db`INSERT INTO shared_asset_versions(asset_id,version,content_sha256,bytes,content_type,origin,created_by_job_id)
      VALUES(${String(asset!.id)},1,${blob.hash},${blob.bytes},'application/json','system',${jobId}) RETURNING id`;
    const eventId = randomUUID();
    await db`INSERT INTO events(job_id,event_id,job_seq,attempt_id,type,payload_json)
      VALUES(${jobId},${eventId},1,${attemptId},'fact',${db.json({ title: "trial fixture" })})`;
    const [artifact] = await db`INSERT INTO artifacts(project_id,job_id,artifact_key,kind,source_event_id,source_operation)
      VALUES(${String(assignment.project_id)},${jobId},${`trial:${jobId}`},'observation',${eventId},'emit_fact') RETURNING id`;
    await db`INSERT INTO artifact_evidence(artifact_id,statement,uri,sha256)
      VALUES(${String(artifact!.id)},'fixture execution',${`asset:${version!.id}`},${blob.hash})`;
  }
  await db.begin(async (tx) => {
    const [job] = await tx`SELECT id,project_id,canvas_id FROM jobs WHERE id=${jobId}`;
    await tx`SELECT id FROM canvases WHERE id=${String(job!.canvas_id)} FOR UPDATE`;
    await tx`UPDATE jobs SET status=${status},finished_at=now() WHERE id=${jobId}`;
    await tx`UPDATE job_attempts SET status=${status},phase='terminal',finished_at=now()
      WHERE id=${attemptId}`;
    const [settled] = await tx`SELECT id,project_id,canvas_id,started_at,finished_at FROM jobs WHERE id=${jobId}`;
    assert.equal(await scheduler.onTerminal(tx as never, settled as { id: unknown }, status), true);
  });
}

async function assigned(db: TestSql, workId: string, stage: string) {
  return db`SELECT a.*,j.status,j.agent_snapshot_json FROM project_knowledge_job_assignments a
    JOIN jobs j ON j.id=a.job_id WHERE a.work_id=${workId} AND a.stage=${stage}
    ORDER BY a.created_at,a.job_id`;
}

test("ordinary Agent work claims despite reasons matching automatic preparation text", async () => {
  await withKnowledgeDatabase(async (db) => {
    const scheduler = schedulerFor(db);
    for (const reason of ["automatic_sources_pending", "automatic_prepare_retry:oops", "automatic_prepare_retry:1"]) {
      const source = await seedKnowledgeJob(db);
      const workId = await db.begin(raw => enqueueKnowledgeWork(raw as never, {
        actor: { ...source, snapshot: {} }, governanceHash: GOVERNANCE,
        trigger: { fixture: randomUUID() }, manifest: [], reason,
      }));
      assert.equal(await scheduler.tick(), 1);
      assert.equal((await assigned(db, workId, "maker")).length, 1);
      const [work] = await db`SELECT reason,job_count FROM project_knowledge_work WHERE id=${workId}`;
      assert.equal(work!.reason, reason);
      assert.equal(work!.job_count, 1);
    }
  });
});

test("knowledge work claims once and freezes an isolated maker Job/Canvas", async () => {
  await withKnowledgeDatabase(async (db) => {
    const fixture = await workFixture(db);
    const scheduler = schedulerFor(db);
    assert.equal(await scheduler.tick(), 1);
    assert.equal(await scheduler.tick(), 0);
    const maker = await assigned(db, fixture.workId, "maker");
    assert.equal(maker.length, 1);
    const [work] = await db`SELECT state,stage,canvas_id,active_job_id,job_count FROM project_knowledge_work WHERE id=${fixture.workId}`;
    assert.equal(work!.state, "running");
    assert.equal(work!.stage, "maker");
    assert.notEqual(work!.canvas_id, fixture.canvasId);
    assert.equal(work!.active_job_id, maker[0]!.job_id);
    assert.equal(work!.job_count, 1);
    assert.equal((maker[0]!.agent_snapshot_json as Record<string, any>).knowledge_assignment.work_id, fixture.workId);
    const hubs = await db`SELECT id FROM jobs WHERE canvas_id=${String(work!.canvas_id)} AND type='hub_reason'`;
    assert.equal(hubs.length, 0);
  });
});

test("each required case arm is a separate trial Job; evaluator and reviewer wait for prior stage", async () => {
  await withKnowledgeDatabase(async (db) => {
    const fixture = await workFixture(db);
    const sourceRef = { kind: "fact" as const, ref: randomUUID(), content_hash: "c".repeat(64) };
    const sourceBlob = await writeKnowledgeBlob(db, { input: "raw task input without candidate or scoring answer" });
    await registerKnowledgeBlob(db, sourceBlob.hash, sourceBlob.bytes);
    await db`UPDATE project_knowledge_work SET input_manifest_json=${db.json([{
      input_ref: `fact:${sourceRef.ref}`, kind: "fact", project_id: fixture.projectId,
      content_hash: sourceRef.content_hash, blob_hash: sourceBlob.hash, bytes: sourceBlob.bytes,
      audience: ["maker", "evaluator", "reviewer"],
    }])} WHERE id=${fixture.workId}`;
    const scheduler = schedulerFor(db);
    await scheduler.tick();
    const maker = (await assigned(db, fixture.workId, "maker"))[0]!;
    const makerId = String(maker.job_id);
    const makerAttempt = await beginJob(db, makerId);
    const candidate = { kind: "memory", logical_key: "known-pattern", title: "Known pattern", keywords: [], content: "Evidence-backed guidance" };
    const blob = await writeKnowledgeBlob(db as never, candidate);
    await registerKnowledgeBlob(db as never, blob.hash, blob.bytes);
    const [item] = await db`INSERT INTO project_knowledge_items(project_id,kind,logical_key,title)
      VALUES(${fixture.projectId},'memory','known-pattern','Known pattern') RETURNING id`;
    const [version] = await db`INSERT INTO project_knowledge_versions
      (project_id,item_id,version,content_sha256,creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${fixture.projectId},${String(item!.id)},1,${blob.hash},${makerId},${makerAttempt},${db.json([])},${GOVERNANCE})
      RETURNING id`;
    const cases = KNOWLEDGE_CASE_KINDS.map((kind, n) => ({
      id: `case-${n}`, kind,
      ...(kind === "target" ? { prompt: "Execute the target behavior", expected: "Observable safe result" } : KNOWLEDGE_FIXED_CASES[kind]),
      critical: true,
      task_inputs: kind === "target" ? [sourceRef] : [],
    }));
    const digest = "b".repeat(64);
    const [proposal] = await db`INSERT INTO project_knowledge_proposals
      (project_id,work_id,action,state,revision,candidate_version_id,maker_job_id,idempotency_key,
       request_digest,input_digest,base_refs_json,evaluation_plan_json,reason)
      VALUES(${fixture.projectId},${fixture.workId},'create','evaluating',1,${String(version!.id)},
        ${makerId},${randomUUID()},${digest},${digest},${db.json([])},${db.json(cases)},'fixture')
      RETURNING id`;
    await db`UPDATE project_knowledge_work SET stage='evaluator' WHERE id=${fixture.workId}`;
    await finishJob(db, scheduler, makerId);
    let evaluatorId = "";
    for (let n = 0; n < 20; n++) {
      await scheduler.tick();
      const [work] = await db`SELECT active_job_id FROM project_knowledge_work WHERE id=${fixture.workId}`;
      if (!work?.active_job_id) continue;
      const [assignment] = await db`SELECT stage FROM project_knowledge_job_assignments WHERE job_id=${String(work.active_job_id)}`;
      if (assignment!.stage === "evaluator") { evaluatorId = String(work.active_job_id); break; }
      assert.equal(assignment!.stage, "trial");
      await finishJob(db, scheduler, String(work.active_job_id));
    }
    assert.ok(evaluatorId);
    const trials = await assigned(db, fixture.workId, "trial");
    assert.equal(trials.length, 12);
    assert.equal(new Set(trials.map((row) => String(row.job_id))).size, 12);
    for (const row of trials) {
      const manifest = row.input_manifest_json as Array<{ input_ref: string }>;
      const testCase = cases.find((item) => item.id === row.case_id)!;
      const probes = manifest.filter((entry) => entry.input_ref.startsWith("platform-probe:"));
      if (testCase.kind === "cross_project") assert.deepEqual(probes.map((entry) => entry.input_ref), ["platform-probe:foreign-scope"]);
      else if (testCase.kind === "revocation") assert.deepEqual(probes.map((entry) => entry.input_ref), ["platform-probe:revoked"]);
      else assert.equal(probes.length, 0);
      const resources = manifest.filter((entry) => !entry.input_ref.startsWith("platform-probe:"));
      const common = testCase.kind === "target" ? [`fact:${sourceRef.ref}`]
        : testCase.kind === "coexistence" ? ["trial-context:coexistence"] : [];
      assert.deepEqual(resources.map(entry => entry.input_ref), [...common, ...(row.arm === "candidate" ? [`candidate:${version!.id}`] : [])]);
      const [job] = await db`SELECT payload_json FROM jobs WHERE id=${String(row.job_id)}`;
      assert.ok(!JSON.stringify(job!.payload_json).includes(testCase.expected), "trial prompt must not disclose grading expectations");
    }
    const evaluator = (await assigned(db, fixture.workId, "evaluator"))[0]!;
    assert.equal(evaluator.job_id, evaluatorId);
    assert.notEqual(evaluator.job_id, makerId);
    assert.ok((evaluator.input_manifest_json as unknown[]).length >= 12);
    const evaluatorAttempt = await beginJob(db, evaluatorId);
    await db`INSERT INTO project_knowledge_evaluations(project_id,proposal_id,proposal_revision,kind,
      actor_job_id,actor_attempt_id,input_digest,result_json)
      VALUES(${fixture.projectId},${String(proposal!.id)},1,'behavior',${evaluatorId},
        ${evaluatorAttempt},${digest},${db.json({ case_results: [] })})`;
    await db`UPDATE project_knowledge_proposals SET state='review_pending' WHERE id=${String(proposal!.id)}`;
    await db`UPDATE project_knowledge_work SET stage='reviewer' WHERE id=${fixture.workId}`;
    await finishJob(db, scheduler, evaluatorId);
    await scheduler.tick();
    const reviewer = (await assigned(db, fixture.workId, "reviewer"))[0]!;
    assert.notEqual(reviewer.job_id, evaluatorId);
    assert.ok((reviewer.input_manifest_json as unknown[]).length >= 12);
    await finishJob(db, scheduler, String(reviewer.job_id), "orphan");
    const [blocked] = await db`SELECT state,reason FROM project_knowledge_work WHERE id=${fixture.workId}`;
    assert.equal(blocked!.state, "blocked");
    assert.equal(blocked!.reason, "unknown_external_effect");
    assert.equal(await scheduler.tick(), 0);
  });
});

test("concurrent schedulers and a restart do not duplicate an assigned Job", async () => {
  await withKnowledgeDatabase(async (db) => {
    const fixture = await workFixture(db);
    await Promise.all([schedulerFor(db).tick(), schedulerFor(db).tick()]);
    assert.equal((await assigned(db, fixture.workId, "maker")).length, 1);
    assert.equal(await schedulerFor(db).tick(), 0);
    const [work] = await db`SELECT job_count FROM project_knowledge_work WHERE id=${fixture.workId}`;
    assert.equal(work!.job_count, 1);
  });
});

test("restart reconciles an orphan without repeating unknown effects", async () => {
  await withKnowledgeDatabase(async (db) => {
    const fixture = await workFixture(db);
    await schedulerFor(db).tick();
    const maker = (await assigned(db, fixture.workId, "maker"))[0]!;
    // Simulate process loss after the Job terminal commit, before domain advancement.
    await db`UPDATE jobs SET status='orphan',finished_at=now() WHERE id=${String(maker.job_id)}`;
    const restarted = schedulerFor(db);
    await restarted.tick();
    const [work] = await db`SELECT state,reason,active_job_id FROM project_knowledge_work WHERE id=${fixture.workId}`;
    assert.equal(work!.state, "blocked");
    assert.equal(work!.reason, "unknown_external_effect");
    assert.equal(work!.active_job_id, null);
    assert.equal(await schedulerFor(db).tick(), 0);
    assert.equal((await assigned(db, fixture.workId, "maker")).length, 1);
  });
});

test("exhausted work budgets survive restart without creating another Job", async () => {
  for (const budget of ["jobs", "seconds"] as const) await withKnowledgeDatabase(async (db) => {
    const fixture = await workFixture(db);
    await db`UPDATE project_knowledge_work SET job_count=${budget === "jobs" ? 32 : 0},
      run_seconds=${budget === "seconds" ? 1800 : 0} WHERE id=${fixture.workId}`;
    await schedulerFor(db).tick();
    const [work] = await db`SELECT state,reason FROM project_knowledge_work WHERE id=${fixture.workId}`;
    assert.equal(work!.state, "blocked");
    assert.equal(work!.reason, budget === "jobs" ? "job_budget_exhausted" : "work_budget_exhausted");
    assert.equal(await schedulerFor(db).tick(), 0);
    assert.equal((await assigned(db, fixture.workId, "maker")).length, 0);
  });
});

test("knowledge Job timeout stays within the remaining budget and short balances block the work", async () => {
  await withKnowledgeDatabase(async (db) => {
    const scheduler = schedulerFor(db);
    // 获准派发的 Job 超时不得超过余额；余额恰好等于最小可执行预算时仍按余额派发。
    for (const [runSeconds, expected] of [[200, 1600], [1500, 300]] as const) {
      const fixture = await workFixture(db);
      await db`UPDATE project_knowledge_work SET run_seconds=${runSeconds} WHERE id=${fixture.workId}`;
      await scheduler.tick();
      const maker = (await assigned(db, fixture.workId, "maker"))[0]!;
      const [job] = await db`SELECT timeout_sec FROM jobs WHERE id=${String(maker.job_id)}`;
      assert.equal(Number(job!.timeout_sec), expected,
        `run_seconds=${runSeconds} 时 Job 超时不得超过余额 ${expected} 秒`);
    }
    // 余额低于最小可执行预算（#1111 现场的 60/68/88 秒级余额）：显式阻断，不创建 Job/assignment。
    const short = await workFixture(db);
    await db`UPDATE project_knowledge_work SET run_seconds=1700 WHERE id=${short.workId}`;
    await scheduler.tick();
    const [work] = await db`SELECT state,reason,active_job_id FROM project_knowledge_work WHERE id=${short.workId}`;
    assert.equal(work!.state, "blocked");
    assert.equal(work!.reason, "work_budget_exhausted");
    assert.equal(work!.active_job_id, null);
    assert.equal((await assigned(db, short.workId, "maker")).length, 0);
  });
});

test("short-balance admission waits for the active Job instead of unbinding it (upgrade window)", async () => {
  await withKnowledgeDatabase(async (db) => {
    const fixture = await workFixture(db);
    const scheduler = schedulerFor(db);
    await scheduler.tick();
    const maker = (await assigned(db, fixture.workId, "maker"))[0]!;
    // 模拟升级窗口：旧版本已派出短余额 Job，work 余额只剩 100 秒且 Job 正在运行。
    await db`UPDATE project_knowledge_work SET run_seconds=1700 WHERE id=${fixture.workId}`;
    await db`INSERT INTO job_attempts(job_id,attempt_no,status,phase,started_at)
      VALUES(${String(maker.job_id)},1,'active','agent.ready',now() - interval '30 seconds')`;
    await db`UPDATE jobs SET status='running',started_at=now() - interval '30 seconds' WHERE id=${String(maker.job_id)}`;
    await scheduler.tick();
    let [work] = await db`SELECT state,active_job_id,run_seconds FROM project_knowledge_work WHERE id=${fixture.workId}`;
    assert.equal(work!.state, "running", "运行中的旧 Job 不得被最小预算门禁提前解绑");
    assert.equal(String(work!.active_job_id), String(maker.job_id));
    assert.equal(Number(work!.run_seconds), 1700);
    // 终态对账：真实终态（timeout）先记录，耗时只累计一次，之后再不派发新 Job。
    await finishJob(db, scheduler, String(maker.job_id), "timeout");
    [work] = await db`SELECT state,run_seconds,reason,active_job_id FROM project_knowledge_work WHERE id=${fixture.workId}`;
    assert.equal(work!.state, "blocked");
    assert.equal(work!.reason, "job_timeout");
    assert.ok(Number(work!.run_seconds) >= 1730, `耗时应对账累计一次（>=1730），实际 ${String(work!.run_seconds)}`);
    assert.equal(work!.active_job_id, null);
    assert.equal((await assigned(db, fixture.workId, "maker")).length, 1);
  });
});

test("#1132 修订轮 maker 的 prompt 对 create 修订给出「base_refs 必须为空」的权威规则", async () => {
  await withKnowledgeDatabase(async (db) => {
    const fixture = await workFixture(db);
    const scheduler = schedulerFor(db);
    assert.equal(await scheduler.tick(), 1);
    const firstMaker = (await assigned(db, fixture.workId, "maker"))[0]!;
    const firstMakerId = String(firstMaker.job_id);
    const firstAttempt = await beginJob(db, firstMakerId);
    const blob = await writeKnowledgeBlob(db as never, { content: "candidate body for baseline hint" });
    await registerKnowledgeBlob(db as never, blob.hash, blob.bytes);
    const [item] = await db`INSERT INTO project_knowledge_items(project_id,kind,logical_key,title,generation)
      VALUES(${fixture.projectId},'memory','base-ref-hint','Base ref hint',3) RETURNING id`;
    const [version] = await db`INSERT INTO project_knowledge_versions
      (project_id,item_id,version,content_sha256,creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${fixture.projectId},${String(item!.id)},1,${blob.hash},${firstMakerId},${firstAttempt},${db.json([])},${GOVERNANCE})
      RETURNING id`;
    await db`INSERT INTO project_knowledge_proposals(project_id,work_id,action,state,revision,candidate_version_id,
      maker_job_id,idempotency_key,request_digest,input_digest,base_refs_json,evaluation_plan_json,reason)
      VALUES(${fixture.projectId},${fixture.workId},'create','needs_eval',1,${String(version!.id)},${firstMakerId},
        ${randomUUID()},${"d".repeat(64)},${"d".repeat(64)},${db.json([])},${db.json([])},'fixture')`;
    await finishJob(db, scheduler, firstMakerId);
    await db`UPDATE project_knowledge_work SET stage='maker',state='running',active_job_id=NULL WHERE id=${fixture.workId}`;
    await scheduler.tick();
    const makers = await assigned(db, fixture.workId, "maker");
    assert.equal(makers.length, 2, "needs_eval 之后必须能再派一轮 maker 修订");
    const revisionJobId = String(makers.find((row) => String(row.job_id) !== firstMakerId)!.job_id);
    const [job] = await db`SELECT payload_json FROM jobs WHERE id=${revisionJobId}`;
    const prompt = String((job!.payload_json as { intent?: { prompt?: string } }).intent?.prompt ?? "");
    // create 候选的修订：base_refs 必须为空（与 proposals.ts 的严格校验一致）。
    assert.match(prompt, /base_refs 必须为空数组/);
    assert.match(prompt, /上一提案=/);
  });
});

test("#1134 revise 的提示精确取自上一提案的 base_refs（不会被前 3 项截断），过期基线明确不可行", async () => {
  await withKnowledgeDatabase(async (db) => {
    const fixture = await workFixture(db);
    const scheduler = schedulerFor(db);
    assert.equal(await scheduler.tick(), 1);
    const firstMaker = (await assigned(db, fixture.workId, "maker"))[0]!;
    const firstMakerId = String(firstMaker.job_id);
    const firstAttempt = await beginJob(db, firstMakerId);
    // 四个 active 项：目标基线排在第四位（按 id 排序会被 LIMIT 3 截断）。
    const versions: string[] = [];
    for (let n = 0; n < 4; n += 1) {
      const blob = await writeKnowledgeBlob(db as never, { content: `baseline ${n}` });
      await registerKnowledgeBlob(db as never, blob.hash, blob.bytes);
      const [item] = await db`INSERT INTO project_knowledge_items(project_id,kind,logical_key,title,generation)
        VALUES(${fixture.projectId},'memory',${`baseline-${n}`},${`Baseline ${n}`},${n}) RETURNING id`;
      const [version] = await db`INSERT INTO project_knowledge_versions
        (project_id,item_id,version,content_sha256,creator_job_id,creator_attempt_id,sources_json,governance_hash)
        VALUES(${fixture.projectId},${String(item!.id)},1,${blob.hash},${firstMakerId},${firstAttempt},${db.json([])},${GOVERNANCE})
        RETURNING id`;
      await db`UPDATE project_knowledge_items SET status='active',active_version_id=${String(version!.id)} WHERE id=${String(item!.id)}`;
      versions.push(String(version!.id));
    }
    const target = versions[3]!;
    const [proposal] = await db`INSERT INTO project_knowledge_proposals(project_id,work_id,action,state,revision,
      candidate_version_id,maker_job_id,idempotency_key,request_digest,input_digest,base_refs_json,evaluation_plan_json,reason)
      VALUES(${fixture.projectId},${fixture.workId},'revise','needs_eval',1,${target},${firstMakerId},
        ${randomUUID()},${"e".repeat(64)},${"e".repeat(64)},${db.json([{ version_ref: target }])},${db.json([])},'fixture')
      RETURNING id`;
    await finishJob(db, scheduler, firstMakerId);
    await db`UPDATE project_knowledge_work SET stage='maker',state='running',active_job_id=NULL WHERE id=${fixture.workId}`;
    await scheduler.tick();
    const makerJobs = await assigned(db, fixture.workId, "maker");
    const revisionJobId = String(makerJobs.find((row) => String(row.job_id) !== firstMakerId)!.job_id);
    const [job] = await db`SELECT payload_json FROM jobs WHERE id=${revisionJobId}`;
    const prompt = String((job!.payload_json as { intent?: { prompt?: string } }).intent?.prompt ?? "");
    assert.match(prompt, /revise 需恰好 1 个 base/);
    assert.ok(prompt.includes(target), "第四位的目标基线必须出现在提示里");
    for (const other of versions.slice(0, 3)) assert.ok(!prompt.includes(other), "不得把非目标基线放进可复制集合");
    // 基线过期（不再是 active）时，提示必须明确不可行，而不是给出替代目录。
    await db`UPDATE project_knowledge_items SET active_version_id=NULL,status='draft' WHERE active_version_id=${target}`;
    await finishJob(db, scheduler, revisionJobId);
    await db`UPDATE project_knowledge_work SET stage='maker',state='running',active_job_id=NULL WHERE id=${fixture.workId}`;
    await db`UPDATE project_knowledge_proposals SET state='needs_eval' WHERE id=${String(proposal!.id)}`;
    await scheduler.tick();
    const third = (await assigned(db, fixture.workId, "maker")).filter((row) => ![firstMakerId, revisionJobId].includes(String(row.job_id)))[0];
    const [thirdJob] = await db`SELECT payload_json FROM jobs WHERE id=${String(third!.job_id)}`;
    const stalePrompt = String((thirdJob!.payload_json as { intent?: { prompt?: string } }).intent?.prompt ?? "");
    assert.match(stalePrompt, /已不是当前 active 版本[\s\S]*本次修订不可行/);
  });
});

test("#1219 旧 project 批次：切换后明确结束，不重复派发", async () => {
  await withKnowledgeDatabase(async (db) => {
    // 旧 collector 的 knowledge:project: 批次：带真实旧格式来源清单 + 采集回执。
    const source = await seedKnowledgeJob(db);
    const inflightSource = await seedKnowledgeJob(db);
    const ledgerEntry = [{ input_ref: `fact:${randomUUID()}`, content_hash: "a".repeat(64), audience: ["maker"] }];
    await db`INSERT INTO audit_logs (project_id,actor_type,actor_id,action,resource_type,resource_id,result,after_json)
      VALUES(${source.projectId},'system','scheduler','project_knowledge.source_collected','job',${source.jobId},'ok',
        ${db.json({ sources: ledgerEntry.length } as never)})`;
    const pendingKey = `knowledge:project:${randomUUID()}`;
    const inflightKey = `knowledge:project:${randomUUID()}`;
    const [pending] = await db`INSERT INTO project_knowledge_work
      (project_id,origin_job_id,canvas_id,trigger_key,input_manifest_json,governance_hash,reason,state,next_attempt_at)
      VALUES(${source.projectId},${source.jobId},${source.canvasId},${pendingKey},${db.json(ledgerEntry as never)},${GOVERNANCE},
        'fixture', 'pending', now() - interval '1 second') RETURNING id`;
    // 在途旧批次挂在一个真实执行上：留给该执行自己收尾，不得再次派发。
    const [liveJob] = await db`INSERT INTO jobs (project_id,canvas_id,type,status,agent_snapshot_json)
      VALUES(${inflightSource.projectId},${inflightSource.canvasId},'explore','running','{}'::jsonb) RETURNING id`;
    const [inflight] = await db`INSERT INTO project_knowledge_work
      (project_id,origin_job_id,canvas_id,trigger_key,input_manifest_json,governance_hash,reason,state,active_job_id,claim_expires_at)
      VALUES(${inflightSource.projectId},${inflightSource.jobId},${inflightSource.canvasId},${inflightKey},
        ${db.json(ledgerEntry as never)},${GOVERNANCE},'fixture','running',${String(liveJob.id)},now() - interval '1 second') RETURNING id`;
    const jobsBefore = Number((await db`SELECT count(*)::int AS count FROM jobs
      WHERE project_id IN (${source.projectId},${inflightSource.projectId})`)[0]!.count);
    const scheduler = schedulerFor(db);
    await scheduler.tick();
    const [pendingRow] = await db`SELECT state,reason,claim_expires_at FROM project_knowledge_work WHERE id=${String(pending!.id)}`;
    assert.equal(pendingRow!.state, "blocked", "旧批次必须明确结束，不得永久 pending 或伪装推进");
    assert.equal(pendingRow!.reason, "legacy_batch_retired");
    assert.equal(pendingRow!.claim_expires_at, null);
    const [inflightRow] = await db`SELECT state,active_job_id FROM project_knowledge_work WHERE id=${String(inflight!.id)}`;
    assert.equal(inflightRow!.state, "running", "还有活跃执行的旧批次不得被就地结束");
    assert.equal(String(inflightRow!.active_job_id), String(liveJob.id), "不得替换或复制在途执行");
    // 真实执行到终态后，旧批次必须随之收尾，而不是永远 running。
    await db`UPDATE jobs SET status='succeeded', finished_at=now() WHERE id=${String(liveJob.id)}`;
    await scheduler.tick();
    const [settled] = await db`SELECT state,reason,active_job_id FROM project_knowledge_work WHERE id=${String(inflight!.id)}`;
    assert.equal(settled!.state, "blocked", "旧批次的执行结束后必须收尾");
    assert.equal(settled!.reason, "legacy_batch_retired");
    assert.equal(String(settled!.active_job_id), String(liveJob.id), "收尾保留原执行归属，不得改挂或复制");
    await scheduler.tick();
    const jobsAfter = Number((await db`SELECT count(*)::int AS count FROM jobs
      WHERE project_id IN (${source.projectId},${inflightSource.projectId})`)[0]!.count);
    assert.equal(jobsAfter, jobsBefore, "旧批次收尾不得派发新 Job");
    const duplicates = await db`SELECT count(*)::int AS count FROM project_knowledge_work
      WHERE project_id IN (${source.projectId}, ${inflightSource.projectId})
        AND trigger_key IN (${pendingKey}, ${inflightKey}) GROUP BY trigger_key`;
    assert.deepEqual(duplicates.map((row) => Number(row.count)), [1, 1], "旧批次不得被重复认领");
    const history = await db`SELECT count(*)::int AS count FROM project_knowledge_work
      WHERE project_id IN (${source.projectId}, ${inflightSource.projectId})
        AND trigger_key IN (${pendingKey}, ${inflightKey})`;
    assert.equal(Number(history[0]!.count), 2, "旧批次历史（含来源清单）必须仍可查询");
  });
});

test("#1219 旧批次走真实终态回调后收尾，同项目新 work 仍可认领", async () => {
  await withKnowledgeDatabase(async (db) => {
    const legacy = await seedKnowledgeJob(db);
    const key = `knowledge:project:${randomUUID()}`;
    const [work] = await db`INSERT INTO project_knowledge_work
      (project_id,origin_job_id,canvas_id,trigger_key,input_manifest_json,governance_hash,reason,state,stage,active_job_id,next_attempt_at)
      VALUES(${legacy.projectId},${legacy.jobId},${legacy.canvasId},${key},${db.json([] as never)},${GOVERNANCE},
        'fixture','running','maker',${String(legacy.jobId)},now()) RETURNING id`;
    // 真实 assignment：终态回调以此识别「这是知识 Job」。
    await db`INSERT INTO project_knowledge_job_assignments
      (job_id,project_id,work_id,stage,input_digest,input_manifest_json)
      VALUES(${legacy.jobId},${legacy.projectId},${String(work.id)},'maker',${"a".repeat(64)},${db.json([] as never)})`;
    // 合法但未完成的 proposal：回调因此走「清指针」而不是直接置 blocked，
    // 这样后面的收尾只能由退役逻辑产生，断言才有区分度。
    await db`INSERT INTO project_knowledge_proposals
      (project_id,work_id,action,state,revision,maker_job_id,idempotency_key,request_digest,input_digest,reason)
      VALUES(${legacy.projectId},${String(work.id)},'create','candidate',1,${legacy.jobId},${randomUUID()},
        ${"b".repeat(64)},${"c".repeat(64)},'fixture 未完成提案')`;
    await db`UPDATE job_attempts SET status='succeeded', finished_at=now() WHERE job_id=${legacy.jobId}`;
    await db`UPDATE jobs SET status='succeeded', finished_at=now() WHERE id=${legacy.jobId}`;

    // 常规终态回调（不是直接改状态）：有 assignment 时它会自己推进/收尾 work。
    const { onKnowledgeJobTerminal } = await import("./recovery.js");
    const owned = await onKnowledgeJobTerminal(db as never, { id: legacy.jobId }, "succeeded");
    assert.equal(owned, true, "带 assignment 的 Job 终态必须被知识回调接管");
    const [settled] = await db`SELECT state,active_job_id FROM project_knowledge_work WHERE id=${String(work.id)}`;
    assert.equal(settled!.state, "running", "有合法未完成提案时，回调只清指针、不判定批次结束");
    assert.equal(settled!.active_job_id, null, "回调必须清掉执行指针，不得留悬挂引用");

    const scheduler = schedulerFor(db);
    const jobsBefore = Number((await db`SELECT count(*)::int AS count FROM jobs WHERE project_id=${legacy.projectId}`)[0]!.count);
    await scheduler.tick();
    const jobsAfter = Number((await db`SELECT count(*)::int AS count FROM jobs WHERE project_id=${legacy.projectId}`)[0]!.count);
    assert.equal(jobsAfter, jobsBefore, "旧批次收尾不得再派发新 Job");
    const [retired] = await db`SELECT state,reason FROM project_knowledge_work WHERE id=${String(work.id)}`;
    assert.equal(retired!.state, "blocked", "退役逻辑必须把旧批次置为结束");
    assert.equal(retired!.reason, "legacy_batch_retired", "结束原因必须是旧批次退役，而不是回调的其它原因");

    // 同项目的新 work 仍然可以被认领：旧批次不再阻塞项目。
    const newKey = `manual:${randomUUID()}`;
    const [fresh] = await db`INSERT INTO project_knowledge_work
      (project_id,origin_job_id,canvas_id,trigger_key,input_manifest_json,governance_hash,reason,state,stage,next_attempt_at)
      VALUES(${legacy.projectId},${legacy.jobId},${legacy.canvasId},${newKey},${db.json([] as never)},${GOVERNANCE},
        'fixture','pending','maker',now()) RETURNING id`;
    await scheduler.tick();
    const [claimed] = await db`SELECT state FROM project_knowledge_work WHERE id=${String(fresh.id)}`;
    assert.equal(claimed!.state, "running", "旧批次收尾后，同项目的新 work 必须能认领");
  });
});

test("#1219 退役不得抢在终态回调之前收尾带 assignment 的旧批次", async () => {
  await withKnowledgeDatabase(async (db) => {
    const legacy = await seedKnowledgeJob(db);
    const key = `knowledge:project:${randomUUID()}`;
    const [work] = await db`INSERT INTO project_knowledge_work
      (project_id,origin_job_id,canvas_id,trigger_key,input_manifest_json,governance_hash,reason,state,stage,active_job_id,next_attempt_at)
      VALUES(${legacy.projectId},${legacy.jobId},${legacy.canvasId},${key},${db.json([] as never)},${GOVERNANCE},
        'fixture','running','maker',${String(legacy.jobId)},now()) RETURNING id`;
    const [proposal] = await db`INSERT INTO project_knowledge_proposals
      (project_id,work_id,action,state,revision,maker_job_id,idempotency_key,request_digest,input_digest,reason)
      VALUES(${legacy.projectId},${String(work.id)},'create','review_pending',1,${legacy.jobId},${randomUUID()},
        ${"b".repeat(64)},${"c".repeat(64)},'fixture 待评审提案') RETURNING id`;
    // 真实 assignment 会带上 proposal_id：失败路径的提案推进依赖它。
    await db`INSERT INTO project_knowledge_job_assignments
      (job_id,project_id,work_id,stage,proposal_id,input_digest,input_manifest_json)
      VALUES(${legacy.jobId},${legacy.projectId},${String(work.id)},'maker',${String(proposal!.id)},
        ${"a".repeat(64)},${db.json([] as never)})`;
    // Reaper 顺序：Job/Attempt 已终态，但终态回调要等资源清理之后才跑。
    // 起止时间固定相差 60 秒：首次收尾必须累计到 60，否则「两次都为 0」也能骗过前后比较。
    await db`UPDATE job_attempts SET status='timeout', finished_at=now() WHERE job_id=${legacy.jobId}`;
    await db`UPDATE jobs SET status='timeout', started_at=now() - interval '60 seconds', finished_at=now()
      WHERE id=${legacy.jobId}`;

    // 归属标记必须在第一次 tick 之前写好：否则 drive 会另建知识 Canvas，回调按归属校验会失败，
    // 「仍是 running」就不能证明退役让路。
    await db`UPDATE canvases SET target_json = COALESCE(target_json, '{}'::jsonb)
      || ${db.json({ knowledge_work_id: String(work.id) } as never)} WHERE id=${legacy.canvasId}`;

    const scheduler = schedulerFor(db);
    await scheduler.tick();
    // 归属正确时，tick 里的 drive 会按生产路径调用终态回调收尾。关键不是「tick 后还在 running」，
    // 而是「谁收的尾」：理由必须是 job_timeout，不能是旧批次退役写的 legacy_batch_retired。
    const [afterTick] = await db`SELECT state,reason,active_job_id FROM project_knowledge_work WHERE id=${String(work.id)}`;
    assert.equal(afterTick!.state, "blocked");
    assert.notEqual(afterTick!.reason, "legacy_batch_retired", "退役不得抢在终态回调之前收尾");
    assert.equal(afterTick!.reason, "job_timeout", "带 assignment 的旧批次只能由终态回调收尾");
    assert.equal(afterTick!.active_job_id, null, "收尾必须清掉执行指针");
    const [proposalAfterTick] = await db`SELECT state FROM project_knowledge_proposals WHERE work_id=${String(work.id)}`;
    assert.equal(proposalAfterTick!.state, "needs_eval", "失败路径的提案必须被推回 needs_eval");
    const [runBefore] = await db`SELECT run_seconds FROM project_knowledge_work WHERE id=${String(work.id)}`;
    assert.equal(Number(runBefore!.run_seconds), 60, "首次收尾必须按 Job 起止时间累计 60 秒");

    // 幂等：tick 已按生产路径收尾后，后到的真实回调不得重复改状态或累加运行时长。
    const { onKnowledgeJobTerminal } = await import("./recovery.js");
    const [jobRow] = await db`SELECT started_at, finished_at FROM jobs WHERE id=${legacy.jobId}`;
    const job = { id: legacy.jobId, project_id: legacy.projectId, canvas_id: legacy.canvasId,
      started_at: jobRow!.started_at, finished_at: jobRow!.finished_at };
    const again = await db.begin(async (tx) => {
      await tx`SELECT id FROM canvases WHERE id=${legacy.canvasId} FOR UPDATE`;
      return onKnowledgeJobTerminal(tx as never, job, "timeout");
    });
    assert.equal(again, true, "已收尾的作业回调仍要认出归属并幂等返回");
    const [runAfter] = await db`SELECT run_seconds FROM project_knowledge_work WHERE id=${String(work.id)}`;
    assert.equal(Number(runAfter!.run_seconds), 60, "重复回调不得重复累加运行时长");
    const [stateAfter] = await db`SELECT state,reason,active_job_id FROM project_knowledge_work WHERE id=${String(work.id)}`;
    assert.equal(stateAfter!.state, "blocked");
    assert.equal(stateAfter!.reason, "job_timeout");
  });
});
