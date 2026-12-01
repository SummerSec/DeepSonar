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
      const authed = (await import("fastify")).default({ logger: false });
      authed.patch("/global-settings", { onRequest: auth.authHook }, async () => ({ ok: true }));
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
      await authed.close();
    } finally {
      if (close) await close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
  },
);