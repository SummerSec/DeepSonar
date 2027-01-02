import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import postgres from "postgres";

const databaseUrl = process.env.TEST_DATABASE_URL;

describe("waiting list and #1918 canvas wait attribution", { skip: !databaseUrl }, () => {
  const databaseName = `waiting_list_${process.pid}_${Date.now()}`;
  let admin: ReturnType<typeof postgres> | undefined;
  let sql: typeof import("../../db.js").sql;
  let created = false;

  before(async () => {
    const adminUrl = new URL(databaseUrl!);
    adminUrl.pathname = "/postgres";
    admin = postgres(adminUrl.toString(), { max: 1 });
    await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
    created = true;
    const url = new URL(databaseUrl!);
    url.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = url.toString();
    process.env.AGENT_MODE = "fake";
    const db = await import("../../db.js");
    sql = db.sql;
    await db.migrate();
  });

  after(async () => {
    if (sql) await sql.end({ timeout: 5 }).catch(() => undefined);
    if (created && admin) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
    if (admin) await admin.end();
  });

  test("waiting Job list and detail share current wait ownership and unresolved-effect advice", async () => {
    const [{ default: Fastify }, { registerJobControlRoutes }, { createAttempt }] = await Promise.all([
      import("fastify"),
      import("./routes.js"),
      import("../job-attempt/application.js"),
    ]);
    const app = Fastify();
    let restricted: string | null = null;
    app.addHook("onRequest", async req => {
      if (restricted) req.actor = { type: "user", id: "viewer", name: "viewer", scopes: ["tasks:read"], projectId: restricted };
    });
    app.addHook("preHandler", (await import("../../project-scope-hook.js")).projectScopeHook);
    registerJobControlRoutes(app);
    await app.ready();
    try {
      const projectId = randomUUID();
      const canvasId = randomUUID();
      await sql`INSERT INTO projects(id,name) VALUES(${projectId},'waiting list test')`;
      await sql`INSERT INTO canvases(id,project_id,title) VALUES(${canvasId},${projectId},'waiting')`;
      const waiting: string[] = [];
      for (const kind of ["credential", "business_decision", "authorization"]) {
        const jobId = randomUUID();
        waiting.push(jobId);
        await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,started_at,lease_expires_at)
          VALUES(${jobId},${projectId},${canvasId},'hub_reason','waiting_human',${sql.json({ name: "hub_reason" })},now(),now()+interval '1 hour')`;
        const attempt = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, jobId));
        // A persisted historical request remains readable without rewriting its payload.
        await sql`INSERT INTO events(job_id,attempt_id,event_id,job_seq,type,payload_json)
          VALUES(${jobId},${String(attempt.id)},${randomUUID()},1,'human',${sql.json({
            reason: "需要获准测试条件后再继续执行。", subject: { type: "platform_blocker", kind },
          })})`;
        if (kind === "authorization") {
          await sql`INSERT INTO job_attempt_effects(job_id,attempt_id,effect_id,effect_kind,status)
            VALUES(${jobId},${String(attempt.id)},'external-unknown','agent_run','unknown')`;
        }
      }
      const pendingId = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
        VALUES(${pendingId},${projectId},${canvasId},'audit','pending',${sql.json({ name: "audit" })})`;
      const target = randomUUID();
      await sql`INSERT INTO canvas_nodes(id,canvas_id,job_id,node_type,title,verification_status) VALUES
        (${target},${canvasId},${pendingId},'job','target',NULL),
        (gen_random_uuid(),${canvasId},${pendingId},'fact','evidence','unverified')`;
      const pendingDetail = await app.inject({ method: "GET", url: `/jobs/${pendingId}` });
      assert.equal(pendingDetail.json().job.target_node_id, target);
      const listed = await app.inject({ method: "GET", url: `/jobs?canvas_id=${canvasId}&limit=50` });
      assert.equal(listed.statusCode, 200, listed.body);
      const rows = listed.json().items as Array<Record<string, any>>;
      assert.equal(rows.length, 4);
      for (const jobId of waiting) {
        const detail = await app.inject({ method: "GET", url: `/jobs/${jobId}` });
        assert.equal(detail.statusCode, 200, detail.body);
        assert.deepEqual(rows.find(row => row.id === jobId)?.execution_state, detail.json().job.execution_state);
      }
      assert.equal(rows.find(row => row.id === pendingId)?.execution_state, undefined);
      const credential = rows.find(row => row.id === waiting[0])!.execution_state;
      assert.equal(credential.wait_owner, "platform_administrator");
      assert.ok(credential.allowed_actions.includes("wait_for_platform"));
      assert.ok(rows.find(row => row.id === waiting[1])!.execution_state.allowed_actions.includes("wait_for_human"));
      const unresolved = rows.find(row => row.id === waiting[2])!.execution_state;
      assert.equal(unresolved.blocker, "effects_require_reconciliation");
      assert.deepEqual(unresolved.allowed_actions, ["reconcile_effects"]);
      const firstPage = await app.inject({ method: "GET", url: `/jobs?canvas_id=${canvasId}&limit=1` });
      assert.equal(firstPage.json().items.length, 1, "enrichment preserves paging");
      assert.equal(firstPage.json().has_more, true);
      const unpaged = await app.inject({ method: "GET", url: `/jobs?project_id=${projectId}` });
      assert.ok(Array.isArray(unpaged.json()), "unpaged response keeps its array contract");
      assert.equal(unpaged.json().filter((row: any) => row.execution_state).length, 3);
      // #2068 先筛选后分页，同时间戳下按 ID 稳定翻过第 200 条。
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
        SELECT gen_random_uuid(), ${projectId}, ${canvasId}, 'audit', 'succeeded', '{"agent_cli":"pi","model":"demo"}'::jsonb
        FROM generate_series(1,205)`;
      const otherProject = randomUUID(), otherCanvas = randomUUID();
      await sql`INSERT INTO projects(id,name) VALUES(${otherProject},'other')`;
      await sql`INSERT INTO canvases(id,project_id,title) VALUES(${otherCanvas},${otherProject},'other')`;
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES
        (gen_random_uuid(),${otherProject},${otherCanvas},'audit','failed','{"agent_cli":"pi","model":"other"}'::jsonb),
        (gen_random_uuid(),${projectId},${canvasId},'audit','succeeded','{"agent_cli":"pi","model":"excluded"}'::jsonb)`;
      const multi = `project_ids=${projectId},${otherProject}&canvas_ids=${canvasId},${otherCanvas}`;
      const union = await app.inject({ method: "GET", url: `/jobs?${multi}&type=audit&agent_cli=pi&model=other,excluded` });
      assert.equal(union.statusCode, 200, union.body);
      assert.deepEqual(new Set(union.json().items.map((j: { canvas_id: string }) => j.canvas_id)), new Set([canvasId, otherCanvas]));
      const ids = new Set<string>();
      let after: string | null = null;
      for (let n = 0; n < 5; n++) {
        const query = new URLSearchParams({ project_id: projectId, canvas_id: canvasId, status: "failed,succeeded",
          type: "audit", agent_cli: "pi", model: "demo", limit: "50" });
        if (after) query.set("after", after);
        const response = await app.inject({ method: "GET", url: "/jobs?" + query });
        assert.equal(response.statusCode, 200, response.body);
        const result = response.json();
        for (const item of result.items) {
          assert.equal(item.status, "succeeded");
          ids.add(item.id);
        }
        after = result.next_cursor;
      }
      assert.equal(after, null);
      assert.equal(ids.size, 205);
      assert.equal(firstPage.json().actor_project_id, null);
      const rejected = async (query: string, status: number, code: string) => {
        const res = await app.inject({ method: "GET", url: "/jobs?" + query });
        assert.equal(res.statusCode, status, res.body);
        assert.equal(res.json().error_code, code);
      };
      for (const key of ["canvas_ids", "project_ids"]) await rejected(key + "=bad-id", 400, "INVALID_ID");
      await rejected(`project_id=${projectId}&project_ids=${projectId}`, 400, "INVALID_ID");
      await rejected(`canvas_id=${canvasId}&canvas_ids=${canvasId}`, 400, "INVALID_ID");
      await rejected("project_ids=", 400, "INVALID_ID");
      await rejected("canvas_ids=", 400, "INVALID_ID");
      await rejected("canvas_ids=" + randomUUID(), 404, "NOT_FOUND");
      await rejected(`project_ids=${projectId}&canvas_ids=${otherCanvas}`, 403, "PROJECT_MISMATCH");
      await rejected("model=" + Array(101).fill("demo").join(","), 400, "INVALID_FILTER");
      await rejected("type=" + "a".repeat(4001), 400, "INVALID_FILTER");
      restricted = projectId;
      await rejected(multi, 403, "PROJECT_MISMATCH");
      await rejected("project_ids=" + otherProject, 403, "PROJECT_MISMATCH");
      await rejected(`canvas_ids=${canvasId},${otherCanvas}`, 403, "PROJECT_MISMATCH");
      const narrowed = await app.inject({ method: "GET", url: "/jobs?limit=1" });
      assert.equal(narrowed.statusCode, 200);
      assert.equal(narrowed.json().actor_project_id, projectId);
      assert.equal(narrowed.json().items[0].project_id, projectId);
    } finally {
      await app.close();
    }
  });

  test("#1918 canvas list and detail separate open human, answered resume, platform recovery handoff, paused, concurrent, and unattributed waits", async () => {
    const [
      { default: Fastify },
      { registerCanvasRoutes },
      { controlInputDigest },
      { completionRecoveryIdentity },
    ] = await Promise.all([
      import("fastify"),
      import("../canvas/routes.js"),
      import("../event-ingestion/control-receipt.js"),
      import("../job-attempt/recovery.js"),
    ]);
    const app = Fastify();
    registerCanvasRoutes(app);
    await app.ready();
    try {
      const projectId = randomUUID();
      await sql`INSERT INTO projects(id,name) VALUES(${projectId},'waiting canvas 1918 test')`;

      const makeCanvas = async (title: string, targetJson: Record<string, unknown> = {}) => {
        const id = randomUUID();
        await sql`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${id},${projectId},${title},${sql.json(targetJson as never)})`;
        return id;
      };
      const makeJob = async (canvasId: string, status: string, createdAt: string, snapshot: Record<string, unknown> = { name: "audit" }) => {
        const id = randomUUID();
        await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,created_at,started_at)
          VALUES(${id},${projectId},${canvasId},'audit',${status},${sql.json(snapshot as never)},${createdAt},${createdAt})`;
        const [attempt] = await sql`INSERT INTO job_attempts(job_id,attempt_no,status) VALUES(${id},1,'active') RETURNING id`;
        return { id, attemptId: String(attempt.id), snapshot };
      };
      const addHumanRequest = async (canvasId: string, jobId: string, attemptId: string, status: "open" | "answered") => {
        const eventId = `evt-hr-${randomUUID()}`;
        await sql`INSERT INTO events(job_id,event_id,job_seq,attempt_id,type,payload_json)
          VALUES(${jobId},${eventId},1,${attemptId},'human',${sql.json({ reason: "需要确认测试范围" })})`;
        await sql`INSERT INTO human_requests(id,source_event_id,project_id,canvas_id,job_id,attempt_id,payload_json,status,answered_at)
          VALUES(${randomUUID()},${eventId},${projectId},${canvasId},${jobId},${attemptId},${sql.json({ reason: "需要确认测试范围" })},${status},${status === "answered" ? new Date() : null})`;
      };
      const readBoth = async (canvasId: string) => {
        const listRes = await app.inject({ method: "GET", url: `/projects/${projectId}/canvases?status=all` });
        assert.equal(listRes.statusCode, 200, listRes.body);
        const listItem = (listRes.json() as Array<Record<string, any>>).find((r) => r.id === canvasId);
        assert.ok(listItem, `canvas ${canvasId} missing from list`);
        const detailRes = await app.inject({ method: "GET", url: `/canvases/${canvasId}` });
        assert.equal(detailRes.statusCode, 200, detailRes.body);
        const detailItem = detailRes.json().canvas as Record<string, any>;
        for (const row of [listItem, detailItem]) {
          assert.equal(Object.hasOwn(row, "waiting_human_count"), false);
          assert.equal(Object.hasOwn(row, "has_unsettled_effect"), false);
        }
        return { listItem, detailItem };
      };

      // 1) open human request (real positive)
      const cOpen = await makeCanvas("open-human");
      const jOpen = await makeJob(cOpen, "waiting_human", "2026-12-28T01:00:00Z");
      await addHumanRequest(cOpen, jOpen.id, jOpen.attemptId, "open");
      for (const row of Object.values(await readBoth(cOpen))) {
        assert.equal(row.open_human_request_count, 1);
        assert.equal(row.answered_human_resume_count, 0);
        assert.equal(row.platform_recovery_wait_count, 0);
        assert.equal(row.unfinished_diagnostic.kind, "waiting_human");
        assert.equal(row.unfinished_diagnostic.owner, "任务负责人");
      }

      // 2) answered awaiting auto-resume
      const cAnswered = await makeCanvas("answered-resume");
      const jAnswered = await makeJob(cAnswered, "waiting_human", "2026-12-28T01:01:00Z");
      await addHumanRequest(cAnswered, jAnswered.id, jAnswered.attemptId, "answered");
      for (const row of Object.values(await readBoth(cAnswered))) {
        assert.equal(row.open_human_request_count, 0);
        assert.equal(row.answered_human_resume_count, 1);
        assert.equal(row.platform_recovery_wait_count, 0);
        assert.equal(row.unfinished_diagnostic.kind, "answered_human_resuming");
        assert.equal(row.unfinished_diagnostic.owner, "平台自动恢复");
      }

      // 3) platform recovery handoff without human request
      const cRecovery = await makeCanvas("platform-recovery");
      const jRecovery = await makeJob(cRecovery, "waiting_human", "2026-12-28T01:02:00Z");
      const recoveryRef = completionRecoveryIdentity(jRecovery.id, jRecovery.attemptId);
      const snapshotSha = controlInputDigest(jRecovery.snapshot);
      const handoffEventId = completionRecoveryIdentity(jRecovery.id, jRecovery.attemptId, "handoff");
      await sql`INSERT INTO event_dedup(event_id,job_id) VALUES(${recoveryRef},${jRecovery.id}),(${handoffEventId},${jRecovery.id})`;
      await sql`INSERT INTO events(job_id,event_id,job_seq,attempt_id,type,payload_json)
        VALUES
          (${jRecovery.id},${recoveryRef},1,${jRecovery.attemptId},'control_receipt',${sql.json({
            v: 1, authority: "scheduler", subtype: "completion_recovery", kind: "state",
            recovery_ref: recoveryRef, target_job_id: jRecovery.id, target_attempt_id: jRecovery.attemptId,
            project_id: projectId, canvas_id: cRecovery, snapshot_sha256: snapshotSha,
            status: "needed", code: "COMPLETION_EFFECT_UNKNOWN",
          })}),
          (${jRecovery.id},${handoffEventId},2,${jRecovery.attemptId},'control_receipt',${sql.json({
            v: 1, authority: "scheduler", subtype: "completion_recovery", kind: "handoff",
            recovery_ref: recoveryRef, target_job_id: jRecovery.id, target_attempt_id: jRecovery.attemptId,
            project_id: projectId, canvas_id: cRecovery, snapshot_sha256: snapshotSha,
            reason: "platform_completion_blocker",
          })})`;
      await sql`INSERT INTO job_attempt_effects(attempt_id,job_id,effect_id,effect_kind,status,replay_policy)
        VALUES(${jRecovery.attemptId},${jRecovery.id},'eff-rec-1','sandbox_command','unknown','never')`;
      for (const row of Object.values(await readBoth(cRecovery))) {
        assert.equal(row.open_human_request_count, 0);
        assert.equal(row.answered_human_resume_count, 0);
        assert.equal(row.platform_recovery_wait_count, 1);
        assert.equal(row.unfinished_diagnostic.kind, "platform_recovery_wait");
        assert.equal(row.unfinished_diagnostic.blocker, "PLATFORM_COMPLETION_RECOVERY");
        assert.equal(row.unfinished_diagnostic.owner, "平台自动恢复");
      }

      // 4) paused + open human request
      const cPausedOpen = await makeCanvas("paused-open", { execution_control: { paused: true } });
      const jPausedOpen = await makeJob(cPausedOpen, "waiting_human", "2026-12-28T01:03:00Z");
      await addHumanRequest(cPausedOpen, jPausedOpen.id, jPausedOpen.attemptId, "open");
      for (const row of Object.values(await readBoth(cPausedOpen))) {
        assert.equal(row.open_human_request_count, 1);
        assert.equal(row.unfinished_diagnostic.kind, "waiting_human");
        assert.equal(row.unfinished_diagnostic.owner, "任务负责人");
      }

      // 5) earlier concurrent job waiting while latest job is running
      const cConcurrent = await makeCanvas("concurrent-earlier-waiting");
      const jEarlier = await makeJob(cConcurrent, "waiting_human", "2026-12-28T01:04:00Z");
      await addHumanRequest(cConcurrent, jEarlier.id, jEarlier.attemptId, "open");
      await makeJob(cConcurrent, "running", "2026-12-28T01:05:00Z");
      for (const row of Object.values(await readBoth(cConcurrent))) {
        assert.equal(row.last_job_status, "running");
        assert.equal(row.open_human_request_count, 1);
        assert.equal(row.unfinished_diagnostic.kind, "waiting_human");
        assert.equal(row.unfinished_diagnostic.owner, "任务负责人");
      }

      // 6) pure gateway usage awaiting verification + unattributed waiting_human
      const cUnattributed = await makeCanvas("unattributed-with-gateway-usage");
      const jUnattr = await makeJob(cUnattributed, "waiting_human", "2026-12-28T01:06:00Z");
      const [usageToken] = await sql`INSERT INTO job_tokens(job_id,project_id,token_prefix,token_hash,max_requests,expires_at,status)
        VALUES(${jUnattr.id},${projectId},${"fixture-" + randomUUID()},${"hash-" + randomUUID()},10,now()+interval '1 hour','revoked') RETURNING id`;
      await sql`INSERT INTO job_attempt_effects(attempt_id,job_id,effect_id,effect_kind,status,
          resource_identity_json,intent_json,settlement_json)
        VALUES(${jUnattr.attemptId},${jUnattr.id},'gateway_model_request:1','gateway_model_request','unknown',
          ${sql.json({ job_token_id: String(usageToken.id), request_no: 1 })},${sql.json({ workload: "main" })},
          ${sql.json({ result: "unknown_effect" })})`;
      await sql`INSERT INTO job_usage_ledger(job_id,project_id,attempt_id,job_token_id,effect_id,request_no,
          provider,settlement_status,source,workload)
        VALUES(${jUnattr.id},${projectId},${jUnattr.attemptId},${usageToken.id},'gateway_model_request:1',1,
          'openai','unknown','gateway_error','main')`;
      for (const row of Object.values(await readBoth(cUnattributed))) {
        assert.equal(row.open_human_request_count, 0);
        assert.equal(row.answered_human_resume_count, 0);
        assert.equal(row.platform_recovery_wait_count, 0);
        assert.equal(row.unfinished_diagnostic.kind, "waiting_state_unattributed");
        assert.equal(row.unfinished_diagnostic.blocker, "WAITING_STATE_UNATTRIBUTED");
        assert.equal(row.unfinished_diagnostic.owner, "平台管理员");
      }
    } finally {
      await app.close();
    }
  });
});
