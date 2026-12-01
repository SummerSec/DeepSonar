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
  async () => {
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
      const itemId = randomUUID(), versionId = randomUUID();
      await sql`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
        VALUES(${itemId},${projectId},'memory','settings-item','设置读回')`;
      // 版本作者要么带 Job/Attempt，要么标成人工并给 created_by；两者都为 NULL 会撞
      // project_knowledge_versions_check（schema 80）。
      await sql`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
        creator_job_id,creator_attempt_id,created_by_type,created_by,sources_json,governance_hash)
        VALUES(${versionId},${projectId},${itemId},1,${blobHash},NULL,NULL,'human','fixture-maintainer','[]',${blobHash})`;
      await sql`UPDATE project_knowledge_items SET active_version_id=${versionId},status='active' WHERE id=${itemId}`;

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
      await knowledge.close();
      await authed.close();
    } finally {
      if (close) await close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
  },
);