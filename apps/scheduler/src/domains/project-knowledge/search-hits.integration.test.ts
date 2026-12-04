import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalBlobStore, setSharedAssetBlobStoreForTests } from "../../blob-store/index.js";
import { createProjectKnowledgeApplication } from "./application.js";
import { registerKnowledgeBlob, writeKnowledgeBlob } from "./blobs.js";
import { canonical, sha256 } from "./types.js";
import { seedKnowledgeJob, withKnowledgeDatabase } from "./test-support.js";
import { readVersionUsage } from "./routes.js";
import { recordSearchHits } from "./search-hits.js";

const H = "a".repeat(64);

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

// #1321 验收：走真实检索/阅读入口（与 Control HTTP 同一个 handler），
// 只搜到没打开不算阅读；翻页只计当页；同一页重试不重复计数。
test("#1321 真实入口：只命中不算阅读，翻页只计当页，重试不重复", { skip: process.env.TEST_DATABASE_URL ? false : "TEST_DATABASE_URL unset" }, async () => {
  await withKnowledgeDatabase(async (db) => {
    const folder = await mkdtemp(join(tmpdir(), "hits-entry-"));
    setSharedAssetBlobStoreForTests(new LocalBlobStore(folder));
    try {
      const maker = await seedKnowledgeJob(db, undefined, []);
      const reader = await seedKnowledgeJob(db, maker.projectId, ["search_project_knowledge", "read_project_knowledge"]);
      const seedItem = async (logicalKey: string, title: string, keywords: string[] = ["hits-entry"]) => {
        const content = { kind: "memory", logical_key: logicalKey, title, keywords, content: `${title} 正文` };
        const blob = await writeKnowledgeBlob(db as never, content);
        await registerKnowledgeBlob(db as never, blob.hash, blob.bytes);
        const [item] = await db`INSERT INTO project_knowledge_items(project_id,kind,logical_key,title,keywords_json)
          VALUES(${maker.projectId},'memory',${logicalKey},${title},${db.json(keywords)}) RETURNING id`;
        const [version] = await db`INSERT INTO project_knowledge_versions(project_id,item_id,version,content_sha256,creator_job_id,creator_attempt_id,sources_json,governance_hash)
          VALUES(${maker.projectId},${item!.id},1,${blob.hash},${maker.jobId},${maker.attemptId},'[]'::jsonb,${H}) RETURNING id`;
        await db`UPDATE project_knowledge_items SET status='active',active_version_id=${version!.id},generation=1 WHERE id=${item!.id}`;
        return { itemId: String(item!.id), versionId: String(version!.id), hash: blob.hash, title, logicalKey, keywords };
      };

      const first = await seedItem("hits/first", "命中一");
      const second = await seedItem("hits/second", "命中二");
      // #1321 评审 r12：两条对照必须落在同一份 hash 正确的目录里，才会真的经过
      // visibleEntry() 与适用性判断——否则即使删掉这两条过滤，用例也不会红。
      const revoked = await seedItem("hits/revoked", "命中已撤销");
      const mismatched = await seedItem("hits/mismatched", "命中版本不匹配", ["hits-entry", "sw:openharmony:16.0"]);
      const entries = [first, second, revoked, mismatched].map((entry) => ({ item_id: entry.itemId,
        owner_project_id: maker.projectId, version_id: entry.versionId, version: 1, kind: "memory",
        hash: entry.hash, title: entry.title, logical_key: entry.logicalKey, keywords: entry.keywords }));
      // 冻结的目标环境是 Android 16：声明 sw:openharmony:16.0 的条目按「已知软件不同 ⇒ 不适用」被过滤。
      await db`UPDATE jobs SET agent_snapshot_json=${db.json({ platform_tools: ["search_project_knowledge", "read_project_knowledge"],
        environment: { software: "android", version: "16.0" },
        project_knowledge_catalog: { entries, hash: sha256(canonical(entries)) } })} WHERE id=${reader.jobId}`;
      // #1321 评审 r13：撤销必须在目录快照生成之后（本语句之前目录已含该条目且 hash 正确），
      // 否则「公告里说快照后撤销、实际先撤销」会让用例只证明「冻结时就不含它」。
      await db`UPDATE project_knowledge_versions SET revoked_at=now(), revoked_reason='演练撤销' WHERE id=${revoked.versionId}::uuid`;

      const app = createProjectKnowledgeApplication({ db, governanceHash: H });
      const base = { jobId: reader.jobId, projectId: reader.projectId, canvasId: reader.canvasId } as const;
      const search = async (cursor?: string) => (await app.invoke({ ...base, operationId: "search_project_knowledge",
        input: { query: "命中", limit: 1, ...(cursor ? { cursor } : {}) },
        eventId: randomUUID(), tokenId: randomUUID(), idempotencyKey: null })) as { items: unknown[]; next_cursor: string | null };
      const usage = async () => (await readVersionUsage(db as never, maker.projectId, [first.versionId, second.versionId])).usage;

      const page1 = await search();
      assert.equal(page1.items.length, 1, "limit=1 时第一页只返回一条");
      let snapshot = await usage();
      const hitFirst = snapshot.get(first.versionId);
      assert.deepEqual({ reads: hitFirst?.reads, hits: hitFirst?.hits }, { reads: 0, hits: 1 },
        "只被搜到、没打开：命中 1 次且读取仍为 0");

      const page2 = await search(String(page1.next_cursor));
      assert.equal(page2.items.length, 1, "翻页返回第二条");
      // #1321 评审 r13：只取前两页时，若过滤失效、坏条目刚好排到第三页，
      // 前两页的计数与「坏条目零记录」都会通过——必须断言第二页之后没有下一页。
      assert.equal(page2.next_cursor, null, "只有两条可见条目：第二页之后不得再有下一页");
      const returned = [...page1.items, ...page2.items].map((item) => String((item as { version_id?: string }).version_id)).sort();
      assert.deepEqual(returned, [first.versionId, second.versionId].sort(), "两页返回的正是两条可见版本，没有第三条");
      snapshot = await usage();
      assert.deepEqual({ first: snapshot.get(first.versionId)?.hits, second: snapshot.get(second.versionId)?.hits },
        { first: 1, second: 1 }, "翻页只计当页：两条各命中一次");

      await search(String(page1.next_cursor));
      snapshot = await usage();
      assert.deepEqual({ first: snapshot.get(first.versionId)?.hits, second: snapshot.get(second.versionId)?.hits },
        { first: 1, second: 1 }, "同一页重试不重复计数");

      const hitsFor = async (versionId: string) => {
        const [row] = await db`SELECT count(*)::int AS n FROM project_knowledge_search_hits
          WHERE project_id=${maker.projectId} AND version_id=${versionId}::uuid`;
        return Number(row?.n ?? 0);
      };
      assert.equal(await hitsFor(revoked.versionId), 0, "快照生成后撤销的版本不得被返回，也不得记成命中");
      assert.equal(await hitsFor(mismatched.versionId), 0, "冻结环境不匹配的条目不得被返回，也不得记成命中");
      const [hitTotal] = await db`SELECT count(*)::int AS n FROM project_knowledge_search_hits
        WHERE project_id=${maker.projectId}`;
      assert.equal(Number(hitTotal?.n ?? 0), 2, "两页各一条：命中记录总数必须仍为 2");

      await app.invoke({ ...base, operationId: "read_project_knowledge",
        input: { item_ref: first.itemId, version: 1, expected_hash: first.hash },
        eventId: randomUUID(), tokenId: randomUUID(), idempotencyKey: null });
      snapshot = await usage();
      assert.deepEqual({ reads: snapshot.get(first.versionId)?.reads, hits: snapshot.get(first.versionId)?.hits },
        { reads: 1, hits: 1 }, "真正打开一次后 reads=1，命中数不因阅读而增加");
    } finally {
      setSharedAssetBlobStoreForTests(null);
      await rm(folder, { recursive: true, force: true });
    }
  });
});
