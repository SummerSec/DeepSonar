import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.TEST_DATABASE_URL;
const PTY = "OPENSANDBOX_PTY_TRANSPORT_ERROR: transport reset";

test("#1181 PostgreSQL recovery admission, exact owner evidence and truthful receipts", {
  skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL",
}, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { readRecoveryFacts, recoveryAdmission, ptyRecoveryDeadline, RECOVERY_RESUMED_ACTION } = await import("./auto-recovery.js");
  const { requeuePtyRecovery } = await import("../job-control/rerun.js");
  const { humanExecutionStartedAt } = await import("../job-control/human-continuation-clock.js");
  const { createEventIngestionApplication } = await import("../event-ingestion/application.js");
  const { recordRuntimeProcessEvidence } = await import("../../runtime-process-evidence.js");

  await withKnowledgeDatabase(async raw => {
    const sql = raw as unknown as typeof import("../../db.js").sql;
    const projectId = randomUUID();
    const canvasId = `recovery-${randomUUID()}`;
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'recovery')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'recovery')`;

    // Synthetic safe flags exercise the independent effect-kind gate; they do
    // NOT represent a valid production grant. Production defaults stay never.
    // Use the real host observation writer; cleanup audit fixtures reproduce the
    // durable schema, not a real sandbox destruction or Dispatcher execution.
    async function seed(options: {
      type?: string; attemptPolicy?: "safe" | "never"; effectPolicy?: "safe" | "never";
      defaultPolicy?: boolean; error?: string | null; oldAttempt?: boolean;
      cleanup?: "none" | "wrong_owner" | "wrong_source" | "pending_fence" | "missing_settlement" | "confirmed";
      effectStatus?: "settled" | "unknown" | "effect_pending";
      cancelled?: boolean; expired?: boolean; observation?: boolean; hostKill?: boolean;
    } = {}) {
      const jobId = randomUUID();
      const attemptId = randomUUID();
      const sandboxId = `sandbox-${attemptId}`;
      const error = options.error === undefined ? PTY : options.error;
      const status = options.cancelled ? "cancelled" : "failed";
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, error, finished_at,
        execution_deadline_at, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, ${options.type ?? "explore"}, ${status}, ${error}, now(),
          now() + (${options.expired ? -60 : 3600} * interval '1 second'), ${sql.json({} as never)})`;
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, sandbox_id, error)
        VALUES (${attemptId}, ${jobId}, 1, ${status}, 'terminal', ${sandboxId}, ${error})`;
      if (!options.defaultPolicy) await sql`UPDATE job_attempts SET replay_policy=${options.attemptPolicy ?? "safe"}
        WHERE id=${attemptId}`;
      await sql`INSERT INTO job_attempt_effects (attempt_id, job_id, effect_id, effect_kind, status,
        resource_identity_json, intent_json)
        VALUES (${attemptId}, ${jobId}, 'agent_run:1', 'agent_run', ${options.effectStatus ?? "settled"},
          ${sql.json({ sandbox_id: sandboxId })}, ${sql.json({} as never)})`;
      if (!options.defaultPolicy) await sql`UPDATE job_attempt_effects SET replay_policy=${options.effectPolicy ?? "safe"}
        WHERE attempt_id=${attemptId}`;
      // The trusted writer records process scope and audit reference in the effect.
      if (options.observation !== false) {
        await recordRuntimeProcessEvidence(sql, { jobId, attemptId, sandboxId }, {
          process_sequence: 1, process_id: "pty-test",
          diagnostic: {
            source: "opensandbox_pty", phase: "stream", termination: options.hostKill ? "host_kill" : "transport_error",
            host_kill_requested: options.hostKill === true, close_requested: false,
            ...(options.hostKill ? { host_kill_caller: "terminal_close" } : {}),
          },
        } as Parameters<typeof recordRuntimeProcessEvidence>[2]);
        const [observation] = await sql`SELECT id::text AS id FROM audit_logs
          WHERE resource_id=${jobId} AND action='job.runtime_process'`;
        const cleanup = options.cleanup ?? "confirmed";
        if (cleanup !== "none") {
          const [audit] = await sql`INSERT INTO audit_logs (actor_type, actor_id, action, project_id,
            resource_type, resource_id, result, after_json)
            VALUES ('system', ${cleanup === "wrong_source" ? "other" : "scheduler"}, 'job.runtime_cleanup',
              ${projectId}, 'job', ${jobId}, 'ok', ${sql.json({
                schema: "deepsonar.runtime-cleanup/v1", job_id: jobId,
                attempt_id: cleanup === "wrong_owner" ? randomUUID() : attemptId,
                sandbox_id: sandboxId, effect_id: "agent_run:1",
                observation_audit_id: String(observation.id), outcome: "confirmed",
              })}) RETURNING id::text AS id`;
          await sql`UPDATE job_attempt_effects SET intent_json=intent_json || ${sql.json({
            host_cleanup_audit_id: String(audit.id), host_cleanup: {
              state: cleanup === "pending_fence" ? "pending" : "confirmed",
              schema: "deepsonar.runtime-cleanup/v1", sandbox_id: sandboxId, attempt_id: attemptId,
              observation_audit_id: String(observation.id),
            },
          })}, settlement_json=${sql.json(cleanup === "missing_settlement" ? {} : {
            result: "applied_run_terminated", reconciled_by: "runtime-process-cleanup",
            sandbox_destroyed: true, runtime_grants_revoked: true, cleanup_audit_id: String(audit.id),
          })} WHERE attempt_id=${attemptId}`;
        } else {
          // A naked confirmed marker must not stand in for the host audit.
          await sql`UPDATE job_attempt_effects SET intent_json=intent_json || ${sql.json({
            host_cleanup: { state: "confirmed" },
          })} WHERE attempt_id=${attemptId}`;
        }
      }
      if (options.oldAttempt) {
        // Old PTY observation AND old cleanup exist; the newest Attempt failed
        // for another reason. Assert facts independently of the retry cap.
        await sql`INSERT INTO job_attempts (job_id, attempt_no, status, phase, replay_policy, error)
          VALUES (${jobId}, 2, 'failed', 'terminal', 'safe', 'exception: boom')`;
        await sql`UPDATE jobs SET error='exception: boom' WHERE id=${jobId}`;
      }
      return { jobId, attemptId };
    }

    async function audits(jobId: string, action: string) {
      const [row] = await sql`SELECT count(*)::int AS count FROM audit_logs
        WHERE resource_type='job' AND resource_id=${jobId} AND action=${action}`;
      return Number(row.count);
    }
    async function status(jobId: string) {
      const [row] = await sql`SELECT status FROM jobs WHERE id=${jobId}`;
      return String(row.status);
    }
    const stale = await seed({ oldAttempt: true });
    const staleFacts = await readRecoveryFacts(sql, stale.jobId);
    assert.equal(staleFacts?.currentPty, false);
    assert.equal(staleFacts?.oldExecutionExited, false);
    const denied = [
      stale, await seed({ error: "OPENSANDBOXXPTYXTRANSPORTXERROR: forged" }),
      await seed({ error: "exception: boom" }), await seed({ error: null }),
      await seed({ observation: false }), await seed({ defaultPolicy: true }),
      await seed({ attemptPolicy: "never" }), await seed({ effectPolicy: "never" }),
      await seed({ cleanup: "none" }), await seed({ cleanup: "wrong_owner" }),
      await seed({ cleanup: "wrong_source" }), await seed({ cleanup: "pending_fence" }),
      await seed({ cleanup: "missing_settlement" }), await seed({ effectStatus: "unknown" }),
      await seed({ effectStatus: "effect_pending" }), await seed({ type: "report" }),
      await seed({ expired: true }),
    ];
    const cancelled = await seed({ cancelled: true });
    for (const item of [...denied, cancelled]) {
      const [before] = await sql`SELECT to_jsonb(j) AS state FROM jobs j WHERE id=${item.jobId}`;
      const result = await requeuePtyRecovery(sql, item.jobId, item.attemptId);
      assert.equal(result.kind, "not_resumable");
      const [after] = await sql`SELECT to_jsonb(j) AS state FROM jobs j WHERE id=${item.jobId}`;
      assert.deepEqual(after.state, before.state);
      assert.equal(await audits(item.jobId, RECOVERY_RESUMED_ACTION), 0);
    }

    for (const cleanup of ["pending_fence", "missing_settlement"] as const) {
      const unconfirmed = await seed({ cleanup });
      const facts = await readRecoveryFacts(sql, unconfirmed.jobId);
      assert.equal(facts?.currentPty, true);
      assert.equal(facts?.oldExecutionExited, false, "audit alone does not prove completed cleanup");
    }
    // Worker registry stores Job/Attempt identities as text, unlike the UUID
    // columns on jobs/attempts. A residual lease on any matching identity must
    // block cleanup confirmation, including a conflicting sandbox reference.
    const workerId = `recovery-${randomUUID()}`;
    await sql`INSERT INTO worker_nodes(id,endpoint,api_key_fingerprint,node_token_hash,node_token_prefix)
      VALUES(${workerId},'127.0.0.1:18081','fixture-fingerprint','fixture-hash','fixture')`;
    for (const match of ["sandbox", "job", "attempt"] as const) {
      const owner = await seed();
      const sandboxId = match === "sandbox" ? `sandbox-${owner.attemptId}` : `residual-${randomUUID()}`;
      await sql`INSERT INTO worker_sandbox_leases(sandbox_id,worker_id,job_id,attempt_id)
        VALUES(${sandboxId},${workerId},${match === "job" ? owner.jobId : null},
          ${match === "attempt" ? owner.attemptId : null})`;
      const facts = await readRecoveryFacts(sql, owner.jobId);
      assert.equal(facts?.currentPty, true);
      assert.equal(facts?.oldExecutionExited, false, `residual ${match} lease blocks confirmation`);
      await sql`DELETE FROM worker_sandbox_leases WHERE sandbox_id=${sandboxId}`;
      assert.equal((await readRecoveryFacts(sql, owner.jobId))?.oldExecutionExited, true);
    }

    // Feed the actual cleanup writer's durable output back into recovery
    // admission. The injected runner only supplies controlled destroy IO;
    // cleanup evidence, grant revocation, and lease release use real PG writes.
    const observed = await seed({ cleanup: "none", effectStatus: "unknown", defaultPolicy: true });
    const observedSandbox = `sandbox-${observed.attemptId}`;
    await sql`UPDATE jobs SET sandbox_id=${observedSandbox} WHERE id=${observed.jobId}`;
    await sql`UPDATE job_attempt_effects SET settlement_json=${sql.json({ job_status: "failed" })}
      WHERE attempt_id=${observed.attemptId}`;
    await sql`INSERT INTO worker_sandbox_leases(sandbox_id,worker_id,job_id,attempt_id)
      VALUES(${observedSandbox},${workerId},${observed.jobId},${observed.attemptId})`;
    await sql`INSERT INTO job_capability_tokens(job_id,project_id,canvas_id,role_name,snapshot_sha256,
      token_prefix,token_hash,operation_ids,expires_at)
      VALUES(${observed.jobId},${projectId},${canvasId},'explore','fixture-sha',${randomUUID()},
        'fixture-hash',${["emit_progress"]},now()+interval '1 hour')`;
    const { destroyObservedRuntime } = await import("../../runtime-process-cleanup.js");
    assert.equal((await readRecoveryFacts(sql, observed.jobId))?.oldExecutionExited, false);
    let destroyed = 0;
    assert.equal(await destroyObservedRuntime(sql, { destroy: async ({ sandboxId }) => {
      assert.equal(sandboxId, observedSandbox);
      const [grant] = await sql`SELECT revoked_at FROM job_capability_tokens WHERE job_id=${observed.jobId}`;
      assert.ok(grant.revoked_at, "Control grant must be revoked before destroy");
      destroyed++;
    } }, { ...observed, sandboxId: observedSandbox }), true);
    assert.equal(destroyed, 1);
    const cleaned = await readRecoveryFacts(sql, observed.jobId);
    assert.equal(cleaned?.oldExecutionExited, true);
    assert.equal(cleaned?.unknownExternalEffect, false);
    assert.equal(cleaned?.replayAuthorized, false);
    assert.equal((await requeuePtyRecovery(sql, observed.jobId, observed.attemptId)).kind, "not_resumable");
    assert.equal(await status(observed.jobId), "failed");
    assert.equal(await audits(observed.jobId, RECOVERY_RESUMED_ACTION), 0);
    assert.equal((await sql`SELECT sandbox_id FROM worker_sandbox_leases WHERE sandbox_id=${observedSandbox}`).length, 0);
    const [unchangedPolicy] = await sql`SELECT replay_policy FROM job_attempt_effects WHERE attempt_id=${observed.attemptId}`;
    assert.equal(unchangedPolicy.replay_policy, "never");

    const hostKill = await seed({ hostKill: true, cleanup: "none", effectStatus: "unknown", defaultPolicy: true });
    const killedSandbox = `sandbox-${hostKill.attemptId}`;
    await sql`UPDATE jobs SET sandbox_id=${killedSandbox} WHERE id=${hostKill.jobId}`;
    await sql`UPDATE job_attempt_effects SET settlement_json=${sql.json({ job_status: "failed" })}
      WHERE attempt_id=${hostKill.attemptId}`;
    const beforeKillCleanup = await readRecoveryFacts(sql, hostKill.jobId);
    assert.equal(beforeKillCleanup?.oldExecutionExited, false, "宿主终止请求不能代替清理确认");
    assert.equal(beforeKillCleanup?.unknownExternalEffect, true);
    assert.equal(await destroyObservedRuntime(sql, { destroy: async ({ sandboxId }) => {
      assert.equal(sandboxId, killedSandbox);
    } }, { ...hostKill, sandboxId: killedSandbox }), true);
    const killedFacts = await readRecoveryFacts(sql, hostKill.jobId);
    assert.equal(killedFacts?.oldExecutionExited, true, "可信宿主终止后的真实清理必须可核对");
    assert.equal(killedFacts?.currentPty, false, "宿主终止不能按传输异常重派");
    assert.match(recoveryAdmission(killedFacts, hostKill.attemptId).reason, /宿主主动终止/u);
    assert.equal((await requeuePtyRecovery(sql, hostKill.jobId, hostKill.attemptId)).kind, "not_resumable");
    assert.equal(await status(hostKill.jobId), "failed");
    assert.equal(await audits(hostKill.jobId, RECOVERY_RESUMED_ACTION), 0);
    await recordRuntimeProcessEvidence(sql, { ...hostKill, sandboxId: killedSandbox }, {
      process_sequence: 2, process_id: "pty-transport-late",
      diagnostic: { source: "opensandbox_pty", phase: "stream", termination: "transport_error",
        host_kill_requested: false, close_requested: false },
    } as Parameters<typeof recordRuntimeProcessEvidence>[2]);
    assert.equal((await readRecoveryFacts(sql, hostKill.jobId))?.currentPty, false, "迟到的传输观察不能覆盖主动终止");

    const killText = await seed({ error: "OPENSANDBOX_PTY_HOST_KILL", observation: false, effectStatus: "unknown" });
    const killTextFacts = await readRecoveryFacts(sql, killText.jobId);
    assert.equal(killTextFacts?.oldExecutionExited, false);
    assert.equal(killTextFacts?.trustedHostKill, false);
    assert.equal(killTextFacts?.unknownExternalEffect, true);
    assert.match(recoveryAdmission(killTextFacts, killText.attemptId).reason, /无法确认/u);

    const synthetic = await seed();
    const facts = await readRecoveryFacts(sql, synthetic.jobId);
    assert.equal(facts?.currentPty, true);
    assert.equal(facts?.oldExecutionExited, true);
    assert.equal(facts?.replayAuthorized, true);
    assert.equal(facts?.effectKindsAuthorized, false);
    assert.match(recoveryAdmission(facts, synthetic.attemptId).reason, /效果类型未声明/u);
    const races = await Promise.all([
      requeuePtyRecovery(sql, synthetic.jobId, synthetic.attemptId),
      requeuePtyRecovery(sql, synthetic.jobId, synthetic.attemptId),
    ]);
    for (const result of races) {
      assert.equal(result.kind, "not_resumable");
      if (result.kind === "not_resumable") assert.match(result.reason ?? "", /效果类型未声明/u);
    }
    assert.equal(await status(synthetic.jobId), "failed");
    assert.equal(await audits(synthetic.jobId, RECOVERY_RESUMED_ACTION), 0);

    const wrongOwner = await requeuePtyRecovery(sql, synthetic.jobId, randomUUID());
    assert.equal(wrongOwner.kind, "not_resumable");
    if (wrongOwner.kind === "not_resumable") assert.match(wrongOwner.reason ?? "", /归属已改变/u);

    // The real running-clock entry must not turn a preserved deadline into
    // now + timeout. This synthetic receipt isolates deadline consumption;
    // it is not evidence of a successful production recovery.
    const clock = await seed({ defaultPolicy: true });
    const next = randomUUID();
    await sql`INSERT INTO job_attempts (id,job_id,attempt_no,status,phase)
      VALUES (${next},${clock.jobId},2,'active','preparing')`;
    const [deadline] = await sql`UPDATE jobs SET execution_deadline_at=now()+interval '1 minute'
      WHERE id=${clock.jobId} RETURNING execution_deadline_at`;
    const original = new Date(deadline.execution_deadline_at).toISOString();
    await sql`INSERT INTO audit_logs (actor_type,actor_id,action,project_id,resource_type,resource_id,result,after_json)
      VALUES ('system','scheduler',${RECOVERY_RESUMED_ACTION},${projectId},'job',${clock.jobId},'ok',
        ${sql.json({ schema: "deepsonar.pty-recovery/v1", job_id: clock.jobId, attempt_id: clock.attemptId,
          target_attempt_no: 2, deadline: original })})`;
    assert.equal(await ptyRecoveryDeadline(sql, clock.jobId, clock.attemptId), null);
    assert.equal(await ptyRecoveryDeadline(sql, clock.jobId, next), Date.parse(original));
    await humanExecutionStartedAt(sql, clock.jobId, next);
    const [running] = await sql`SELECT execution_deadline_at FROM jobs WHERE id=${clock.jobId}`;
    assert.ok(new Date(running.execution_deadline_at).getTime() <= Date.parse(original));
    await sql`UPDATE jobs SET execution_deadline_at=now()-interval '1 second' WHERE id=${clock.jobId}`;
    await assert.rejects(humanExecutionStartedAt(sql, clock.jobId, next), /PTY_RECOVERY_DEADLINE_EXHAUSTED/u);

    // A delayed Dispatcher fallback done from attempt 1 must not append an
    // event, consume its dedup key or finalize the active successor.
    await sql`UPDATE jobs SET status='running' WHERE id=${clock.jobId}`;
    const lateId = randomUUID();
    const event = { v: 1 as const, event_id: lateId, type: "done" as const, payload: { summary: "late old owner" } };
    let applied = 0;
    const ingestion = createEventIngestionApplication(sql, async () => { applied += 1; });
    assert.equal((await ingestion.ingestEvent(clock.jobId, event, clock.attemptId)).deduped, true);
    assert.equal(applied, 0);
    assert.equal(await status(clock.jobId), "running");
    assert.equal((await sql`SELECT event_id FROM events WHERE event_id=${lateId}`).length, 0);
    assert.equal((await sql`SELECT event_id FROM event_dedup WHERE event_id=${lateId}`).length, 0);
    const [successor] = await sql`SELECT status FROM job_attempts WHERE id=${next}`;
    assert.equal(String(successor.status), "active");
    // The same valid envelope from its actual owner still reaches the normal
    // append path. This proves the stale-owner test is not a global mute.
    assert.equal((await ingestion.ingestEvent(clock.jobId, event, next)).deduped, false);
    assert.equal(applied, 1);
    const [appended] = await sql`SELECT attempt_id FROM events WHERE event_id=${lateId}`;
    assert.equal(String(appended.attempt_id), next);
  });
});

/**
 * #1181 评审：类型不能证明重放授权。新建 Attempt 必须保留默认 never，
 * 不得按 Job 类型自动写成 safe。
 */
test("#1181 无授权任务创建后仍是 never", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { createAttempt } = await import("../job-attempt/application.js");

  await withKnowledgeDatabase(async (raw) => {
    // SAFETY: 一次性库句柄与连接句柄暴露同一套 tagged-template 接口。
    const sql = raw as unknown as typeof import("../../db.js").sql;
    const projectId = randomUUID();
    const canvasId = `no-licence-${randomUUID()}`;
    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'no licence')`;
    await sql`INSERT INTO canvases (id, project_id, title) VALUES (${canvasId}, ${projectId}, 'no licence')`;

    for (const type of ["explore", "analyze", "review", "report"]) {
      const jobId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${jobId}, ${projectId}, ${canvasId}, ${type}, 'claimed', ${sql.json({} as never)})`;
      const attempt = await createAttempt(sql, jobId, { agent_cli: "claude-code" });
      const [row] = await sql`SELECT replay_policy FROM job_attempts WHERE id = ${String(attempt.id)}`;
      assert.equal(String(row.replay_policy), "never",
        `类型 ${type} 的新 Attempt 必须保留默认 never，不得按类型自动授权`);
    }
  });
});

test("#1181 host checkpoint captures guarded workspace/session and validates original bytes after cleanup", {
  skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL",
}, async t => {
  process.env.AGENT_MODE="fake";
  const { withKnowledgeDatabase,seedKnowledgeJob }=await import("../project-knowledge/test-support.js");
  const { persistPreparedJob }=await import("../../job-creation.js");
  const { createAttempt,beginEffect,settleEffect,updateAttemptSession,updateAttemptResource,settleAttemptTerminal }=await import("../job-attempt/application.js");
  const { createSqlJobLifecycleApplication }=await import("./application.js");
  const { recordRuntimeProcessEvidence }=await import("../../runtime-process-evidence.js");
  const { sealPtyCheckpoint,readPtyCheckpoint,readPtyCheckpointMaterial,projectPtyCheckpointSession,PTY_CHECKPOINT_ACTION }=await import("./pty-checkpoint.js");
  const { checkpointHash,restoreVerifiedCheckpointFiles }=await import("../job-control/human-checkpoint-files.js");
  const { checkpointGuardFixture }=await import("../job-control/human-checkpoint-fixture.js");
  const { destroyObservedRuntime }=await import("../../runtime-process-cleanup.js");
  const { config }=await import("../../config.js");
  const { mkdtemp,rm,writeFile,mkdir,readFile,lstat,link,unlink }=await import("node:fs/promises");
  const { spawnSync }=await import("node:child_process");
  const { tmpdir }=await import("node:os");
  const { join }=await import("node:path");
  const root=await mkdtemp(join(tmpdir(),"pty-checkpoint-"));
  const old=config.storage.blobDir;
  Reflect.set(config.storage,"blobDir",root);
  try {
    await withKnowledgeDatabase(async db=>{
      const tx=db as unknown as typeof import("../../db.js").sql;
      const seed=await seedKnowledgeJob(db),actorId=randomUUID();
      await db`INSERT INTO users(id,username,password_hash,password_salt,role,status)
        VALUES(${actorId},'pty-checkpoint-fixture','fixture-hash','fixture-salt','admin','active')`;
      const { freezeAgentCliRuntime, requireAgentCliRuntimeAdapter }=await import("@deepsonar/runtime-sandbox");
      const pi=freezeAgentCliRuntime(requireAgentCliRuntimeAdapter("pi"));
      const snapshot={runtime_image:{image_key:"deepsonar-base"},shared_assets:[],platform_tools:["mark_job_done"],
        network_policy:{allow_egress:false},agent_cli:"pi",agent_runtime:pi} as unknown as import("../role-runtime-snapshot/index.js").AgentRuntimeSnapshot;
      const { created }=await db.begin(raw=>persistPreparedJob(raw as unknown as typeof db,
        {projectId:seed.projectId,canvasId:seed.canvasId,type:"explore",ptyContinuationConsentActorId:actorId},
        {snapshot,payload:{network_policy:{allow_egress:false}},priority:0}));
      const jobId=String(created.id),sandboxId="checkpoint-sandbox-"+randomUUID(),sessionId=randomUUID();
      const attempt=await createAttempt(tx,jobId);
      const attemptId=String(attempt.id);
      // Match the actual Dispatcher provision ledger writer before starting
      // agent_run. A sandbox label without this receipt is not sufficient.
      await beginEffect(tx,attemptId,{kind:"provision",effectId:"provision:1",
        resourceIdentity:{job_id:jobId,attempt_id:attemptId,shared_assets_generation:null},intent:{network:"restricted"}});
      await settleEffect(tx,attemptId,"provision:1",{status:"settled",outcome:{sandbox_id:sandboxId}});
      await updateAttemptResource(tx,attemptId,{sandboxId});
      await updateAttemptSession(tx,attemptId,{sessionId});
      await db`UPDATE jobs SET status='running',sandbox_id=${sandboxId},execution_deadline_at=now()+interval '20 minutes' WHERE id=${jobId}`;
      const { createJobRuntimeContext,persistJobRuntimeContext,persistJobDispatchEvidence }=await import("../context/index.js");
      const context=createJobRuntimeContext({attemptId,adapterId:"pi",adapterVersion:pi.adapter_version,
        runtimeIdentity:"sha256:"+"a".repeat(64),compactionPolicy:"automatic",initialInput:"offline fixture"});
      await persistJobRuntimeContext(tx,jobId,context);
      await persistJobDispatchEvidence(tx,jobId,{runtime_evidence:{context},dispatched_prompt:"offline fixture"});
      await beginEffect(tx,attemptId,{kind:"agent_run",effectId:"agent_run:1",resourceIdentity:{sandbox_id:sandboxId}});
      await recordRuntimeProcessEvidence(tx,{jobId,attemptId,sandboxId},{
        process_sequence:1,process_id:"checkpoint-pty",diagnostic:{source:"opensandbox_pty",phase:"stream",
          termination:"transport_error",host_kill_requested:false,close_requested:false},
      } as Parameters<typeof recordRuntimeProcessEvidence>[2]);
      const bytes=Buffer.from("local notes only");
      const native=[
        {type:"session",version:3,id:sessionId,cwd:"/workspace",timestamp:"2026-01-01T00:00:00Z"},
        {type:"message",id:"a",parentId:null,message:{role:"user",content:"Summarize the local note."}},
        {type:"message",id:"b",parentId:"a",message:{role:"assistant",content:[{type:"text",text:"The note is present."}],stopReason:"stop"}},
      ].map(row=>JSON.stringify(row)).join("\n")+"\n";
      let reads=0;
      const host={
        runAsync:async()=>checkpointGuardFixture(),
        run:async()=>({exitCode:0,stdout:JSON.stringify([{path:"notes.txt",bytes:bytes.length,sha256:checkpointHash(bytes),mode:0o600}]),stderr:""}),
        readWorkspaceFile:async()=>Buffer.from(bytes),
      } as unknown as import("@deepsonar/runtime-sandbox").RuntimeHost;
      const input={jobId,attemptId,sandboxId,sessionId,host,processBaseline:["1:1"],excludedPaths:[],secrets:[],
        readSession:async()=>{reads++;return {cli:"pi" as const,sessionId,artifacts:[{name:"main.jsonl",sourcePath:"fixture",kind:"main" as const,content:native}]};}};
      assert.equal(await sealPtyCheckpoint(tx,{...input,attemptId:randomUUID()}),false);
      assert.equal(await sealPtyCheckpoint(tx,{...input,secrets:["local notes"]}),false);
      // The human importer can discard these storage rows. The automatic
      // checkpoint projector must not mistake their absence from the projected
      // conversation for proof that no tool ran.
      const claudeRows=[
        {type:"user",uuid:"u",parentUuid:null,sessionId,message:{role:"user",content:"local note"}},
        {type:"assistant",uuid:"a",parentUuid:"u",sessionId,message:{role:"assistant",stop_reason:"end_turn",content:[{type:"text",text:"text only"}]}},
      ];
      const claudeBundle=(rows:unknown[])=>({cli:"claude-code" as const,sessionId,artifacts:[{
        name:"main.jsonl",sourcePath:"fixture",kind:"main" as const,content:rows.map(row=>JSON.stringify(row)).join("\n")+"\n",
      }]});
      assert.match(projectPtyCheckpointSession(claudeBundle(claudeRows),sessionId,"claude-code","2.1.312",[]).toString(),/text only/);
      for(const type of ["tools-used","progress"]) {
        assert.throws(()=>projectPtyCheckpointSession(claudeBundle([...claudeRows,{type,sessionId}]),
          sessionId,"claude-code","2.1.312",[]),/PTY_CHECKPOINT_NATIVE_EFFECT_UNPROVEN/);
      }
      // The human importer rewrites assistant stop metadata to end_turn/stop.
      // Automatic checkpoints must reject even stable, well-formed JSONL that
      // contains a partial/error/truncated turn before this lossy projection.
      for(const reason of [undefined,null,"max_tokens","stop_sequence","error","unknown"]) {
        const partial=[claudeRows[0],{...claudeRows[1],message:{...claudeRows[1]!.message,stop_reason:reason}}];
        assert.throws(()=>projectPtyCheckpointSession(claudeBundle(partial),sessionId,"claude-code","2.1.312",[]),
          /PTY_CHECKPOINT_ASSISTANT_UNFINALIZED/);
      }
      for(const reason of [undefined,null,"length","aborted","error","unknown"]) {
        const partial=native.trimEnd().split("\n").map(line=>{
          const row=JSON.parse(line);
          if(row.message?.role==="assistant") row.message.stopReason=reason;
          return JSON.stringify(row);
        }).join("\n")+"\n";
        const readSession=async()=>{
          const bundle=await input.readSession();
          return {...bundle,artifacts:bundle.artifacts.map(artifact=>({...artifact,content:partial}))};
        };
        const bundle=await readSession();
        assert.throws(()=>projectPtyCheckpointSession(bundle,sessionId,"pi",pi.adapter_version,[]),
          /PTY_CHECKPOINT_ASSISTANT_UNFINALIZED/);
        assert.equal(await sealPtyCheckpoint(tx,{...input,readSession}),false,"unfinalized native turn cannot seal");
      }
      // Normal stop on an earlier assistant is not proof the current leaf
      // completed. Projection also discards empty/thinking-only messages.
      for(const rows of [[claudeRows[0]],
        [...claudeRows,{type:"user",uuid:"u2",parentUuid:"a",sessionId,message:{role:"user",content:""}}],
        [...claudeRows,{type:"assistant",uuid:"a2",parentUuid:"a",sessionId,message:{role:"assistant",stop_reason:"end_turn",content:[{type:"thinking",thinking:"unfinished visible answer"}]}}]]) {
        assert.throws(()=>projectPtyCheckpointSession(claudeBundle(rows),sessionId,"claude-code","2.1.312",[]),
          /PTY_CHECKPOINT_ASSISTANT_UNFINALIZED/);
      }
      const piRows=native.trimEnd().split("\n").map(line=>JSON.parse(line));
      for(const rows of [piRows.slice(0,2),
        [...piRows,{type:"message",id:"c",parentId:"b",message:{role:"user",content:""}}],
        [...piRows,{type:"message",id:"c",parentId:"b",message:{role:"assistant",stopReason:"stop",content:[{type:"thinking",thinking:"unfinished visible answer"}]}}]]) {
        const readSession=async()=>{
          const bundle=await input.readSession();
          return {...bundle,artifacts:bundle.artifacts.map(artifact=>({...artifact,content:rows.map(row=>JSON.stringify(row)).join("\n")+"\n"}))};
        };
        const bundle=await readSession();
        assert.throws(()=>projectPtyCheckpointSession(bundle,sessionId,"pi",pi.adapter_version,[]),
          /PTY_CHECKPOINT_ASSISTANT_UNFINALIZED/);
        assert.equal(await sealPtyCheckpoint(tx,{...input,readSession}),false,"unfinalized native leaf cannot seal");
      }
      assert.equal((await db`SELECT id FROM audit_logs WHERE action=${PTY_CHECKPOINT_ACTION} AND resource_id=${jobId}`).length,0,
        "unfinalized turns leave no sealed receipt");
      // A referenced audit with an error result is not a successful host
      // observation. Append a contradictory fixture rather than modifying
      // the append-only audit table; restore the real writer's exact pointer.
      const [runEffect]=await db`SELECT id,intent_json FROM job_attempt_effects WHERE attempt_id=${attemptId} AND effect_id='agent_run:1'`;
      const originalIntent=runEffect.intent_json;
      const [originalObservation]=await db`SELECT after_json FROM audit_logs WHERE id::text=${String(originalIntent.host_process_audits[0].audit_id)}`;
      const [badObservation]=await db`INSERT INTO audit_logs(actor_type,actor_id,action,project_id,resource_type,resource_id,result,after_json)
        VALUES('system','scheduler','job.runtime_process',${seed.projectId},'job',${jobId},'error',${db.json(originalObservation.after_json)}) RETURNING id::text AS id`;
      await db`UPDATE job_attempt_effects SET intent_json=${db.json({...originalIntent,host_process_audits:[
        {...originalIntent.host_process_audits[0],audit_id:badObservation.id}]})} WHERE id=${runEffect.id}`;
      assert.equal(await sealPtyCheckpoint(tx,input),false,"failed audit result cannot seal a checkpoint");
      await db`UPDATE job_attempt_effects SET intent_json=${db.json(originalIntent)} WHERE id=${runEffect.id}`;
      await db`UPDATE job_attempts SET replay_policy='safe' WHERE id=${attemptId}`;
      assert.equal(await sealPtyCheckpoint(tx,input),false,"legacy safe is not this consent protocol");
      await db`UPDATE job_attempts SET replay_policy='never' WHERE id=${attemptId}`;
      await db`UPDATE job_attempt_effects SET replay_policy='safe' WHERE id=${runEffect.id}`;
      assert.equal(await sealPtyCheckpoint(tx,input),false,"old run cannot be upgraded to safe");
      await db`UPDATE job_attempt_effects SET replay_policy='never' WHERE id=${runEffect.id}`;
      // Negative DB fixtures represent inconsistent ledger rows. None may
      // become a sealed checkpoint or a grant, despite their settled label.
      const [originalProvision]=await db`SELECT * FROM job_attempt_effects WHERE attempt_id=${attemptId} AND effect_id='provision:1'`;
      for(const settlement of [{}, {sandbox_id:"foreign-sandbox"}, {sandbox_id:sandboxId,result:"unknown_effect"},
        {sandbox_id:sandboxId,reconciled_by:"operator-settlement"}]) {
        await db`UPDATE job_attempt_effects SET settlement_json=${db.json(settlement)} WHERE id=${originalProvision.id}`;
        assert.equal(await sealPtyCheckpoint(tx,input),false,"provision receipt must prove this sandbox");
      }
      await db`UPDATE job_attempt_effects SET settlement_json=${db.json(originalProvision.settlement_json)} WHERE id=${originalProvision.id}`;
      await db`UPDATE job_attempt_effects SET resource_identity_json=${db.json({job_id:jobId,attempt_id:randomUUID()})} WHERE id=${originalProvision.id}`;
      assert.equal(await sealPtyCheckpoint(tx,input),false,"provision owner mismatch");
      for(const identity of [{job_id:jobId,attempt_id:attemptId},
        {job_id:jobId,attempt_id:attemptId,shared_assets_generation:randomUUID()}]) {
        await db`UPDATE job_attempt_effects SET resource_identity_json=${db.json(identity)} WHERE id=${originalProvision.id}`;
        assert.equal(await sealPtyCheckpoint(tx,input),false,"unproved shared asset cleanup must not seal");
      }
      await db`UPDATE job_attempt_effects SET resource_identity_json=${db.json(originalProvision.resource_identity_json)} WHERE id=${originalProvision.id}`;
      const requestEffect="gateway_model_request:checkpoint-fixture:1";
      await db`INSERT INTO job_attempt_effects(job_id,attempt_id,effect_id,effect_kind,status,settlement_json)
        VALUES(${jobId},${attemptId},${requestEffect},'gateway_model_request','settled',
          ${db.json({response_status:"settled",total_tokens:5,source:"gateway_response"})})`;
      await db`INSERT INTO job_usage_ledger(job_id,project_id,attempt_id,effect_id,request_no,provider,input_tokens,output_tokens,total_tokens)
        VALUES(${jobId},${seed.projectId},${attemptId},${requestEffect},1,'fixture',4,3,5)`;
      assert.equal(await sealPtyCheckpoint(tx,input),false,"settled but impossible cumulative usage");
      await db`UPDATE job_usage_ledger SET total_tokens=7 WHERE job_id=${jobId} AND effect_id=${requestEffect}`;
      assert.equal(await sealPtyCheckpoint(tx,input),false,"settled effect and usage totals disagree");
      await db`UPDATE job_attempt_effects SET settlement_json=${db.json({response_status:"settled",total_tokens:7,source:"gateway_response",result:"unknown_effect"})}
        WHERE attempt_id=${attemptId} AND effect_id=${requestEffect}`;
      assert.equal(await sealPtyCheckpoint(tx,input),false,"contradictory unknown effect marker");
      await db`DELETE FROM job_usage_ledger WHERE job_id=${jobId} AND effect_id=${requestEffect}`;
      await db`DELETE FROM job_attempt_effects WHERE attempt_id=${attemptId} AND effect_id=${requestEffect}`;
      // The host activity projection is positive evidence even if the native
      // session file omits the call and its final phase says completed.
      await db`UPDATE jobs SET payload_json=payload_json||${db.json({runtime_activity:{phase:"completed",inflight_tool:null}})} WHERE id=${jobId}`;
      assert.equal(await sealPtyCheckpoint(tx,input),false,"host-observed tool activity blocks capture");
      await db`UPDATE jobs SET payload_json=payload_json-'runtime_activity' WHERE id=${jobId}`;
      // A business receipt / unrecognized event is not evidence of idempotency.
      for(const type of ["knowledge","control_receipt","future_business_event"]) {
        const eventId=randomUUID();
        await db`INSERT INTO events(job_id,event_id,job_seq,attempt_id,type) VALUES(${jobId},${eventId},1,${attemptId},${type})`;
        assert.equal(await sealPtyCheckpoint(tx,input),false,type);
        await db`DELETE FROM events WHERE job_id=${jobId} AND event_id=${eventId}`;
      }
      const effectId="canvas_delivery:unproven";
      await db`INSERT INTO job_attempt_effects(job_id,attempt_id,effect_id,effect_kind,status)
        VALUES(${jobId},${attemptId},${effectId},'canvas_delivery','settled')`;
      assert.equal(await sealPtyCheckpoint(tx,input),false,"settled business delivery is still not eligible");
      await db`DELETE FROM job_attempt_effects WHERE attempt_id=${attemptId} AND effect_id=${effectId}`;
      // 让封存事务跨过采集时限，不等待实际的 60 秒。数据库事务仍按生产路径执行。
      const clock = t.mock.method(performance, "now", () => 0);
      const originalBegin = tx.begin;
      const begin = t.mock.method(tx, "begin", (...args: unknown[]) => {
        clock.mock.mockImplementation(() => 60_001);
        return Reflect.apply(originalBegin, tx, args);
      });
      try {
        assert.equal(await sealPtyCheckpoint(tx, input), false, "超时后不得封存");
        assert.equal((await db`SELECT id FROM audit_logs WHERE action=${PTY_CHECKPOINT_ACTION}
          AND resource_id=${jobId}`).length, 0, "超时后不得写入成功回执");
      } finally {
        begin.mock.restore();
        clock.mock.restore();
      }
      // 等真实 INSERT 返回后才推进时钟。独立连接验证事务没有提交这条回执。
      const observer = await db.reserve();
      const writeClock = t.mock.method(performance, "now", () => 0);
      let writtenAuditId: unknown;
      const writeBegin = t.mock.method(tx, "begin", (run: (transaction: typeof tx) => Promise<unknown>) =>
        originalBegin(raw => run(new Proxy(raw, {
          apply(target, thisArg, args) {
            const query = Reflect.apply(target, thisArg, args);
            if (!Array.isArray(args[0]) || !args[0][0].includes("INSERT INTO audit_logs")) return query;
            return Promise.resolve(query).then(rows => {
              writtenAuditId = rows[0]?.id;
              writeClock.mock.mockImplementation(() => 60_001);
              return rows;
            });
          },
        }) as unknown as typeof tx)));
      try {
        assert.equal(await sealPtyCheckpoint(tx, input), false, "审计写入期间超时必须回滚");
        assert.ok(writtenAuditId, "必须实际执行审计 INSERT");
        assert.equal((await observer`SELECT id FROM audit_logs WHERE action=${PTY_CHECKPOINT_ACTION}
          AND resource_id=${jobId}`).length, 0, "其他连接不得读到超时回执");
      } finally {
        writeBegin.mock.restore();
        writeClock.mock.restore();
        observer.release();
      }
      assert.equal(await sealPtyCheckpoint(tx,input),true);
      assert.ok(reads>=2);
      assert.equal(await sealPtyCheckpoint(tx,input),false,"one seal per original Job");
      assert.equal(await readPtyCheckpoint(tx,input),null,"capture is not old-owner cleanup");
      // Actual lifecycle terminal writers, not hand-authored successful cleanup.
      await db.begin(async raw=>{
        const locked=raw as unknown as typeof tx;
        assert.ok(await createSqlJobLifecycleApplication(locked).failExecution(jobId,PTY));
        assert.ok(await settleAttemptTerminal(locked,jobId,"failed",{reason:"transport"},PTY));
      });
      assert.equal(await readPtyCheckpointMaterial(tx,input),null,"terminal label alone is not cleanup");
      assert.equal(await destroyObservedRuntime(tx,{destroy:async()=>{throw new Error("destroy failed");}},{jobId,attemptId,sandboxId}),false);
      assert.equal(await readPtyCheckpointMaterial(tx,input),null,"failed cleanup cannot read restore material");
      assert.equal(await destroyObservedRuntime(tx,{destroy:async()=>{}},{jobId,attemptId,sandboxId}),true);
      await db`UPDATE job_attempt_effects SET resource_identity_json=${db.json({job_id:jobId,attempt_id:attemptId,shared_assets_generation:randomUUID()})} WHERE id=${originalProvision.id}`;
      assert.equal(await readPtyCheckpointMaterial(tx,input),null,"sandbox cleanup does not prove asset generation cleanup");
      await db`UPDATE job_attempt_effects SET resource_identity_json=${db.json(originalProvision.resource_identity_json)} WHERE id=${originalProvision.id}`;
      const manifest=await readPtyCheckpoint(tx,input);
      assert.ok(manifest);
      assert.equal(manifest.session_id,sessionId);
      assert.equal(manifest.files[0]?.path,"notes.txt");
      const material=await readPtyCheckpointMaterial(tx,input);
      assert.ok(material);
      assert.equal(material.nativeSession.sessionId,sessionId);
      assert.match(material.nativeSession.content,/The note is present/);
      assert.equal((await material.readFile(manifest.files[0]!)).toString(),bytes.toString());
      const { materializePtyCheckpoint }=await import("./pty-checkpoint-restore.js");
      const restored=await materializePtyCheckpoint(material);
      assert.ok(restored,"actual sealed and cleaned material must reach the in-memory restore boundary");
      const { controlInputDigest }=await import("../event-ingestion/control-receipt.js");
      assert.equal(restored.manifestSha256,controlInputDigest(manifest));
      assert.deepEqual(restored.session,material.nativeSession);
      assert.deepEqual(restored.files.map(file=>({path:file.path,mode:file.mode,bytes:file.bytes})),[{path:"notes.txt",mode:0o600,bytes}]);
      await assert.rejects(material.readFile({...manifest.files[0]!,path:"foreign.txt"}),/PTY_CHECKPOINT_FILE_NOT_BOUND/);
      // Exercise the existing real Linux destination validation with the new
      // private checkpoint store; this is not a Dispatcher launch or an approval.
      if(process.platform!=="win32") {
        const dest=join(root,"restored");
        await mkdir(dest);
        const newHost={
          run:async(command:string)=>{
            const out=spawnSync("/bin/sh",["-c",command.replaceAll("/workspace",dest)],{encoding:"utf8",timeout:5000});
            return {exitCode:out.status??1,stdout:out.stdout,stderr:out.stderr};
          },
          uploadFile:async(content:Buffer,file:string)=>writeFile(file.replace("/workspace",dest),content),
        } as unknown as import("@deepsonar/runtime-sandbox").RuntimeHost;
        await restoreVerifiedCheckpointFiles(newHost,material.manifest.files,material.readFile);
        assert.equal((await readFile(join(dest,"notes.txt"))).toString(),bytes.toString());
        assert.equal((await lstat(join(dest,"notes.txt"))).mode&0o777,0o600);
      }
      const { readRecoveryFacts }=await import("./auto-recovery.js");
      assert.equal((await readRecoveryFacts(tx,jobId))?.checkpointVerified,true);
      const { requeuePtyRecovery }=await import("../job-control/rerun.js");
      assert.equal((await requeuePtyRecovery(tx,jobId,attemptId)).kind,"not_resumable","no execution authorization from checkpoint alone");
      const file=join(root,"jobs",jobId,"attempts",attemptId,"pty-checkpoints",manifest.checkpoint_id,manifest.files[0]!.sha256);
      if(process.platform!=="win32"){
        const alias=join(root,"checkpoint-hardlink");
        await link(file,alias);
        await assert.rejects(material.readFile(manifest.files[0]!),/PTY_CHECKPOINT_BYTES_INVALID/);
        assert.equal(await readPtyCheckpoint(tx,input),null);
        await unlink(alias);
        assert.ok(await readPtyCheckpoint(tx,input));
      }
      await writeFile(file,"tampered");
      assert.equal(await materializePtyCheckpoint(material),null,"changed private bytes cannot produce restore material");
      await assert.rejects(material.readFile(manifest.files[0]!),/PTY_CHECKPOINT_BYTES_INVALID/);
      assert.equal(await readPtyCheckpoint(tx,input),null);
      assert.equal((await db`SELECT id FROM audit_logs WHERE action=${PTY_CHECKPOINT_ACTION} AND resource_id=${jobId}`).length,1);
      assert.equal((await db`SELECT status FROM jobs WHERE id=${jobId}`)[0].status,"failed");
      assert.equal((await db`SELECT replay_policy FROM job_attempts WHERE id=${attemptId}`)[0].replay_policy,"never");

      await t.test("内部只读后继只消费一次，并重验清理、授权、预算和取消", async () => {
        const { NATIVE_PLATFORM_STATUS_SUMMARY: type } = await import("./replay-licence.js");
        const { enqueueNativeStatusSummary, prepareNativeStatusSummaryRecovery, consumeNativeStatusSummaryRecovery, canStartNativeStatusSummary } =
          await import("./native-status-recovery.js");
        const { revokePtyContinuationConsent } = await import("./pty-continuation-consent.js");
        const { ensureGatewayRequestBudget } = await import("../../gateway-request-policy.js");
        const lifecycle = createSqlJobLifecycleApplication(tx);
        async function firstAttempt() {
          const jobId = await enqueueNativeStatusSummary(tx, {
            projectId: seed.projectId, canvasId: seed.canvasId, actorId, timeoutSec: 60,
            snapshot: { ...snapshot, name: type, role_kind: "system", platform_tools: [], skills: [], commands: [],
              mcps: [], subagents: [], pi_extensions: [], env_keys: [], env_vars: {}, config_files: [] },
          });
          const sandboxId = `internal-summary-${randomUUID()}`;
          const sessionId = randomUUID();
          const attemptId = String((await createAttempt(tx, jobId)).id);
          const firstDeadline = new Date(Date.now() + 180_000);
          await db`UPDATE jobs SET status='running',sandbox_id=${sandboxId},execution_deadline_at=${firstDeadline} WHERE id=${jobId}`;
          await db`UPDATE job_execution_clocks SET budget_ms=60000,used_ms=1100,attempt_id=${attemptId} WHERE job_id=${jobId}`;
          const [created] = await db`SELECT agent_snapshot_json FROM jobs WHERE id=${jobId}`;
          await ensureGatewayRequestBudget(tx, jobId, created!.agent_snapshot_json);
          await beginEffect(tx, attemptId, { kind: "provision", effectId: "provision:1",
            resourceIdentity: { job_id: jobId, attempt_id: attemptId, shared_assets_generation: null }, intent: { network: "restricted" } });
          await settleEffect(tx, attemptId, "provision:1", { status: "settled", outcome: { sandbox_id: sandboxId } });
          await updateAttemptResource(tx, attemptId, { sandboxId });
          await updateAttemptSession(tx, attemptId, { sessionId });
          await beginEffect(tx, attemptId, { kind: "agent_run", effectId: "agent_run:1", resourceIdentity: { sandbox_id: sandboxId } });
          await recordRuntimeProcessEvidence(tx, { jobId, attemptId, sandboxId }, {
            process_sequence: 1, process_id: "native-summary-pty", diagnostic: { source: "opensandbox_pty", phase: "stream",
              termination: "transport_error", host_kill_requested: false, close_requested: false },
          } as Parameters<typeof recordRuntimeProcessEvidence>[2]);
          assert.ok(await sealPtyCheckpoint(tx, { ...input, jobId, attemptId, sandboxId, sessionId,
            host: { ...host, run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }) },
            readSession: async () => ({ cli: "pi", sessionId, artifacts: [{ name: "main.jsonl", sourcePath: "fixture",
              kind: "main", content: native.replaceAll(input.sessionId, sessionId) }] }),
          }));
          await db.begin(async raw => {
            const write = raw as unknown as typeof tx;
            assert.ok(await createSqlJobLifecycleApplication(write).failExecution(jobId, PTY));
            assert.ok(await settleAttemptTerminal(write, jobId, "failed", { reason: "transport" }, PTY));
          });
          return { jobId, attemptId, sandboxId, sessionId, firstDeadline };
        }

        const owner = await firstAttempt();
        assert.equal(await prepareNativeStatusSummaryRecovery(tx, owner.jobId), false);
        assert.equal(await destroyObservedRuntime(tx, { destroy: async () => { throw new Error("cleanup failed"); } }, owner), false);
        assert.equal(await prepareNativeStatusSummaryRecovery(tx, owner.jobId), false);
        assert.ok(await destroyObservedRuntime(tx, { destroy: async () => {} }, owner));
        assert.deepEqual((await Promise.all([prepareNativeStatusSummaryRecovery(tx, owner.jobId),
          prepareNativeStatusSummaryRecovery(tx, owner.jobId)])).sort(), [false, true]);
        assert.ok(await lifecycle.claimPendingJob(owner.jobId));
        const next = String((await createAttempt(tx, owner.jobId)).id);
        assert.equal(await readPtyCheckpointMaterial(tx, owner), null);
        assert.equal(await consumeNativeStatusSummaryRecovery(tx, owner.jobId, randomUUID()), null);
        const grants = await Promise.all([consumeNativeStatusSummaryRecovery(tx, owner.jobId, next),
          consumeNativeStatusSummaryRecovery(tx, owner.jobId, next)]);
        assert.equal(grants.filter(Boolean).length, 1);
        const grant = grants.find(Boolean)!;
        assert.equal(grant.session.sessionId, owner.sessionId);
        assert.equal(grant.deadline, owner.firstDeadline.toISOString());
        assert.equal(grant.remainingMs, 58900);
        assert.equal(await canStartNativeStatusSummary(tx, owner.jobId, next, grant), true);
        assert.equal(await canStartNativeStatusSummary(tx, owner.jobId, next, { ...grant }), false);
        assert.equal(await consumeNativeStatusSummaryRecovery(tx, owner.jobId, next), null);

        const { lockCurrentProvisioningAttempt, lockProvisioningAttemptOwner } =
          await import("../job-control/human-continuation-dispatch.js");
        const { markEffectUnknown } = await import("../job-attempt/application.js");
        const { canAdmitNativeSummaryRequest } = await import("../../gateway-recovery-admission.js");
        const { lockContinuationBudget } = await import("../job-control/continuation-budget.js");
        const canAdmitModelRequest = () => db.begin(async raw => {
          const write = raw as unknown as typeof tx;
          await lockContinuationBudget(write, owner.jobId);
          return canAdmitNativeSummaryRequest(write, type, owner.jobId, next);
        });
        await db`UPDATE jobs SET status='running',lease_expires_at=now()+interval '1 minute' WHERE id=${owner.jobId}`;
        assert.ok(await canAdmitModelRequest());
        await db`UPDATE jobs SET status='provisioning' WHERE id=${owner.jobId}`;
        await beginEffect(tx, next, { kind: "provision", effectId: "provision:2" });
        await db.begin(raw => revokePtyContinuationConsent(raw as unknown as typeof tx, owner.jobId, seed.projectId));
        await db.begin(async raw => {
          const write = raw as unknown as typeof tx;
          await assert.rejects(lockCurrentProvisioningAttempt(write, owner.jobId, next, "provision.effect_pending", { resume: grant }),
            /PTY_RECOVERY_EXECUTION_UNAUTHORIZED/u);
          await assert.rejects(lockProvisioningAttemptOwner(write, owner.jobId, owner.attemptId, "provision.effect_pending"),
            /stale_attempt/u);
          await lockProvisioningAttemptOwner(write, owner.jobId, next, "provision.effect_pending");
          await markEffectUnknown(write, next, "provision:2", new Error("沙箱创建结果未知"));
        });
        assert.equal((await db`SELECT status FROM job_attempt_effects WHERE attempt_id=${next} AND effect_id='provision:2'`)[0]?.status, "unknown");
        await db`UPDATE jobs SET status='running' WHERE id=${owner.jobId}`;
        assert.equal(await canAdmitModelRequest(), false);

        for (const blocker of ["revoked", "cancelled", "budget"] as const) {
          const blocked = await firstAttempt();
          assert.ok(await destroyObservedRuntime(tx, { destroy: async () => {} }, blocked));
          assert.ok(await prepareNativeStatusSummaryRecovery(tx, blocked.jobId));
          assert.ok(await lifecycle.claimPendingJob(blocked.jobId));
          const attempt = await createAttempt(tx, blocked.jobId);
          if (blocker === "revoked") await db.begin(raw =>
            revokePtyContinuationConsent(raw as unknown as typeof tx, blocked.jobId, seed.projectId));
          if (blocker === "cancelled") await lifecycle.cancelJob(blocked.jobId, "测试取消");
          if (blocker === "budget") await db`UPDATE job_execution_clocks SET used_ms=budget_ms WHERE job_id=${blocked.jobId}`;
          assert.equal(await consumeNativeStatusSummaryRecovery(tx, blocked.jobId, String(attempt.id)), null, blocker);
        }

        await db.unsafe(`
          CREATE FUNCTION test_pause_native_consume() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.action = 'job.native_status_summary_resume_consumed' THEN
              PERFORM pg_advisory_xact_lock(1181002);
            END IF;
            RETURN NEW;
          END; $$;
          CREATE TRIGGER test_pause_native_consume BEFORE INSERT ON audit_logs
          FOR EACH ROW EXECUTE FUNCTION test_pause_native_consume();
        `);
        async function waitForLock(waiter: string) {
          for (let retry = 0; retry < 150; retry++) {
            const [blocked] = await db`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
              AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE ${`%${waiter}%`}`;
            if (blocked) return;
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          throw new Error(`未观察到并发连接等锁 ${waiter}`);
        }
        for (const mutation of ["撤销", "归档"]) {
          for (const first of ["消费", mutation]) {
            const source = await firstAttempt();
            assert.ok(await destroyObservedRuntime(tx, { destroy: async () => {} }, source));
            assert.ok(await prepareNativeStatusSummaryRecovery(tx, source.jobId));
            assert.ok(await lifecycle.claimPendingJob(source.jobId));
            const target = String((await createAttempt(tx, source.jobId)).id);
            let signalReady!: () => void, releaseLock!: () => void;
            const reached = new Promise<void>(resolve => { signalReady = resolve; });
            const release = new Promise<void>(resolve => { releaseLock = resolve; });
            const mutate = (pause: boolean) => db.begin(async raw => {
              const write = raw as unknown as typeof tx;
              if (mutation === "撤销") await revokePtyContinuationConsent(write, source.jobId, seed.projectId);
              else await write`UPDATE projects SET status='archived' WHERE id=${seed.projectId}`;
              if (pause) {
                signalReady();
                await release;
              }
            });
            const hold = first === "消费" ? db.begin(async raw => {
              await raw`SELECT pg_advisory_xact_lock(1181002)`;
              signalReady();
              await release;
            }) : mutate(true);
            await reached;
            const consume = consumeNativeStatusSummaryRecovery(tx, source.jobId, target);
            let competing;
            try {
              if (first === "消费") {
                await waitForLock("INSERT INTO audit_logs");
                competing = mutate(false);
                await waitForLock(mutation === "撤销" ? "AND project_id=" : "UPDATE projects SET status='archived'");
              } else {
                await waitForLock(mutation === "撤销" ? "budget_execution_job_id FROM jobs" : "SELECT status FROM projects");
              }
            } finally {
              releaseLock();
              await Promise.allSettled([hold, consume, competing]);
            }
            assert.equal(Boolean(await consume), first === "消费", `${first}先提交`);
            await hold;
            await competing;
            const [published] = await db`SELECT COUNT(*)::int AS n FROM audit_logs
              WHERE resource_id=${source.jobId} AND action='job.native_status_summary_resume_consumed'`;
            assert.equal(published?.n, first === "消费" ? 1 : 0);
            if (mutation === "归档") await db`UPDATE projects SET status='active' WHERE id=${seed.projectId}`;
          }
        }
      });
    });
  } finally {Reflect.set(config.storage,"blobDir",old);await rm(root,{recursive:true,force:true});}
});
