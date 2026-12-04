import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { withKnowledgeDatabase } from "./test-support.js";
import { readVersionUsage } from "./routes.js";
import { recordSearchHits } from "./search-hits.js";

// #1321：命中记账的真库语义——按精确版本计数、重试不重复、同名不同来源各自计数、旧版本单独回查。
test("#1321 命中记账按精确版本计数，重试不重复，同名不同来源各自成条", { skip: process.env.TEST_DATABASE_URL ? false : "TEST_DATABASE_URL unset" }, async () => {
  await withKnowledgeDatabase(async (db) => {
    const caller = randomUUID();
    const sourceA = randomUUID();
    const sourceB = randomUUID();
    for (const id of [caller, sourceA, sourceB]) {
      await db`INSERT INTO projects (id, name) VALUES (${id}, ${`p-${id.slice(0, 6)}`}) ON CONFLICT (id) DO NOTHING`;
    }
    // 版本行的 (project_id, creator_job_id) 复合外键要求创建 Job 属于同一项目：按项目各建一个种子 Job
    const seedJob = async (project: string, status: string, phase: string) => {
      const canvas = randomUUID();
      await db`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvas}, ${project}, 'seed', '{}'::jsonb)`;
      const job = randomUUID();
      await db`INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${job}, ${project}, ${canvas}, 'explore', ${status}, '{}'::jsonb, '{}'::jsonb)`;
      const attempt = randomUUID();
      // job_attempts.status 只接受 active/succeeded/failed/... ，Job 的 running 对应 Attempt 的 active
      const attemptStatus = status === "running" ? "active" : status;
      await db`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES (${attempt}, ${job}, 1, ${attemptStatus}, ${phase})`;
      return { job, attempt };
    };
    const callerJob = await seedJob(caller, "running", "agent.ready");
    const creatorA = await seedJob(sourceA, "succeeded", "terminal");
    const creatorB = await seedJob(sourceB, "succeeded", "terminal");

    const seedItem = async (owner: string, creator: { job: string; attempt: string }, title: string) => {
      const item = randomUUID();
      await db`INSERT INTO project_knowledge_items (id, project_id, kind, logical_key, title, keywords_json, status)
        VALUES (${item}, ${owner}, 'skill', 'shared/deploy', ${title}, '[]'::jsonb, 'draft')`;
      return item;
    };
    const seedVersion = async (owner: string, creator: { job: string; attempt: string }, item: string, version: number) => {
      const id = randomUUID();
      const hash = `${version}`.repeat(1).padEnd(1, "0").repeat(64);
      await db`INSERT INTO shared_asset_blobs (content_sha256, bytes, content_type, blob_uri)
        VALUES (${hash}, 2, 'application/json', ${`test://${hash}`}) ON CONFLICT (content_sha256) DO NOTHING`;
      await db`INSERT INTO project_knowledge_versions (id, project_id, item_id, version, content_sha256, creator_job_id, creator_attempt_id, sources_json, governance_hash)
        VALUES (${id}, ${owner}, ${item}, ${version}, ${hash}, ${creator.job}, ${creator.attempt}, '[]'::jsonb, ${"f".repeat(64)})`;
      return { item_id: item, owner_project_id: owner, version_id: id, version, kind: "skill" };
    };

    // 来源 A 与 B 各有同名 Skill（同 logical_key）；来源 A 有 v1 与 v2 两个版本
    const itemA = await seedItem(sourceA, creatorA, "部署 A");
    const itemB = await seedItem(sourceB, creatorB, "部署 B");
    const a1 = await seedVersion(sourceA, creatorA, itemA, 1);
    const a2 = await seedVersion(sourceA, creatorA, itemA, 2);
    const b1 = await seedVersion(sourceB, creatorB, itemB, 1);
    await db`UPDATE project_knowledge_items SET status='active', active_version_id=${a2.version_id} WHERE id=${itemA}`;
    await db`UPDATE project_knowledge_items SET status='active', active_version_id=${b1.version_id} WHERE id=${itemB}`;

    const ctx = { projectId: caller, jobId: callerJob.job, attemptId: callerJob.attempt, querySha256: "c".repeat(64), pageOffset: 0 };
    const page = [a2, b1];
    assert.equal(await recordSearchHits(db as never, ctx, page), 2, "同页两条同名不同来源必须各自记账");
    const rows = await db<{ version_id: string }[]>`SELECT version_id::text AS version_id FROM project_knowledge_search_hits WHERE project_id=${caller}`;
    assert.deepEqual(rows.map((row) => row.version_id).sort(), [a2.version_id, b1.version_id].sort());

    // 同一 Attempt 内重试同一页：不重复计数
    assert.equal(await recordSearchHits(db as never, ctx, page), 0, "重试不得重复记账");
    const [counted] = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM project_knowledge_search_hits WHERE project_id=${caller}`;
    assert.equal(Number(counted.n), 2);

    // 旧版本单独回查：只出现旧版本的记录，不混入新版本
    assert.equal(await recordSearchHits(db as never, { ...ctx, pageOffset: 10 }, [a1]), 1);
    const [old] = await db<{ version: number }[]>`SELECT version FROM project_knowledge_search_hits WHERE project_id=${caller} AND version_id=${a1.version_id}`;
    assert.equal(Number(old.version), 1, "旧版本记录必须是 v1");
    const [newerOld] = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM project_knowledge_search_hits WHERE project_id=${caller} AND version_id=${a1.version_id} AND version <> 1`;
    assert.equal(Number(newerOld.n), 0, "旧版本回查不得混入新版本记录");

    // r6：只被搜索命中、从未打开的版本没有 usages 行，统计必须以已授权版本为基表左连接，
    // 否则 hits 子查询没有机会执行并回落成全零。
    const versions = [a1.version_id, b1.version_id];
    const hitsOnly = await readVersionUsage(db as never, caller, versions);
    assert.deepEqual(hitsOnly.usage.get(a1.version_id), { available: true, reads: 0, adoptions: 0, hits: 1 },
      "只命中未打开：hits=1 且 reads=0，不得回落成 0");
    assert.deepEqual(hitsOnly.usage.get(b1.version_id), { available: true, reads: 0, adoptions: 0, hits: 1 },
      "另一来源版本各自计数，不串计");

    // 打开一次本项目自有版本（口径：只统计本项目自有知识；跨项目授权 Skill 不在本投影内）
    const ownItem = await seedItem(caller, callerJob, "自有部署知识");
    const ownVersion = await seedVersion(caller, callerJob, ownItem, 1);
    await db`UPDATE project_knowledge_items SET status='active', active_version_id=${ownVersion.version_id} WHERE id=${ownItem}`;
    await db`INSERT INTO project_knowledge_usages (id, project_id, job_id, attempt_id, selector, content_sha256, owner_project_id, version_id)
      SELECT ${randomUUID()}, ${caller}, ${callerJob.job}, ${callerJob.attempt}, ${`s-${ownVersion.version_id}`},
             v.content_sha256, v.project_id, v.id
        FROM project_knowledge_versions v WHERE v.project_id=${caller} AND v.id=${ownVersion.version_id}`;
    const afterRead = await readVersionUsage(db as never, caller, [a1.version_id, b1.version_id, ownVersion.version_id]);
    assert.deepEqual(afterRead.usage.get(ownVersion.version_id), { available: true, reads: 1, adoptions: 0, hits: 0 },
      "自有版本打开一次后 reads=1，且从未命中则 hits=0");
    assert.deepEqual(afterRead.usage.get(a1.version_id), { available: true, reads: 0, adoptions: 0, hits: 1 },
      "外部来源版本即便有权搜索也不计入本投影读取");
    assert.deepEqual(afterRead.usage.get(b1.version_id), { available: true, reads: 0, adoptions: 0, hits: 1 },
      "另一版本仍不串计");
  });
});
