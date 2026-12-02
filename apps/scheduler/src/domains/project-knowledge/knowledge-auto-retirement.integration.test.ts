import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import Fastify from "fastify";
import { setSharedAssetBlobStoreForTests, type BlobStore } from "../../blob-store/index.js";
import type { Actor } from "../../auth.js";
import { mergeGlobalRulesPatch } from "../../core.js";
import { createProjectKnowledgeApplication } from "./application.js";
import { freezeProjectKnowledgeCatalog } from "./catalog-snapshot.js";
import { createHumanKnowledgeItem, restoreHumanKnowledgeItem, reviseHumanKnowledgeItem } from "./human-knowledge.js";
import {
  assessKnowledgeRetirementProtection,
  AUTO_RETIRED_IDLE_REASON,
  AUTO_RETIRED_NEGATIVE_REASON,
  KNOWLEDGE_AUDIT_AUTO_RETIRED,
  KNOWLEDGE_AUDIT_RESTORED,
  resetKnowledgeRetirementSweepCursorForTests,
  sweepKnowledgeAutoRetirements,
} from "./retirement.js";
import { registerProjectKnowledgeRoutes } from "./routes.js";
import { seedKnowledgeJob, withKnowledgeDatabase } from "./test-support.js";
import { canonical, KnowledgeOperationError, sha256, type KnowledgeDb } from "./types.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const DAY_MS = 86_400_000;

function installMemoryBlobStore(): Map<string, Buffer> {
  const bytes = new Map<string, Buffer>();
  const store: BlobStore = {
    kind: "fs",
    put: async (key, value) => { bytes.set(key, Buffer.from(value)); },
    get: async (key) => {
      const value = bytes.get(key);
      if (!value) throw new Error(`missing blob ${key}`);
      return value;
    },
    exists: async (key) => bytes.has(key),
    materializeLocal: async () => { throw new Error("unused"); },
  };
  setSharedAssetBlobStoreForTests(store);
  return bytes;
}

async function createMemoryJobWithCatalog(
  db: KnowledgeDb,
  projectId: string,
  canvasId: string,
  rootJobId?: string,
) {
  const jobId = randomUUID();
  const attemptId = randomUUID();
  const catalog = await freezeProjectKnowledgeCatalog(db, projectId);
  const tools = ["search_project_knowledge", "read_project_knowledge", "pull_skill", "record_knowledge_feedback", "get_knowledge_receipt"];
  await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,lease_expires_at,agent_snapshot_json,budget_owner_job_id)
    VALUES(${jobId},${projectId},${canvasId},'explore','running',now()+interval '1 hour',
      ${db.json({ platform_tools: tools, project_knowledge_catalog: catalog } as never)},${rootJobId ?? null})`;
  // job_attempts_phase_check 只允许 preparing/provision*/agent.*/settling/terminal/interrupted/unknown：
  // 'running' 会被真实 PostgreSQL 以 23514 拒绝（#1391 gate-db-core 的 PostgresError 就是这个）。
  await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,sandbox_id)
    VALUES(${attemptId},${jobId},1,'active','agent.ready',${`sandbox-${attemptId}`})`;
  const factId = randomUUID();
  const factBody = { observation: `fact-${jobId}` };
  await db`INSERT INTO canvas_nodes(id,canvas_id,job_id,node_type,title,body_json,verification_status)
    VALUES(${factId},${canvasId},${jobId},'fact','evidence',${db.json(factBody)},'unverified')`;
  const factHash = sha256(canonical({ kind: "fact", id: factId, body: factBody, verification_status: "unverified" }));
  return {
    jobId, attemptId, catalog,
    evidenceRef: { kind: "fact" as const, ref: factId, content_hash: factHash },
  };
}

async function submitMemoryFeedback(
  app: ReturnType<typeof createProjectKnowledgeApplication>,
  job: Awaited<ReturnType<typeof createMemoryJobWithCatalog>>,
  projectId: string,
  canvasId: string,
  itemRef: string,
  version: number,
  expectedHash: string,
  feedback: { outcome: "success" | "failure" | "inapplicable"; next_action: "reuse" | "revise" | "retire"; reason: string; adopted?: boolean },
  idempotencyKey = randomUUID(),
) {
  const read = await app.invoke({
    jobId: job.jobId, projectId, canvasId, operationId: "read_project_knowledge",
    input: { item_ref: itemRef, version, expected_hash: expectedHash },
    eventId: randomUUID(), tokenId: "tok", idempotencyKey: null,
  });
  const usageRef = String(read.usage_ref);
  const adopted = feedback.adopted ?? true;
  return {
    usageRef,
    result: await app.invoke({
      jobId: job.jobId, projectId, canvasId, operationId: "record_knowledge_feedback",
      input: {
        usage_ref: usageRef,
        outcome: feedback.outcome,
        next_action: feedback.next_action,
        reason: feedback.reason,
        evidence_refs: [job.evidenceRef],
        ...(adopted === undefined ? {} : { adopted }),
      },
      eventId: randomUUID(), tokenId: "tok", idempotencyKey,
    }),
  };
}

async function submitSkillFeedback(
  db: KnowledgeDb,
  app: ReturnType<typeof createProjectKnowledgeApplication>,
  job: Awaited<ReturnType<typeof createMemoryJobWithCatalog>>,
  projectId: string,
  canvasId: string,
  logicalKey: string,
  versionId: string,
  version: number,
  expectedHash: string,
  feedback: { outcome: "success" | "failure" | "inapplicable"; next_action: "reuse" | "revise" | "retire"; reason: string; adopted?: boolean },
  idempotencyKey = randomUUID(),
) {
  const usageId = randomUUID();
  const selector = `project:${projectId}:${logicalKey}:v${version}`;
  await db`INSERT INTO project_knowledge_usages(id,project_id,job_id,attempt_id,selector,content_sha256,owner_project_id,version_id)
    VALUES(${usageId},${projectId},${job.jobId},${job.attemptId},${selector},${expectedHash},${projectId},${versionId})`;
  const adopted = feedback.adopted ?? true;
  return {
    usageRef: usageId,
    result: await app.invoke({
      jobId: job.jobId, projectId, canvasId, operationId: "record_knowledge_feedback",
      input: {
        usage_ref: usageId,
        outcome: feedback.outcome,
        next_action: feedback.next_action,
        reason: feedback.reason,
        evidence_refs: [job.evidenceRef],
        ...(adopted === undefined ? {} : { adopted }),
      },
      eventId: randomUUID(), tokenId: "tok", idempotencyKey,
    }),
  };
}

test("#1321 负评自动下架、缺因拒收补交、同任务去重、宽限期与恢复闭环", {
  skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL",
}, async () => {
  process.env.AGENT_MODE = "fake";
  installMemoryBlobStore();
  try {
    await withKnowledgeDatabase(async (raw) => {
      const db = raw as unknown as KnowledgeDb;
      const seed = await seedKnowledgeJob(db);
      const author = { projectId: seed.projectId, id: "op-1", name: "operator" };
      const knowledgeApp = createProjectKnowledgeApplication({ db, governanceHash: "a".repeat(64) });
      const created = await createHumanKnowledgeItem(db, author, {
        kind: "memory", logical_key: "retire-negative", title: "旧排障方法", keywords: ["ops"],
        content: "先执行旧脚本 A 检查配置",
      });
      const [v1] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${created.version_ref}`;
      const v1Hash = String(v1!.content_sha256);

      // 1. 同一根任务下 5 个子 Job 连续负评：只计 1 票，不触发下架。
      const rootJob = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      for (let i = 0; i < 5; i += 1) {
        const child = i === 0 ? rootJob : await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId, rootJob.jobId);
        await submitMemoryFeedback(knowledgeApp, child, seed.projectId, seed.canvasId, created.item_ref, 1, v1Hash, {
          outcome: "failure", next_action: "retire", reason: `同根任务第 ${i + 1} 次失败`,
        });
      }
      let [itemRow] = await db`SELECT status, retired_reason FROM project_knowledge_items WHERE id=${created.item_ref}`;
      assert.equal(itemRow!.status, "active", "同一根任务多次负评不得触发下架");

      // 2. 缺理由/纯空白理由被拒绝（model_correctable，零入票、零回执），补正后重新提交成功且仅计 1 票。
      const secondRoot = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      const read2 = await knowledgeApp.invoke({
        jobId: secondRoot.jobId, projectId: seed.projectId, canvasId: seed.canvasId,
        operationId: "read_project_knowledge",
        input: { item_ref: created.item_ref, version: 1, expected_hash: v1Hash },
        eventId: randomUUID(), tokenId: "tok", idempotencyKey: null,
      });
      const usage2 = String(read2.usage_ref);
      const badKey = randomUUID();
      await assert.rejects(
        knowledgeApp.invoke({
          jobId: secondRoot.jobId, projectId: seed.projectId, canvasId: seed.canvasId,
          operationId: "record_knowledge_feedback",
          input: {
            usage_ref: usage2, outcome: "failure", next_action: "retire", reason: "   \t\n ",
            evidence_refs: [secondRoot.evidenceRef],
          },
          eventId: randomUUID(), tokenId: "tok", idempotencyKey: badKey,
        }),
        (err: unknown) => err instanceof KnowledgeOperationError
          && err.error_code === "KNOWLEDGE_INPUT_INVALID"
          && err.category === "model_correctable"
          && err.path === "reason",
      );
      assert.equal((await db`SELECT count(*)::int AS n FROM project_knowledge_receipts WHERE job_id=${secondRoot.jobId}`)[0]!.n, 0);
      assert.equal((await db`SELECT feedback_json FROM project_knowledge_usages WHERE id=${usage2}`)[0]!.feedback_json, null);

      const goodKey = randomUUID();
      await knowledgeApp.invoke({
        jobId: secondRoot.jobId, projectId: seed.projectId, canvasId: seed.canvasId,
        operationId: "record_knowledge_feedback",
        input: {
          usage_ref: usage2, outcome: "failure", next_action: "retire", reason: "补齐原因：命令在新版本已失效",
          adopted: true,
          evidence_refs: [secondRoot.evidenceRef],
        },
        eventId: randomUUID(), tokenId: "tok", idempotencyKey: goodKey,
      });
      // 已接受反馈仍禁止换 key 改写。
      await assert.rejects(
        knowledgeApp.invoke({
          jobId: secondRoot.jobId, projectId: seed.projectId, canvasId: seed.canvasId,
          operationId: "record_knowledge_feedback",
          input: {
            usage_ref: usage2, outcome: "failure", next_action: "retire", reason: "试图换 key 覆写原理由",
            evidence_refs: [secondRoot.evidenceRef],
          },
          eventId: randomUUID(), tokenId: "tok", idempotencyKey: randomUUID(),
        }),
        (err: unknown) => err instanceof KnowledgeOperationError && err.error_code === "KNOWLEDGE_IDEMPOTENCY_CONFLICT",
      );

      // 3. 补齐第 3、4 个独立根任务：仍为 active 且保留在冻结推荐目录中。
      for (let i = 3; i <= 4; i += 1) {
        const job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
        await submitMemoryFeedback(knowledgeApp, job, seed.projectId, seed.canvasId, created.item_ref, 1, v1Hash, {
          outcome: "failure", next_action: "retire", reason: `独立根任务 ${i} 实测无效`,
        });
      }
      [itemRow] = await db`SELECT status FROM project_knowledge_items WHERE id=${created.item_ref}`;
      assert.equal(itemRow!.status, "active", "4 个独立根任务时不得提前下架");
      const catalogAt4 = await freezeProjectKnowledgeCatalog(db, seed.projectId);
      assert.ok(catalogAt4.entries.some((e) => e.item_id === created.item_ref), "阈值前仍进入推荐目录");

      // 4. 第 5 个独立根任务提交负评：立即自动下架，退出推荐目录，写持久审计，不生成任何新模型 Job/work。
      const jobsBefore5 = Number((await db`SELECT count(*)::int AS n FROM jobs WHERE project_id=${seed.projectId}`)[0]!.n);
      const worksBefore5 = Number((await db`SELECT count(*)::int AS n FROM project_knowledge_work WHERE project_id=${seed.projectId}`)[0]!.n);
      const job5 = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      await submitMemoryFeedback(knowledgeApp, job5, seed.projectId, seed.canvasId, created.item_ref, 1, v1Hash, {
        outcome: "failure", next_action: "retire", reason: "独立根任务 5 实测确认无用",
      });
      [itemRow] = await db`SELECT status, retired_reason FROM project_knowledge_items WHERE id=${created.item_ref}`;
      assert.equal(itemRow!.status, "retired");
      assert.equal(itemRow!.retired_reason, AUTO_RETIRED_NEGATIVE_REASON);
      assert.equal(Number((await db`SELECT count(*)::int AS n FROM jobs WHERE project_id=${seed.projectId}`)[0]!.n), jobsBefore5 + 1, "自动下架不得额外拉起模型 Job");
      assert.equal(Number((await db`SELECT count(*)::int AS n FROM project_knowledge_work WHERE project_id=${seed.projectId}`)[0]!.n), worksBefore5, "自动下架不得创建治理 work");
      const catalogAfter5 = await freezeProjectKnowledgeCatalog(db, seed.projectId);
      assert.equal(catalogAfter5.entries.some((e) => e.item_id === created.item_ref), false, "自动下架后立即停止向新任务推荐");
      const autoAudits = await db`SELECT action, after_json FROM audit_logs
        WHERE project_id=${seed.projectId} AND resource_id=${created.item_ref} AND action=${KNOWLEDGE_AUDIT_AUTO_RETIRED}`;
      assert.equal(autoAudits.length, 1, "必须落盘自动下架持久审计");

      // 5. 授权用户仍可读历史版本与详情中的宽限期/引用保护；物理清理保持关闭。
      const http = Fastify({ logger: false });
      const actor: Actor = {
        type: "user", id: "op-1", name: "operator", projectId: seed.projectId,
        scopes: ["projects:read", "projects:write", "tasks:read"], role: "operator",
      };
      http.addHook("onRequest", async (req) => { req.actor = actor; });
      registerProjectKnowledgeRoutes(http, { db: db as never, recordAudit: async () => {} });
      await http.ready();
      const detailRes = await http.inject({ method: "GET", url: `/projects/${seed.projectId}/knowledge/${created.item_ref}` });
      assert.equal(detailRes.statusCode, 200, detailRes.body);
      const detail = detailRes.json() as {
        status: string;
        retirement: {
          retired_reason: string;
          grace: { in_grace_period: boolean; grace_days: number };
          restorable: boolean;
          physical_purge_allowed: boolean;
          deletion_enabled: boolean;
          protected_references: { audit_logs: number; usages: number; historic_job_snapshots: number; shared_blobs: number };
        };
      };
      assert.equal(detail.status, "retired");
      assert.equal(detail.retirement.retired_reason, AUTO_RETIRED_NEGATIVE_REASON);
      assert.equal(detail.retirement.grace.in_grace_period, true);
      assert.equal(detail.retirement.grace.grace_days, 30);
      assert.equal(detail.retirement.restorable, true);
      assert.equal(detail.retirement.physical_purge_allowed, false);
      assert.equal(detail.retirement.deletion_enabled, false);
      assert.ok(detail.retirement.protected_references.audit_logs >= 1);
      assert.ok(detail.retirement.protected_references.usages >= 9);
      assert.ok(detail.retirement.protected_references.historic_job_snapshots >= 1);
      assert.ok(detail.retirement.protected_references.shared_blobs >= 1);

      const versionRes = await http.inject({
        method: "GET",
        url: `/projects/${seed.projectId}/knowledge/${created.item_ref}/versions/${created.version_ref}`,
      });
      assert.equal(versionRes.statusCode, 200, "下架后历史版本仍应对授权用户可读");

      // 6. 宽限期满后拒绝恢复（KNOWLEDGE_GRACE_EXPIRED）；宽限期内受管恢复成功并恢复推荐，且下一次扫描不会立即再次下架。
      const futureAfterGrace = new Date(Date.now() + 31 * DAY_MS);
      const expiredCheck = await assessKnowledgeRetirementProtection(db, seed.projectId, created.item_ref, { now: futureAfterGrace });
      assert.equal(expiredCheck?.grace?.in_grace_period, false);
      assert.equal(expiredCheck?.restorable, false);
      assert.equal(expiredCheck?.restore_block_reason, "grace_period_expired");
      await assert.rejects(
        restoreHumanKnowledgeItem(db, author, created.item_ref, { now: futureAfterGrace }),
        (err: unknown) => err instanceof KnowledgeOperationError && err.error_code === "KNOWLEDGE_GRACE_EXPIRED",
      );

      const restoreRes = await http.inject({
        method: "POST",
        url: `/projects/${seed.projectId}/knowledge/${created.item_ref}/restore`,
        payload: { reason: "人工复核确认仅特定旧环境失效，先恢复观察" },
      });
      assert.equal(restoreRes.statusCode, 200, restoreRes.body);
      assert.equal(restoreRes.json().status, "active");
      const restoreAudits = await db`SELECT action FROM audit_logs
        WHERE project_id=${seed.projectId} AND resource_id=${created.item_ref} AND action=${KNOWLEDGE_AUDIT_RESTORED}`;
      assert.equal(restoreAudits.length, 1);
      const catalogAfterRestore = await freezeProjectKnowledgeCatalog(db, seed.projectId);
      assert.ok(catalogAfterRestore.entries.some((e) => e.item_id === created.item_ref), "恢复后重新进入新任务推荐");
      const sweepAfterRestore = await sweepKnowledgeAutoRetirements(db, { projectId: seed.projectId });
      assert.equal(sweepAfterRestore.retired_item_ids.includes(created.item_ref), false, "恢复后旧票不得立刻导致再次自动下架");

      // 7. 评测淘汰（retired_reason IS NULL）仍不可恢复。
      const govItem = await createHumanKnowledgeItem(db, author, {
        kind: "memory", logical_key: "gov-retired", title: "治理淘汰条目", keywords: [], content: "旧内容",
      });
      await db`UPDATE project_knowledge_items SET status='retired', retired_reason=NULL WHERE id=${govItem.item_ref}`;
      await assert.rejects(
        restoreHumanKnowledgeItem(db, author, govItem.item_ref),
        (err: unknown) => err instanceof KnowledgeOperationError && err.error_code === "KNOWLEDGE_RESTORE_DENIED",
      );

      await http.close();
    });
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }
});

test("#1321 润色不清票、实质修订重置、并发修订保护、全局配置覆盖与 365 天闲置自动下架", {
  skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL",
}, async () => {
  process.env.AGENT_MODE = "fake";
  installMemoryBlobStore();
  try {
    await withKnowledgeDatabase(async (raw) => {
      const db = raw as unknown as KnowledgeDb;
      const seed = await seedKnowledgeJob(db);
      const author = { projectId: seed.projectId, id: "op-2", name: "operator" };
      const knowledgeApp = createProjectKnowledgeApplication({ db, governanceHash: "b".repeat(64) });

      // A. 仅改标题/关键词的润色不清票：v1 累积 4 个独立根任务确认负评 -> 仅改标题与关键词（正文逐字不变）为 v2 -> v2 再收 1 个独立确认负评即满 5 自动下架。
      const polishItem = await createHumanKnowledgeItem(db, author, {
        kind: "memory", logical_key: "polish-keeps-votes", title: "原始标题", keywords: ["k1"],
        content: "步骤一\n先查端口",
      });
      const [pv1] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${polishItem.version_ref}`;
      for (let i = 0; i < 4; i += 1) {
        const job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
        await submitMemoryFeedback(knowledgeApp, job, seed.projectId, seed.canvasId, polishItem.item_ref, 1, String(pv1!.content_sha256), {
          outcome: "failure", next_action: "retire", reason: `v1 负评 ${i + 1}`, adopted: true,
        });
      }
      const pv2 = await reviseHumanKnowledgeItem(db, author, polishItem.item_ref, 1, {
        title: "润色后的标题", keywords: ["k1", "k2"], content: "步骤一\n先查端口",
      });
      const [pv2Row] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${pv2.version_ref}`;
      const jobOnV2 = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      await submitMemoryFeedback(knowledgeApp, jobOnV2, seed.projectId, seed.canvasId, polishItem.item_ref, 2, String(pv2Row!.content_sha256), {
        outcome: "failure", next_action: "retire", reason: "v2 第 5 个独立根任务负评", adopted: true,
      });
      const [polishedState] = await db`SELECT status, retired_reason FROM project_knowledge_items WHERE id=${polishItem.item_ref}`;
      assert.equal(polishedState!.status, "retired", "仅改标题/关键词不清空旧票，第 5 票必须触发自动下架");
      assert.equal(polishedState!.retired_reason, AUTO_RETIRED_NEGATIVE_REASON);

      // B. 并发实质修订保护：v1 已有 4 票，v2 实质修订发布后，发往 v1 的迟到第 5 票不得下架 v2。
      const raceItem = await createHumanKnowledgeItem(db, author, {
        kind: "memory", logical_key: "concurrent-revision-safe", title: "并发修订条目", keywords: [],
        content: "旧结论：端口固定 8080",
      });
      const [rv1] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${raceItem.version_ref}`;
      const rv1Hash = String(rv1!.content_sha256);
      for (let i = 0; i < 4; i += 1) {
        const job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
        await submitMemoryFeedback(knowledgeApp, job, seed.projectId, seed.canvasId, raceItem.item_ref, 1, rv1Hash, {
          outcome: "failure", next_action: "retire", reason: `v1 负评 ${i + 1}`,
        });
      }
      // 第 5 个任务在修订前已冻结 v1 目录，随后人类发布实质修订 v2。
      const lateV1Job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      const rv2 = await reviseHumanKnowledgeItem(db, author, raceItem.item_ref, 1, {
        title: "并发修订条目", content: "新结论：先读配置确定端口，不再写死 8080",
      });
      // 迟到的第 5 个任务对 v1 提交负评：记录留在 v1，但不得下架已经切到 v2 的条目。
      await submitMemoryFeedback(knowledgeApp, lateV1Job, seed.projectId, seed.canvasId, raceItem.item_ref, 1, rv1Hash, {
        outcome: "failure", next_action: "retire", reason: "迟到的 v1 第 5 票",
      });
      const [raceState] = await db`SELECT status, active_version_id FROM project_knowledge_items WHERE id=${raceItem.item_ref}`;
      assert.equal(raceState!.status, "active", "旧版本 v1 的迟到负评绝不得下架新版本 v2");
      assert.equal(String(raceState!.active_version_id), rv2.version_ref);

      // C. 全局阈值覆盖 + 365 天闲置自动下架（provisional 不下架；confirmed 满期才下架）。
      const idleItemId = randomUUID();
      const idleVersionId = randomUUID();
      const idleHash = "c".repeat(64);
      await db`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
        VALUES(${idleHash},2,'application/json',${`test://${idleHash}`})`;
      await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
        VALUES(${idleItemId},${seed.projectId},'memory','idle-item','长期未用知识')`;
      await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
        creator_job_id,creator_attempt_id,sources_json,governance_hash,created_at)
        VALUES(${idleVersionId},${seed.projectId},${idleItemId},1,${idleHash},${seed.jobId},${seed.attemptId},'[]',${idleHash},
          now() - interval '400 days')`;
      await db`UPDATE project_knowledge_items SET active_version_id=${idleVersionId},status='active' WHERE id=${idleItemId}`;
      // 365 天前显式成功评价一次；昨天只有一次只读未评价（不得重置时钟）。
      const successJob = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      const readOnlyJob = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      const successAt = new Date(Date.now() - 365 * DAY_MS - 3600_000).toISOString();
      await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,owner_project_id,version_id,feedback_json,created_at)
        VALUES(${seed.projectId},${successJob.jobId},${successJob.attemptId},'sel-s',${idleHash},${seed.projectId},${idleVersionId},
          ${db.json({ outcome: "success", next_action: "reuse", reason: "历史有效", recorded_at: successAt } as never)}, now() - interval '366 days'),
        (${seed.projectId},${readOnlyJob.jobId},${readOnlyJob.attemptId},'sel-r',${idleHash},${seed.projectId},${idleVersionId},
          NULL, now() - interval '1 day')`;

      // 未设置全局 enabled_at（provisional）时，扫描不得误下架。
      const provisionalSweep = await sweepKnowledgeAutoRetirements(db, { projectId: seed.projectId });
      assert.equal(provisionalSweep.retired_idle, 0, "启用日未核实时不得闲置自动下架");

      // 写入已核实启用日后，扫描在满 365 天触发闲置自动下架（即使昨天被只读过）。
      const [settingsRow] = await db<Array<{ rules_json: Record<string, unknown> | null }>>`
        SELECT rules_json FROM global_settings WHERE id='global'`;
      const confirmedRules = mergeGlobalRulesPatch(settingsRow?.rules_json ?? {}, {
        knowledge_retirement_enabled_at: new Date(Date.now() - 500 * DAY_MS).toISOString(),
        knowledge_retirement_negative_tasks: 2,
        knowledge_retirement_idle_days: 365,
        knowledge_retirement_grace_days: 30,
      });
      await db`UPDATE global_settings SET rules_json=${db.json(confirmedRules as never)} WHERE id='global'`;

      // 调低全局负评阈值到 2：同时验证配置覆盖生效。
      const loweredItem = await createHumanKnowledgeItem(db, author, {
        kind: "memory", logical_key: "lowered-threshold", title: "阈值覆盖验证", keywords: [], content: "待淘汰条目",
      });
      const [lv1] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${loweredItem.version_ref}`;
      for (let i = 0; i < 2; i += 1) {
        const job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
        await submitMemoryFeedback(knowledgeApp, job, seed.projectId, seed.canvasId, loweredItem.item_ref, 1, String(lv1!.content_sha256), {
          outcome: "failure", next_action: "retire", reason: `全局阈值 2 的第 ${i + 1} 票`,
        });
      }
      const [loweredState] = await db`SELECT status, retired_reason FROM project_knowledge_items WHERE id=${loweredItem.item_ref}`;
      assert.equal(loweredState!.status, "retired", "全局负评阈值下调至 2 后第 2 票即触发自动下架");
      assert.equal(loweredState!.retired_reason, AUTO_RETIRED_NEGATIVE_REASON);

      const confirmedSweep = await sweepKnowledgeAutoRetirements(db, { projectId: seed.projectId });
      assert.equal(confirmedSweep.retired_idle, 1, "已核实启用日且 365 天无显式成功评价时应触发闲置自动下架");
      assert.ok(confirmedSweep.retired_item_ids.includes(idleItemId));
      const [idleState] = await db`SELECT status, retired_reason FROM project_knowledge_items WHERE id=${idleItemId}`;
      assert.equal(idleState!.status, "retired");
      assert.equal(idleState!.retired_reason, AUTO_RETIRED_IDLE_REASON);
    });
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }
});

test("#1321 旧记录没有可核实评价时间时不计入下架票", {
  skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL",
}, async () => {
  process.env.AGENT_MODE = "fake";
  installMemoryBlobStore();
  try {
    await withKnowledgeDatabase(async (raw) => {
      const db = raw as unknown as KnowledgeDb;
      const seed = await seedKnowledgeJob(db);
      const author = { projectId: seed.projectId, id: "op-legacy", name: "operator" };
      const knowledgeApp = createProjectKnowledgeApplication({ db, governanceHash: "a".repeat(64) });
      const created = await createHumanKnowledgeItem(db, author, {
        kind: "memory", logical_key: "retire-legacy-time", title: "旧记录缺评价时间", keywords: ["ops"],
        content: "旧脚本 B 的排障步骤",
      });
      const [v1] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${created.version_ref}`;
      const v1Hash = String(v1!.content_sha256);

      // 4 个独立根任务先各提交一条带理由的 retire 负评（写入口会自动补 recorded_at）。
      for (let i = 0; i < 4; i += 1) {
        const job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
        await submitMemoryFeedback(knowledgeApp, job, seed.projectId, seed.canvasId, created.item_ref, 1, v1Hash, {
          outcome: "failure", next_action: "retire", reason: `旧记录 ${i} 判为无用`,
        });
      }
      const [beforeStrip] = await db`SELECT status FROM project_knowledge_items WHERE id=${created.item_ref}`;
      assert.equal(beforeStrip!.status, "active", "4 票未达阈值");

      // 模拟历史行：把这 4 条的 recorded_at 去掉（只读投影无法核实评价时间）。
      await db`UPDATE project_knowledge_usages
        SET feedback_json = feedback_json - 'recorded_at'
        WHERE project_id=${seed.projectId} AND version_id=${created.version_ref} AND feedback_json IS NOT NULL`;

      // 第 5 个独立根任务再提交一条：旧实现会拿阅读时间把前 4 条一起补票凑到 5 而立即下架；
      // 新实现只认有可核实时间的票，因此仍是 1 票，条目保持 active。
      const fifth = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      await submitMemoryFeedback(knowledgeApp, fifth, seed.projectId, seed.canvasId, created.item_ref, 1, v1Hash, {
        outcome: "failure", next_action: "retire", reason: "第 5 个根任务实测无用",
      });
      const [afterFifth] = await db`SELECT status, retired_reason FROM project_knowledge_items WHERE id=${created.item_ref}`;
      assert.equal(afterFifth!.status, "active", "无可核实评价时间的旧记录不得补票触发下架");
      assert.equal(afterFifth!.retired_reason, null);
    });
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }
});

test("#1321 建议与确认采用负评分开：五个仅阅读/建议不下架，五个确认采用判无用才下架", {
  skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL",
}, async () => {
  process.env.AGENT_MODE = "fake";
  installMemoryBlobStore();
  try {
    await withKnowledgeDatabase(async (raw) => {
      const db = raw as unknown as KnowledgeDb;
      const seed = await seedKnowledgeJob(db);
      const author = { projectId: seed.projectId, id: "op-adopt", name: "operator" };
      const knowledgeApp = createProjectKnowledgeApplication({ db, governanceHash: "d".repeat(64) });

      // 对照组 1：5 个独立根任务仅阅读并提交「建议下架」（未传 adopted 或 adopted=false）-> 绝不自动下架。
      const suggestOnly = await createHumanKnowledgeItem(db, author, {
        kind: "memory", logical_key: "suggest-only-no-retire", title: "仅建议不下架", keywords: ["ops"],
        content: "先看日志再定位",
      });
      const [sv1] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${suggestOnly.version_ref}`;
      const sv1Hash = String(sv1!.content_sha256);
      for (let i = 0; i < 5; i += 1) {
        const job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
        const read = await knowledgeApp.invoke({
          jobId: job.jobId, projectId: seed.projectId, canvasId: seed.canvasId,
          operationId: "read_project_knowledge",
          input: { item_ref: suggestOnly.item_ref, version: 1, expected_hash: sv1Hash },
          eventId: randomUUID(), tokenId: "tok", idempotencyKey: null,
        });
        await knowledgeApp.invoke({
          jobId: job.jobId, projectId: seed.projectId, canvasId: seed.canvasId,
          operationId: "record_knowledge_feedback",
          input: {
            usage_ref: String(read.usage_ref),
            outcome: "failure",
            next_action: "retire",
            reason: `根任务 ${i + 1} 仅阅读后建议下架`,
            evidence_refs: [job.evidenceRef],
            ...(i % 2 === 0 ? {} : { adopted: false }),
          },
          eventId: randomUUID(), tokenId: "tok", idempotencyKey: randomUUID(),
        });
      }
      const [afterSuggest] = await db`SELECT status, retired_reason FROM project_knowledge_items WHERE id=${suggestOnly.item_ref}`;
      assert.equal(afterSuggest!.status, "active", "五个仅阅读/建议下架的独立根任务不得触发自动下架");
      assert.equal(afterSuggest!.retired_reason, null);
      const sweepSuggest = await sweepKnowledgeAutoRetirements(db, { projectId: seed.projectId });
      assert.equal(sweepSuggest.retired_item_ids.includes(suggestOnly.item_ref), false, "周期扫描同样不得因仅建议票而自动下架");

      // 对照组 2：5 个独立根任务明确采用该精确版本（adopted=true）且带证据评为无用 -> 自动下架。
      const adoptedItem = await createHumanKnowledgeItem(db, author, {
        kind: "memory", logical_key: "adopted-retire", title: "确认采用后判无用", keywords: ["ops"],
        content: "按旧步骤重建缓存",
      });
      const [av1] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${adoptedItem.version_ref}`;
      const av1Hash = String(av1!.content_sha256);
      for (let i = 0; i < 5; i += 1) {
        const job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
        await submitMemoryFeedback(knowledgeApp, job, seed.projectId, seed.canvasId, adoptedItem.item_ref, 1, av1Hash, {
          outcome: "failure", next_action: "retire", reason: `根任务 ${i + 1} 实际采用后验证无用`, adopted: true,
        });
      }
      const [afterAdopted] = await db`SELECT status, retired_reason FROM project_knowledge_items WHERE id=${adoptedItem.item_ref}`;
      assert.equal(afterAdopted!.status, "retired", "五个独立根任务确认采用并判无用必须自动下架");
      assert.equal(afterAdopted!.retired_reason, AUTO_RETIRED_NEGATIVE_REASON);
    });
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }
});

test("#1321 Skill 缩进变化开启新票池且旧版迟到负评不下架新版，只改标题仍继承旧票", {
  skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL",
}, async () => {
  process.env.AGENT_MODE = "fake";
  installMemoryBlobStore();
  try {
    await withKnowledgeDatabase(async (raw) => {
      const db = raw as unknown as KnowledgeDb;
      const seed = await seedKnowledgeJob(db);
      const author = { projectId: seed.projectId, id: "op-skill-polish", name: "operator" };
      const knowledgeApp = createProjectKnowledgeApplication({ db, governanceHash: "e".repeat(64) });

      // 对照组 1：Skill 附件里的 Python 代码块缩进发生变化（run() 移出 if enabled:）-> 实质修订，开启新票池，
      // 旧版 v1 的迟到第 5 票与新版 v2 自己的第 1 票都不得下架 v2。
      const indentSkill = await createHumanKnowledgeItem(db, author, {
        kind: "skill",
        logical_key: "skill-indent-revision",
        title: "脚本检查 Skill",
        keywords: ["python"],
        files: {
          "SKILL.md": "# 检查步骤\n\n```python\nif enabled:\n    run()\n```\n",
          "references/check.md": "if enabled:\n    run()\n",
        },
      });
      const [iv1] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${indentSkill.version_ref}`;
      const iv1Hash = String(iv1!.content_sha256);
      for (let i = 0; i < 4; i += 1) {
        const job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
        await submitSkillFeedback(db, knowledgeApp, job, seed.projectId, seed.canvasId, "skill-indent-revision", indentSkill.version_ref, 1, iv1Hash, {
          outcome: "failure", next_action: "retire", reason: `v1 采用后无用 ${i + 1}`, adopted: true,
        });
      }
      const lateV1Job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      // 仅改变缩进：把 run() 移出 if enabled: 分支。
      const iv2 = await reviseHumanKnowledgeItem(db, author, indentSkill.item_ref, 1, {
        title: "脚本检查 Skill",
        files: {
          "SKILL.md": "# 检查步骤\n\n```python\nif enabled:\n    run()\n```\n",
          "references/check.md": "if enabled:\nrun()\n",
        },
      });
      const [iv2Row] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${iv2.version_ref}`;
      const iv2Hash = String(iv2Row!.content_sha256);
      // 1) v1 迟到第 5 票不得下架 v2。
      await submitSkillFeedback(db, knowledgeApp, lateV1Job, seed.projectId, seed.canvasId, "skill-indent-revision", indentSkill.version_ref, 1, iv1Hash, {
        outcome: "failure", next_action: "retire", reason: "迟到的 v1 第 5 票", adopted: true,
      });
      // 2) v2 自己收到第 1 票也不得继承 v1 的 4 票而下架。
      const v2Job1 = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      await submitSkillFeedback(db, knowledgeApp, v2Job1, seed.projectId, seed.canvasId, "skill-indent-revision", iv2.version_ref, 2, iv2Hash, {
        outcome: "failure", next_action: "retire", reason: "v2 第 1 票", adopted: true,
      });
      const [indentState] = await db`SELECT status, active_version_id FROM project_knowledge_items WHERE id=${indentSkill.item_ref}`;
      assert.equal(indentState!.status, "active", "缩进变化后新版本不得继承旧票，旧版迟到负评也不得下架新版");
      assert.equal(String(indentState!.active_version_id), iv2.version_ref);

      // 对照组 2：Skill 只改标题（所有文件内容逐字相同）-> 仍属润色，继承旧票，第 5 票触发自动下架。
      const titleOnlySkill = await createHumanKnowledgeItem(db, author, {
        kind: "skill",
        logical_key: "skill-title-only-polish",
        title: "旧标题 Skill",
        keywords: ["python"],
        files: {
          "SKILL.md": "# 固定步骤\n\n```python\nif enabled:\n    run()\n```\n",
          "references/check.md": "if enabled:\n    run()\n",
        },
      });
      const [tv1] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${titleOnlySkill.version_ref}`;
      const tv1Hash = String(tv1!.content_sha256);
      for (let i = 0; i < 4; i += 1) {
        const job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
        await submitSkillFeedback(db, knowledgeApp, job, seed.projectId, seed.canvasId, "skill-title-only-polish", titleOnlySkill.version_ref, 1, tv1Hash, {
          outcome: "failure", next_action: "retire", reason: `v1 负评 ${i + 1}`, adopted: true,
        });
      }
      const tv2 = await reviseHumanKnowledgeItem(db, author, titleOnlySkill.item_ref, 1, {
        title: "新标题 Skill",
        files: {
          "SKILL.md": "# 固定步骤\n\n```python\nif enabled:\n    run()\n```\n",
          "references/check.md": "if enabled:\n    run()\n",
        },
      });
      const [tv2Row] = await db`SELECT content_sha256 FROM project_knowledge_versions WHERE id=${tv2.version_ref}`;
      const tv2Job5 = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      await submitSkillFeedback(db, knowledgeApp, tv2Job5, seed.projectId, seed.canvasId, "skill-title-only-polish", tv2.version_ref, 2, String(tv2Row!.content_sha256), {
        outcome: "failure", next_action: "retire", reason: "只改标题后 v2 的第 5 票", adopted: true,
      });
      const [titleOnlyState] = await db`SELECT status, retired_reason FROM project_knowledge_items WHERE id=${titleOnlySkill.item_ref}`;
      assert.equal(titleOnlyState!.status, "retired", "只改标题的 Skill 修订仍须继承旧票并触发自动下架");
      assert.equal(titleOnlyState!.retired_reason, AUTO_RETIRED_NEGATIVE_REASON);
    });
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }
});

test("#1321 有界周期扫描推进分页游标，前 50 条不达标不饿死跨项目第 51 条且不改写 updated_at", {
  skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL",
}, async () => {
  process.env.AGENT_MODE = "fake";
  installMemoryBlobStore();
  resetKnowledgeRetirementSweepCursorForTests();
  try {
    await withKnowledgeDatabase(async (raw) => {
      const db = raw as unknown as KnowledgeDb;
      const seedA = await seedKnowledgeJob(db);
      // 第二个项目 B，用于验证跨项目分页不被项目 A 的 50 条不达标条目饿死。
      const projectB = randomUUID();
      const canvasB = `canvas-b-${randomUUID()}`;
      await db`INSERT INTO projects(id,name) VALUES(${projectB},'sweep-project-b')`;
      await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvasB},${projectB},'sweep-b')`;
      const jobB = await createMemoryJobWithCatalog(db, projectB, canvasB);

      // 打开全局已核实启用日（500 天前）。
      const [settingsRow] = await db<Array<{ rules_json: Record<string, unknown> | null }>>`
        SELECT rules_json FROM global_settings WHERE id='global'`;
      const confirmedRules = mergeGlobalRulesPatch(settingsRow?.rules_json ?? {}, {
        knowledge_retirement_enabled_at: new Date(Date.now() - 500 * DAY_MS).toISOString(),
        knowledge_retirement_idle_days: 365,
      });
      await db`UPDATE global_settings SET rules_json=${db.json(confirmedRules as never)} WHERE id='global'`;

      const sharedHash = "f".repeat(64);
      await db`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
        VALUES(${sharedHash},2,'application/json',${`test://${sharedHash}`})`;

      // 使用确定性递增 UUID，保证项目 A 的 50 条不达标条目全部排在项目 B 第 51 条之前。
      const projectAIds: string[] = [];
      const recentSuccessAt = new Date(Date.now() - 2 * DAY_MS).toISOString();
      const fixedUpdatedAt = new Date("2025-01-01T00:00:00.000Z");
      for (let i = 1; i <= 50; i += 1) {
        const itemId = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const versionId = randomUUID();
        projectAIds.push(itemId);
        await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title,updated_at)
          VALUES(${itemId},${seedA.projectId},'memory',${`healthy-${i}`},${`健康条目 ${i}`},${fixedUpdatedAt})`;
        await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
          creator_job_id,creator_attempt_id,sources_json,governance_hash,created_at)
          VALUES(${versionId},${seedA.projectId},${itemId},1,${sharedHash},${seedA.jobId},${seedA.attemptId},'[]',${sharedHash},
            now() - interval '400 days')`;
        await db`UPDATE project_knowledge_items SET active_version_id=${versionId},status='active',updated_at=${fixedUpdatedAt} WHERE id=${itemId}`;
        await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,owner_project_id,version_id,feedback_json,created_at)
          VALUES(${seedA.projectId},${seedA.jobId},${seedA.attemptId},${`sel-a-${i}`},${sharedHash},${seedA.projectId},${versionId},
            ${db.json({ outcome: "success", next_action: "reuse", reason: "近期仍有效",
              adopted: true, evidence_refs: [`fact:${randomUUID()}`], recorded_at: recentSuccessAt } as never)},
            now() - interval '2 days')`;
      }

      // 第 51 条在项目 B：400 天前落地、370 天前最后一次成功评价 -> 已满 365 天闲置。
      const targetBId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
      const targetBVersionId = randomUUID();
      const staleSuccessAt = new Date(Date.now() - 370 * DAY_MS).toISOString();
      await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
        VALUES(${targetBId},${projectB},'memory','stale-item-51','项目B第51条闲置知识')`;
      await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
        creator_job_id,creator_attempt_id,sources_json,governance_hash,created_at)
        VALUES(${targetBVersionId},${projectB},${targetBId},1,${sharedHash},${jobB.jobId},${jobB.attemptId},'[]',${sharedHash},
          now() - interval '400 days')`;
      await db`UPDATE project_knowledge_items SET active_version_id=${targetBVersionId},status='active' WHERE id=${targetBId}`;
      await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,owner_project_id,version_id,feedback_json,created_at)
        VALUES(${projectB},${jobB.jobId},${jobB.attemptId},'sel-b-51',${sharedHash},${projectB},${targetBVersionId},
          ${db.json({ outcome: "success", next_action: "reuse", reason: "一年前使用过", recorded_at: staleSuccessAt } as never)},
          now() - interval '370 days')`;

      // 有界 limit=50：第 1 轮扫项目 A 的 50 条（全不达标，推进游标）；第 2 轮扫到项目 B 的第 51 条并下架它。
      const round1 = await sweepKnowledgeAutoRetirements(db, { limit: 50 });
      assert.equal(round1.scanned, 50);
      assert.equal(round1.retired_item_ids.length, 0);
      assert.equal(round1.next_cursor, projectAIds[49]);

      const round2 = await sweepKnowledgeAutoRetirements(db, { limit: 50 });
      assert.equal(round2.scanned, 1);
      assert.equal(round2.retired_idle, 1);
      assert.deepEqual(round2.retired_item_ids, [targetBId]);
      assert.equal(round2.next_cursor, null, "扫到末尾后游标回卷到开头");

      // 项目 A 的 50 条全部保持 active，且 updated_at 原封未动（绝不靠改写 updated_at 轮转）。
      const projectARows = await db<Array<{ id: string; status: string; updated_at: Date }>>`
        SELECT id, status, updated_at FROM project_knowledge_items WHERE id = ANY(${projectAIds}::uuid[])`;
      assert.equal(projectARows.length, 50);
      for (const row of projectARows) {
        assert.equal(row.status, "active");
        assert.equal(new Date(row.updated_at).toISOString(), fixedUpdatedAt.toISOString(), "扫描轮转不得修改未下架条目的 updated_at");
      }
      const [targetBRow] = await db`SELECT status, retired_reason FROM project_knowledge_items WHERE id=${targetBId}`;
      assert.equal(targetBRow!.status, "retired");
      assert.equal(targetBRow!.retired_reason, AUTO_RETIRED_IDLE_REASON);
    });
  } finally {
    resetKnowledgeRetirementSweepCursorForTests();
    setSharedAssetBlobStoreForTests(null);
  }
});

test("#1321 项目可覆盖默认阈值；「需要修订」也算近期用过，不按闲置下架", {
  skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL",
}, async () => {
  process.env.AGENT_MODE = "fake";
  installMemoryBlobStore();
  try {
    await withKnowledgeDatabase(async (raw) => {
      const db = raw as unknown as KnowledgeDb;
      const seed = await seedKnowledgeJob(db);
      const knowledgeApp = createProjectKnowledgeApplication({ db, governanceHash: "d".repeat(64) });
      const hash = "d".repeat(64);
      await db`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
        VALUES(${hash},2,'application/json',${`test://${hash}`})`;

      // 全局启用日核实到 500 天前；阈值仍用默认 365 天。
      const [settingsRow] = await db<Array<{ rules_json: Record<string, unknown> | null }>>`
        SELECT rules_json FROM global_settings WHERE id='global'`;
      const rules = mergeGlobalRulesPatch(settingsRow?.rules_json ?? {}, {
        knowledge_retirement_enabled_at: new Date(Date.now() - 500 * DAY_MS).toISOString(),
      });
      await db`UPDATE global_settings SET rules_json=${db.json(rules as never)} WHERE id='global'`;
      // 项目把 idle_days 覆盖成 30 天。
      await db`UPDATE projects SET config_json = COALESCE(config_json,'{}'::jsonb)
        || ${db.json({ knowledge_retirement: { idle_days: 30 } } as never)} WHERE id=${seed.projectId}`;

      const seedItem = async (key: string, title: string, versionDaysAgo: number) => {
        const itemId = randomUUID();
        const versionId = randomUUID();
        await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
          VALUES(${itemId},${seed.projectId},'memory',${key},${title})`;
        await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
          creator_job_id,creator_attempt_id,sources_json,governance_hash,created_at)
          VALUES(${versionId},${seed.projectId},${itemId},1,${hash},${seed.jobId},${seed.attemptId},'[]',${hash},
            now() - (${versionDaysAgo}::int * interval '1 day'))`;
        await db`UPDATE project_knowledge_items SET active_version_id=${versionId},status='active' WHERE id=${itemId}`;
        return { itemId, versionId };
      };
      const seedSuccessUsage = async (itemId: string, versionId: string, daysAgo: number) => {
        const job = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
        await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,owner_project_id,version_id,feedback_json,created_at)
          VALUES(${seed.projectId},${job.jobId},${job.attemptId},${`sel-${itemId}`},${hash},${seed.projectId},${versionId},
            ${db.json({ outcome: "success", next_action: "reuse", reason: "当时有效",
              recorded_at: new Date(Date.now() - daysAgo * DAY_MS).toISOString() } as never)},
            now() - (${daysAgo}::int * interval '1 day'))`;
      };

      // A. 项目阈值 30 天覆盖全局 365 天：40 天没用的条目必须下架（全局阈值下不会）。
      const a = await seedItem("override-threshold", "项目阈值覆盖", 40);
      await seedSuccessUsage(a.itemId, a.versionId, 40);

      // B. 400 天前成功用过，但昨天有一次「需要修订」反馈：算最近用过，不得按闲置下架。
      const b = await seedItem("revise-counts-as-use", "近期修订仍在使用", 400);
      await seedSuccessUsage(b.itemId, b.versionId, 400);
      // 直接落反馈行：本用例只需要 recorded_at 落在昨天、next_action=revise，
      // 不走会读取版本正文的记反馈入口（该入口需要真实 blob 内容）。
      const reviseJob = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
        owner_project_id,version_id,feedback_json,created_at)
        VALUES(${seed.projectId},${reviseJob.jobId},${reviseJob.attemptId},${`sel-rev-${b.itemId}`},${hash},
          ${seed.projectId},${b.versionId},
          ${db.json({ outcome: "failure", next_action: "revise", reason: "步骤需要补充环境差异",
            adopted: true,
            evidence_refs: [`fact:${randomUUID()}`],
            recorded_at: new Date(Date.now() - DAY_MS).toISOString() } as never)},
          now() - interval '1 day')`;

      // D. 对照：同样 400 天没用 + 昨天一次 revise，但没有「确认采用」证据 -> 仍必须闲置下架（r9）。
      const d = await seedItem("revise-without-adoption", "未确认采用的修订", 400);
      await seedSuccessUsage(d.itemId, d.versionId, 400);
      const unconfirmedJob = await createMemoryJobWithCatalog(db, seed.projectId, seed.canvasId);
      await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
        owner_project_id,version_id,feedback_json,created_at)
        VALUES(${seed.projectId},${unconfirmedJob.jobId},${unconfirmedJob.attemptId},${`sel-rev2-${d.itemId}`},${hash},
          ${seed.projectId},${d.versionId},
          ${db.json({ outcome: "failure", next_action: "revise", reason: "只读过就想改写法",
            recorded_at: new Date(Date.now() - DAY_MS).toISOString() } as never)},
          now() - interval '1 day')`;

      // C. 对照：同样 400 天没用、没有近期反馈 -> 必须按闲置下架。
      const c = await seedItem("idle-control", "长期未用对照", 400);
      await seedSuccessUsage(c.itemId, c.versionId, 400);

      const sweep = await sweepKnowledgeAutoRetirements(db, { projectId: seed.projectId });
      const rows = await db<Array<{ id: string; status: string; retired_reason: string | null }>>`
        SELECT id, status, retired_reason FROM project_knowledge_items
        WHERE id IN (${a.itemId},${b.itemId},${c.itemId},${d.itemId})`;
      const byId = new Map(rows.map(row => [String(row.id), row]));
      assert.equal(byId.get(a.itemId)!.status, "retired", "项目覆盖 30 天后 40 天没用必须下架");
      assert.equal(byId.get(a.itemId)!.retired_reason, AUTO_RETIRED_IDLE_REASON);
      assert.equal(byId.get(b.itemId)!.status, "active", "最近一次反馈是需要修订也不能按闲置下架");
      assert.equal(byId.get(d.itemId)!.status, "retired", "未确认采用的修订不算最近用过，仍按闲置下架");
      assert.equal(byId.get(d.itemId)!.retired_reason, AUTO_RETIRED_IDLE_REASON);
      assert.equal(byId.get(c.itemId)!.status, "retired", "没有近期反馈的对照必须按闲置下架");
      assert.ok(sweep.retired_idle >= 3, "A、C、D 都应计入闲置下架");
    });
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }
});
