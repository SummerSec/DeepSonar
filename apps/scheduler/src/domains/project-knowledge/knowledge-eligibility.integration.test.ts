import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.TEST_DATABASE_URL;

/**
 * #1321 第一片：只读资格统计只按「独立任务」计负评，并且不触发任何下架动作。
 * 同一任务的多次失败只能算一次；满 5 个独立任务才是候选。
 */
test("#1321 资格统计按独立任务计负评，且不写库", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { registerProjectKnowledgeRoutes } = await import("./routes.js");
  const fastify = (await import("fastify")).default;

  await withKnowledgeDatabase(async (raw) => {
    // SAFETY: 一次性库句柄与连接句柄暴露同一套 tagged-template 接口。
    const db = raw as unknown as typeof import("../../db.js").sql;
    const app = fastify({ logger: false });
    const projectId = randomUUID();
    const actor = {
      type: "user" as const, id: randomUUID(), name: "owner", projectId,
      scopes: ["projects:read", "projects:write", "tasks:read"], role: "operator" as const,
    };
    await app.register(async (instance) => {
      instance.addHook("onRequest", async (request) => { (request as { actor?: unknown }).actor = actor; });
      registerProjectKnowledgeRoutes(instance as never, { db: db as never, recordAudit: async () => {} } as never);
    });
    await app.ready();

    await db`INSERT INTO projects(id,name) VALUES(${projectId},'eligibility')`;
    const canvasId = `elig-${randomUUID()}`;
    await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvasId},${projectId},'eligibility')`;
    const itemId = randomUUID(), versionId = randomUUID();
    const hash = "a".repeat(64);
    await db`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
      VALUES(${hash},2,'application/json',${`test://${hash}`})`;
    await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
      VALUES(${itemId},${projectId},'memory','elig','资格统计')`;
    const mkJob = async (rootId?: string) => {
      const jobId = randomUUID(), attemptId = randomUUID();
      await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,budget_owner_job_id)
        VALUES(${jobId},${projectId},${canvasId},'explore','succeeded',${db.json({} as never)},${rootId ?? null})`;
      await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,sandbox_id)
        VALUES(${attemptId},${jobId},1,'succeeded','terminal',${`sandbox-${attemptId}`})`;
      return { jobId, attemptId };
    };
    const owner = await mkJob();
    await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
      creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${versionId},${projectId},${itemId},1,${hash},${owner.jobId},${owner.attemptId},'[]',${hash})`;
    await db`UPDATE project_knowledge_items SET active_version_id=${versionId},status='active' WHERE id=${itemId}`;

    const usage = async (job: { jobId: string; attemptId: string }, outcome: string | null) => {
      await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
        owner_project_id,version_id,feedback_json)
        VALUES(${projectId},${job.jobId},${job.attemptId},${`s-${randomUUID()}`},${hash},${projectId},${versionId},
          ${outcome === null ? null : db.json({ outcome } as never)})`;
    };

    // 同一根任务下的 5 个 Job 各失败一次：只算一个独立根任务，不得成为候选。
    for (let i = 0; i < 5; i += 1) await usage(await mkJob(owner.jobId), "failure");
    let res = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=10` });
    assert.equal(res.statusCode, 200, res.body);
    let row = res.json().items.find((entry: { id: string }) => entry.id === itemId);
    assert.ok(row, "列表必须返回该条目");
    assert.equal(row.eligibility.negative_distinct_tasks, 1, "同一根的多个 Job 只算一次");
    assert.equal(row.eligibility.retirement_candidate, false, "单任务失败不足以成为候选");

    // 再补 4 个不同根的失败：满 5 个根才候选。
    for (let i = 0; i < 4; i += 1) await usage(await mkJob(), "failure");
    res = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=10` });
    row = res.json().items.find((entry: { id: string }) => entry.id === itemId);
    assert.equal(row.eligibility.negative_distinct_tasks, 5);
    assert.equal(row.eligibility.retirement_candidate, true);

    // 一次显式正面评价：记录最后确认使用时间，且不改变条目状态。
    await usage(await mkJob(), "success");
    res = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=10` });
    row = res.json().items.find((entry: { id: string }) => entry.id === itemId);
    assert.ok(typeof row.eligibility.last_confirmed_use_at === "string", "成功评价必须记录时间");
    const [item] = await db`SELECT status FROM project_knowledge_items WHERE id=${itemId}`;
    assert.equal(String(item.status), "active", "只读统计不得改动条目状态");

    // 闲置按「条目年龄」判定：老条目 + 唯一一条负评也应成为候选（证明年龄路径生效）。
    const oldItemId = randomUUID(), oldVersionId = randomUUID();
    await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title,created_at)
      VALUES(${oldItemId},${projectId},'memory','old-elig','老条目', now() - interval '400 days')`;
    await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
      creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${oldVersionId},${projectId},${oldItemId},1,${hash},${owner.jobId},${owner.attemptId},'[]',${hash})`;
    await db`UPDATE project_knowledge_items SET active_version_id=${oldVersionId},status='active' WHERE id=${oldItemId}`;
    const oldJob = await mkJob();
    await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
      owner_project_id,version_id,feedback_json)
      VALUES(${projectId},${oldJob.jobId},${oldJob.attemptId},${`s-${randomUUID()}`},${hash},${projectId},${oldVersionId},
        ${db.json({ outcome: "failure" } as never)})`;
    res = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=20` });
    const oldRow = res.json().items.find((entry: { id: string }) => entry.id === oldItemId);
    assert.equal(oldRow.eligibility.negative_distinct_tasks, 1);
    assert.equal(oldRow.eligibility.retirement_candidate, true, "老条目 + 负评应成为候选（年龄路径）");
    await app.close();
  });
});
