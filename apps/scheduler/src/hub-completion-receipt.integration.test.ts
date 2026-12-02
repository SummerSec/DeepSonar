import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

test("HTTP completion receipts use the live executor Hub decision gate", { skip: !process.env.TEST_DATABASE_URL }, async () => {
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
    const fx = await import("./executor-real-terminal-race.fixture.js");
    await sql`INSERT INTO projects(id,name) VALUES(${fx.projectId},'Hub receipt test')`;
    for (const scenario of ["missing decision", "accepted plan", "ordinary worker"]) {
      const role = scenario === "ordinary worker" ? "role" : "hub";
      const snapshot = { role_kind: role, name: role, platform_tools: ["mark_job_done", "submit_plan", "submit_hub_decision"] };
      await sql`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
        VALUES(${fx.jobId},${fx.projectId},'audit','running',${sql.json(snapshot)},now(),3600,now()+interval '1 hour')`;
      await sql`INSERT INTO job_attempts(id,job_id,attempt_no) VALUES(${fx.attemptId},${fx.jobId},1)`;
      const grant = await api.mintJobCapabilityToken(fx.jobId);
      const post = (key: string, revision: number) => app.inject({method:"POST",
        url: `/control/v1/jobs/${fx.jobId}/operations/mark_job_done`,
        headers: {authorization: "Bearer " + grant.token, "idempotency-key":key, "x-deepsonar-proposal-revision": String(revision)},
        payload: {summary: "Synthetic receipt verification " + revision}});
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
  } finally {
    await app.close(); await sql.end({timeout:5});
    try {await admin.unsafe('DROP DATABASE "' + name + '" WITH (FORCE)');} finally {await admin.end();}
  }
});
