import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import Fastify from "fastify";
import { RecordKnowledgeFeedbackPayload } from "@deepsonar/shared-types";
import type { Actor } from "../../auth.js";
import { feedbackValue } from "./feedback.js";
import {
  readAuthorizedJobSkillObservability,
  readJobSkillObservability,
  readMalformedSkillAndPlatformAuditSummary,
  readProjectSkillObservability,
  registerSkillObservabilityRoutes,
} from "./skill-observability.js";
import { readGlobalSkillObservability } from "./skill-observability-global.js";
import { createKnowledgeRuntime } from "./runtime.js";
import { freezeProjectKnowledgeCatalog } from "./catalog-snapshot.js";
import { freezeJobSkillCatalog } from "../../job-skill-catalog.js";
import { seedKnowledgeJob, withKnowledgeDatabase } from "./test-support.js";

if (!process.env.TEST_DATABASE_URL) {
  throw new Error("TEST_DATABASE_URL is required for skill observability integration");
}

const HASH = "a".repeat(64);

test("GET /projects/:id/skill-observability separates catalog scopes, denominators, memory vs business skill and enforces scope", async () => {
  await withKnowledgeDatabase(async (db) => {
    const tools = ["search_skills", "list_available_skills", "pull_skill"];
    const pulled = await seedKnowledgeJob(db, undefined, tools);
    const noMatch = await seedKnowledgeJob(db, pulled.projectId, tools);
    const unauth = await seedKnowledgeJob(db, pulled.projectId, []);
    const foreign = await seedKnowledgeJob(db, undefined, tools);
    const secondAttempt = randomUUID();

    // 遵循 job_attempts_one_active_idx：先结束首次 attempt，再插入第二次活跃 attempt。
    await db`UPDATE job_attempts SET status = 'failed', phase = 'terminal', finished_at = now()
      WHERE id = ${pulled.attemptId}`;
    await db`INSERT INTO job_attempts(id, job_id, attempt_no, phase, session_id)
      VALUES(${secondAttempt}, ${pulled.jobId}, 2, 'agent.ready', ${`session-2-${pulled.jobId}`})`;

    const frozenCatalog = {
      platform_tools: tools,
      job_skill_catalog: {
        catalog_hash: "cat-v1",
        sources: [{ source_id: "src-1", module_count: 2, source_synced_at: "2026-12-25T00:00:00.000Z" }],
      },
      project_knowledge_catalog: { entries: [] },
    };

    await db`UPDATE jobs SET transcript_uri = 'evidence://pulled', agent_snapshot_json = ${db.json(frozenCatalog as never)} WHERE id = ${pulled.jobId}`;
    await db`UPDATE jobs SET transcript_uri = NULL, agent_snapshot_json = ${db.json({
      ...frozenCatalog,
      job_skill_catalog: { ...frozenCatalog.job_skill_catalog, catalog_hash: "cat-v2" },
    } as never)} WHERE id = ${noMatch.jobId}`;
    await db`UPDATE jobs SET type = 'report', transcript_uri = 'evidence://unauth', agent_snapshot_json = ${db.json({ platform_tools: [] } as never)} WHERE id = ${unauth.jobId}`;

    // 插入一个已启用、可信且包含 2 个模块的外部 Skill 源（全局项目 Skill 为 0）。
    await db`INSERT INTO skill_sources(id, name, repo_url, branch, catalog_json, trust_status, enabled)
      VALUES(${randomUUID()}, ${`obs-src-${randomUUID()}`}, 'https://127.0.0.1/repo.git', 'main',
        ${db.json([{ id: "m1" }, { id: "m2" }] as never)}, 'trusted', true)`;

    // 为 foreign 项目写入辨识度高的名称、专属活跃 Skill 与拉取记录，供逐字段隐私隔离验收。
    const foreignProjectName = `foreign-secret-project-${foreign.projectId.slice(0, 8)}`;
    const foreignItemId = randomUUID();
    const foreignVersionId = randomUUID();
    const foreignBlobSha = "b".repeat(64);
    const foreignSkillTitle = "外项目绝密技能";
    const foreignSkillSelector = `project:${foreignItemId}@1`;
    await db`UPDATE projects SET name = ${foreignProjectName} WHERE id = ${foreign.projectId}`;
    await db`INSERT INTO shared_asset_blobs(content_sha256, bytes, content_type, blob_uri)
      VALUES(${foreignBlobSha}, 12, 'text/markdown', ${`blob://test/${foreignBlobSha}`})`;
    await db`INSERT INTO project_knowledge_items(id, project_id, kind, logical_key, title, status)
      VALUES(${foreignItemId}, ${foreign.projectId}, 'skill', 'foreign-secret-skill', ${foreignSkillTitle}, 'draft')`;
    await db`INSERT INTO project_knowledge_versions(id, project_id, item_id, version, content_sha256, created_by_type, created_by, sources_json, governance_hash)
      VALUES(${foreignVersionId}, ${foreign.projectId}, ${foreignItemId}, 1, ${foreignBlobSha}, 'human', 'fixture', '[]'::jsonb, ${foreignBlobSha})`;
    await db`UPDATE project_knowledge_items SET status = 'active', active_version_id = ${foreignVersionId} WHERE id = ${foreignItemId}`;

    const feedback = feedbackValue(RecordKnowledgeFeedbackPayload.parse({
      usage_ref: randomUUID(), outcome: "failure", adopted: true, next_action: "revise",
      evidence_refs: [{ kind: "fact", ref: randomUUID(), content_hash: HASH }],
      reason: "采用本版本后未达到预期效果",
    }));
    // 写入 1 条 Memory 使用记录 + 同一业务 Skill 在两次 attempt 的记录（无请求级审计，仅测跨执行去重）+ 1 条 foreign 专属记录。
    await db`INSERT INTO project_knowledge_usages(project_id, job_id, attempt_id, selector, content_sha256, feedback_json)
      VALUES
        (${pulled.projectId}, ${pulled.jobId}, ${pulled.attemptId}, 'project-memory:auth', ${HASH}, NULL),
        (${pulled.projectId}, ${pulled.jobId}, ${pulled.attemptId}, 'official:sqli', ${HASH}, NULL),
        (${pulled.projectId}, ${pulled.jobId}, ${secondAttempt}, 'official:sqli', ${HASH}, ${db.json(feedback)}),
        (${foreign.projectId}, ${foreign.jobId}, ${foreign.attemptId}, ${foreignSkillSelector}, ${foreignBlobSha}, NULL)`;

    // 仅给 noMatch 写入 query_no_match 审计证据；给 pulled 写入内置说明读取 3 次。
    await db`INSERT INTO audit_logs(actor_type, actor_id, action, project_id, resource_type, resource_id, result, after_json)
      VALUES
        ('system', 'scheduler', 'project_knowledge.skill_query_no_match', ${pulled.projectId}, 'job', ${noMatch.jobId}, 'ok', '{}'::jsonb),
        ('system', 'scheduler', 'project_knowledge.builtin_instruction_read', ${pulled.projectId}, 'job', ${pulled.jobId}, 'ok', '{"request_count": 3}'::jsonb),
        ('system', 'scheduler', 'project_knowledge.skill_pull_denied', ${foreign.projectId}, 'job', ${foreign.jobId}, 'denied', '{}'::jsonb)`;

    let actor: Actor | undefined = {
      type: "api_token",
      id: "obs-reader",
      name: "obs-reader",
      projectId: pulled.projectId,
      scopes: ["projects:read"],
    };
    const app = Fastify();
    app.addHook("onRequest", async (req) => {
      req.actor = actor;
    });
    registerSkillObservabilityRoutes(app, { db: db as never });

    try {
      const res = await app.inject({ method: "GET", url: `/projects/${pulled.projectId}/skill-observability` });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      assert.equal(body.catalog_scope.project_skill_count, 0);
      assert.equal(body.catalog_scope.external_source_count, 1);
      assert.equal(body.catalog_scope.external_module_count, 2);
      assert.equal(body.catalog_scope.live_readable, true);
      assert.equal(body.catalog_scope.global_catalog_empty, false);
      assert.equal(body.job_counts.total_jobs, 3);
      assert.equal(body.job_counts.authorized_jobs, 2);
      assert.equal(body.job_counts.observed_group_jobs, 2);
      assert.equal(body.job_counts.business_skill_pulled_jobs, 1);
      assert.equal(body.job_counts.archive_covered_jobs, 2);
      assert.equal(body.job_counts.archive_missing_jobs, 1);
      assert.equal(body.usage_counts.business_skill_dedup_records, 2);
      assert.equal(body.usage_counts.business_skill_request_count, null);
      assert.equal(body.usage_counts.business_skill_request_count_status, "unknown");
      assert.equal(body.usage_counts.project_memory_records, 1);
      assert.equal(body.usage_counts.builtin_instruction_reads, 3);
      assert.equal(body.usage_counts.business_skill_feedback_recorded, 1);
      assert.equal(body.usage_counts.business_skill_feedback_unknown, 1);
      assert.equal(body.usage_counts.business_skill_adopted_confirmed, 1);
      assert.equal(body.funnel.unhelpful_jobs, 1);
      assert.equal(body.skill_items[0].feedback_unhelpful_count, 1);
      assert.equal(body.skill_items[0].optimization_signal, "unhelpful_feedback");
      assert.equal(body.stage_breakdown.query_no_match_jobs, 1);
      assert.equal(body.stage_breakdown.pull_denied_jobs, "unknown");
      assert.equal(body.stage_breakdown.evidence_insufficient_jobs, 0);

      // 按 version 与 job_type 筛选
      const filteredRes = await app.inject({
        method: "GET",
        url: `/projects/${pulled.projectId}/skill-observability?version=cat-v2&job_type=explore`,
      });
      assert.equal(filteredRes.statusCode, 200);
      assert.equal(filteredRes.json().job_counts.total_jobs, 1);
      assert.equal(filteredRes.json().job_counts.archive_missing_jobs, 1);

      // 单 Job 摘要验证
      const pulledSummary = await readJobSkillObservability(
        db as never,
        { id: pulled.jobId, type: "explore", transcript_uri: "evidence://pulled", agent_snapshot_json: frozenCatalog },
        pulled.projectId,
      );
      assert.equal(pulledSummary.pull_status, "server_returned");
      assert.equal(pulledSummary.business_skill_dedup_records, 2);
      assert.equal(pulledSummary.project_memory_records, 1);
      assert.equal(pulledSummary.adoption_label, "已确认采用");

      const noMatchSummary = await readJobSkillObservability(
        db as never,
        { id: noMatch.jobId, type: "explore", transcript_uri: null, agent_snapshot_json: frozenCatalog },
        pulled.projectId,
      );
      assert.equal(noMatchSummary.query_status, "no_match");
      assert.equal(noMatchSummary.evidence_label, "查询无匹配");
      assert.equal(noMatchSummary.archive_present, false);

      // 仅 tasks:read（无 projects:read）时隐藏项目级观测摘要且不泄露项目目录状态。
      const tasksOnlyActor: Actor = {
        type: "api_token",
        id: "tasks-only",
        name: "tasks-only",
        projectId: pulled.projectId,
        scopes: ["tasks:read"],
      };
      assert.equal(
        await readAuthorizedJobSkillObservability(
          db as never,
          tasksOnlyActor,
          { id: pulled.jobId, type: "explore", transcript_uri: "evidence://pulled", agent_snapshot_json: frozenCatalog },
          pulled.projectId,
        ),
        undefined,
      );

      // 跨项目隔离与权限撤销
      assert.equal((await app.inject({ method: "GET", url: `/projects/${foreign.projectId}/skill-observability` })).statusCode, 403);
      // 单项目 token 调用全局接口仅聚合自身项目，且完整响应不得泄露任何 foreign 项目字段
      const scopedGlobalRes = await app.inject({ method: "GET", url: "/skill-observability" });
      assert.equal(scopedGlobalRes.statusCode, 200, scopedGlobalRes.body);
      const scopedBody = scopedGlobalRes.json();
      assert.equal(scopedBody.scope, "global");
      assert.equal(scopedBody.project_scope_summary.total_projects, 1);
      assert.equal(scopedBody.job_counts.total_jobs, 3);
      assert.equal(scopedBody.project_summaries.length, 1);
      assert.equal(scopedBody.project_summaries[0].project_id, pulled.projectId);
      assert.equal(scopedBody.project_summaries[0].unhelpful_count, 1);
      assert.equal(scopedBody.funnel.unhelpful_jobs, 1);
      assert.equal(scopedBody.skill_items[0].optimization_signal, "unhelpful_feedback");
      assert.equal(scopedBody.stage_breakdown.pull_denied_jobs, "unknown");
      assert.equal(
        scopedBody.skill_items.some(
          (item: { selector: string; display_name?: string | null }) =>
            item.selector === foreignSkillSelector || item.display_name === foreignSkillTitle,
        ),
        false,
      );
      const serializedScoped = JSON.stringify(scopedBody);
      assert.equal(serializedScoped.includes(foreign.projectId), false);
      assert.equal(serializedScoped.includes(foreignProjectName), false);
      assert.equal(serializedScoped.includes("foreign-secret-skill"), false);
      assert.equal(serializedScoped.includes(foreignSkillTitle), false);

      actor = { ...actor!, scopes: ["projects:write"] };
      assert.equal((await app.inject({ method: "GET", url: `/projects/${pulled.projectId}/skill-observability` })).statusCode, 403);
      assert.equal((await app.inject({ method: "GET", url: "/skill-observability" })).statusCode, 403);
      actor = { type: "api_token", id: "global", name: "global", projectId: null, scopes: ["projects:read"] };
      const globalRes = await app.inject({ method: "GET", url: "/skill-observability" });
      assert.equal(globalRes.statusCode, 200, globalRes.body);
      assert.ok(globalRes.json().project_scope_summary.total_projects >= 2);
      assert.equal((await app.inject({ method: "GET", url: `/projects/${randomUUID()}/skill-observability` })).statusCode, 404);
    } finally {
      await app.close();
    }
  });
});

test("#1915：真实 JSONB 写入可读且历史字符串化审计保持原样并触发只读异常核查", async () => {
  await withKnowledgeDatabase(async (db) => {
    const tools = ["search_skills", "list_available_skills", "pull_skill"];
    const seeded = await seedKnowledgeJob(db, undefined, tools);
    const other = await seedKnowledgeJob(db, undefined, tools);
    const frozenCatalog = await freezeJobSkillCatalog(db as never, seeded.projectId);
    const frozenKnowledgeCatalog = await freezeProjectKnowledgeCatalog(db, seeded.projectId);
    const snapshot = { platform_tools: tools, job_skill_catalog: frozenCatalog, project_knowledge_catalog: frozenKnowledgeCatalog };
    await db`UPDATE jobs SET agent_snapshot_json = ${db.json(snapshot as never)} WHERE id IN (${seeded.jobId}, ${other.jobId})`;

    // 1) 通过真实知识运行时触发审计写入，验证 PostgreSQL jsonb_typeof(after_json) === 'object'。
    const runtimeHandler = createKnowledgeRuntime({ db: db as never, governanceHash: "test-governance-1915" });
    await runtimeHandler({
      projectId: seeded.projectId,
      jobId: seeded.jobId,
      jobType: "explore",
      canvasId: seeded.canvasId,
      eventId: randomUUID(),
      tokenId: randomUUID(),
      operationId: "search_skills",
      idempotencyKey: randomUUID(),
      input: { query: "nonexistent-skill-token-1915" },
    } as never);
    const runtimeAuditRows = await db<Array<{ typeof_after: string | null }>>`
      SELECT jsonb_typeof(after_json) AS typeof_after
      FROM audit_logs
      WHERE project_id = ${seeded.projectId}
        AND resource_id = ${seeded.jobId}
        AND action LIKE 'project_knowledge.%'`;
    assert.ok(runtimeAuditRows.length >= 1);
    for (const row of runtimeAuditRows) {
      if (row.typeof_after !== null) {
        assert.equal(row.typeof_after, "object");
      }
    }

    // 2) #1976 正向断言：默认 origin 模式下向 audit_logs 写入非 object JSONB（after_json / before_json）必被触发器拒绝（23514）。
    await assert.rejects(
      () => db`INSERT INTO audit_logs(actor_type, actor_id, action, project_id, resource_type, resource_id, result, after_json)
        VALUES ('system', 'scheduler', 'platform_api.operation_called', ${seeded.projectId}, 'job', ${seeded.jobId}, 'ok',
          to_jsonb('{"operation":"emit_fact","status_code":200}'::text))`,
      (err: unknown) => (err as { code?: string } | null)?.code === "23514",
    );
    await assert.rejects(
      () => db`INSERT INTO audit_logs(actor_type, actor_id, action, project_id, resource_type, resource_id, result, before_json)
        VALUES ('system', 'scheduler', 'platform_api.operation_called', ${seeded.projectId}, 'job', ${seeded.jobId}, 'ok',
          to_jsonb('["not","object"]'::text))`,
      (err: unknown) => (err as { code?: string } | null)?.code === "23514",
    );

    // 3) 写入合法对象型平台调用审计，并在事务内切 replica 角色构造历史字符串化审计（模拟 #1915 现场不可变数据）。
    await db`INSERT INTO audit_logs(actor_type, actor_id, action, project_id, resource_type, resource_id, result, error_code, after_json)
      VALUES
        ('system', 'scheduler', 'platform_api.operation_called', ${seeded.projectId}, 'job', ${seeded.jobId}, 'ok', NULL,
          ${db.json({ operation: "emit_progress", status_code: 200, read_only: false, duration_ms: 42 } as never)}),
        ('system', 'scheduler', 'platform_api.operation_called', ${seeded.projectId}, 'job', ${seeded.jobId}, 'error', 'INVALID_PAYLOAD',
          ${db.json({ operation: "record_knowledge_feedback", status_code: 400, read_only: false, duration_ms: 15 } as never)})`;
    await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = replica");
      await tx`INSERT INTO audit_logs(actor_type, actor_id, action, project_id, resource_type, resource_id, result, error_code, after_json)
        VALUES
          ('system', 'scheduler', 'platform_api.operation_called', ${seeded.projectId}, 'job', ${seeded.jobId}, 'ok', NULL,
            to_jsonb('{"operation":"emit_fact","status_code":200}'::text)),
          ('system', 'scheduler', 'platform_api.operation_called', ${other.projectId}, 'job', ${other.jobId}, 'ok', NULL,
            to_jsonb('{"operation":"emit_finding","status_code":200}'::text))`;
    });

    const jobObs = await readJobSkillObservability(
      db as never,
      { id: seeded.jobId, type: "explore", transcript_uri: null, agent_snapshot_json: snapshot },
      seeded.projectId,
    );
    assert.equal(jobObs.platform_api_calls.length, 2);
    assert.deepEqual(
      jobObs.platform_api_summary.map((item) => [item.operation, item.ok_calls, item.error_calls]).sort(),
      [
        ["emit_progress", 1, 0],
        ["record_knowledge_feedback", 0, 1],
      ],
    );
    assert.ok(jobObs.data_notes?.some((line) => line.includes("平台调用审计 1 条")));

    const projectObs = await readProjectSkillObservability(db as never, seeded.projectId);
    assert.equal(projectObs.platform_api_summary.length, 2);
    assert.ok(projectObs.data_notes.some((line) => line.includes("平台调用审计 1 条")));

    const globalObs = await readGlobalSkillObservability(db as never, seeded.projectId);
    assert.equal(globalObs.platform_api_summary.length, 2);
    assert.ok(globalObs.data_notes.some((line) => line.includes("平台调用审计 1 条")));

    // 3) 只读异常核查严格按 projectId 隔离，且原始历史字符串保持未改写。
    const malformedProject = await readMalformedSkillAndPlatformAuditSummary(db as never, { projectId: seeded.projectId });
    assert.equal(malformedProject.total_malformed_rows, 1);
    assert.equal(malformedProject.platform_api_malformed_rows, 1);
    assert.equal(malformedProject.affected_job_count, 1);

    const rawStrings = await db<Array<{ typeof_after: string }>>`
      SELECT jsonb_typeof(after_json) AS typeof_after
      FROM audit_logs
      WHERE project_id = ${seeded.projectId}
        AND action = 'platform_api.operation_called'
        AND jsonb_typeof(after_json) = 'string'`;
    assert.equal(rawStrings.length, 1);

    // 4) #1944：验证真实 PostgreSQL JSONB 投影下 section=summary|core|details 与 full 口径一致。
    const app = Fastify();
    app.addHook("onRequest", async (req) => {
      req.actor = {
        type: "api_token",
        id: "reader-1944",
        name: "reader-1944",
        projectId: seeded.projectId,
        scopes: ["projects:read"],
      };
    });
    registerSkillObservabilityRoutes(app, { db: db as never });
    try {
      const fullRes = await app.inject({ method: "GET", url: `/projects/${seeded.projectId}/skill-observability` });
      const summaryRes = await app.inject({ method: "GET", url: `/projects/${seeded.projectId}/skill-observability?section=summary` });
      const coreRes = await app.inject({ method: "GET", url: `/projects/${seeded.projectId}/skill-observability?section=core` });
      const detailsRes = await app.inject({ method: "GET", url: `/projects/${seeded.projectId}/skill-observability?section=details` });
      assert.equal(fullRes.statusCode, 200);
      assert.equal(summaryRes.statusCode, 200);
      assert.equal(coreRes.statusCode, 200);
      assert.equal(detailsRes.statusCode, 200);
      const full = fullRes.json();
      const summary = summaryRes.json();
      const core = coreRes.json();
      const details = detailsRes.json();
      assert.deepEqual(summary.job_counts, full.job_counts);
      assert.deepEqual(summary.skill_counts, full.skill_counts);
      assert.deepEqual(summary.loaded_sections, { core: true, skill_items: false, platform_api: false });
      assert.equal(summary.skill_items.length, 0);
      assert.equal(summary.platform_api_summary.length, 0);
      assert.deepEqual(core.loaded_sections, { core: true, skill_items: true, platform_api: false });
      assert.deepEqual(core.skill_items, full.skill_items);
      assert.equal(core.platform_api_summary.length, 0);
      assert.deepEqual(details.loaded_sections, { core: false, skill_items: false, platform_api: true });
      assert.deepEqual(details.platform_api_summary, full.platform_api_summary);
      assert.equal("job_counts" in details, false);

      const globalDetailsRes = await app.inject({ method: "GET", url: "/skill-observability?section=details" });
      assert.equal(globalDetailsRes.statusCode, 200);
      assert.deepEqual(globalDetailsRes.json().platform_api_summary, globalObs.platform_api_summary);
    } finally {
      await app.close();
    }
  });
});

test("#2008 skill_observability_meta_json 保持行内小体积、安全容错且列表查询不引用 agent_snapshot_json", async () => {
  await withKnowledgeDatabase(async (db) => {
    const tools = ["search_skills", "pull_skill"];
    const valid = await seedKnowledgeJob(db, undefined, tools);
    const malformed = await seedKnowledgeJob(db, valid.projectId, []);
    const arraySnap = await seedKnowledgeJob(db, valid.projectId, []);

    const bigPadding = "x".repeat(160 * 1024);
    await db`UPDATE jobs SET agent_snapshot_json = ${db.json({
      platform_tools: tools,
      platform_version: "plat-2008",
      scheduler_version: "sched-2008",
      shared_assets: [{ blob: bigPadding }],
      project_knowledge_catalog: {
        entries: [{ kind: "skill" }, { kind: "memory" }, "not-an-object", { kind: "skill" }],
      },
      job_skill_catalog: {
        catalog_hash: "hash-2008",
        sources: [{ module_count: 3 }, { module_count: "4" }, { module_count: "abc" }, { module_count: -1 }, null],
      },
    } as never)} WHERE id = ${valid.jobId}`;
    await db`UPDATE jobs SET agent_snapshot_json = ${db.json({} as never)} WHERE id = ${malformed.jobId}`;
    await db`UPDATE jobs SET agent_snapshot_json = ${db.json(["bad"] as never)} WHERE id = ${arraySnap.jobId}`;

    const [validMetaRow] = await db<Array<{ meta: Record<string, unknown>; size_bytes: number }>>`
      SELECT skill_observability_meta_json AS meta,
             pg_column_size(skill_observability_meta_json)::int AS size_bytes
      FROM jobs WHERE id = ${valid.jobId}`;
    assert.ok(validMetaRow);
    assert.ok(validMetaRow.size_bytes < 512, `expected inline meta < 512B, got ${validMetaRow.size_bytes}`);
    assert.deepEqual(validMetaRow.meta, {
      authorized: true,
      project_skill_count: 2,
      external_module_count: 7,
      catalog_hash: "hash-2008",
      platform_version: "plat-2008",
      scheduler_version: "sched-2008",
    });

    const badMetaRows = await db<Array<{ id: string; meta: Record<string, unknown> }>>`
      SELECT id, skill_observability_meta_json AS meta
      FROM jobs WHERE id IN (${malformed.jobId}, ${arraySnap.jobId})`;
    for (const row of badMetaRows) {
      assert.deepEqual(row.meta, {
        authorized: false,
        project_skill_count: 0,
        external_module_count: 0,
      });
    }

    // ?version= 分别命中 catalog_hash / platform_version / scheduler_version
    for (const ver of ["hash-2008", "plat-2008", "sched-2008"]) {
      const obs = await readProjectSkillObservability(db as never, valid.projectId, { version: ver });
      assert.equal(obs.job_counts.total_jobs, 1, ver);
      assert.equal(obs.job_counts.authorized_jobs, 1, ver);
      assert.equal(obs.job_counts.observed_group_jobs, 1, ver);
    }

    // EXPLAIN VERBOSE 确认查询输出与过滤不引用 agent_snapshot_json（零 TOAST 解压）。
    const explainRows = await db`
      EXPLAIN (VERBOSE, ANALYZE, BUFFERS, FORMAT JSON)
      SELECT id, type, transcript_uri, skill_observability_meta_json
      FROM jobs
      WHERE project_id = ${valid.projectId}
        AND (
          'hash-2008'::text IS NULL
          OR skill_observability_meta_json->>'catalog_hash' = 'hash-2008'
          OR skill_observability_meta_json->>'platform_version' = 'hash-2008'
          OR skill_observability_meta_json->>'scheduler_version' = 'hash-2008'
        )`;
    const planText = JSON.stringify(explainRows);
    assert.equal(planText.includes("agent_snapshot_json"), false);
  });
});
