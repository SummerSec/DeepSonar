import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { CompletionProcess } from "./domains/platform-api/completion-runner-fixture.js";

test("HTTP 完成回执与真实执行器结算", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = "/postgres";
  const admin = postgres(url.href, { max: 1 });
  const name = "hub_receipts_" + randomUUID().replaceAll("-", "");
  await admin.unsafe('CREATE DATABASE "' + name + '"');
  url.pathname = "/" + name;
  process.env.DATABASE_URL = url.href;
  process.env.AGENT_MODE = "fake";
  const [{ default: Fastify }, { sql, migrate }, api] = await Promise.all([
    import("fastify"), import("./db.js"), import("./domains/platform-api/index.js"),
  ]);
  const app = Fastify();
  try {
    await migrate();
    api.registerPlatformControlRoutes(app);
    await app.ready();
    // Bind the real HTTP/DB modules first. Only the executor's sandbox and orchestration
    // dependencies use the offline fixture; its production runtime handler owns prepare/commit.
    const core = await import("./core.js");
    const { ingestEventBundle } = core;
    await import("./graph-query.js");
    const { createSqlJobLifecycleApplication } = await import("./domains/job-lifecycle/index.js");
    const attempts = await import("./domains/job-attempt/application.js");
    const { recordRuntimeProcessEvidence } = await import("./runtime-process-evidence.js");
    const cleanup = await import("./runtime-process-cleanup.js");
    const { buildAttemptState } = await import("./domains/job-attempt/model.js");
    const { completionDoneEventId } = await import("./domains/event-ingestion/completion-receipt.js");
    const insertAttempt = (jobId: string, attemptId: string) => sql`INSERT INTO job_attempts(id,job_id,attempt_no,state_json)
      VALUES(${attemptId},${jobId},1,${JSON.stringify(buildAttemptState({ jobId, attemptId, attemptNo: 1 }))}::jsonb)`;
    const { asSqlExecutor } = await import("./db-types.js");
    const { ControlInputError } = await import("./control-input.js");
    const fx = await import("./executor-real-terminal-race.fixture.js");
    const { classifyDispatcherFailure } = await import("./dispatcher.js");
    await sql`INSERT INTO projects(id,name) VALUES(${fx.projectId},'Hub receipt test')`;
    async function prepareJob(role: string) {
      const snapshot = role === "role"
        ? { role_kind: role, name: "audit", platform_tools: ["mark_job_done"] }
        : { role_kind: role, name: role, platform_tools: ["mark_job_done", "submit_plan", "submit_hub_decision"] };
      await sql`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
        VALUES(${fx.jobId},${fx.projectId},'audit','running',${sql.json(snapshot)},now(),3600,now()+interval '1 hour')`;
      const state = buildAttemptState({ attemptId: fx.attemptId, jobId: fx.jobId, attemptNo: 1 });
      await sql`INSERT INTO job_attempts(id,job_id,attempt_no,state_json) VALUES(${fx.attemptId},${fx.jobId},1,${JSON.stringify(state)}::jsonb)`;
      const grant = await api.mintJobCapabilityToken(fx.jobId);
      const post = (key: string, revision: number) => app.inject({method:"POST",
        url: `/control/v1/jobs/${fx.jobId}/operations/mark_job_done`,
        headers: {authorization: "Bearer " + grant.token, "idempotency-key":key, "x-deepsonar-proposal-revision": String(revision)},
        payload: {summary: "Synthetic receipt verification " + revision}});
      return post;
    }
    for (const scenario of ["missing decision", "accepted plan", "ordinary worker"]) {
      const role = scenario === "ordinary worker" ? "role" : "hub";
      const post = await prepareJob(role);
      await fx.runExecutor(async () => {
        let revision = 0;
        if (scenario === "missing decision") {
          const hub = {complete:{from:[fx.rootId],description:"Receipt fixture completed."}};
          let signalEnter!: () => void, signalRelease!: () => void;
          const entered = new Promise<void>(resolve => {signalEnter = resolve;});
          const release = new Promise<void>(resolve => {signalRelease = resolve;});
          fx.setPreflight(async () => {signalEnter(); await release; throw Error("preflight rejected");});
          const failed = assert.rejects(fx.call("submit_hub_decision",hub), /runtime handler failed/);
          await entered;
          const rejected = async () => {
            const key = randomUUID();
            const response = await post(key,revision++);
            assert.equal(response.statusCode,422,response.body);
            assert.equal(response.json().accepted,false);
            assert.equal(response.json().error_code,"invalid_done");
            assert.match(response.body,/submit_hub_decision/);
            const rows = await sql`SELECT type,payload_json FROM events WHERE job_id=${fx.jobId} AND type IN ('control_receipt','done') ORDER BY job_seq`;
            assert.equal(rows.length,revision);
            assert.ok(rows.every(row => row.type === "control_receipt" && row.payload_json.status === "rejected"));
            assert.equal(rows.at(-1)!.payload_json.idempotency_key,key);
            const [state] = await sql`SELECT j.status,a.status AS attempt,j.finished_at FROM jobs j JOIN job_attempts a ON a.job_id=j.id WHERE j.id=${fx.jobId}`;
            assert.deepEqual({...state},{status:"running",attempt:"active",finished_at:null});
          };
          try {await rejected();} finally {signalRelease(); await failed;}
          await rejected();
          fx.setPreflight(async () => {});
          await fx.call("submit_hub_decision",hub);
        }
        if (scenario === "accepted plan") {
          const objective = randomUUID();
          await fx.call("submit_plan", {
            plan: {v:2, objective_id:objective, objective_revision:"1", route_revision:"1",
              goal:"Check the fixture marker", assumptions:[], open_questions:[],
              tasks:[{id:"check",title:"Check fixture",role:"audit",description:"Read the synthetic marker",prompt:"Read the synthetic fixture marker and record its value.",
                from:[fx.rootId],depends_on:[],inputs:[],expected_outputs:["marker value"]}],
              completion:{mode:"all_tasks",description:"Fixture marker checked",required_outputs:[]},
              budget:{max_tasks:1,max_rounds:1,max_no_progress_rounds:1,max_parallel_tasks:1}},
            revision:{v:2,kind:"execution_route",plan_job_id:fx.jobId,objective_id:objective,expected_objective_revision:"1",
              expected_route_revision:"0",expected_plan_sha256:null,rationale:"Verify accepted Plan completion"},
          });
        }
        const key = randomUUID(), accepted = await post(key,revision);
        assert.equal(accepted.statusCode,200,accepted.body);
        assert.equal(accepted.json().receipt_status,"persisted_deferred");
        assert.deepEqual((await post(key,revision)).json(),accepted.json());
        const [count] = await sql`SELECT count(*)::int AS n FROM events WHERE job_id=${fx.jobId} AND type='control_receipt' AND payload_json->>'status'='persisted_deferred'`;
        assert.equal(count.n,1);
      },role);
      // Reuse fixture IDs only inside this disposable database.
      await sql`TRUNCATE jobs CASCADE`;
    }

    for (const { label, accepted, tail, exit, failure } of [
      { label: "已受理，正常结束", accepted: true, tail: "stop", exit: 0 },
      { label: "已受理，完成门拒绝后正常退出", accepted: true, tail: "refusal", exit: 0 },
      { label: "未受理，完成门拒绝", accepted: false, tail: "refusal", exit: 0, failure: /Pi message ended: error: COMPLETION_ALREADY_ACCEPTED/ },
      { label: "已受理，进程被信号终止", accepted: true, tail: "refusal", exit: 137, failure: /退出码 137/ },
      { label: "已受理，非结束事件超限", accepted: true, tail: "oversize", exit: 0, failure: /PI_RPC_MESSAGE_TOO_LARGE/ },
      { label: "已受理，完成门拒绝后超限尾帧与原消息不符", accepted: true, tail: "mismatch", exit: 0, failure: /PI_RPC_MESSAGE_TOO_LARGE/ },
      { label: "已受理，非法结束帧", accepted: true, tail: "invalid", exit: 0, failure: /PI_RPC_INVALID_JSON/ },
    ]) await t.test(`#2198 Pi 结算：${label}`, async () => {
      const refusal = tail === "refusal" || tail === "mismatch";
      const transportError = tail === "oversize" || tail === "invalid" || tail === "mismatch";
      const status = failure ? "failed" : "succeeded";
      const post = await prepareJob("role");
      const key = randomUUID();
      const proc = new CompletionProcess("pi", "session-2198", async () => {
        if (!accepted) return;
        const response = await post(key, 0);
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.json().receipt_status, "persisted_deferred");
        if (tail === "oversize") proc.emit({ type: "response", error: "x".repeat(8 * 1024 * 1024) });
        if (tail === "invalid") proc.queue.push({ type: "stdout", chunk: '{"type":"agent_end","messages":[}\n' });
      });
      proc.exitCode = exit;
      // 单条约 64 KiB，Pi 1.12.0 在 agent_end 中按原顺序重发本轮全部消息。
      proc.piMessages = Array.from({ length: 129 }, (_, i) => ({ role: "toolResult", toolCallId: `call-${i}`,
        toolName: "read", isError: false, content: [{ type: "text", text: "x".repeat(64 * 1024) }] }));
      proc.piMessages.push(refusal
        ? { role: "assistant", stopReason: "error", errorMessage: "COMPLETION_ALREADY_ACCEPTED", content: [] }
        : { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "已完成" }] });
      if (tail === "mismatch") {
        // 只改一个等长字符，确保拒绝依据是完整内容而非长度。
        proc.piEndMessages = [{ ...proc.piMessages[0], toolCallId: "call-x" }, ...proc.piMessages.slice(1)];
        const bytes = Buffer.byteLength(JSON.stringify(proc.piEndMessages));
        assert.ok(bytes > 8 * 1024 * 1024);
        assert.equal(bytes, Buffer.byteLength(JSON.stringify(proc.piMessages)));
      }
      const terminal: string[] = [];
      const deduplicated: unknown[] = [];
      try {
        const execution = fx.runExecutor(async ({ completionGate }) => {
          const result = await fx.runProductionRealAgent({
            run: async () => ({ exitCode: 0, stdout: "", stderr: "" }), runAsync: async () => proc,
            uploadFile: async () => {}, readWorkspaceFile: async () => Buffer.from(""), writeHumanInboxFile: async () => {},
          }, { provider: "pi", env: {}, input: "合成会话", completionGate,
            onEvent: event => {
              if (["run.agent_end", "run.completed", "run.settled"].includes(String(event.type))) terminal.push(String(event.type));
              if (event.code === "pi_rpc_agent_end_deduplicated") deduplicated.push(event.original_bytes);
            } });
          assert.equal(result.terminalOutcome, refusal || transportError ? "failure" : "success", result.error);
          assert.equal(result.runnerErrorSource, exit || transportError ? "process" : refusal ? "structured_terminal" : undefined, result.error);
          assert.equal(result.runnerErrorCode, tail === "refusal" && !exit ? "COMPLETION_ALREADY_ACCEPTED" : undefined);
          return result;
        });
        if (!failure) {
          const bundle = await execution;
          assert.equal(fx.terminalBundleCalls(), 1);
          assert.deepEqual(bundle.map(e => e.type), ["done"]);
          await ingestEventBundle(fx.jobId, bundle);
        } else {
          await assert.rejects(execution, failure);
          assert.equal(fx.terminalBundleCalls(), 0);
          assert.deepEqual(fx.terminalEvents(), []);
          await createSqlJobLifecycleApplication(sql).failExecution(fx.jobId, fx.attemptId, label, { reason: "execution_failed" });
        }
        assert.deepEqual(terminal, transportError ? [] : ["run.agent_end", refusal ? "run.completed" : "run.settled"]);
        assert.deepEqual(deduplicated, transportError ? [] : [Buffer.byteLength(JSON.stringify({ type: "agent_end", messages: proc.piMessages, willRetry: false }))]);
        assert.equal(proc.prompts, 1);
        const [state] = await sql`SELECT j.status, a.status AS attempt FROM jobs j JOIN job_attempts a ON a.job_id=j.id WHERE j.id=${fx.jobId}`;
        assert.deepEqual({ ...state }, { status, attempt: status });
        const receipts = await sql`SELECT event_id FROM events WHERE job_id=${fx.jobId} AND type='control_receipt' AND payload_json->>'status'='persisted_deferred'`;
        assert.equal(receipts.length, Number(accepted));
        const done = await sql`SELECT event_id FROM events WHERE job_id=${fx.jobId} AND type='done'`;
        assert.deepEqual(done.map(row => row.event_id), status === "succeeded" ? [completionDoneEventId(fx.jobId, key)] : []);
      } finally { await sql`TRUNCATE jobs CASCADE`; }
    });

    // #2197：复用离线执行器夹具，版本查询、预检、回执与终态事务使用同一隔离数据库。
    fx.usePostgresIngestion(core);
    const canvasId = fx.fixtureCanvasId();
    for (const image of ["deepsonar-base", "deepsonar-audit"]) {
      const digest = `sha256:${randomUUID().replaceAll("-", "").repeat(2)}`;
      const ref = `registry/${image}@${digest}`;
      await sql`WITH v AS (
        INSERT INTO runtime_image_versions (runtime_image_id, version, image_ref, resolved_ref, digest, platforms_json, trust_status, promoted_at)
        SELECT id, '1.0.0', ${ref}, ${ref}, ${digest}, '["linux/amd64","linux/arm64"]', 'trusted', now()
        FROM runtime_images WHERE image_key=${image} RETURNING id)
        INSERT INTO runtime_image_version_refs(version_id,channel,image_ref,resolved_ref,digest)
        SELECT id,'aliyun-acr',${ref},${ref},${digest} FROM v`;
    }
    await t.test("#2197 保留其他来源和自写记录上的验证、人工处理、快照撤销", async () => {
      const { computeHubDecisionRevision } = await import("./domains/hub-orchestration/decision-revision.js");
      const revision = () => computeHubDecisionRevision(sql, canvasId, fx.jobId);
      await sql`INSERT INTO canvases(id,project_id,title) VALUES(${canvasId},${fx.projectId},'版本来源')`;
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,lease_expires_at,sandbox_id)
        VALUES(${fx.jobId},${fx.projectId},${canvasId},'hub_reason','running','{}',now()+interval '1 hour','offline-sandbox')`;
      await insertAttempt(fx.jobId, fx.attemptId);
      const initial = await revision();
      await sql`INSERT INTO canvas_nodes(canvas_id,job_id,node_type,title,status,verification_status)
        VALUES(${canvasId},${fx.jobId},'fact','本轮事实','open','unverified')`;
      await sql`INSERT INTO findings(project_id,job_id,fingerprint,title) VALUES(${fx.projectId},${fx.jobId},'synthetic','本轮记录')`;
      const requestEvent = randomUUID();
      await sql`INSERT INTO events(job_id,event_id,job_seq,attempt_id,type,payload_json)
        VALUES(${fx.jobId},${requestEvent},1,${fx.attemptId},'human','{}')`;
      await sql`INSERT INTO human_requests(id,source_event_id,project_id,canvas_id,job_id,attempt_id,payload_json)
        VALUES(gen_random_uuid(),${requestEvent},${fx.projectId},${canvasId},${fx.jobId},${fx.attemptId},'{}')`;
      const digest = "a".repeat(64);
      await sql`INSERT INTO workspace_snapshot_blobs(content_sha256,archive_bytes,unpacked_bytes,file_count,blob_uri)
        VALUES(${digest},0,0,0,${`workspace-snapshots/sha256/aa/${digest}`})`;
      await sql`INSERT INTO canvas_workspace_snapshots(project_id,canvas_id,kind,snapshot_version,content_sha256,manifest_sha256,origin,created_by,created_by_job_id)
        VALUES(${fx.projectId},${canvasId},'analysis_context',1,${digest},${digest},'agent','synthetic',${fx.jobId})`;
      assert.equal(await revision(), initial);
      let prior = initial;
      for (const update of [
        sql`UPDATE canvas_nodes SET verification_status='verified' WHERE job_id=${fx.jobId} AND node_type='fact'`,
        sql`UPDATE findings SET verify_status='confirmed' WHERE job_id=${fx.jobId}`,
        sql`UPDATE human_requests SET status='answered',revision=revision+1,answered_at=now() WHERE job_id=${fx.jobId}`,
        sql`UPDATE canvas_workspace_snapshots SET status='revoked',revoked_at=now() WHERE canvas_id=${canvasId}`,
        sql`INSERT INTO canvas_nodes(canvas_id,node_type,title) VALUES(${canvasId},'root','无归属目标')`,
      ]) {
        await update;
        const next = await revision();
        assert.notEqual(next, prior);
        prior = next;
      }
    });
    for (const scenario of ["自身写入", "会话内冲突", "延迟落盘冲突"]) {
      await t.test(`#2197 ${scenario}`, async () => {
        await sql`TRUNCATE jobs, canvases CASCADE`;
        await sql`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvasId},${fx.projectId},'合成画布','{"network_policy":{"allow_egress":false}}')`;
        const snapshot = { name: "hub_reason", role_kind: "hub", platform_tools: ["graph_query", "submit_hub_decision", "emit_progress", "emit_fact", "mark_job_done"] };
        await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
          VALUES(${fx.jobId},${fx.projectId},${canvasId},'hub_reason','running',${sql.json(snapshot)},now(),3600,now()+interval '1 hour')`;
        await insertAttempt(fx.jobId, fx.attemptId);
        await sql`INSERT INTO canvas_nodes(id,canvas_id,job_id,node_type,title,status) VALUES
          (${fx.rootId},${canvasId},NULL,'root','合成目标','active'),(gen_random_uuid(),${canvasId},${fx.jobId},'job','决策','running')`;
        const late = scenario === "延迟落盘冲突", own = scenario === "自身写入";
        const owner = { jobId: fx.jobId, attemptId: fx.attemptId, sandboxId: "offline-sandbox" };
        if (late) {
          await sql`UPDATE jobs SET sandbox_id=${owner.sandboxId} WHERE id=${fx.jobId}`;
          await attempts.updateAttemptResource(sql, fx.attemptId, { sandboxId: owner.sandboxId, phase: "provisioned" });
          await attempts.beginEffect(sql, fx.attemptId, { kind: "agent_run", effectId: "agent_run:1",
            resourceIdentity: { job_id: fx.jobId, attempt_id: fx.attemptId, sandbox_id: owner.sandboxId } });
        }
        const grant = await api.mintJobCapabilityToken(fx.jobId);
        const post = (operation: string, payload: Record<string, unknown>, key = randomUUID(), revision = 0) => app.inject({
          method: "POST", url: `/control/v1/jobs/${fx.jobId}/operations/${operation}`, payload,
          headers: { authorization: `Bearer ${grant.token}`, "idempotency-key": key, "x-deepsonar-proposal-revision": String(revision) },
        });
        const readRevision = async () => {
          const response = await post("graph_query", { kind: "overview" });
          assert.equal(response.statusCode, 200, response.body);
          const revision = response.json().hub_decision_revision;
          assert.match(revision, /^hrev:/);
          return revision;
        };
        const submit = (expected_revision: string) => post("submit_hub_decision", { expected_revision, intents: [{
          from: [fx.rootId], role: "audit", description: "核对合成记录的字段与来源", prompt: "逐条读取本地合成记录，核对每个字段与来源是否一致，列出差异并保留核对结果。",
        }] });
        const externalWrite = () => sql`INSERT INTO canvas_nodes(canvas_id,node_type,title,status,verification_status)
          VALUES(${canvasId},'fact','外部事实','open','unverified')`;
        let submittedRevision: string | null = null;
        const execute = () => fx.runExecutor(async () => {
          const initial = await readRevision();
          submittedRevision = initial;
          const decision = await submit(initial);
          assert.equal(decision.statusCode, 200, decision.body);
          if (own) {
            const key = randomUUID();
            const fact = { title: "合成事实", description: "已核对第一条本地合成记录，两个字段一致。" };
            const saved = await post("emit_fact", fact, key);
            assert.equal(saved.statusCode, 200, saved.body);
            assert.deepEqual((await post("emit_fact", fact, key)).json(), saved.json());
          }
          const done = { summary: "本轮已核对合成记录，并提交后续核对决策。" };
          let revision = 0;
          if (scenario === "会话内冲突") {
            const message = randomUUID();
            await sql`WITH n AS (INSERT INTO canvas_nodes(canvas_id,node_type,title,status)
              VALUES(${canvasId},'human','补充说明','planned') RETURNING id)
              INSERT INTO human_messages(id,canvas_id,human_node_id,target_kind,target_job_id,body)
              SELECT ${message},${canvasId},n.id,'hub',${fx.jobId},'新增合成输入' FROM n`;
            const key = randomUUID();
            const stale = await post("mark_job_done", done, key);
            assert.equal(stale.json().error_code, "hub_decision_revision_conflict", stale.body);
            assert.equal(stale.json().retryable, true);
            assert.equal(stale.json().repair.category, "model_correctable");
            assert.match(stale.json().repair.next_action, /graph_query.*expected_revision.*submit_hub_decision.*mark_job_done/);
            assert.match(stale.json().repair.current_state_ref, /\/operations\/graph_query$/);
            assert.equal(stale.json().repair.proposal_revision, 0);
            assert.equal(fx.completionReady(), false);
            const [pending] = await sql`SELECT status FROM jobs WHERE id=${fx.jobId}`;
            assert.equal(pending.status, "running");
            const refused = await submit(initial);
            assert.equal(refused.json().error_code, "hub_decision_revision_conflict", refused.body);
            const refreshed = await readRevision();
            assert.notEqual(refreshed, initial);
            const corrected = await submit(refreshed);
            assert.equal(corrected.statusCode, 200, corrected.body);
            submittedRevision = refreshed;
            await sql`UPDATE human_messages SET delivery_status='acknowledged', acknowledged_at=now() WHERE id=${message}`;
            assert.deepEqual((await post("mark_job_done", done, key)).json(), stale.json());
            revision++;
          }
          const key = randomUUID();
          const accepted = await post("mark_job_done", done, key, revision);
          assert.equal(accepted.statusCode, 200, accepted.body);
          assert.deepEqual((await post("mark_job_done", done, key, revision)).json(), accepted.json());
          if (late) await externalWrite();
        }, "hub");
        let failure: ReturnType<typeof classifyDispatcherFailure>;
        if (late) {
          await assert.rejects(execute(), error => {
            assert.ok(error instanceof ControlInputError);
            assert.equal(error.code, "hub_decision_revision_conflict");
            failure = classifyDispatcherFailure(error);
            return true;
          });
          await recordRuntimeProcessEvidence(sql, owner, { process_sequence: 1, process_id: "synthetic-pty", cleanup: null,
            diagnostic: { source: "opensandbox_pty", phase: "stream", termination: "process_exit", host_kill_requested: false,
              exit_frame: { type: "exit", exit_code: 0, valid: true, observed_after_termination: false },
              websocket_close: null, websocket_error: null, close_requested: true, connection_lifetime_ms: 100 } });
          const job = await sql.begin(async raw => {
            const tx = asSqlExecutor(raw);
            await core.lockCanvasForConvergence(tx, canvasId);
            const failed = await createSqlJobLifecycleApplication(tx).failExecution(fx.jobId, fx.attemptId, failure.message, { reason: failure.reason });
            assert.ok(failed);
            const terminal = { ...failed, canvas_id: canvasId };
            await core.advanceCanvasAfterTerminalJob(tx, terminal, "failed");
            assert.equal((await tx`SELECT id FROM jobs WHERE canvas_id=${canvasId} AND status='pending'`).length, 0, "未知效果禁止唤醒");
            return terminal;
          });
          // 先提交终态，再在事务外确认原沙箱已清理，最后验证重复推进只唤醒一次。
          assert.equal(await cleanup.destroyObservedRuntime(sql, { destroy: async () => {} }, owner), true);
          await sql.begin(async raw => {
            const tx = asSqlExecutor(raw);
            await core.lockCanvasForConvergence(tx, canvasId);
            await core.advanceCanvasAfterTerminalJob(tx, job, "failed");
            await core.advanceCanvasAfterTerminalJob(tx, job, "failed");
          });
        } else {
          const bundle = await execute();
          assert.deepEqual((await core.ingestEventBundle(fx.jobId, bundle)).map(row => row.deduped), [true, true]);
        }
        const [state] = await sql`SELECT j.status,a.status AS attempt,
          (SELECT payload_json->>'expected_revision' FROM events WHERE job_id=j.id AND type='hub_decision') AS revision,
          (SELECT count(*)::int FROM jobs WHERE parent_job_id=j.id) AS children,
          (SELECT count(*)::int FROM canvas_nodes WHERE job_id=j.id AND node_type='fact') AS facts,
          ARRAY(SELECT type FROM events WHERE job_id=j.id AND type IN ('fact','hub_decision','done') ORDER BY job_seq) AS events
          FROM jobs j JOIN job_attempts a ON a.job_id=j.id WHERE j.id=${fx.jobId}`;
        assert.deepEqual({ ...state }, { revision: late ? null : submittedRevision,
          status: late ? "failed" : "succeeded", attempt: late ? "failed" : "succeeded",
          children: late ? 0 : 1, facts: own ? 1 : 0, events: late ? [] : [...(own ? ["fact"] : []), "hub_decision", "done"] });
        if (late) {
          const hubs = await sql`SELECT id,status FROM jobs WHERE canvas_id=${canvasId} AND type='hub_reason' AND id<>${fx.jobId}`;
          assert.deepEqual(hubs.map(j => j.status), ["pending"]);
          const retry = hubs[0].id, attempt = randomUUID();
          await sql`UPDATE jobs SET status='running',started_at=now() WHERE id=${retry}`;
          await insertAttempt(retry, attempt);
          await sql.begin(async raw => {
            const tx = asSqlExecutor(raw);
            await core.lockCanvasForConvergence(tx, canvasId);
            const failed = await createSqlJobLifecycleApplication(tx).failExecution(retry, attempt, failure.message, { reason: failure.reason });
            assert.ok(failed);
            await core.advanceCanvasAfterTerminalJob(tx, { ...failed, canvas_id: canvasId }, "failed");
            await core.advanceCanvasAfterTerminalJob(tx, { id: fx.jobId, type: "hub_reason", canvas_id: canvasId, project_id: fx.projectId }, "failed");
          });
          const remaining = await sql`SELECT status FROM jobs WHERE canvas_id=${canvasId}`;
          assert.deepEqual(remaining.map(j => j.status), ["failed", "failed"]);
          const [canvas] = await sql`SELECT target_json->'convergence' AS state FROM canvases WHERE id=${canvasId}`;
          assert.equal(canvas.state.auto_stopped, true);
          assert.equal(canvas.state.paused_reason, "hub_decision_revision_conflict");
          await sql.begin(async raw => {
            const tx = asSqlExecutor(raw);
            await core.patchCanvasConvergence(tx, canvasId, { hub_paused: true, paused_reason: "人工暂停" });
            await core.advanceCanvasAfterTerminalJob(tx, { id: retry, type: "hub_reason", canvas_id: canvasId, project_id: fx.projectId }, "failed");
            assert.equal((await core.readCanvasConvergence(tx, canvasId)).paused_reason, "人工暂停");
          });
        }
      });
    }
  } finally {
    await app.close(); await sql.end({timeout:5});
    try {await admin.unsafe('DROP DATABASE "' + name + '" WITH (FORCE)');} finally {await admin.end();}
  }
});
