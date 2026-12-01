import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import postgres from "postgres";

const databaseUrl = process.env.TEST_DATABASE_URL;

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
    } finally {
      if (close) await close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
  },
);