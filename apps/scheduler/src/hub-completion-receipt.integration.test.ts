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
    const { ingestEventBundle } = await import("./core.js");
    const { createSqlJobLifecycleApplication } = await import("./domains/job-lifecycle/index.js");
    const { buildAttemptState } = await import("./domains/job-attempt/model.js");
    const { completionDoneEventId } = await import("./domains/event-ingestion/completion-receipt.js");
    const fx = await import("./executor-real-terminal-race.fixture.js");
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
  } finally {
    await app.close(); await sql.end({timeout:5});
    try {await admin.unsafe('DROP DATABASE "' + name + '" WITH (FORCE)');} finally {await admin.end();}
  }
});
