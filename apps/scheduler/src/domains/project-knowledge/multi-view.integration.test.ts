import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import Fastify from "fastify";
import type { Actor } from "../../auth.js";
import { setSharedAssetBlobStoreForTests, sharedAssetBlobUri, type BlobStore } from "../../blob-store/index.js";
import { registerProjectKnowledgeRoutes } from "./routes.js";
import { seedKnowledgeJob, type TestSql, withKnowledgeDatabase } from "./test-support.js";

if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL is required for multi-view knowledge integration");

function makeBlobStore() {
  const blobs = new Map<string, Buffer>();
  const store: BlobStore = {
    kind: "fs",
    put: async (key, value) => { blobs.set(key, value); },
    get: async (key) => {
      const value = blobs.get(key);
      if (!value) throw new Error(`missing blob ${key}`);
      return value;
    },
    exists: async (key) => blobs.has(key),
    materializeLocal: async () => { throw new Error("unused"); },
  };
  return {
    store,
    remove: (hash: string) => blobs.delete(sharedAssetBlobUri(hash)),
    putCandidate: async (db: TestSql, candidate: Record<string, unknown>) => {
      const bytes = Buffer.from(JSON.stringify(candidate), "utf8");
      const hash = createHash("sha256").update(bytes).digest("hex");
      blobs.set(sharedAssetBlobUri(hash), bytes);
      await db`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
        VALUES(${hash},${bytes.length},'application/json',${sharedAssetBlobUri(hash)})
        ON CONFLICT (content_sha256) DO NOTHING`;
      return hash;
    },
  };
}

test("#1609 P2-8 global GET /knowledge enforces project scope, archived exclusion and pagination before slicing", async () => {
  await withKnowledgeDatabase(async (db) => {
    const projectA = await seedKnowledgeJob(db);
    const projectB = await seedKnowledgeJob(db);
    const archivedProject = await seedKnowledgeJob(db);
    await db`UPDATE projects SET name='核心鉴权项目' WHERE id=${projectA.projectId}`;
    await db`UPDATE projects SET name='支付网关项目' WHERE id=${projectB.projectId}`;
    await db`UPDATE projects SET name='已归档项目', status='archived', archived_at=now() WHERE id=${archivedProject.projectId}`;

    const { store, putCandidate } = makeBlobStore();
    setSharedAssetBlobStoreForTests(store);

    const seedItem = async (
      owner: { projectId: string; jobId: string; attemptId: string },
      logicalKey: string,
      title: string,
      content: string,
      updatedOffsetSec: number,
    ) => {
      const itemId = randomUUID();
      const versionId = randomUUID();
      const hash = await putCandidate(db, { kind: "memory", logical_key: logicalKey, title, keywords: [], content });
      await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title,updated_at)
        VALUES(${itemId},${owner.projectId},'memory',${logicalKey},${title},now() + (${updatedOffsetSec} * interval '1 second'))`;
      await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
        creator_job_id,creator_attempt_id,sources_json,governance_hash)
        VALUES(${versionId},${owner.projectId},${itemId},1,${hash},${owner.jobId},${owner.attemptId},'[]',${hash})`;
      await db`UPDATE project_knowledge_items SET active_version_id=${versionId},status='active' WHERE id=${itemId}`;
      return { itemId, versionId, hash };
    };

    const itemA = await seedItem(projectA, "auth-rule-a", "鉴权头转发边界", "项目 A 的鉴权正文", 10);
    const itemB = await seedItem(projectB, "pay-rule-b", "支付签名防重放", "项目 B 的支付正文", 20);
    await seedItem(archivedProject, "archived-rule", "归档项目不应出现", "归档正文", 30);

    const app = Fastify();
    let actor: Actor = { type: "api_token", id: "global-reader", name: "global-reader", role: "operator", projectId: null, scopes: ["projects:read", "projects:write"] };
    app.addHook("onRequest", async (request) => { request.actor = actor; });
    registerProjectKnowledgeRoutes(app, { db: db as never, recordAudit: (async () => {}) as never });

    try {
      // 全局 token 能看到全部未归档项目条目，并附带 project_name 与 summary，且排除归档项目。
      let res = await app.inject({ method: "GET", url: "/knowledge" });
      assert.equal(res.statusCode, 200, res.body);
      const allItems = res.json().items as Array<{ id: string; project_name: string; summary: string }>;
      assert.deepEqual(allItems.map((row) => row.id), [itemB.itemId, itemA.itemId]);
      assert.equal(allItems[0]!.project_name, "支付网关项目");
      assert.equal(allItems[0]!.summary, "项目 B 的支付正文");
      assert.equal(allItems[1]!.project_name, "核心鉴权项目");

      // 按项目名或标题搜索 + 分页。
      res = await app.inject({ method: "GET", url: `/knowledge?query=${encodeURIComponent("核心鉴权")}` });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemA.itemId]);

      res = await app.inject({ method: "GET", url: `/knowledge?project_id=${projectA.projectId}` });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemA.itemId]);

      // #2120 Search impressions and exact version reads never vote or change idle eligibility.
      const path = `/projects/${projectA.projectId}/knowledge`;
      const versionPath = `${path}/${itemA.itemId}/versions/${itemA.versionId}`;
      const baseline = (await app.inject({ method: "GET", url: path })).json().items[0];
      assert.deepEqual((await app.inject({ method: "GET", url: versionPath })).json().human_access, { search_hits: 0, reads: 0 });
      actor = { ...actor, type: "user", projectId: projectA.projectId };
      for (const url of ["/knowledge?query=auth-rule", path + "?query=auth-rule", path + "?query=no-match", path]) {
        const response = await app.inject({ method: "GET", url });
        assert.equal(response.statusCode, 200, response.body);
      }
      const denied = await app.inject({ method: "GET",
        url: `/projects/${projectB.projectId}/knowledge/${itemB.itemId}/versions/${itemB.versionId}` });
      assert.equal(denied.statusCode, 403);
      const read = await app.inject({ method: "GET", url: versionPath });
      assert.equal(read.statusCode, 200, read.body);
      assert.deepEqual(read.json().human_access, { search_hits: 2, reads: 1 });
      await Promise.all([1, 2].map(() => app.inject({ method: "GET", url: versionPath })));
      const [daily] = await db`SELECT count(*)::int AS n, sum(reads)::int AS reads FROM project_knowledge_human_access`;
      assert.deepEqual([daily.n, daily.reads], [1, 3]);
      const current = (await app.inject({ method: "GET", url: path })).json().items[0];
      assert.deepEqual(current.usage, baseline.usage);
      assert.deepEqual(current.eligibility, baseline.eligibility);
      assert.equal((await db`SELECT * FROM project_knowledge_search_hits`).length, 0);
      assert.equal((await db`SELECT * FROM project_knowledge_usages`).length, 0);

      // Make only the optional statistics table unavailable in this isolated database.
      await db`ALTER TABLE project_knowledge_human_access RENAME TO unavailable_human_access`;
      try {
        for (const url of ["/knowledge?query=auth-rule", path + "?query=auth-rule"]) {
          const result = await app.inject({ method: "GET", url });
          assert.equal(result.statusCode, 200, result.body);
          assert.equal(result.json().human_access_unavailable, true);
          assert.equal(result.json().items[0].id, itemA.itemId);
        }
        const available = await app.inject({ method: "GET", url: versionPath });
        assert.equal(available.statusCode, 200, available.body);
        assert.equal(available.json().human_access, null);
        assert.equal(available.json().candidate.content, "项目 A 的鉴权正文");
      } finally {
        await db`ALTER TABLE unavailable_human_access RENAME TO project_knowledge_human_access`;
      }

      // 项目级 token：分页前先按项目过滤（即便 projectB 更新更晚，limit=1 也必须返回 projectA 自己的条目）。
      actor = {
        type: "api_token",
        id: "proj-a-reader",
        name: "proj-a-reader",
        role: "operator",
        projectId: projectA.projectId,
        scopes: ["projects:read"],
      };
      res = await app.inject({ method: "GET", url: "/knowledge?limit=1" });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemA.itemId]);
      assert.equal(res.json().next_offset, null);

      // 项目级 token 指定其他 project_id 必须拒绝。
      res = await app.inject({ method: "GET", url: `/knowledge?project_id=${projectB.projectId}` });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error_code, "KNOWLEDGE_SCOPE_DENIED");

      // 无 projects:read 权限必须拒绝。
      actor = { type: "api_token", id: "no-scope", name: "no-scope", role: "viewer", projectId: null, scopes: [] };
      res = await app.inject({ method: "GET", url: "/knowledge" });
      assert.equal(res.statusCode, 403);
    } finally {
      await app.close();
    }
  });
});

test("knowledge list sort (human_up/helpful/adoptions/reads/failure/updated + asc/desc) and human reviews stay isolated from Agent usages", async () => {
  await withKnowledgeDatabase(async (db) => {
    const projectA = await seedKnowledgeJob(db);
    const projectB = await seedKnowledgeJob(db);
    const jobA2 = await seedKnowledgeJob(db, projectA.projectId);
    const jobA3 = await seedKnowledgeJob(db, projectA.projectId);
    await db`UPDATE projects SET name='排序测试项目A' WHERE id=${projectA.projectId}`;
    await db`UPDATE projects SET name='排序测试项目B' WHERE id=${projectB.projectId}`;

    const { store, putCandidate } = makeBlobStore();
    setSharedAssetBlobStoreForTests(store);

    const seedItem = async (
      owner: { projectId: string; jobId: string; attemptId: string },
      logicalKey: string,
      title: string,
      keywords: string[],
      updatedOffsetSec: number,
    ) => {
      const itemId = randomUUID();
      const versionId = randomUUID();
      const hash = await putCandidate(db, { kind: "memory", logical_key: logicalKey, title, keywords, content: `${title} 正文` });
      await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title,keywords_json,updated_at)
        VALUES(${itemId},${owner.projectId},'memory',${logicalKey},${title},${db.json(keywords)},now() + (${updatedOffsetSec} * interval '1 second'))`;
      await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
        creator_job_id,creator_attempt_id,sources_json,governance_hash)
        VALUES(${versionId},${owner.projectId},${itemId},1,${hash},${owner.jobId},${owner.attemptId},'[]',${hash})`;
      await db`UPDATE project_knowledge_items SET active_version_id=${versionId},status='active' WHERE id=${itemId}`;
      return { itemId, versionId, hash };
    };

    // itemNewest 更新最晚但 0 点赞；itemHelpful 更新最早但有 2 个有用与 1 次采纳；itemFailure 更新居中且有 2 个无用（含 2 次采纳）。
    const itemHelpful = await seedItem(projectA, "sort-helpful", "高赞经验", ["sw:nginx:1.25", "auth-tag"], 10);
    const itemFailure = await seedItem(projectA, "sort-failure", "待清理负评经验", ["legacy-tag"], 20);
    const itemNewest = await seedItem(projectB, "sort-newest", "最新条目", ["fresh-tag"], 30);

    await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,owner_project_id,version_id,feedback_json)
      VALUES
        (${projectA.projectId},${projectA.jobId},${projectA.attemptId},'sel-h1',${itemHelpful.hash},${projectA.projectId},${itemHelpful.versionId},
          '{"outcome":"success","adopted":true,"evidence_refs":["fact-1"]}'::jsonb),
        (${projectA.projectId},${jobA2.jobId},${jobA2.attemptId},'sel-h2',${itemHelpful.hash},${projectA.projectId},${itemHelpful.versionId},
          '{"outcome":"success","adopted":false,"evidence_refs":[]}'::jsonb),
        (${projectA.projectId},${jobA3.jobId},${jobA3.attemptId},'sel-h3',${itemHelpful.hash},${projectA.projectId},${itemHelpful.versionId},
          '{"outcome":"inapplicable","adopted":false,"evidence_refs":[]}'::jsonb),
        (${projectA.projectId},${projectA.jobId},${projectA.attemptId},'sel-f1',${itemFailure.hash},${projectA.projectId},${itemFailure.versionId},
          '{"outcome":"failure","adopted":true,"evidence_refs":["fact-2"]}'::jsonb),
        (${projectA.projectId},${jobA2.jobId},${jobA2.attemptId},'sel-f2',${itemFailure.hash},${projectA.projectId},${itemFailure.versionId},
          '{"outcome":"failure","adopted":true,"evidence_refs":["fact-3"]}'::jsonb),
        (${projectA.projectId},${jobA3.jobId},${jobA3.attemptId},'sel-u3',${itemFailure.hash},${projectA.projectId},${itemFailure.versionId},
          NULL)`;
    await db`INSERT INTO project_knowledge_search_hits(project_id,owner_project_id,job_id,attempt_id,item_id,version_id,version,kind,page_offset,ordinal,query_sha256)
      VALUES
        (${projectA.projectId},${projectA.projectId},${projectA.jobId},${projectA.attemptId},${itemHelpful.itemId},${itemHelpful.versionId},1,'memory',0,0,${"1".repeat(64)}),
        (${projectA.projectId},${projectA.projectId},${jobA2.jobId},${jobA2.attemptId},${itemHelpful.itemId},${itemHelpful.versionId},1,'memory',0,0,${"2".repeat(64)}),
        (${projectA.projectId},${projectA.projectId},${projectA.jobId},${projectA.attemptId},${itemFailure.itemId},${itemFailure.versionId},1,'memory',0,1,${"1".repeat(64)})`;

    const app = Fastify();
    let actor: Actor = { type: "user", id: "reviewer-1", name: "Alice", role: "operator", projectId: null, scopes: ["projects:read", "projects:write"] };
    app.addHook("onRequest", async (request) => { request.actor = actor; });
    registerProjectKnowledgeRoutes(app, { db: db as never, recordAudit: (async () => {}) as never });

    try {
      // 人工点赞与评语：Alice 与 Bob 给 itemFailure 点赞（共 2 赞），Alice 给 itemHelpful 点踩并附评语。
      let res = await app.inject({
        method: "PUT",
        url: `/projects/${projectA.projectId}/knowledge/${itemFailure.itemId}/human-review`,
        payload: { vote: "up", comment: "排查前置条件非常清晰" },
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().summary.up, 1);
      assert.equal(res.json().summary.my_vote, "up");
      assert.equal(res.json().summary.my_comment, "排查前置条件非常清晰");

      res = await app.inject({
        method: "PUT",
        url: `/projects/${projectA.projectId}/knowledge/${itemHelpful.itemId}/human-review`,
        payload: { vote: "down", comment: "建议补充回滚路径" },
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().summary.down, 1);

      actor = { type: "user", id: "reviewer-2", name: "Bob", role: "operator", projectId: projectA.projectId, scopes: ["projects:read", "projects:write"] };
      res = await app.inject({
        method: "PUT",
        url: `/projects/${projectA.projectId}/knowledge/${itemFailure.itemId}/human-review`,
        payload: { vote: "up" },
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().summary.up, 2);

      // viewer 角色只读，不能提交或撤回人工评价，但可以查看人工评价列表。
      actor = { type: "user", id: "viewer-1", name: "Viewer", role: "viewer", projectId: projectA.projectId, scopes: ["projects:read", "projects:write"] };
      res = await app.inject({
        method: "PUT",
        url: `/projects/${projectA.projectId}/knowledge/${itemFailure.itemId}/human-review`,
        payload: { vote: "up" },
      });
      assert.equal(res.statusCode, 403);
      res = await app.inject({
        method: "DELETE",
        url: `/projects/${projectA.projectId}/knowledge/${itemFailure.itemId}/human-review`,
      });
      assert.equal(res.statusCode, 403);
      res = await app.inject({
        method: "GET",
        url: `/projects/${projectA.projectId}/knowledge/${itemFailure.itemId}/human-reviews`,
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().summary.up, 2);
      assert.equal(res.json().items.length, 2);

      // 切回 Alice：验证人工点赞/点踩排序（desc / asc）与 Agent 使用统计完全隔离。
      actor = { type: "user", id: "reviewer-1", name: "Alice", role: "operator", projectId: null, scopes: ["projects:read", "projects:write"] };
      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=human_down&order=desc` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId, itemFailure.itemId]);

      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=human_up&order=desc&limit=1` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemFailure.itemId]);
      assert.equal(res.json().items[0].human_reviews.up, 2);
      assert.equal(res.json().items[0].human_reviews.my_vote, "up");
      assert.equal(res.json().items[0].usage.reads, 3, "人工评价不得改写 Agent usage 计数");

      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=human_up&order=asc` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId, itemFailure.itemId]);

      res = await app.inject({ method: "GET", url: "/knowledge?sort=human_up&order=desc&limit=1" });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemFailure.itemId]);

      // 详情包含人工点赞摘要；撤回后计数归零且不删他人评价。
      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge/${itemFailure.itemId}` });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().human_reviews.up, 2);
      assert.equal(res.json().human_reviews.my_comment, "排查前置条件非常清晰");

      res = await app.inject({
        method: "DELETE",
        url: `/projects/${projectA.projectId}/knowledge/${itemHelpful.itemId}/human-review`,
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().removed, true);
      assert.equal(res.json().summary.down, 0);
      assert.equal(res.json().summary.my_vote, null);

      // 项目级：按点赞降序在分页前排序，limit=1 先拿到高赞条目；升序则先拿到低赞条目。
      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=helpful&order=desc&limit=1` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId]);
      assert.equal(res.json().next_offset, 1);

      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=helpful&order=asc` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemFailure.itemId, itemHelpful.itemId]);

      // 项目级：按确认采纳降序与升序排列。
      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=adoptions&order=desc` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemFailure.itemId, itemHelpful.itemId]);

      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=adoptions&order=asc` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId, itemFailure.itemId]);

      // 项目级：按搜索命中（itemHelpful 2 > itemFailure 1）、不适用（itemHelpful 1 > 0）、未评价（itemFailure 1 > 0）与人工点踩排序。
      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=hits&order=desc` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId, itemFailure.itemId]);

      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=hits&order=asc` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemFailure.itemId, itemHelpful.itemId]);

      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=inapplicable&order=desc` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId, itemFailure.itemId]);

      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=unrated&order=desc` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemFailure.itemId, itemHelpful.itemId]);

      // 项目级：按负评升序/降序排列。
      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=failure&order=desc` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemFailure.itemId, itemHelpful.itemId]);

      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=failure&order=asc` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId, itemFailure.itemId]);

      // 项目级：按关键词标签检索。
      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?query=${encodeURIComponent("sw:nginx:1.25")}` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId]);

      // 全局跨项目：按点赞降序与更新时间升序在分页前生效。
      res = await app.inject({ method: "GET", url: "/knowledge?sort=helpful&order=desc&limit=1" });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId]);
      assert.equal(res.json().next_offset, 1);

      res = await app.inject({ method: "GET", url: "/knowledge?sort=updated&order=asc" });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId, itemFailure.itemId, itemNewest.itemId]);

      // 项目级：默认 helpful desc 按 Agent 有用评价倒序。
      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId, itemFailure.itemId]);

      // 全局跨项目：默认 helpful desc 按 Agent 有用评价倒序，同分按 updated_at desc 兜底。
      res = await app.inject({ method: "GET", url: "/knowledge" });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemHelpful.itemId, itemNewest.itemId, itemFailure.itemId]);

      // 全局跨项目：显式 updated desc 按更新时间倒序。
      res = await app.inject({ method: "GET", url: "/knowledge?sort=updated&order=desc" });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json().items.map((row: { id: string }) => row.id), [itemNewest.itemId, itemFailure.itemId, itemHelpful.itemId]);

      // 非法 sort / order 值 fail closed 返回 400。
      res = await app.inject({ method: "GET", url: `/projects/${projectA.projectId}/knowledge?sort=invalid_sort` });
      assert.equal(res.statusCode, 400);
      res = await app.inject({ method: "GET", url: "/knowledge?sort=helpful&order=sideways" });
      assert.equal(res.statusCode, 400);
    } finally {
      await app.close();
    }
  });
});

test("#1609 P2-8 task GET /canvases/:id/knowledge keeps pinned historical version immutable across current-version edits", async (t) => {
  await withKnowledgeDatabase(async (db) => {
    const owner = await seedKnowledgeJob(db);
    const other = await seedKnowledgeJob(db);
    await db`UPDATE projects SET name='任务视角项目' WHERE id=${owner.projectId}`;

    const { store, putCandidate, remove } = makeBlobStore();
    setSharedAssetBlobStoreForTests(store);

    const createdItemId = randomUUID();
    const createdV1Id = randomUUID();
    const createdV1Hash = await putCandidate(db, {
      kind: "memory",
      logical_key: "task-created-rule",
      title: "初始任务规则标题",
      keywords: ["auth"],
      content: "任务固定 v1 不可变正文",
    });
    await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
      VALUES(${createdItemId},${owner.projectId},'memory','task-created-rule','初始任务规则标题')`;
    await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
      creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${createdV1Id},${owner.projectId},${createdItemId},1,${createdV1Hash},${owner.jobId},${owner.attemptId},'[]',${createdV1Hash})`;
    await db`UPDATE project_knowledge_items SET active_version_id=${createdV1Id},status='active' WHERE id=${createdItemId}`;

    // 同时记录一条被该任务实际使用并采纳的既有知识。
    const usedItemId = randomUUID();
    const usedV1Id = randomUUID();
    const usedV1Hash = await putCandidate(db, {
      kind: "memory",
      logical_key: "task-used-rule",
      title: "历史复用知识",
      keywords: ["jwt"],
      content: "被本轮任务采纳的 v1 正文",
    });
    await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
      VALUES(${usedItemId},${owner.projectId},'memory','task-used-rule','历史复用知识')`;
    await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
      created_by_type,created_by,sources_json,governance_hash)
      VALUES(${usedV1Id},${owner.projectId},${usedItemId},1,${usedV1Hash},'human','seed-reviewer','[]',${usedV1Hash})`;
    await db`UPDATE project_knowledge_items SET active_version_id=${usedV1Id},status='active' WHERE id=${usedItemId}`;
    await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,owner_project_id,version_id,feedback_json)
      VALUES(${owner.projectId},${owner.jobId},${owner.attemptId},'project-memory:task-used-rule@1',${usedV1Hash},${owner.projectId},${usedV1Id},
        '{"outcome":"success","adopted":true,"evidence_refs":["fact-1"]}'::jsonb)`;

    const app = Fastify();
    let actor: Actor = {
      type: "api_token",
      id: "task-maintainer",
      name: "task-maintainer",
      role: "operator",
      projectId: owner.projectId,
      scopes: ["projects:read", "projects:write"],
    };
    app.addHook("onRequest", async (request) => { request.actor = actor; });
    registerProjectKnowledgeRoutes(app, { db: db as never, recordAudit: (async () => {}) as never });

    try {
      let res = await app.inject({ method: "GET", url: `/canvases/${encodeURIComponent(owner.canvasId)}/knowledge` });
      assert.equal(res.statusCode, 200, res.body);
      const before = res.json().items as Array<Record<string, unknown>>;
      assert.equal(before.length, 2);
      const createdBefore = before.find((row) => row.id === createdItemId)!;
      const usedBefore = before.find((row) => row.id === usedItemId)!;
      assert.deepEqual(createdBefore.relations, ["created"]);
      assert.equal(createdBefore.pinned_version_id, createdV1Id);
      assert.equal(createdBefore.pinned_version, 1);
      assert.equal(createdBefore.pinned_title, "初始任务规则标题");
      assert.equal(createdBefore.pinned_summary, "任务固定 v1 不可变正文");
      assert.deepEqual(usedBefore.relations, ["used"]);
      assert.equal(usedBefore.adopted, true);

      // 人工就地修订当前版本为 v2（改标题与正文）。
      res = await app.inject({
        method: "POST",
        url: `/projects/${owner.projectId}/knowledge/${createdItemId}/versions`,
        payload: {
          expected_version: 1,
          title: "修订后的 v2 新标题",
          content: "修订后的 v2 新正文",
          reason: "补充边界条件",
        },
      });
      assert.equal(res.statusCode, 201, res.body);
      const revised = res.json() as { version_ref: string; version: number };
      assert.equal(revised.version, 2);

      // 再次读取任务视角：pinned_version / pinned_title / pinned_summary 仍锁死在 v1，current_* 指向 v2。
      res = await app.inject({ method: "GET", url: `/canvases/${encodeURIComponent(owner.canvasId)}/knowledge` });
      assert.equal(res.statusCode, 200, res.body);
      const after = (res.json().items as Array<Record<string, unknown>>).find((row) => row.id === createdItemId)!;
      assert.equal(after.pinned_version_id, createdV1Id, "任务固定版本 ID 不得随当前版本编辑漂移");
      assert.equal(after.pinned_version, 1);
      assert.equal(after.pinned_title, "初始任务规则标题", "任务固定标题不得被 v2 标题覆写");
      assert.equal(after.pinned_summary, "任务固定 v1 不可变正文", "任务固定摘要不得被 v2 正文覆写");
      assert.equal(after.current_version, 2);
      assert.equal(after.current_title, "修订后的 v2 新标题");
      assert.equal(after.current_active_version_id, revised.version_ref);

      // 精确读取 v1 版本正文仍保持原样。
      res = await app.inject({ method: "GET", url: `/projects/${owner.projectId}/knowledge/${createdItemId}/versions/${createdV1Id}` });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().candidate.content, "任务固定 v1 不可变正文");
      assert.equal(res.json().item.title, "初始任务规则标题");

      const list = async (query = "", limit = 20, offset = 0) => {
        const params = new URLSearchParams({ query, limit: String(limit), offset: String(offset) });
        const response = await app.inject({ method: "GET", url: `/canvases/${encodeURIComponent(owner.canvasId)}/knowledge?${params}` });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ items: Record<string, unknown>[]; next_offset: number | null }>();
      };

      await t.test("#2120 任务搜索仅记录返回页中的固定版本", async () => {
        const token = actor;
        actor = { ...actor, type: "user" };
        try {
          const first = await list("task-", 1);
          assert.equal(first.next_offset, 1);
          const hits = await db`SELECT version_id,search_hits::int AS n FROM project_knowledge_human_access`;
          assert.equal(hits.length, 1);
          assert.equal(hits[0].version_id, first.items[0].pinned_version_id);
          assert.equal(hits[0].n, 1);
          assert.notEqual(hits[0].version_id, revised.version_ref);
        } finally { actor = token; }
      });

      await t.test("#2053 先匹配固定标题、可见当前标题和逻辑键，再按命中记录分页", async () => {
        for (const query of ["初始任务", "修订后的 V2", "TASK-CREATED"]) {
          assert.deepEqual(await list(query, 1), { items: [after], next_offset: null });
        }
        const first = await list("task-", 1);
        assert.equal(first.next_offset, 1);
        const second = await list("task-", 1, 1);
        assert.deepEqual([...first.items, ...second.items], (await list()).items);
        assert.equal(second.next_offset, null);
        assert.equal(after.pinned_content_missing, false);
      });

      const governance = await seedKnowledgeJob(db, owner.projectId);
      const [work] = await db`INSERT INTO project_knowledge_work(project_id,trigger_key,state,stage,governance_hash)
        VALUES(${owner.projectId},${"knowledge:collect:" + governance.jobId},'completed','settle',${createdV1Hash}) RETURNING id`;
      await db`INSERT INTO project_knowledge_job_assignments(job_id,project_id,work_id,stage)
        VALUES(${governance.jobId},${owner.projectId},${String(work?.id)},'maker')`;
      const restrictedId = randomUUID();
      const restrictedTitle = "受限治理新版";
      const restrictedHash = await putCandidate(db, { kind: "memory", title: restrictedTitle, content: "受限正文" });
      const sources = [{ kind: "task", job_id: governance.jobId, content_hash: restrictedHash }];
      await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
        creator_job_id,creator_attempt_id,sources_json,governance_hash)
        VALUES(${restrictedId},${owner.projectId},${createdItemId},3,${restrictedHash},${owner.jobId},${owner.attemptId},
          ${db.json(sources)},${restrictedHash})`;
      await db`UPDATE project_knowledge_items SET title=${restrictedTitle},active_version_id=${restrictedId},
        generation=generation+1,updated_at=now() WHERE id=${createdItemId}`;

      await t.test("#2053 受限新版既不能遮住可读的固定版，也不能从元数据或查询推断", async () => {
        const visible = await list();
        assert.equal(visible.items.length, 2, "同一任务创建的受限 v3 自身不可见");
        const pinned = visible.items.find((item) => item.id === createdItemId);
        assert.deepEqual(pinned, { ...after, current_title: null, current_version: null, current_status: null,
          current_active_version_id: null, generation: null, updated_at: null });
        assert.deepEqual(await list("初始任务", 1), { items: [pinned], next_offset: null });
        assert.deepEqual(await list("受限治理", 1), { items: [], next_offset: null });
        // 受限历史的原文即使丢失，也不能触发读者的检索不完整提示。
        remove(restrictedHash);
        assert.deepEqual(await list("受限治理", 1), { items: [], next_offset: null });
        await putCandidate(db, { kind: "memory", title: restrictedTitle, content: "受限正文" });
        actor = { ...actor, scopes: ["projects:read", "tasks:read"] };
        const allowed = await list("受限治理");
        assert.equal(allowed.items.length, 2);
        assert.ok(allowed.items.every((item) => item.current_version === 3 && item.current_title === restrictedTitle));
      });

      await t.test("#2053 跨批检索不截断末尾命中，也不把未命中行计入偏移", async () => {
        await db`INSERT INTO project_knowledge_versions(project_id,item_id,version,content_sha256,
          creator_job_id,creator_attempt_id,sources_json,governance_hash)
          SELECT ${owner.projectId},${usedItemId},n,${usedV1Hash},${owner.jobId},${owner.attemptId},'[]',${usedV1Hash}
          FROM generate_series(2,10) AS n`;
        const last = await list("初始任务", 1);
        assert.deepEqual(last.items.map((item) => item.pinned_version_id), [createdV1Id]);
        assert.equal(last.next_offset, null);
        const page = await list("历史复用", 1, 8);
        assert.deepEqual(page.items.map((item) => item.pinned_version), [2]);
        assert.equal(page.next_offset, 9);
        assert.deepEqual(await list("历史复用", 1, 9), { items: [usedBefore], next_offset: null });
      });

      await t.test("#2150 精确版本原文没有字符串标题时不得借用受限生效标题", async () => {
        actor = { ...actor, scopes: ["projects:read"] };
        const versionId = randomUUID();
        const hash = await putCandidate(db, { kind: "memory", title: 42, content: "可见的旧正文" });
        await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
          created_by_type,created_by,sources_json,governance_hash)
          VALUES(${versionId},${owner.projectId},${createdItemId},4,${hash},'human','seed-reviewer','[]',${hash})`;
        const version = await app.inject({ method: "GET", url: `/projects/${owner.projectId}/knowledge/${createdItemId}/versions/${versionId}` });
        assert.equal(version.statusCode, 200, version.body);
        assert.equal(version.json().item.title, null);
        assert.equal(version.json().candidate.content, "可见的旧正文");
        assert.ok(!version.body.includes(restrictedTitle));
      });

      await t.test("#2053 固定原文丢失或校验失败只标记该版本，不借用新版标题", async () => {
        actor = { ...actor, scopes: ["projects:read", "tasks:read"] };
        for (const corrupt of [false, true]) {
          if (corrupt) await store.put(sharedAssetBlobUri(createdV1Hash), Buffer.from("{}"));
          else remove(createdV1Hash);
          const missing = (await list()).items.find((item) => item.pinned_version_id === createdV1Id);
          assert.equal(missing?.pinned_content_missing, true);
          assert.equal(missing?.pinned_title, null);
          assert.equal(missing?.title, null);
          assert.equal(missing?.pinned_summary, null);
          assert.equal(missing?.current_title, restrictedTitle);
          assert.deepEqual(await list("初始任务"), { items: [], next_offset: null, search_incomplete: true });
          const hits = await list("受限治理");
          assert.equal(hits.items.length, 2);
          assert.ok(!("search_incomplete" in hits));
        }
      });

      // 不存在的画布返回 404。
      res = await app.inject({ method: "GET", url: "/canvases/canvas-does-not-exist/knowledge" });
      assert.equal(res.statusCode, 404);
      assert.equal(res.json().error_code, "CANVAS_NOT_FOUND");

      // 跨项目 token 访问另一项目的任务知识必须 403。
      actor = { ...actor, projectId: other.projectId };
      res = await app.inject({ method: "GET", url: `/canvases/${encodeURIComponent(owner.canvasId)}/knowledge` });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error_code, "KNOWLEDGE_SCOPE_DENIED");
    } finally {
      await app.close();
      setSharedAssetBlobStoreForTests(null);
    }
  });
});
