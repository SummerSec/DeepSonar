import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { normalizeTaskContract } from "@deepsonar/shared-types";
import { taskInputSha256 } from "../plan-protocol/task-input.js";
import { contentSha256 } from "../plan-protocol/criterion-model.js";
import { createPlanExecutionFixture } from "../../plan-execution-test-fixture.js";

test("ingestion retains the exact current route/result, refuses worker ownership and stops without rewriting child history", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const h = await createPlanExecutionFixture();
  try {
    const { readPlanAudit } = await import("../plan-protocol/application.js");
    const f = await h.fixture(), p = h.proposal(f);
    const accepted = await h.invoke(f.hub, "submit_plan", p);
    assert.equal(accepted.statusCode, 200, accepted.payload);
    const [owner] = await h.sql`SELECT payload_json FROM jobs WHERE id=${f.hub}`;
    const audit = readPlanAudit(owner.payload_json);
    assert.equal(audit?.v, 2); assert.deepEqual(audit?.raw, p.plan); assert.deepEqual(audit?.trimmed, p.plan);
    assert.deepEqual(audit?.trim_reasons, []);
    const child = (await h.children(f.hub))[0];
    await h.start(String(child.id));
    const worker = await h.invoke(String(child.id), "submit_plan", p);
    assert.ok(worker.statusCode >= 400, worker.payload);
    const result = { v: 2, objective_id: p.plan.objective_id, objective_revision: "1", route_revision: "1",
      plan_sha256: contentSha256(p.plan), outcome: "needs_human", summary: "Current work requires authorized human input", termination_reason: "operator_required" };
    const unknownTask = await h.invoke(f.hub, "submit_plan_result", { ...result, execution: [{ task_id: "nonexistent", status: "done" }] });
    assert.ok(unknownTask.statusCode >= 400, unknownTask.payload);
    const stopped = await h.invoke(f.hub, "submit_plan_result", result);
    assert.equal(stopped.statusCode, 200, stopped.payload);
    const target = await h.state(f.canvas);
    assert.equal(target.plan_execution.stop_reason, "model_needs_human");
    assert.equal(target.plan_objective.status, "stopped");
    await h.emit(String(child.id)); await h.finish(String(child.id));
    assert.equal((await h.children(f.hub)).length, 1, "late success cannot release stopped dependants");
    const [saved] = await h.sql`SELECT payload_json FROM jobs WHERE id=${f.hub}`;
    assert.equal(readPlanAudit(saved.payload_json)?.result?.outcome, "needs_human");
    const [immutable] = await h.sql`SELECT payload_json,agent_snapshot_json FROM jobs WHERE id=${child.id}`;
    assert.deepEqual(immutable.payload_json.plan_context, child.payload_json.plan_context);
    assert.deepEqual(immutable.agent_snapshot_json, child.agent_snapshot_json);

    const { sql, core } = h;
    const { createEventIngestionApplication } = await import("./application.js");
    const { createEventIngestionSideEffectApplication } = await import("./side-effects.js");
    const { isPreflightedPlanFresh } = await import("./plan-preflight.js");
    const { recordJobSharedAssets, recordSnapshotSharedAssets } = await import("../shared-assets/index.js");
    const { ControlInputError } = await import("../../control-input.js");
    let prepares = 0;
    const effects: ReturnType<typeof createEventIngestionSideEffectApplication> = createEventIngestionSideEffectApplication({
      findingVerification: await import("../../verify.js"),
      rulesForProject: core.rulesForProject,
      rolesForProject: core.rolesForProject,
      resolveAgentSnapshotForJob: (tx, ...args) => {
        if (tx !== sql) prepares++;
        return core.resolveAgentSnapshotForJob(tx, ...args);
      },
      recordJobSharedAssets, recordSnapshotSharedAssets,
      fixedPriorityForJob: core.fixedPriorityForJob,
      insertEdgeIfAbsent: async () => assert.fail("计划只应批量写边"),
      insertEdgesIfAbsentBatch: core.insertEdgesIfAbsentBatch,
      findingProtocolForJob: async () => assert.fail("计划不读取发现协议"),
      finalizeJob: core.finalizeJob,
      planExecution: { materializePlanTask: (tx, input) => effects.materializePlanTask(tx, input) },
    });
    type Fixture = Awaited<ReturnType<typeof h.fixture>>;
    async function submit(fx: Fixture, change?: () => Promise<unknown>, image?: string) {
      prepares = 0;
      const eventId = randomUUID();
      let checked = false;
      const proposal = h.proposal(fx, [{ ...h.task("collect", fx.root), runtime_image_key: image }]);
      const app = createEventIngestionApplication(sql, async (tx, job, envelope, ingest) => {
        const plan = ingest?.preflightedPlan;
        assert.ok(plan, "必须先成功预检，不能靠跳过预检命中重算路径");
        // 写事务已打开；用池内另一条连接提交变更，再让真实准入路径消费预检结果。
        await change?.();
        type Current = Parameters<typeof isPreflightedPlanFresh>[2];
        const [canvas] = await tx<Current["canvas"][]>`SELECT target_json, change_revision, status FROM canvases WHERE id=${fx.canvas}`;
        const [owner] = await tx<Current["owner"][]>`SELECT status, agent_snapshot_json FROM jobs WHERE id=${fx.hub}`;
        assert.equal(await isPreflightedPlanFresh(tx, plan, { ...plan, canvas, owner }), !change);
        checked = true;
        await effects.applySideEffects(tx, job, envelope.type, envelope.payload, { ...ingest, eventId: envelope.event_id });
        if (!change) {
          // 复核后到 COMMIT 前，另一条连接不得抢先撤换规则或追加授权。
          await assert.rejects(sql`SELECT id FROM global_settings WHERE id='global' FOR UPDATE NOWAIT`, { code: "55P03" });
          await assert.rejects(sql.begin(async (other) => {
            await other`SET LOCAL lock_timeout = '100ms'`;
            await other`INSERT INTO audit_logs(actor_type,actor_id,action,project_id,resource_type,resource_id,after_json)
              VALUES('system','target-authorization','task.target_authorization',${fx.project},'canvas',${fx.canvas},'{}')`;
          }), { code: "55P03" });
        }
      }, { preflightPlan: (db, job, envelope) => effects.preflightPlanSideEffects(db, job, envelope.payload, { eventId: envelope.event_id }) });
      try {
        await app.ingestEvent(fx.hub, { v: 1, type: "plan", event_id: eventId, payload: proposal });
      } catch (error) {
        // 拒绝必须来自写事务内的重验，不能把预检本身失败当作竞态回归通过。
        if (!checked) throw new Error("未进入水印复核", { cause: error });
        assert.equal((await sql`SELECT 1 FROM event_dedup WHERE job_id=${fx.hub} AND event_id=${eventId}`).length, 0);
        throw error;
      }
      assert.equal(prepares, change ? 1 : 0);
      const rows = await sql`SELECT timeout_sec, agent_snapshot_json FROM jobs WHERE parent_job_id=${fx.hub}`;
      assert.equal(rows.length, 1);
      return rows[0];
    }
    await t.test("#2106 无变更时复用预检，规则与目标授权保护至提交", async () => {
      await submit(await h.fixture());
    });
    await t.test("#2106 全局规则和未刷新时间戳的项目配置均按新超时派发", async () => {
      const global = await submit(await h.fixture(), () => sql`UPDATE global_settings SET rules_json=rules_json || '{"auditTimeoutSec":721}' WHERE id='global'`);
      assert.equal(global.timeout_sec, 721);
      const fx = await h.fixture();
      const project = await submit(fx, () => sql`UPDATE projects SET config_json=jsonb_set(config_json,'{rules,auditTimeoutSec}','722') WHERE id=${fx.project}`);
      assert.equal(project.timeout_sec, 722);
    });
    await t.test("#2106 镜像停用、项目排除、通道映射撤销均拒绝整批派发", async () => {
      const key = "deepsonar-kali-minimal";
      const digest = `sha256:${"a".repeat(64)}`, ref = `127.0.0.1/test@${digest}`;
      const [version] = await sql`INSERT INTO runtime_image_versions
        (runtime_image_id, version, image_ref, resolved_ref, digest, platforms_json, trust_status, promoted_at)
        SELECT id, '1.0.0', ${ref}, ${ref}, ${digest}, '["linux/amd64","linux/arm64"]', 'trusted', now()
        FROM runtime_images WHERE image_key=${key} RETURNING id, runtime_image_id`;
      await sql`INSERT INTO runtime_image_version_refs (version_id, channel, image_ref, resolved_ref, digest)
        VALUES (${version.id}, 'aliyun-acr', ${ref}, ${ref}, ${digest})`;
      for (const change of [
        (fx: Fixture) => sql`INSERT INTO project_runtime_images (project_id,runtime_image_id,enabled) VALUES (${fx.project},${version.runtime_image_id},false)`,
        () => sql`UPDATE runtime_images SET enabled=false WHERE id=${version.runtime_image_id}`,
        () => sql`UPDATE global_settings SET runtime_registry_channel='github' WHERE id='global'`,
        () => sql`DELETE FROM runtime_image_version_refs WHERE version_id=${version.id}`,
      ]) {
        const fx = await h.fixture();
        await assert.rejects(submit(fx, () => change(fx), key), (err: unknown) => err instanceof ControlInputError && err.code === "invalid_runtime_image");
        assert.equal((await h.children(fx.hub)).length, 0);
        await sql`UPDATE global_settings SET runtime_registry_channel='aliyun-acr' WHERE id='global'`;
        await sql`UPDATE runtime_images SET enabled=true WHERE id=${version.runtime_image_id}`;
      }
    });
    await t.test("#2106 项目撤销及平台禁用 Skill 源后，新目录不再包含该源", async () => {
      const [source] = await sql`SELECT id FROM skill_sources WHERE enabled AND trust_status='trusted' ORDER BY id LIMIT 1`;
      for (const change of [
        (fx: Fixture) => sql`INSERT INTO project_skill_sources (project_id,skill_source_id,enabled) VALUES (${fx.project},${source.id},false)`,
        () => sql`UPDATE skill_sources SET enabled=false WHERE id=${source.id}`,
      ]) {
        const fx = await h.fixture();
        const row = await submit(fx, () => change(fx));
        assert.ok(!row.agent_snapshot_json.job_skill_catalog.sources.some((s: { source_id: string }) => s.source_id === source.id));
      }
    });
    await t.test("#2106 角色版本和文件摘要未更新时仍按文件新内容冻结", async () => {
      const [file] = await sql`INSERT INTO role_config_files (role_config_id,path,content,content_sha256)
        SELECT c.id,'guide.txt','旧内容',${createHash("sha256").update("旧内容").digest("hex")}
        FROM role_configs c JOIN agent_roles r ON r.id=c.role_id WHERE r.name='explore' AND c.project_id IS NULL RETURNING id`;
      const row = await submit(await h.fixture(), () => sql`UPDATE role_config_files SET content='新内容' WHERE id=${file.id}`);
      assert.equal(row.agent_snapshot_json.config_files.find((file: { path: string }) => file.path === "guide.txt")?.content, "新内容");
    });
    await t.test("#2106 撤回平台资产和跨项目知识授权后不派发旧目录", async () => {
      const fx = await h.fixture();
      const hash = "d".repeat(64), asset = randomUUID(), item = randomUUID(), version = randomUUID();
      await sql`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri) VALUES(${hash},1,'application/json','fixture')`;
      await sql`INSERT INTO shared_assets(id,scope_type,logical_key,origin) VALUES(${asset},'platform','fixture','human')`;
      await sql`INSERT INTO shared_asset_versions(asset_id,version,content_sha256,bytes,content_type,origin)
        VALUES(${asset},1,${hash},1,'application/json','human')`;
      await sql`INSERT INTO shared_asset_project_policies(project_id,platform_enabled) VALUES (${fx.project},true)`;
      const row = await submit(fx, () => sql`UPDATE shared_asset_project_policies SET platform_enabled=false WHERE project_id=${fx.project}`);
      assert.equal(row.agent_snapshot_json.shared_assets_catalog_summary.total_count, 0);
      const consumer = await h.fixture();
      await sql`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title) VALUES(${item},${fx.project},'skill','test','测试')`;
      await sql`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,created_by_type,created_by,sources_json,governance_hash)
        VALUES(${version},${fx.project},${item},1,${hash},'human','fixture','[]',${hash})`;
      await sql`UPDATE project_knowledge_items SET status='active',active_version_id=${version} WHERE id=${item}`;
      await sql`INSERT INTO project_knowledge_grants(owner_project_id,item_id,version_id,grantee_project_id,granted_by)
        VALUES(${fx.project},${item},${version},${consumer.project},'fixture')`;
      const worker = await submit(consumer, () => sql`UPDATE project_knowledge_grants SET revoked_at=now() WHERE grantee_project_id=${consumer.project}`);
      assert.deepEqual(worker.agent_snapshot_json.project_knowledge_catalog.entries, []);
    });
    await t.test("#2106 画布未变但最新目标授权已不匹配时拒绝旧快照", async (ctx) => {
      const auth = await import("../target-authorization/index.js");
      const fx = await h.fixture();
      const env = {
        DEEPSONAR_TARGET_AUTHORITY_URL: "http://127.0.0.1:38167/authorize",
        DEEPSONAR_TARGET_AUTHORITY_ID: "fixture-authority",
        DEEPSONAR_TARGET_AUTHORITY_SECRET_REF: "FIXTURE_AUTHORITY_SECRET",
      };
      for (const [key, value] of Object.entries(env)) {
        const previous = process.env[key];
        ctx.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
        process.env[key] = value;
      }
      const config = auth.readTargetAuthorizationConfig();
      assert.ok(config);
      const identity = { tenant: "test-tenant", role: "editor", resource: "save-publish-trigger" };
      const contract = normalizeTaskContract({
        schema_version: 1, template_id: "blackbox", template_version: 1, objective: "核验隔离租户授权",
        targets: ["reference-http/v1:test-tenant/save-publish-trigger"], scope: ["仅测试租户"],
        acceptance: ["授权匹配"], evidence: ["授权记录"], stop_conditions: ["超出授权范围时停止"],
        allowed_actions: ["read", "write"], required_actions: ["read", "write"], identity,
      });
      const target = { ...await h.state(fx.canvas), content: "隔离测试", task_contract: contract };
      target.plan_objective.input_sha256 = taskInputSha256("Scoped execution", target);
      await sql`UPDATE canvases SET target_json=${sql.json(target)} WHERE id=${fx.canvas}`;
      const grant = {
        protocol: auth.TARGET_AUTHORIZATION_PROTOCOL, authority_id: config.authorityId, config_identity: config.configIdentity,
        adapter: config.adapter, project_id: fx.project, target_id: "test-tenant/save-publish-trigger", principal_id: randomUUID(),
        ...identity, requested_actions: config.requestedActions, prerequisite_ids: [], ...auth.targetBinding(target.content, contract),
        authority_revision: "v1", decision_expires_at: new Date(Date.now() + 60000).toISOString(),
      };
      await auth.recordTargetAuthorizationGrant(sql, fx.project, fx.canvas, grant);
      await assert.rejects(submit(fx, () => auth.recordTargetAuthorizationGrant(sql, fx.project, fx.canvas, { ...grant, role: "reader" })),
        (err: unknown) => err instanceof ControlInputError && err.code === "target_authorization_grant_invalid");
      assert.equal((await h.children(fx.hub)).length, 0);
    });
  } finally { await h.close(); }
});
