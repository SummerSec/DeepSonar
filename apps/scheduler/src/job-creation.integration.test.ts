import assert from "node:assert/strict";
import test from "node:test";
import { persistPreparedJob } from "./job-creation.js";
import { withKnowledgeDatabase, seedKnowledgeJob } from "./domains/project-knowledge/test-support.js";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";
import { freezeAgentRuntimeProfile } from "./agent-runtime-profile.js";

if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
test("prepared Job creation joins caller transaction and freezes Scheduler assignment", async () => {
  await withKnowledgeDatabase(async (db) => {
    const seed = await seedKnowledgeJob(db);
    const snapshot = { runtime_image: { image_key: "deepsonar-base" }, shared_assets: [], platform_tools: ["mark_job_done"] } as unknown as AgentRuntimeSnapshot;
    await assert.rejects(db.begin(async (raw) => {
      const result = await persistPreparedJob(raw as unknown as typeof db,
        { projectId: seed.projectId, canvasId: seed.canvasId, type: "explore" },
        { snapshot, payload: {}, priority: 0 });
      assert.equal(result.created.project_id, seed.projectId);
      throw new Error("fixture rollback");
    }), /fixture rollback/);
    assert.equal((await db`SELECT id FROM jobs WHERE project_id=${seed.projectId}`).length, 1);
  });
});

test("knowledge Pi Jobs remove business extension launches while preserving the provider model route", async () => {
  await withKnowledgeDatabase(async db => {
    const seed = await seedKnowledgeJob(db);
    const snapshot = { agent_cli: "pi", model: "model", pi_provider: "route", reasoning: null, context_window_tokens: null,
      runtime_image: { image_key: "deepsonar-base" }, shared_assets: [], platform_tools: ["mark_job_done"],
      settings_config_json: { providers: { route: { baseUrl: "https://gateway.invalid", api: "openai-responses", models: [{ id: "model" }] },
        alternate: { baseUrl: "https://alternate.invalid", api: "openai-responses", models: [{ id: "model" }] } } },
      config_files: [{ path: ".pi/agent/extensions/business.ts", content: "business-only execution" }],
      pi_extensions: [{ id: "business", package: "business", version: "1", integrity: "sha256:business" }],
      runtime_profile: freezeAgentRuntimeProfile({ schema: "deepsonar.agent-runtime-profile/v1", profile_version: 1,
        agent_cli: "pi", provider_ref: null, model_ref: "model", reasoning_effort: null, context_window_tokens: null,
        extensions: [{ id: "business", version: "1", integrity: "sha256:business" }], system_prompt_ref: null, env_refs: [],
        native_options: { pi: { model: "model", provider: "route", extensions: ["business"], observational_memory: null }, dsh: null },
        resolution_order: ["global", "project", "role", "task", "job"] }),
    } as unknown as AgentRuntimeSnapshot;
    const { snapshotWithKnobs: actual } = await persistPreparedJob(db,
      { projectId: seed.projectId, canvasId: seed.canvasId, type: "analyze" },
      { snapshot, payload: {}, priority: 0, assignment: {
        work_id: "fixture", stage: "maker", inputs: [], governance_hash: "a".repeat(64), source_mode: "project_collection",
      } });
    assert.deepEqual(actual.pi_extensions, []);
    assert.deepEqual(actual.runtime_profile.native_options.pi!.extensions, []);
    assert.equal(actual.runtime_profile.native_options.pi!.observational_memory, null);
    assert.equal(actual.runtime_profile.native_options.pi!.provider, "route");
    assert.ok(!JSON.stringify(actual.agent_runtime_launch).includes("business"));
    assert.deepEqual(actual.config_files.map(file => file.path), [".pi/agent/models.json"]);
    assert.ok(!JSON.stringify(actual.config_files).includes("business"));
    assert.ok(JSON.stringify(actual.config_files).includes("model"));
  });
});

test("trial creation strips answer and external capability channels without granting missing tools", async () => {
  await withKnowledgeDatabase(async db => {
    const seed = await seedKnowledgeJob(db);
    const snapshot = { runtime_image: { image_key: "deepsonar-base" }, shared_assets: [],
      agent_cli: "pi", model: null, reasoning: null, context_window_tokens: null,
      settings_config_json: { providers: { anthropic: { baseUrl: "https://api.anthropic.com", api: "anthropic-messages", models: [{ id: "model" }] } }, hooks: { prompt: "private grading answer" } },
      config_files: [{ path: ".pi/agent/skills/private/SKILL.md", content: "private grading answer" }],
      env_vars: { NODE_OPTIONS: "--import business" }, env_keys: ["BUSINESS_PROMPT"],
      pi_extensions: [{ id: "private-extension" }],
      runtime_profile: freezeAgentRuntimeProfile({ schema: "deepsonar.agent-runtime-profile/v1", profile_version: 1,
        agent_cli: "pi", provider_ref: null, model_ref: null, reasoning_effort: null, context_window_tokens: null,
        extensions: [], system_prompt_ref: null, env_refs: [],
        native_options: { pi: { model: null, provider: null, extensions: [], observational_memory: null }, dsh: null },
        resolution_order: ["global", "project", "role", "task", "job"] }),
      network_policy: { allow_egress: true }, instructions_markdown: "private grading answer",
      skills: [{ name: "private-answer" }], commands: ["private"], mcps: ["private"], subagents: ["private"],
      platform_tools: ["mark_job_done", "read_knowledge_input", "graph_query", "pull_skill", "publish_shared_asset"],
      job_skill_catalog: { project_id: seed.projectId, sources: [{ name: "private" }] },
    } as unknown as AgentRuntimeSnapshot;
    const { snapshotWithKnobs: actual } = await persistPreparedJob(db,
      { projectId: seed.projectId, canvasId: seed.canvasId, type: "test" },
      { snapshot, payload: {}, priority: 0, assignment: {
        work_id: "fixture", stage: "trial", inputs: [], governance_hash: "a".repeat(64),
      } });
    assert.deepEqual(actual.network_policy, { allow_egress: false });
    assert.deepEqual(actual.skills, []);
    assert.deepEqual(actual.mcps, []);
    assert.deepEqual(actual.env_vars, {});
    assert.deepEqual(actual.env_keys, []);
    assert.deepEqual(actual.pi_extensions, []);
    assert.deepEqual(actual.runtime_profile.extensions, []);
    assert.ok(!JSON.stringify(actual.config_files).includes("private"));
    assert.ok(!JSON.stringify(actual.settings_config_json).includes("hooks"));
    assert.ok(JSON.stringify(actual.config_files).includes("anthropic-messages"), "provider connection materialization is retained");
    assert.equal(actual.instructions_markdown, null);
    assert.deepEqual(actual.platform_tools, ["mark_job_done", "read_knowledge_input", "publish_shared_asset"]);
    assert.deepEqual(actual.job_skill_catalog.sources, []);
    assert.deepEqual(actual.project_knowledge_catalog?.entries, []);
  });
});


test("#1181 real Job creation freezes a non-authorizing type policy, ignoring proposed permission", async () => {
  await withKnowledgeDatabase(async db => {
    const seed = await seedKnowledgeJob(db);
    const { freezeJobRuntimeConfiguration } = await import("./job-runtime-freeze.js");
    const { createAttempt } = await import("./domains/job-attempt/application.js");
    const { readFrozenJobReplayPolicy } = await import("./domains/job-lifecycle/replay-licence.js");
    for (const type of ["explore", "review", "audit", "custom"]) {
      const forged = { v: 1, job_type: type, type_ceiling: "once", replay_policy: "safe" };
      const snapshot = { runtime_image: { image_key: "deepsonar-base" }, shared_assets: [],
        platform_tools: ["mark_job_done"], job_replay_policy: forged } as unknown as AgentRuntimeSnapshot;
      const input = { projectId: seed.projectId, canvasId: seed.canvasId, type };
      const result = await db.begin(raw => persistPreparedJob(raw as unknown as typeof db, input,
        { snapshot, payload: { job_replay_policy: forged, replay_policy: "safe" }, priority: 0 }));
      const [job] = await db`SELECT agent_snapshot_json FROM jobs WHERE id=${result.created.id}`;
      const expected = { v: 1, job_type: type, type_ceiling: ["explore", "review"].includes(type) ? "once" : "never", replay_policy: "never" };
      assert.deepEqual(readFrozenJobReplayPolicy(job.agent_snapshot_json, type), expected);
      assert.deepEqual(job.agent_snapshot_json.job_replay_policy, expected);
      const attempt = await db.begin(raw => createAttempt(raw as unknown as typeof import("./db.js").sql, String(result.created.id)));
      assert.equal(attempt.replay_policy, "never");
      const legacy = await freezeJobRuntimeConfiguration(db, input, snapshot, { snapshot: {} });
      assert.equal(legacy.snapshotWithKnobs.job_replay_policy, undefined, "legacy rerun cannot acquire a creation declaration");
      const existing = await freezeJobRuntimeConfiguration(db, input, snapshot, { snapshot: job.agent_snapshot_json });
      assert.deepEqual(existing.snapshotWithKnobs.job_replay_policy, expected);
    }
  });
});

test("#1181 explicit operator consent is bound to creation, not payload or type", async () => {
  await withKnowledgeDatabase(async db => {
    const seed = await seedKnowledgeJob(db);
    const { randomUUID } = await import("node:crypto");
    const { readPtyContinuationConsent, revokePtyContinuationConsent, ptyConsentActorId,
      PTY_CONSENT_ACTION, PTY_CONSENT_REVOKED } = await import("./domains/job-lifecycle/pty-continuation-consent.js");
    const { createAttempt } = await import("./domains/job-attempt/application.js");
    const actorId = randomUUID();
    await db`INSERT INTO users(id,username,password_hash,password_salt,role,status)
      VALUES(${actorId},'pty-fixture-admin','fixture-hash','fixture-salt','admin','active')`;
    const actor = {type:"user" as const,id:actorId,name:"fixture",role:"admin" as const,projectId:null,scopes:["admin"]};
    assert.equal(ptyConsentActorId(actor,seed.projectId),actorId);
    assert.equal(ptyConsentActorId({...actor,type:"api_token"},seed.projectId),null);
    assert.equal(ptyConsentActorId({...actor,type:"internal"},seed.projectId),null);
    assert.equal(ptyConsentActorId({...actor,role:"operator"},seed.projectId),null);
    assert.equal(ptyConsentActorId({...actor,projectId:randomUUID()},seed.projectId),null);
    const { freezeAgentCliRuntime, requireAgentCliRuntimeAdapter } = await import("@deepsonar/runtime-sandbox");
    const pi = freezeAgentCliRuntime(requireAgentCliRuntimeAdapter("pi"));
    const dsh = freezeAgentCliRuntime(requireAgentCliRuntimeAdapter("dsh"));
    const snapshot = {runtime_image:{image_key:"deepsonar-base"},shared_assets:[],
      platform_tools:["mark_job_done"],network_policy:{allow_egress:false},
      agent_cli:"pi",agent_runtime:pi} as unknown as AgentRuntimeSnapshot;
    const input = {projectId:seed.projectId,canvasId:seed.canvasId,type:"explore"};
    const payload = {network_policy:{allow_egress:false},marker:"original"};
    const create = (actorUserId?:string, type="explore", extra:Record<string,unknown>={},
      candidateSnapshot:AgentRuntimeSnapshot=snapshot) =>
      db.begin(raw=>persistPreparedJob(raw as unknown as typeof db,
        {...input,type,...(actorUserId===undefined?{}:{ptyContinuationConsentActorId:actorUserId})},
        {snapshot:candidateSnapshot,payload:{...payload,...extra},priority:0}));
    const normal = await create(undefined,"explore",{pty_continuation:"checkpoint_once",actor_user_id:actorId});
    assert.equal(await readPtyContinuationConsent(db,String(normal.created.id)),null);
    const baselineCount = (await db`SELECT id FROM jobs WHERE project_id=${seed.projectId}`).length;
    for(const [id,type,extra] of [[randomUUID(),"explore",{}],[actorId,"audit",{}],
      [actorId,"explore",{network_policy:{allow_egress:true}}],[actorId,"explore",{import_origin:{source_job_id:randomUUID()}}],
      [actorId,"explore",{runtime_evidence:{}}],[actorId,"explore",{dispatched_prompt:"forged"}],
      [actorId,"explore",{runtime_activity:{}}]] as const) {
      await assert.rejects(create(id,type,extra),/PTY_CONTINUATION_CONSENT_DENIED/u);
      assert.equal((await db`SELECT id FROM jobs WHERE project_id=${seed.projectId}`).length,baselineCount);
    }
    // A type candidate and valid operator cannot grant consent for a missing,
    // stale or unsupported persistent-session adapter, or an unproved asset
    // volume lifecycle. These are real creation
    // transaction rollbacks, not just direct calls to a predicate.
    for(const override of [
      {agent_cli:undefined},
      {agent_runtime:undefined},
      {agent_cli:"dsh",agent_runtime:dsh},
      {agent_cli:"unknown"},
      {agent_runtime:{...pi,adapter_id:"claude-code"}},
      {agent_runtime:{...pi,adapter_version:"0.0.0"}},
      {agent_runtime:{...pi,capabilities:{...pi.capabilities,sessionCapture:false}}},
      {agent_runtime:{...pi,capabilities:undefined}},
      {shared_assets:undefined},
      {shared_assets:null},
      {shared_assets:[{id:randomUUID()}]},
    ]) {
      await assert.rejects(create(actorId,"explore",{},{
        ...snapshot,...override,
      } as unknown as AgentRuntimeSnapshot),/PTY_CONTINUATION_CONSENT_DENIED/u);
      assert.equal((await db`SELECT id FROM jobs WHERE project_id=${seed.projectId}`).length,baselineCount);
      assert.equal((await db`SELECT id FROM audit_logs WHERE action=${PTY_CONSENT_ACTION} AND project_id=${seed.projectId}`).length,0);
    }
    const {created} = await create(actorId);
    const jobId=String(created.id);
    const grant=await readPtyContinuationConsent(db,jobId);
    assert.ok(grant);
    assert.equal(grant.actor_user_id,actorId);
    assert.equal(grant.max_continuations,1);
    assert.equal(grant.mode,"checkpoint_once");
    assert.equal(grant.job_id,jobId);
    const [stored]=await db`SELECT agent_snapshot_json FROM jobs WHERE id=${jobId}`;
    assert.equal(stored.agent_snapshot_json.job_replay_policy.replay_policy,"never");
    // Even a reserved projection is not valid before the first real Attempt.
    await db`UPDATE jobs SET payload_json=payload_json || '{"runtime_evidence":{}}' WHERE id=${jobId}`;
    assert.equal(await readPtyContinuationConsent(db,jobId),null);
    await db`UPDATE jobs SET payload_json=${db.json(payload)} WHERE id=${jobId}`;
    const attempt=await db.begin(raw=>createAttempt(raw as unknown as typeof import("./db.js").sql,jobId));
    assert.equal(attempt.replay_policy,"never");
    assert.ok(await readPtyContinuationConsent(db,jobId));

    // Exercise the same production writers used by executor-real, not just
    // a creation fixture that never receives execution diagnostics.
    const { createJobRuntimeContext, persistJobRuntimeContext, persistJobDispatchEvidence } =
      await import("./domains/context/index.js");
    const { createToolCallActivityRecorder } = await import("./domains/job-lifecycle/tool-call-activity.js");
    const context=createJobRuntimeContext({attemptId:String(attempt.id),adapterId:"pi",adapterVersion:pi.adapter_version,
      runtimeIdentity:"sha256:"+"a".repeat(64),compactionPolicy:"automatic",initialInput:"original"});
    await db`UPDATE jobs SET status='running' WHERE id=${jobId}`;
    await persistJobRuntimeContext(db,jobId,context);
    assert.deepEqual(await readPtyContinuationConsent(db,jobId),grant);
    await persistJobDispatchEvidence(db,jobId,{runtime_evidence:{context},dispatched_prompt:"original prompt"});
    assert.deepEqual(await readPtyContinuationConsent(db,jobId),grant);
    const writes: Promise<unknown>[]=[];
    const tag=db as unknown as (strings:TemplateStringsArray,...values:unknown[])=>Promise<unknown>;
    const tracked=Object.assign((strings:TemplateStringsArray,...values:unknown[])=>{
      const write=tag(strings,...values); writes.push(write); return write;
    },{json:db.json}) as unknown as typeof import("./db.js").sql;
    const record=createToolCallActivityRecorder({db:tracked,jobId,emit:()=>undefined,scrub:name=>name});
    record("started","read","fixture-call"); record("completed","read","fixture-call");
    await Promise.all(writes);
    const [projected]=await db`SELECT payload_json FROM jobs WHERE id=${jobId}`;
    assert.equal(projected.payload_json.runtime_activity.phase,"completed");
    assert.equal(projected.payload_json.dispatched_prompt,"original prompt");
    assert.deepEqual(await readPtyContinuationConsent(db,jobId),grant);
    await db`UPDATE jobs SET payload_json=payload_json || '{"intent":{"runtime_evidence":{"changed":true}}}' WHERE id=${jobId}`;
    assert.equal(await readPtyContinuationConsent(db,jobId),null,"nested inputs are not excluded");
    await db`UPDATE jobs SET payload_json=${db.json(projected.payload_json)} WHERE id=${jobId}`;
    assert.deepEqual(await readPtyContinuationConsent(db,jobId),grant);
    await db`UPDATE jobs SET payload_json=payload_json || '{"marker":"changed"}' WHERE id=${jobId}`;
    assert.equal(await readPtyContinuationConsent(db,jobId),null);
    await db`UPDATE jobs SET payload_json=${db.json(payload)} WHERE id=${jobId}`;
    assert.ok(await readPtyContinuationConsent(db,jobId));
    await db`UPDATE users SET status='disabled' WHERE id=${actorId}`;
    assert.equal(await readPtyContinuationConsent(db,jobId),null);
    await db`UPDATE users SET status='active' WHERE id=${actorId}`;
    await db.begin(raw=>revokePtyContinuationConsent(raw as unknown as typeof db,jobId,seed.projectId));
    assert.equal(await readPtyContinuationConsent(db,jobId),null);
    const actions=await db`SELECT action FROM audit_logs WHERE resource_type='job' AND resource_id=${jobId} ORDER BY id`;
    assert.deepEqual(actions.map(row=>row.action),[PTY_CONSENT_ACTION,PTY_CONSENT_REVOKED]);
    const before=(await db`SELECT id FROM jobs WHERE project_id=${seed.projectId}`).length;
    await assert.rejects(db.begin(async raw=>{
      await persistPreparedJob(raw as unknown as typeof db,{...input,ptyContinuationConsentActorId:actorId},
        {snapshot,payload,priority:0});
      throw new Error("fixture rollback");
    }),/fixture rollback/u);
    assert.equal((await db`SELECT id FROM jobs WHERE project_id=${seed.projectId}`).length,before);
    assert.equal((await db`SELECT id FROM audit_logs WHERE action=${PTY_CONSENT_ACTION} AND project_id=${seed.projectId}`).length,1);
  });
});
