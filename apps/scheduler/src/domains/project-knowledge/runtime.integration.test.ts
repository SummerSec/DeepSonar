import test from "node:test";
import { contentHashOf, scanSkillSourceRepo, type SourceModule } from "../../skill-sources.js";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { seedKnowledgeJob, withKnowledgeDatabase } from "./test-support.js";
import { freezeProjectKnowledgeCatalog, projectSkillSelector } from "./catalog-snapshot.js";
import { persistSkillSourceManifest, freezeJobSkillCatalog } from "../../job-skill-catalog.js";
import { writeKnowledgeBlob, registerKnowledgeBlob } from "./blobs.js";
import { createKnowledgeRuntime } from "./runtime.js";
import { readJobSkillObservability, SKILL_AUDIT_ACTIONS } from "./skill-observability.js";
import { setSharedAssetBlobStoreForTests, type BlobStore } from "../../blob-store/index.js";
import { PlatformRuntimeHandlerError } from "../platform-api/registry.js";

test("runtime discovery filters grants, pull creates stable usage, and repeat after revoke fails closed", async () => {
  const bytes = new Map<string, Buffer>();
  setSharedAssetBlobStoreForTests({
    kind: "fs", put: async (key, content) => { bytes.set(key, Buffer.from(content)); },
    exists: async (key) => bytes.has(key), get: async (key) => bytes.get(key)!,
    materializeLocal: async () => { throw new Error("unused"); },
  } satisfies BlobStore);
  try {
    await withKnowledgeDatabase(async (db) => {
      const owner = await seedKnowledgeJob(db), consumer = await seedKnowledgeJob(db);
      const item = randomUUID(), version = randomUUID();
      const body = { kind: "skill", logical_key: "bounded", title: "Authorized Skill", keywords: ["fixture"], files: { "SKILL.md": "Read only assigned inputs" } };
      const blob = await writeKnowledgeBlob(db, body);
      await registerKnowledgeBlob(db, blob.hash, blob.bytes);
      await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title) VALUES(${item},${owner.projectId},'skill','bounded','Authorized Skill')`;
      await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,creator_job_id,creator_attempt_id,sources_json,governance_hash)
        VALUES(${version},${owner.projectId},${item},1,${blob.hash},${owner.jobId},${owner.attemptId},'[]',${blob.hash})`;
      await db`UPDATE project_knowledge_items SET active_version_id=${version},status='active' WHERE id=${item}`;
      const [grant] = await db`INSERT INTO project_knowledge_grants(owner_project_id,item_id,version_id,grantee_project_id,granted_by)
        VALUES(${owner.projectId},${item},${version},${consumer.projectId},'fixture') RETURNING id`;
      const catalog = await freezeProjectKnowledgeCatalog(db, consumer.projectId);
      const frozen = await freezeJobSkillCatalog(db as never, consumer.projectId);
      await db`UPDATE jobs SET agent_snapshot_json=${db.json({ platform_tools: ["search_skills", "pull_skill"], project_knowledge_catalog: catalog, job_skill_catalog: frozen } as never)} WHERE id=${consumer.jobId}`;
      const runtime = createKnowledgeRuntime({ db, governanceHash: blob.hash });
      const context = { jobId: consumer.jobId, projectId: consumer.projectId, canvasId: consumer.canvasId, eventId: randomUUID(), tokenId: randomUUID(), idempotencyKey: randomUUID() };
      const list = await runtime({ ...context, operationId: "search_skills", input: { query: "authorized bounded" } });
      assert.equal(list!.total, 1);
      assert.equal("notice" in list!, false, "已统一改用 note，不再输出冗余 notice 字段");
      assert.equal(typeof list!.note, "string");
      assert.match(String(list!.note), /description/);
      assert.match(String(list!.note), /pull_skill/);
      const input = { selector: projectSkillSelector(catalog.entries[0]!), expected_content_hash: blob.hash };
      const first = await runtime({ ...context, operationId: "pull_skill", input });
      const second = await runtime({ ...context, operationId: "pull_skill", input });
      assert.equal(first!.usage_ref, second!.usage_ref);
      assert.equal("feedback_hint" in first!, false, "未授权 record_knowledge_feedback 时不返回 feedback_hint");
      assert.equal(typeof first!.note, "string");
      // 授权 record_knowledge_feedback 时，pull_skill 附带 feedback_hint 与评价下一步 note，search_skills 仍返回 note
      await db`UPDATE jobs SET agent_snapshot_json=${db.json({ platform_tools: ["search_skills", "pull_skill", "record_knowledge_feedback"], project_knowledge_catalog: catalog, job_skill_catalog: frozen } as never)} WHERE id=${consumer.jobId}`;
      const listWithNote = await runtime({ ...context, operationId: "search_skills", input: { query: "authorized" } });
      assert.equal(typeof listWithNote!.note, "string");
      assert.match(String(listWithNote!.note), /pull_skill/);
      const withHint = await runtime({ ...context, operationId: "pull_skill", input });
      assert.equal(withHint!.usage_ref, first!.usage_ref);
      assert.match(String(withHint!.note), /record_knowledge_feedback/);
      const hint = withHint!.feedback_hint as { operation?: string; usage_ref?: string; outcome?: string[]; required_fields?: string[] } | undefined;
      assert.equal(hint?.operation, "record_knowledge_feedback");
      assert.equal(hint?.usage_ref, first!.usage_ref);
      assert.deepEqual(hint?.outcome, ["success", "failure", "inapplicable"]);
      assert.ok(hint?.required_fields?.includes("next_action"));
      assert.equal((await db`SELECT COUNT(*)::int AS n FROM project_knowledge_usages WHERE job_id=${consumer.jobId}`)[0].n, 1);
      await db`UPDATE project_knowledge_grants SET revoked_at=now() WHERE id=${grant.id}`;
      assert.equal((await runtime({ ...context, operationId: "search_skills", input: { query: "authorized" } }))!.total, 0);
      await assert.rejects(runtime({ ...context, operationId: "pull_skill", input }),
        (error) => error instanceof PlatformRuntimeHandlerError && error.rejection?.errorCode === "KNOWLEDGE_REVOKED");

      // #1873 / #1850：真实 PG 校验过程审计落库与只读观测聚合（不含原始 query 文本，不伪造 client_read_confirmed）
      const auditRows = await db<Array<{ action: string; result: string; error_code: string | null; after_json: Record<string, unknown> | null }>>`
        SELECT action, result, error_code, after_json FROM audit_logs
        WHERE project_id=${consumer.projectId} AND resource_type='job' AND resource_id=${consumer.jobId}
        ORDER BY id ASC`;
      const actions = auditRows.map((row) => row.action);
      assert.ok(actions.includes(SKILL_AUDIT_ACTIONS.queryMatched));
      assert.ok(actions.includes(SKILL_AUDIT_ACTIONS.queryNoMatch));
      assert.ok(actions.includes(SKILL_AUDIT_ACTIONS.pullRequested));
      assert.ok(actions.includes(SKILL_AUDIT_ACTIONS.pullDenied));
      assert.equal(actions.includes(SKILL_AUDIT_ACTIONS.clientReadConfirmed), false);
      assert.equal(JSON.stringify(auditRows).includes("authorized"), false, "审计日志不得记录原始搜索词");

      const obs = await readJobSkillObservability(
        db,
        { id: consumer.jobId, type: "explore", transcript_uri: null, agent_snapshot_json: { platform_tools: ["search_skills", "pull_skill"], project_knowledge_catalog: catalog, job_skill_catalog: frozen } },
        consumer.projectId,
      );
      assert.equal(obs.query_status, "matched");
      assert.equal(obs.pull_status, "server_returned");
      assert.equal(obs.business_skill_dedup_records, 1);
      assert.equal(obs.business_skill_request_count, 4);
      assert.equal(obs.client_read_evidence, "unknown");
    });
  } finally { setSharedAssetBlobStoreForTests(null); }
});


test("real runtime rejects an unfrozen REA fixture and accepts its persisted source snapshot", async () => {
  const bytes = new Map<string, Buffer>();
  setSharedAssetBlobStoreForTests({
    kind: "fs", put: async (key, content) => { bytes.set(key, Buffer.from(content)); },
    exists: async (key) => bytes.has(key), get: async (key) => bytes.get(key)!,
    materializeLocal: async () => { throw new Error("unused"); },
  } satisfies BlobStore);
  try {
    await withKnowledgeDatabase(async (db) => {
      const job = await seedKnowledgeJob(db, undefined, ["search_skills", "pull_skill"]);
      const sourceId = randomUUID();
      const catalog = scanSkillSourceRepo(fileURLToPath(new URL("../../../../../skills", import.meta.url)));
      await db`INSERT INTO skill_sources(id,name,repo_url,trust_status,enabled,catalog_json)
        VALUES(${sourceId},'REA fixture','https://github.com/SummerSec/DeepSonar','trusted',true,${db.json(catalog as never)})`;
      const runtime = createKnowledgeRuntime({ db, governanceHash: "a".repeat(64) });
      const context = { jobId: job.jobId, projectId: job.projectId, canvasId: job.canvasId,
        eventId: randomUUID(), tokenId: randomUUID(), idempotencyKey: randomUUID() };
      const search = { ...context, operationId: "search_skills", input: { query: "deepsonar-rea-cli" } };
      await assert.rejects(runtime(search), (error) => error instanceof PlatformRuntimeHandlerError
        && error.rejection?.errorCode === "JOB_SKILL_CATALOG_MISSING");
      await assert.rejects(freezeJobSkillCatalog(db as never, job.projectId), /snapshot|manifest/i);
      const manifest = await persistSkillSourceManifest(db as never, { sourceId, commitSha: null, catalog });
      await db`UPDATE skill_sources SET catalog_snapshot_hash=${manifest} WHERE id=${sourceId}`;
      await db`UPDATE jobs SET agent_snapshot_json=${db.json({ platform_tools: ["search_skills", "pull_skill"],
        job_skill_catalog: await freezeJobSkillCatalog(db as never, job.projectId),
        project_knowledge_catalog: await freezeProjectKnowledgeCatalog(db, job.projectId) } as never)} WHERE id=${job.jobId}`;
      const result = await runtime(search);
      assert.equal(typeof result!.note, "string");
      assert.match(String(result!.note), /pull_skill/);
      const entry = (result!.skills as Array<{ selector: string; content_hash: string; name: string }>).find((item) => item.name === "deepsonar-rea-cli");
      assert.ok(entry);
      const pulled = await runtime({ ...context, operationId: "pull_skill",
        input: { selector: entry.selector, expected_content_hash: entry.content_hash } });
      assert.equal(pulled!.accepted, true);
      assert.equal(typeof pulled!.usage_ref, "string");
      assert.equal("feedback_hint" in pulled!, false);
      assert.equal(typeof pulled!.note, "string");
      await db`UPDATE jobs SET agent_snapshot_json=${db.json({ platform_tools: ["search_skills", "pull_skill", "record_knowledge_feedback"],
        job_skill_catalog: await freezeJobSkillCatalog(db as never, job.projectId),
        project_knowledge_catalog: await freezeProjectKnowledgeCatalog(db, job.projectId) } as never)} WHERE id=${job.jobId}`;
      const pulledWithHint = await runtime({ ...context, operationId: "pull_skill",
        input: { selector: entry.selector, expected_content_hash: entry.content_hash } });
      assert.equal((pulledWithHint!.feedback_hint as { usage_ref?: string } | undefined)?.usage_ref, pulled!.usage_ref);
      assert.match(String(pulledWithHint!.note), /record_knowledge_feedback/);
    });
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("runtime pull_skill returns same-source required_skills without extra usage, omits project skills, and fails closed on revocation", async () => {
  const bytes = new Map<string, Buffer>();
  setSharedAssetBlobStoreForTests({
    kind: "fs", put: async (key, content) => { bytes.set(key, Buffer.from(content)); },
    exists: async (key) => bytes.has(key), get: async (key) => bytes.get(key)!,
    materializeLocal: async () => { throw new Error("unused"); },
  } satisfies BlobStore);
  try {
    await withKnowledgeDatabase(async (db) => {
      const job = await seedKnowledgeJob(db, undefined, ["search_skills", "pull_skill", "record_knowledge_feedback"]);
      const sourceId = randomUUID();
      const domainDefs: SourceModule = {
        id: "domain/defs",
        kind: "skill",
        plugin: "defs",
        name: "domain-defs",
        description: "Domain grading definitions",
        files: { "SKILL.md": "---\nname: domain-defs\n---\n# defs\n" },
      };
      const webCheck: SourceModule = {
        id: "web/check",
        kind: "skill",
        plugin: "web",
        name: "web-check",
        description: "Web audit checklist",
        files: {
          "SKILL.md": [
            "---",
            "name: web-check",
            "requires:",
            "  - domain/defs # core",
            "---",
            "# web-check",
          ].join("\n"),
        },
      };
      const catalog: SourceModule[] = [domainDefs, webCheck];
      await db`INSERT INTO skill_sources(id,name,repo_url,trust_status,enabled,catalog_json,last_content_hash)
        VALUES(${sourceId},'Deps fixture','https://github.com/SummerSec/DeepSonar-Skills','trusted',true,${db.json(catalog as never)},${contentHashOf(catalog)})`;
      const manifest = await persistSkillSourceManifest(db as never, { sourceId, commitSha: null, catalog });
      await db`UPDATE skill_sources SET catalog_snapshot_hash=${manifest} WHERE id=${sourceId}`;

      const item = randomUUID(), version = randomUUID();
      const projectBody = {
        kind: "skill",
        logical_key: "proj-check",
        title: "Project Check Skill",
        keywords: ["check"],
        files: { "SKILL.md": "---\nname: proj-check\nrequires:\n  - domain/defs\n---\n# proj-check\n" },
      };
      const projectBlob = await writeKnowledgeBlob(db, projectBody);
      await registerKnowledgeBlob(db, projectBlob.hash, projectBlob.bytes);
      await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title) VALUES(${item},${job.projectId},'skill','proj-check','Project Check Skill')`;
      await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,creator_job_id,creator_attempt_id,sources_json,governance_hash)
        VALUES(${version},${job.projectId},${item},1,${projectBlob.hash},${job.jobId},${job.attemptId},'[]',${projectBlob.hash})`;
      await db`UPDATE project_knowledge_items SET active_version_id=${version},status='active' WHERE id=${item}`;

      const frozenJobCatalog = await freezeJobSkillCatalog(db as never, job.projectId);
      const frozenProjectCatalog = await freezeProjectKnowledgeCatalog(db, job.projectId);
      await db`UPDATE jobs SET agent_snapshot_json=${db.json({
        platform_tools: ["search_skills", "pull_skill", "record_knowledge_feedback"],
        job_skill_catalog: frozenJobCatalog,
        project_knowledge_catalog: frozenProjectCatalog,
      } as never)} WHERE id=${job.jobId}`;

      const runtime = createKnowledgeRuntime({ db, governanceHash: projectBlob.hash });
      const context = {
        jobId: job.jobId,
        projectId: job.projectId,
        canvasId: job.canvasId,
        eventId: randomUUID(),
        tokenId: randomUUID(),
        idempotencyKey: randomUUID(),
      };

      const pulled = await runtime({
        ...context,
        operationId: "pull_skill",
        input: { selector: `${sourceId}:web/check`, expected_content_hash: contentHashOf([webCheck]) },
      });
      assert.equal(pulled!.accepted, true);
      const requiredSkills = pulled!.required_skills as Array<{ selector: string; content_hash: string; description: string }> | undefined;
      assert.ok(Array.isArray(requiredSkills));
      assert.equal(requiredSkills.length, 1);
      assert.deepEqual(requiredSkills[0]?.selector, `${sourceId}:domain/defs`);
      assert.deepEqual(requiredSkills[0]?.content_hash, contentHashOf([domainDefs]));
      assert.deepEqual(requiredSkills[0]?.description, "Domain grading definitions");
      assert.match(String(pulled!.note), /required_skills/);
      assert.match(String(pulled!.note), /1 个同源关联前置 Skill/);
      assert.equal((await db`SELECT COUNT(*)::int AS n FROM project_knowledge_usages WHERE job_id=${job.jobId}`)[0].n, 1);

      const projectPulled = await runtime({
        ...context,
        operationId: "pull_skill",
        input: { selector: projectSkillSelector(frozenProjectCatalog.entries[0]!), expected_content_hash: projectBlob.hash },
      });
      assert.equal(projectPulled!.accepted, true);
      assert.equal("required_skills" in projectPulled!, false);
      assert.doesNotMatch(String(projectPulled!.note), /required_skills/);

      await db`UPDATE skill_sources SET enabled=false, revocation_epoch=revocation_epoch+1 WHERE id=${sourceId}`;
      await assert.rejects(
        runtime({
          ...context,
          operationId: "pull_skill",
          input: { selector: `${sourceId}:web/check`, expected_content_hash: contentHashOf([webCheck]) },
        }),
        (error) => error instanceof PlatformRuntimeHandlerError && error.rejection?.errorCode === "KNOWLEDGE_REVOKED",
      );
    });
  } finally { setSharedAssetBlobStoreForTests(null); }
});
