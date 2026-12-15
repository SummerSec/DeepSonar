import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import Fastify from "fastify";
import type { Actor } from "../../auth.js";
import { setSharedAssetBlobStoreForTests, sharedAssetBlobUri, type BlobStore } from "../../blob-store/index.js";
import { registerProjectKnowledgeRoutes } from "./routes.js";
import { seedKnowledgeJob, withKnowledgeDatabase } from "./test-support.js";

if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL is required for multi-view knowledge integration");

function makeBlobStore(): { store: BlobStore; putCandidate: (db: any, candidate: Record<string, unknown>) => Promise<string> } {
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
    putCandidate: async (db, candidate) => {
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

test("#1609 P2-8 task GET /canvases/:id/knowledge keeps pinned historical version immutable across current-version edits", async () => {
  await withKnowledgeDatabase(async (db) => {
    const owner = await seedKnowledgeJob(db);
    const other = await seedKnowledgeJob(db);
    await db`UPDATE projects SET name='任务视角项目' WHERE id=${owner.projectId}`;

    const { store, putCandidate } = makeBlobStore();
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
      assert.equal(res.statusCode, 200, res.body);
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
    }
  });
});
