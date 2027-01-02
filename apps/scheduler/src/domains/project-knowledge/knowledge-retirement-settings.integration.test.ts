import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import postgres from "postgres";

const databaseUrl = process.env.TEST_DATABASE_URL;

// #1321 r6：验权用例必须在生产 authHook 生效的模式下跑（config 在 import 时读环境）。
process.env.DEEPSONAR_AUTH_REQUIRED = "true";

/**
 * #1321：把「规则启用日」通过**真实受管写入入口**（`PATCH /global-settings`，
 * scope `agents:write`）写进去，再确认读侧判定从 provisional 变成 confirmed。
 *
 * 该注册器用模块级 sql（绑定 import 时的 DATABASE_URL），所以这里先建一次性库、
 * 提前设置 `DATABASE_URL`，再动态导入 db/settings 路由——不能用 withKnowledgeDatabase。
 */
test(
  "#1321 启用日经 PATCH /global-settings 写入后读侧变成已核实",
  { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" },
  async (t) => {
    const adminUrl = new URL(databaseUrl!);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    const name = `deepsonar_settings_${randomUUID().replaceAll("-", "")}`.toLowerCase();
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const target = new URL(databaseUrl!);
    target.pathname = `/${name}`;
    process.env.DATABASE_URL = target.toString();
    process.env.AGENT_MODE = "fake";

    let close: (() => Promise<void>) | null = null;
    try {
      const [{ default: Fastify }, db] = await Promise.all([import("fastify"), import("../../db.js")]);
      const { sql, migrate } = db;
      const { registerSettingsRoutes } = await import("../settings/routes.js");
      const { resolveRetirementEffectiveAt } = await import("./eligibility.js");
      await migrate();

      const app = Fastify({ logger: false });
      await app.register(async (instance) => {
        instance.addHook("onRequest", async (request) => {
          (request as { actor?: unknown }).actor = {
            type: "user", id: randomUUID(), name: "settings-admin", projectId: null,
            scopes: ["agents:write", "admin"], role: "admin",
          };
        });
        registerSettingsRoutes(instance);
      });
      await app.ready();
      close = async () => { await app.close(); await sql.end({ timeout: 5 }); };

      const enabledAt = new Date(Date.now() - 500 * 86_400_000).toISOString();
      const response = await app.inject({
        method: "PATCH",
        url: "/global-settings",
        payload: { rules: { knowledge_retirement_enabled_at: enabledAt } },
      });
      assert.equal(response.statusCode, 200, response.body);

      const [row] = await sql<{ rules_json: Record<string, unknown> }[]>`
        SELECT rules_json FROM global_settings WHERE id = 'global'`;
      assert.equal(row.rules_json.knowledge_retirement_enabled_at, enabledAt,
        "受管入口必须把启用日原样落库");

      const resolved = resolveRetirementEffectiveAt(row.rules_json.knowledge_retirement_enabled_at);
      assert.equal(resolved.provisional, false, "写入之后读侧必须变成已核实");
      assert.equal(resolved.at.toISOString(), enabledAt);

      // 清空该字段后必须回到未核实（fail closed，不沿用旧值）。
      const cleared = await app.inject({
        method: "PATCH",
        url: "/global-settings",
        payload: { rules: { knowledge_retirement_enabled_at: null } },
      });
      assert.equal(cleared.statusCode, 200, cleared.body);
      const [after] = await sql<{ rules_json: Record<string, unknown> }[]>`
        SELECT rules_json FROM global_settings WHERE id = 'global'`;
      assert.equal(resolveRetirementEffectiveAt(after.rules_json.knowledge_retirement_enabled_at).provisional, true,
        "字段被清空后必须回到未核实");

      // r6：验权走生产 authHook —— 只有 agents:read 的 token 必须 403，且规则原值不变。
      const auth = await import("../../auth.js");
      const reader = auth.generateToken();
      const writer = auth.generateToken();
      await sql`INSERT INTO api_tokens (name, subject_type, subject_id, project_id, token_prefix, token_hash, scopes)
        VALUES ('settings-reader','service_account',${randomUUID()},NULL,${reader.prefix},${reader.hash},ARRAY['agents:read']),
               ('settings-writer','service_account',${randomUUID()},NULL,${writer.prefix},${writer.hash},ARRAY['agents:write'])`;
      const { registerSettingsRoutes: registerAuthedSettings } = await import("../settings/routes.js");
      const authed = (await import("fastify")).default({ logger: false });
      authed.addHook("onRequest", auth.authHook);
      // 这里必须挂真实设置 handler：空 handler 不会落库，后续读回就没有意义（r7）。
      registerAuthedSettings(authed);
      await authed.ready();

      const [beforeRow] = await sql<{ rules_json: Record<string, unknown> }[]>`
        SELECT rules_json FROM global_settings WHERE id = 'global'`;
      const denied = await authed.inject({
        method: "PATCH", url: "/global-settings",
        headers: { authorization: `Bearer ${reader.plaintext}` },
        payload: { rules: { knowledge_retirement_enabled_at: null } },
      });
      assert.equal(denied.statusCode, 403, denied.body);
      assert.match(denied.body, /agents:write/u, "拒绝信息必须点出所需 scope");
      const [afterDenied] = await sql<{ rules_json: Record<string, unknown> }[]>`
        SELECT rules_json FROM global_settings WHERE id = 'global'`;
      assert.deepEqual(afterDenied.rules_json, beforeRow.rules_json, "被拒绝的写入不得改动任何规则");

      const allowed = await authed.inject({
        method: "PATCH", url: "/global-settings",
        headers: { authorization: `Bearer ${writer.plaintext}` },
        payload: { rules: { knowledge_retirement_enabled_at: enabledAt } },
      });
      assert.equal(allowed.statusCode, 200, allowed.body);

      // r6：同一条链路上的读回——上面刚把启用日写回为真实时间，这里用知识 GET 确认判定。
      const projectId = randomUUID();
      await sql`INSERT INTO projects(id,name) VALUES(${projectId},'retirement-settings')`;
      const blobHash = "a".repeat(64);
      await sql`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
        VALUES(${blobHash},2,'application/json',${`test://${blobHash}`})`;
      const seedItem = async (ownerId: string, key: string) => {
        const itemId = randomUUID(), versionId = randomUUID();
        await sql`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
          VALUES(${itemId},${ownerId},'memory',${key},'设置读回')`;
        await sql`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
          created_by_type,created_by,sources_json,governance_hash,created_at)
          VALUES(${versionId},${ownerId},${itemId},1,${blobHash},'human','fixture-maintainer','[]',${blobHash},
            now() - interval '40 days')`;
        await sql`UPDATE project_knowledge_items SET active_version_id=${versionId},status='active' WHERE id=${itemId}`;
        return { itemId, versionId };
      };
      const { itemId } = await seedItem(projectId, "settings-item");

      const knowledgeReader = auth.generateToken();
      await sql`INSERT INTO api_tokens (name, subject_type, subject_id, project_id, token_prefix, token_hash, scopes)
        VALUES ('knowledge-reader','service_account',${randomUUID()},${projectId},
          ${knowledgeReader.prefix},${knowledgeReader.hash},ARRAY['projects:read'])`;
      const knowledge = (await import("fastify")).default({ logger: false });
      knowledge.addHook("onRequest", auth.authHook);
      const { registerProjectKnowledgeRoutes } = await import("./routes.js");
      registerProjectKnowledgeRoutes(knowledge, { db: sql, recordAudit: async () => {} });
      await knowledge.ready();
      const idleBasis = async (): Promise<string | undefined> => {
        const res = await knowledge.inject({
          method: "GET", url: `/projects/${projectId}/knowledge`,
          headers: { authorization: `Bearer ${knowledgeReader.plaintext}` },
        });
        assert.equal(res.statusCode, 200, res.body);
        const payload = res.json() as { items?: Array<{ id?: string; eligibility?: { idle_basis?: unknown } }> };
        const row = (payload.items ?? []).find((entry) => entry.id === itemId);
        assert.ok(row, "条目必须出现在知识列表里");
        const basis = row?.eligibility?.idle_basis;
        return typeof basis === "string" ? basis : undefined;
      };
      assert.equal(await idleBasis(), "confirmed", "写入启用日后知识 GET 必须读到已核实");

      const clearedAgain = await authed.inject({
        method: "PATCH", url: "/global-settings",
        headers: { authorization: `Bearer ${writer.plaintext}` },
        payload: { rules: { knowledge_retirement_enabled_at: null } },
      });
      assert.equal(clearedAgain.statusCode, 200, clearedAgain.body);
      assert.equal(await idleBasis(), "provisional", "清空启用日后必须回到未核实");
      const { readRetirementPolicyForProject, sweepKnowledgeAutoRetirements } = await import("./retirement.js");
      const seedNegative = async (projectId: string) => {
        const negative = await seedItem(projectId, "negative");
        const { seedKnowledgeJob } = await import("./test-support.js");
        const job = await seedKnowledgeJob(sql, projectId);
        await sql`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
            owner_project_id,version_id,feedback_json)
          VALUES(${projectId},${job.jobId},${job.attemptId},'negative',${blobHash},${projectId},${negative.versionId},
            ${sql.json({ outcome: "failure", next_action: "retire", adopted: true, reason: "不再适用",
              evidence_refs: [`fact:${randomUUID()}`], recorded_at: new Date().toISOString() })})`;
        return negative;
      };

      await t.test("#2086 项目设置读写、清空后按各自生效策略扫描，拒绝越权及非法覆盖", async () => {
        const otherId = randomUUID();
        await sql`INSERT INTO projects(id,name) VALUES(${otherId},'retirement-other')`;
        const other = await seedItem(otherId, "settings-item");
        const negative = await seedNegative(projectId);
        const scoped = auth.generateToken();
        await sql`INSERT INTO api_tokens (name,subject_type,subject_id,project_id,token_prefix,token_hash,scopes)
          VALUES ('project-settings','service_account',${randomUUID()},${projectId},${scoped.prefix},${scoped.hash},
            ARRAY['agents:read','agents:write'])`;
        const headers = { authorization: `Bearer ${scoped.plaintext}` };
        const url = `/projects/${projectId}/settings`;
        const settings = async (payload?: object) => {
          const response = await authed.inject({ method: payload ? "PATCH" : "GET", url, headers, payload });
          assert.equal(response.statusCode, 200, response.body);
          return response.json<{ knowledge_retirement: unknown; rules: unknown }>();
        };
        assert.partialDeepStrictEqual(await settings(), {
          knowledge_retirement: null,
          effective_knowledge_retirement: {
            idle_days: { value: 365, source: "system_default" },
            negative_tasks: { value: 5, source: "system_default" },
            enabled_at: { source: "system_default", provisional: true },
          },
        });
        await settings({ knowledge_retirement: { enabled_at: enabledAt } });
        assert.equal(await idleBasis(), "confirmed", "知识列表按项目启用时间判定");
        await settings({ knowledge_retirement: null });
        assert.equal(await idleBasis(), "provisional", "清空后知识列表恢复全局判定");
        const global = await authed.inject({
          method: "PATCH", url: "/global-settings", headers: { authorization: `Bearer ${writer.plaintext}` },
          payload: { rules: {
            knowledge_retirement_enabled_at: enabledAt, knowledge_retirement_idle_days: 90,
            knowledge_retirement_negative_tasks: 7, knowledge_retirement_grace_days: 14,
          } },
        });
        assert.equal(global.statusCode, 200, global.body);
        const inherited = await readRetirementPolicyForProject(sql, otherId);
        assert.deepEqual(inherited, {
          idleDaysThreshold: 90, negativeTasksThreshold: 7, graceDays: 14,
          effectiveAt: { at: new Date(enabledAt), provisional: false },
        });

        const now = new Date();
        const override = {
          idle_days: 35, negative_tasks: 2, enabled_at: new Date(now.getTime() - 30 * 86_400_000).toISOString(),
        };
        const saved = await settings({ knowledge_retirement: override });
        assert.deepEqual(await readRetirementPolicyForProject(sql, projectId), {
          idleDaysThreshold: 35, negativeTasksThreshold: 2, graceDays: 14,
          effectiveAt: { at: new Date(override.enabled_at), provisional: false },
        });
        assert.deepEqual(saved.knowledge_retirement, override);
        assert.deepEqual((await settings()).knowledge_retirement, override);
        const rules = { maxConcurrentJobs: 0 };
        assert.deepEqual((await settings({ rules })).knowledge_retirement, override);
        const partial = await settings({ knowledge_retirement: { idle_days: 30, negative_tasks: null } });
        assert.deepEqual(partial.knowledge_retirement, { idle_days: 30, enabled_at: override.enabled_at });
        assert.deepEqual((await settings({ knowledge_retirement: {} })).knowledge_retirement, partial.knowledge_retirement);
        assert.deepEqual(partial.rules, rules);
        assert.equal((await readRetirementPolicyForProject(sql, projectId)).negativeTasksThreshold, 7);

        const configs = () => sql`SELECT id, config_json FROM projects WHERE id IN (${projectId},${otherId}) ORDER BY id`;
        const before = await configs();
        for (const knowledge_retirement of [{ grace_days: 1 }, { knowledge_retirement_grace_days: 1 }, { idle_days: 0 }]) {
          const rejected = await authed.inject({
            method: "PATCH", url, headers, payload: { knowledge_retirement, rules: { maxConcurrentJobs: 1 } },
          });
          assert.equal(rejected.statusCode, 400, rejected.body);
        }
        const readOnly = await authed.inject({
          method: "PATCH", url, headers: { authorization: `Bearer ${reader.plaintext}` },
          payload: { knowledge_retirement: null },
        });
        assert.equal(readOnly.statusCode, 403, readOnly.body);
        for (const method of ["GET", "PATCH"] as const) {
          const cross = await authed.inject({
            method, url: `/projects/${otherId}/settings`, headers,
            payload: method === "PATCH" ? { knowledge_retirement: override } : undefined,
          });
          assert.equal(cross.statusCode, 403, cross.body);
        }
        assert.deepEqual(await configs(), before, "无权与非法请求不得改动任一项目");

        const cleared = await settings({ knowledge_retirement: null });
        assert.equal(cleared.knowledge_retirement, null);
        assert.equal((await settings()).knowledge_retirement, null);
        assert.deepEqual(cleared.rules, rules);
        assert.deepEqual(await readRetirementPolicyForProject(sql, projectId), inherited);
        assert.deepEqual((await sweepKnowledgeAutoRetirements(sql, { now, cursor: null })).retired_item_ids, []);

        // 两个项目的版本均有 40 天；项目启用日距扫描时刻恰好 30 天。
        await settings({ knowledge_retirement: { ...override, idle_days: 30 } });
        const early = await sweepKnowledgeAutoRetirements(sql, { now: new Date(now.getTime() - 1), cursor: null });
        assert.equal(early.retired_idle, 0);
        const sweep = await sweepKnowledgeAutoRetirements(sql, { now, cursor: null });
        assert.deepEqual(sweep.retired_item_ids, [itemId]);
        assert.equal(sweep.retired_idle, 1);

        const lowered = await settings({ knowledge_retirement: { negative_tasks: 1, idle_days: null, enabled_at: null } });
        assert.deepEqual(lowered.knowledge_retirement, { negative_tasks: 1 });
        assert.deepEqual(await readRetirementPolicyForProject(sql, projectId), { ...inherited, negativeTasksThreshold: 1 });
        const byFeedback = await sweepKnowledgeAutoRetirements(sql, { now, cursor: null });
        assert.deepEqual(byFeedback.retired_item_ids, [negative.itemId]);
        assert.equal(byFeedback.retired_negative, 1);
        assert.equal((await settings({ knowledge_retirement: { negative_tasks: null } })).knowledge_retirement, null);
        const [project] = await sql`SELECT config_json FROM projects WHERE id=${projectId}`;
        assert.equal(Object.hasOwn(project.config_json, "knowledge_retirement"), false);
        const [untouched] = await sql`SELECT status FROM project_knowledge_items WHERE id=${other.itemId}`;
        assert.equal(untouched.status, "active");
        assert.deepEqual(await readRetirementPolicyForProject(sql, otherId), inherited);
      });
      await t.test("#2086 损坏的下架字段不阻断其他设置；修正时不得保留非法字段或泄露原值", async () => {
        const id = randomUUID();
        const url = `/projects/${id}/settings`;
        const fixture = { device_access_enabled: true, knowledge_retirement: { idle_days: "30", knowledge_retirement_negative_tasks: 2 } };
        await sql`INSERT INTO projects(id,name,config_json) VALUES(${id},'invalid-retirement',${sql.json(fixture)})`;
        const request = (payload?: object) => authed.inject({
          method: payload ? "PATCH" : "GET", url, payload,
          headers: { authorization: `Bearer ${(payload ? writer : reader).plaintext}` },
        });
        const [original] = await sql`SELECT config_json,xmin::text AS revision FROM projects WHERE id=${id}`;
        const before = await readRetirementPolicyForProject(sql, id);
        assert.equal(before.idleDaysThreshold, 365);
        assert.equal(before.negativeTasksThreshold, 2);
        const read = await request();
        const [unchanged] = await sql`SELECT config_json,xmin::text AS revision FROM projects WHERE id=${id}`;
        assert.deepEqual(unchanged, original);
        const paused = await request({ device_access_enabled: false, rules: { maxConcurrentJobs: 0 } });
        assert.deepEqual([read.statusCode, paused.statusCode], [200, 200]);
        assert.partialDeepStrictEqual(read.json(), {
          device_access_enabled: true, knowledge_retirement: { negative_tasks: 2 },
          knowledge_retirement_issue: { status: "needs_repair", problems: ["idle_days"] },
          effective_knowledge_retirement: { idle_days: { value: 365, source: "project_invalid" } },
        });
        assert.doesNotMatch(read.body, /"30"/u);
        assert.match(read.json().knowledge_retirement_issue.repair, /idle_days/u);
        assert.deepEqual(paused.json().knowledge_retirement_issue, read.json().knowledge_retirement_issue);
        assert.doesNotMatch(paused.body, /"30"/u);
        const rejected = await request({ knowledge_retirement: { negative_tasks: 3 }, device_access_enabled: true });
        assert.equal(rejected.statusCode, 400, rejected.body);
        assert.deepEqual(rejected.json().knowledge_retirement_issue, read.json().knowledge_retirement_issue);
        assert.doesNotMatch(rejected.body, /"30"/u);
        const [retained] = await sql`SELECT config_json FROM projects WHERE id=${id}`;
        assert.deepEqual(retained.config_json, { ...fixture, device_access_enabled: false, rules: { maxConcurrentJobs: 0 } });
        assert.deepEqual(await readRetirementPolicyForProject(sql, id), before);
        const repaired = await request({ knowledge_retirement: { idle_days: 60 } });
        assert.equal(repaired.statusCode, 200, repaired.body);
        assert.deepEqual(repaired.json().knowledge_retirement, { idle_days: 60, negative_tasks: 2 });
        assert.equal(repaired.json().knowledge_retirement_issue, undefined);
        const entries = await sql`SELECT before_json, after_json FROM audit_logs WHERE project_id=${id}
          AND action='settings.project_update' ORDER BY id`;
        assert.equal(entries.length, 2);
        assert.equal(Object.hasOwn(entries[0].after_json, "knowledge_retirement"), false);
        assert.deepEqual(entries[1].before_json, { knowledge_retirement: { idle_days: "[非法值]", negative_tasks: 2 } });
        assert.deepEqual(entries[1].after_json.knowledge_retirement, { idle_days: 60, negative_tasks: 2 });
      });

      await t.test("#2086 审计保留非法结构、未知键和被另一别名遮蔽的异常，不记录任意键值", async () => {
        for (const { stored, before, cleared, patch, after, problem } of [
          { stored: "损坏内容", problem: "invalid_structure", before: { invalid_structure: true }, cleared: ["invalid_structure"], patch: null, after: null },
          { stored: ["损坏内容"], problem: "invalid_structure", before: { invalid_structure: true }, cleared: ["invalid_structure"], patch: null, after: null },
          { stored: { 任意旧键: "损坏内容" }, problem: "unknown_keys", before: { unknown_keys: true }, cleared: ["unknown_keys"], patch: null, after: null },
          { stored: { idle_days: 30, grace_days: 10 }, problem: "unknown_keys", before: { idle_days: 30, unknown_keys: true },
            cleared: ["idle_days", "unknown_keys"], patch: null, after: null },
          { stored: { idle_days: 30, enabled_at: null, 任意旧键: "损坏内容" }, problem: "unknown_keys",
            before: { idle_days: 30, enabled_at: null, unknown_keys: true }, cleared: ["unknown_keys"],
            patch: { negative_tasks: 3 }, after: { idle_days: 30, enabled_at: null, negative_tasks: 3 } },
          { stored: { idle_days: "损坏内容", knowledge_retirement_idle_days: 60 }, problem: "idle_days",
            before: { idle_days: "[非法值]" }, cleared: undefined, patch: { idle_days: 50 }, after: { idle_days: 50 } },
          { stored: { idle_days: 60, knowledge_retirement_idle_days: "损坏内容" }, problem: "idle_days",
            before: { idle_days: "[非法值]" }, cleared: ["idle_days"], patch: { idle_days: null }, after: null },
        ]) {
          const id = randomUUID();
          const url = `/projects/${id}/settings`;
          await sql`INSERT INTO projects(id,name,config_json) VALUES(${id},${id},${sql.json({ knowledge_retirement: stored })})`;
          const headers = { authorization: `Bearer ${writer.plaintext}` };
          const readHeaders = { authorization: `Bearer ${reader.plaintext}` };
          const policy = await readRetirementPolicyForProject(sql, id);
          const read = await authed.inject({ method: "GET", url, headers: readHeaders });
          assert.equal(read.statusCode, 200, read.body);
          const issue = read.json().knowledge_retirement_issue;
          assert.equal(issue.status, "needs_repair");
          assert.deepEqual(issue.problems, [problem]);
          assert.match(issue.repair, problem === "unknown_keys" ? /移除全部未知键/u : problem === "invalid_structure" ? /清空整项/u : /idle_days/u);
          assert.doesNotMatch(read.body, /任意旧键|损坏内容|grace_days/u);
          assert.equal(read.json().effective_knowledge_retirement.idle_days.value, policy.idleDaysThreshold);
          const paused = await authed.inject({ method: "PATCH", url, headers, payload: { rules: { maxConcurrentJobs: 0 } } });
          assert.equal(paused.statusCode, 200, paused.body);
          assert.deepEqual(paused.json().knowledge_retirement_issue, issue);
          assert.doesNotMatch(paused.body, /任意旧键|损坏内容|grace_days/u);
          const denied = await authed.inject({ method: "PATCH", url, headers: readHeaders, payload: { knowledge_retirement: null } });
          assert.equal(denied.statusCode, 403);
          const invalid = await authed.inject({ method: "PATCH", url, headers, payload: { knowledge_retirement: { 任意新键: "损坏内容" } } });
          assert.equal(invalid.statusCode, 400);
          assert.doesNotMatch(invalid.body, /任意新键|损坏内容/u);
          if (problem !== "unknown_keys") {
            const rejected = await authed.inject({ method: "PATCH", url, headers, payload: { knowledge_retirement: { negative_tasks: 3 } } });
            assert.equal(rejected.statusCode, 400);
            assert.deepEqual(rejected.json().knowledge_retirement_issue, issue);
          }
          const [retained] = await sql`SELECT config_json FROM projects WHERE id=${id}`;
          assert.deepEqual(retained.config_json, { knowledge_retirement: stored, rules: { maxConcurrentJobs: 0 } });
          assert.deepEqual(await readRetirementPolicyForProject(sql, id), policy);
          const repair = await authed.inject({ method: "PATCH", url, headers, payload: { knowledge_retirement: patch } });
          assert.equal(repair.statusCode, 200, repair.body);
          assert.equal(repair.json().knowledge_retirement_issue, undefined);
          assert.doesNotMatch(repair.body, /任意旧键|损坏内容|grace_days/u);
          const rows = await sql`SELECT before_json, after_json FROM audit_logs WHERE project_id=${id}
            AND action='settings.project_update' ORDER BY id`;
          assert.equal(rows.length, 2);
          const row = rows[1];
          assert.deepEqual(row.before_json, { knowledge_retirement: before });
          assert.deepEqual(row.after_json, { changed: ["knowledge_retirement"], knowledge_retirement: after,
            ...(cleared ? { knowledge_retirement_cleared: cleared } : {}) });
          const [project] = await sql`SELECT config_json FROM projects WHERE id=${id}`;
          assert.deepEqual(project.config_json, { rules: { maxConcurrentJobs: 0 }, ...(after ? { knowledge_retirement: after } : {}) });
        }
      });

      await t.test("#2086 历史空值按系统默认判定，读与无关修改均不切换到自定义全局值", async () => {
        const { resolveRetirementPolicy } = await import("./eligibility.js");
        const { StoredProjectConfig } = await import("../../settings-validation.js");
        const id = randomUUID();
        // 只用 SQL 构造受管入口出现前的合法记录，配置变更全部经真实鉴权路由。
        const historical = { idle_days: null, negative_tasks: 1, knowledge_retirement_negative_tasks: null, enabled_at: null };
        const fixture = { knowledge_retirement: historical, target_environment: { software: "测试应用" } };
        StoredProjectConfig.parse(fixture);
        await sql`INSERT INTO projects(id,name,config_json) VALUES(${id},'historical-null',${sql.json(fixture)})`;
        const idle = await seedItem(id, "idle");
        const negative = await seedNegative(id);
        const global = await authed.inject({
          method: "PATCH", url: "/global-settings", headers: { authorization: `Bearer ${writer.plaintext}` },
          payload: { rules: {
            knowledge_retirement_idle_days: 30, knowledge_retirement_negative_tasks: 1,
            knowledge_retirement_enabled_at: enabledAt, knowledge_retirement_grace_days: 14,
          } },
        });
        assert.equal(global.statusCode, 200, global.body);
        const url = `/projects/${id}/settings`;
        const settings = async (payload?: object) => {
          const response = await authed.inject({
            method: payload ? "PATCH" : "GET", url, payload,
            headers: { authorization: `Bearer ${(payload ? writer : reader).plaintext}` },
          });
          assert.equal(response.statusCode, 200, response.body);
          return response.json<{ knowledge_retirement: unknown; effective_knowledge_retirement: unknown }>();
        };
        const stored = async () => (await sql`SELECT config_json,xmin::text AS revision FROM projects WHERE id=${id}`)[0];
        const policy = () => readRetirementPolicyForProject(sql, id);
        const scan = async () => (await sweepKnowledgeAutoRetirements(sql, { projectId: id, cursor: null })).retired_item_ids;
        const defaults = { ...resolveRetirementPolicy({}), graceDays: 14 };
        const raw = { idle_days: null, negative_tasks: null, enabled_at: null };
        const effective = {
          idle_days: { value: 365, source: "project_null" },
          negative_tasks: { value: 5, source: "project_null" },
          enabled_at: { value: defaults.effectiveAt.at.toISOString(), source: "project_null", provisional: true },
        };
        const original = await stored();
        const read = await settings();
        assert.deepEqual(await stored(), original, "GET 不得更新项目行");
        assert.deepEqual(await policy(), defaults);
        assert.deepEqual(await scan(), []);
        assert.deepEqual(read.knowledge_retirement, {}, "不把存量空值投影成清空指令");
        assert.deepEqual(read.effective_knowledge_retirement, effective);
        const roundTrip = await settings({ knowledge_retirement: read.knowledge_retirement });
        assert.deepEqual(roundTrip.effective_knowledge_retirement, effective);
        const unrelated = await settings({ device_access_enabled: false });
        assert.deepEqual(unrelated.effective_knowledge_retirement, effective);
        assert.deepEqual((await stored()).config_json.knowledge_retirement, historical);

        const activeAt = new Date(Date.now() - 100 * 86_400_000).toISOString();
        const partial = await settings({ knowledge_retirement: { enabled_at: activeAt }, rules: { maxConcurrentJobs: 0 } });
        assert.deepEqual((await stored()).config_json.knowledge_retirement, { ...historical, enabled_at: activeAt });
        assert.deepEqual(partial.effective_knowledge_retirement, {
          ...effective, enabled_at: { value: activeAt, source: "project", provisional: false },
        });
        assert.deepEqual(await policy(), { ...defaults, effectiveAt: { at: new Date(activeAt), provisional: false } });
        assert.deepEqual(await scan(), [], "40 天闲置和一次负评都不足以触发系统默认阈值");

        const single = await settings({ knowledge_retirement: { idle_days: null } });
        assert.deepEqual(single.knowledge_retirement, { enabled_at: activeAt });
        assert.deepEqual((await settings()).effective_knowledge_retirement, single.effective_knowledge_retirement);
        assert.partialDeepStrictEqual(single.effective_knowledge_retirement, {
          idle_days: { value: 30, source: "global" }, negative_tasks: effective.negative_tasks,
        });
        assert.equal((await policy()).idleDaysThreshold, 30);
        assert.deepEqual(await scan(), [idle.itemId]);
        const cleared = await settings({ knowledge_retirement: null });
        assert.equal(cleared.knowledge_retirement, null);
        assert.deepEqual(await policy(), {
          idleDaysThreshold: 30, negativeTasksThreshold: 1, graceDays: 14,
          effectiveAt: { at: new Date(enabledAt), provisional: false },
        });
        assert.deepEqual(cleared.effective_knowledge_retirement, {
          idle_days: { value: 30, source: "global" }, negative_tasks: { value: 1, source: "global" },
          enabled_at: { value: enabledAt, source: "global", provisional: false },
        });
        assert.deepEqual(await scan(), [negative.itemId]);

        const entries = await sql`SELECT actor_id, before_json, after_json FROM audit_logs
          WHERE project_id=${id} AND action='settings.project_update' ORDER BY id`;
        const changed = ["knowledge_retirement"];
        const updated = { ...raw, enabled_at: activeAt };
        const retained = { negative_tasks: null, enabled_at: activeAt };
        assert.deepEqual(entries.map(row => [row.actor_id, row.before_json, row.after_json]), [
          ["settings-writer", { knowledge_retirement: raw }, { changed, knowledge_retirement: raw }],
          ["settings-writer", null, { changed: ["device_access_enabled"] }],
          ["settings-writer", { maxConcurrentJobs: null, knowledge_retirement: raw },
            { changed: ["rules", ...changed], maxConcurrentJobs: 0, knowledge_retirement: updated }],
          ["settings-writer", { knowledge_retirement: updated },
            { changed, knowledge_retirement: retained, knowledge_retirement_cleared: ["idle_days"] }],
          ["settings-writer", { knowledge_retirement: retained },
            { changed, knowledge_retirement: null, knowledge_retirement_cleared: ["negative_tasks", "enabled_at"] }],
        ]);
        // 强制审计写入失败，确认策略和同一请求的配额一起回滚。
        const beforeFailure = await stored();
        await sql`ALTER TABLE audit_logs ADD CONSTRAINT reject_project_update
          CHECK (action <> 'settings.project_update') NOT VALID`;
        const failed = await authed.inject({
          method: "PATCH", url, headers: { authorization: `Bearer ${writer.plaintext}` },
          payload: { knowledge_retirement: { idle_days: 2 }, rules: { maxConcurrentJobs: 1 } },
        });
        assert.equal(failed.statusCode, 500);
        assert.deepEqual(await stored(), beforeFailure);
      });
      await knowledge.close();
      await authed.close();
    } finally {
      if (close) await close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
  },
);