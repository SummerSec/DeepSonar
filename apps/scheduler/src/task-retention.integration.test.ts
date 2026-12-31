import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

test("#2051 删除和清空重试共用外键保留规则", { timeout: 90_000 }, async (t) => {
  const connection = process.env.TEST_DATABASE_URL?.trim();
  if (!connection) return t.skip("未设置 TEST_DATABASE_URL");
  const url = new URL(connection);
  url.pathname = "/postgres";
  const admin = postgres(url.toString(), { max: 1 });
  const name = `task_retention_${randomUUID()}`;
  await admin`CREATE DATABASE ${admin(name)}`;
  t.after(async () => {
    try { await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`; } finally { await admin.end(); }
  });
  url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.toString();
  process.env.AGENT_MODE = "fake";
  process.env.DEEPSONAR_AUTH_REQUIRED = "false";
  process.env.DEEPSONAR_MASTER_KEY = "22".repeat(32);
  const { sql, migrate } = await import("./db.js");
  const { registerRoutes } = await import("./routes.js");
  const { encryptSecret } = await import("./credentials.js");
  const app = (await import("fastify")).default({ logger: false });
  t.after(async () => { await app.close(); await sql.end(); });
  await migrate();
  await app.register((await import("@fastify/websocket")).default);
  registerRoutes(app);
  await app.ready();

  await t.test("新增非级联外键必须登记清理或保留策略", async () => {
    const rows = await sql`SELECT conname FROM pg_constraint
      WHERE contype='f' AND confdeltype IN ('a','r')
        AND confrelid IN ('canvases'::regclass,'jobs'::regclass,'findings'::regclass,
                          'canvas_nodes'::regclass,'canvas_edges'::regclass)`;
    const wiped = [
      "jobs_project_canvas_fk", "task_reports_canvas_id_fkey", "canvas_nodes_canvas_id_fkey", "canvas_edges_canvas_id_fkey",
      "events_job_id_fkey", "findings_job_id_fkey", "finding_verification_rounds_verify_job_id_fkey",
      "canvas_nodes_canvas_job_fk", "jobs_project_finding_fk", "canvas_edges_canvas_from_node_fk", "canvas_edges_canvas_to_node_fk",
      "project_knowledge_usages_job_id_fkey", "project_knowledge_usages_project_id_job_id_fkey",
    ];
    const retained = [
      "project_finding_quality_obser_project_id_subject_finding_i_fkey", "device_leases_job_id_fkey",
      "job_continuations_source_job_id_fkey", "job_continuations_target_job_id_fkey", "job_continuations_budget_owner_job_id_fkey",
      "project_knowledge_work_canvas_id_fkey", "project_knowledge_work_active_job_id_fkey", "project_knowledge_work_origin_job_id_fkey",
      "project_knowledge_work_project_id_active_job_id_fkey", "project_knowledge_work_project_id_origin_job_id_fkey",
      "project_knowledge_versions_creator_job_id_fkey", "project_knowledge_versions_project_id_creator_job_id_fkey",
      "project_knowledge_proposals_maker_job_id_fkey", "project_knowledge_proposals_project_id_maker_job_id_fkey",
      "project_knowledge_job_assignments_job_id_fkey", "project_knowledge_job_assignments_project_id_job_id_fkey",
      "project_knowledge_receipts_job_id_fkey", "project_knowledge_receipts_project_id_job_id_fkey",
    ];
    const retainedOutsideBatch = [
      "findings_duplicate_of_same_project_fk", "jobs_parent_job_id_fkey", "jobs_budget_owner_job_id_fkey",
      "jobs_budget_execution_fk", "task_reports_report_job_id_fkey",
    ];
    const retainedOnDelete = ["canvas_workspace_snapshots_project_id_canvas_id_fkey", "job_workspace_snapshots_project_id_canvas_id_fkey"];
    assert.deepEqual(rows.map(row => row.conname).sort(),
      [...wiped, ...retained, ...retainedOutsideBatch, ...retainedOnDelete].sort());
  });

  const project = randomUUID(), credential = randomUUID();
  const secret = encryptSecret(randomUUID());
  await sql`INSERT INTO credentials(id,name,kind,provider,ciphertext,nonce,auth_tag,fingerprint,last4,status,agent_cli,settings_config_json)
    VALUES (${credential},'重试测试','llm_provider','openai',${secret.ciphertext},${secret.nonce},${secret.auth_tag},
      ${credential.slice(0, 16)},'test','active','pi',${sql.json({ providers: { custom: { api: "openai-completions", models: [{ id: "test/model" }] } } })})`;
  await sql`INSERT INTO projects(id,name,config_json) VALUES (${project},'任务保留',${sql.json({
    enabled_agent_clis: ["pi"], default_agent_cli: "pi", default_credential_id: credential, default_model_ref: "test/model",
  })})`;
  async function seed() {
    const canvas = randomUUID(), job = randomUUID(), finding = randomUUID();
    await sql`INSERT INTO canvases(id,project_id,title,target_json) VALUES (${canvas},${project},'任务','{"network_policy":{"allow_egress":false}}')`;
    await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES (${job},${project},${canvas},'audit','failed','{}')`;
    await sql`INSERT INTO findings(id,project_id,job_id,fingerprint,title) VALUES (${finding},${project},${job},'a','原发现')`;
    return { canvas, job, finding };
  }
  type Task = Awaited<ReturnType<typeof seed>>;
  const readTask = ({ canvas }: Task) => sql`SELECT to_jsonb(c) AS canvas, to_jsonb(j) AS job, to_jsonb(f) AS finding
    FROM canvases c JOIN jobs j ON j.canvas_id=c.id JOIN findings f ON f.job_id=j.id WHERE c.id=${canvas} ORDER BY f.id`;
  const duplicate = (job: string, target: string) => sql`INSERT INTO findings(project_id,job_id,fingerprint,title,disposition,duplicate_of)
    VALUES (${project},${job},'b','重复发现','duplicate',${target})`;
  const available = (task: Task) => app.inject({ method: "GET", url: `/tasks/${task.canvas}/retry-availability` });
  const digest = `sha256:${"a".repeat(64)}`;
  const protocol = randomUUID(), dataset = randomUUID();
  await sql`INSERT INTO project_finding_quality_protocols(id,project_id,protocol_digest,body_json,created_by_actor_type,created_by_actor_name)
    VALUES (${protocol},${project},${digest},'{}','internal','质量观测')`;
  await sql`INSERT INTO project_finding_quality_records(id,project_id,protocol_id,kind,record_digest,actor_type,actor_name,body_json)
    VALUES (${dataset},${project},${protocol},'dataset_admission',${digest},'internal','质量观测','{}')`;
  await sql`INSERT INTO project_finding_quality_work(project_id,protocol_id,dataset_record_id) VALUES (${project},${protocol},${dataset})`;
  const observe = (db: postgres.TransactionSql | typeof sql, finding: string, ordinal: number) => db`
    INSERT INTO project_finding_quality_observations(project_id,protocol_id,work_generation,dataset_record_id,
      subject_finding_id,ordinal,body_json,input_digest,record_digest)
    VALUES (${project},${protocol},1,${dataset},${finding},${ordinal},'{}',${digest},${digest})`;
  const sha = "a".repeat(64);
  await sql`INSERT INTO workspace_snapshot_blobs(content_sha256,archive_bytes,unpacked_bytes,file_count,blob_uri)
    VALUES (${sha},1,1,1,${`workspace-snapshots/sha256/aa/${sha}`})`;

  for (const method of ["DELETE", "POST"] as const) {
    const retry = method === "POST";
    const request = (task: Task) => app.inject({ method, url: `/tasks/${task.canvas}${retry ? "/retry" : ""}` });
    async function refused(task: Task, retained: Record<string, number>, kind: string) {
      const before = await readTask(task);
      const response = await request(task);
      assert.equal(response.statusCode, 409, response.body);
      const body = response.json();
      assert.equal(body.error_code, "TASK_DELETE_KNOWLEDGE_RETAINED");
      assert.deepEqual(body.retained, retained);
      assert.deepEqual(body.retained_kinds, [kind]);
      assert.match(body.next_action, retry ? /新建任务/ : /归档/);
      assert.doesNotMatch(body.error + body.next_action, /[a-zA-Z]|23503/);
      assert.deepEqual(await readTask(task), before);
      if (retry) assert.deepEqual((await available(task)).json(), { allowed: false, ...body });
    }
    async function cleared(task: Task) {
      const response = await request(task);
      assert.equal(response.statusCode, retry ? 201 : 200, response.body);
      assert.equal((await sql`SELECT id FROM findings WHERE job_id=${task.job}`).length, 0);
      assert.equal((await sql`SELECT id FROM canvases WHERE id=${task.canvas}`).length, retry ? 1 : 0);
      const jobs = await sql`SELECT id,type,status FROM jobs WHERE canvas_id=${task.canvas}`;
      assert.deepEqual([...jobs], retry ? [{ id: response.json().id, type: "hub_reason", status: "pending" }] : []);
      assert.notEqual(jobs[0]?.id, task.job);
    }
    await t.test(`${method} 保留不可变质量观测`, async () => {
      const task = await seed();
      await observe(sql, task.finding, retry ? 1 : 0);
      const rows = () => sql`SELECT * FROM project_finding_quality_observations WHERE subject_finding_id=${task.finding}`;
      const before = await rows();
      await refused(task, { quality_observations: 1 }, "quality_observation");
      assert.deepEqual(await rows(), before);
    });
    await t.test(`${method} 保留跨画布重复处置，不改写引用方`, async () => {
      const task = await seed(), other = await seed();
      await duplicate(task.job, task.finding);
      await duplicate(other.job, task.finding);
      const before = await readTask(other);
      await refused(task, { external_duplicates: 1 }, "external_duplicate");
      assert.deepEqual(await readTask(other), before);
    });
    await t.test(`${method} 等待并发外键写入提交后重新计数`, async () => {
      const task = await seed(), other = await seed();
      assert.deepEqual((await available(task)).json(), { allowed: true });
      const { response } = await sql.begin(async tx => {
        await observe(tx, task.finding, retry ? 3 : 2);
        await tx`UPDATE findings SET disposition='duplicate', duplicate_of=${task.finding} WHERE id=${other.finding}`;
        const response = Promise.resolve(request(task));
        // 只在确认清理方已阻塞于当前连接的外键锁后才提交，避免用固定延时猜测并发顺序。
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const waiting = await tx`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
          if (waiting.length) return { response };
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail("清理没有等待正在写入的外键引用");
      });
      const blocked = await response;
      assert.equal(blocked.statusCode, 409, blocked.body);
      assert.deepEqual(blocked.json().retained, { quality_observations: 1, external_duplicates: 1 });
      assert.deepEqual(blocked.json().retained_kinds, ["quality_observation", "external_duplicate"]);
    });
    await t.test(`${method} 保留外部任务依赖和报告来源`, async () => {
      const task = await seed(), other = await seed();
      await sql`UPDATE jobs SET parent_job_id=${task.job} WHERE id=${other.job}`;
      await sql`INSERT INTO jobs(project_id,canvas_id,type,status,agent_snapshot_json,budget_owner_job_id,budget_execution_job_id)
        VALUES (${project},${other.canvas},'audit','failed','{}',${task.job},NULL),
               (${project},NULL,'audit','failed','{}',NULL,${task.job})`;
      await sql`INSERT INTO task_reports(project_id,canvas_id,version,report_job_id,input_uri,input_sha256)
        VALUES (${project},${other.canvas},1,${task.job},'report',${sha})`;
      await refused(task, { external_jobs: 3, external_reports: 1 }, "external_reference");
    });
    await t.test(`${method} 快照阻止删画布，重试仅清掉旧执行的挂载引用`, async () => {
      const task = await seed(), snapshot = randomUUID();
      await sql`INSERT INTO canvas_workspace_snapshots(id,project_id,canvas_id,kind,snapshot_version,content_sha256,manifest_sha256,origin,created_by)
        VALUES (${snapshot},${project},${task.canvas},'analysis_context',1,${sha},${sha},'human','测试')`;
      if (!retry) {
        await refused(task, { workspace_snapshots: 1 }, "workspace_snapshot");
        await sql`UPDATE canvas_workspace_snapshots SET status='archived', archived_at=now() WHERE id=${snapshot}`;
        await refused(task, { workspace_snapshots: 1 }, "workspace_snapshot");
      }
      await sql`INSERT INTO job_workspace_snapshots(job_id,snapshot_id,project_id,canvas_id,kind,snapshot_version,content_sha256,mount_path)
        VALUES (${task.job},${snapshot},${project},${task.canvas},'analysis_context',1,${sha},'/workspace/.deepsonar/snapshots/analysis_context')`;
      const rows = () => sql`SELECT * FROM canvas_workspace_snapshots JOIN workspace_snapshot_blobs USING(content_sha256) WHERE id=${snapshot}`;
      const before = await rows();
      assert.deepEqual((await available(task)).json(), { allowed: true });
      if (retry) await cleared(task);
      else await refused(task, { workspace_snapshots: 1 }, "workspace_snapshot");
      assert.deepEqual(await rows(), before);
      assert.equal((await sql`SELECT job_id FROM job_workspace_snapshots WHERE snapshot_id=${snapshot}`).length, retry ? 0 : 1);
    });
    await t.test(`${method} 同画布重复处置随原发现单批清除`, async () => {
      const task = await seed();
      await duplicate(task.job, task.finding);
      await cleared(task);
    });
    await t.test(`${method} 普通任务原子清理`, async () => cleared(await seed()));
  }
});
