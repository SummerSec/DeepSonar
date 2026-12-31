import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import Fastify from "fastify";
import postgres from "postgres";
import { stringify } from "yaml";
import type { GatewayProviderCredential } from "./gateway-provider-binding.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const model = "local-model";

function nativeSettings(cli: "pi" | "dsh", baseUrl: string, route: string, multiple = false) {
  const profile = { api: "openai-completions", models: [{ id: model }], headers: { "x-route": route },
    ...(cli === "pi" ? { baseUrl } : { baseURL: baseUrl }) };
  const providers = { local: profile, ...(multiple ? { other: { ...profile, headers: { "x-route": "other" } } } : {}) };
  return cli === "pi" ? { providers } : { config: stringify({
    "llm-pi-ai": { providers }, "agent-default-model": { provider: "local", model },
  }, { aliasDuplicateObjects: false }) };
}

test("#2163 原生凭据编辑、连接探测与 Gateway 绑定", { skip: !databaseUrl }, async (t) => {
  const target = new URL(databaseUrl!);
  target.pathname = "/postgres";
  target.search = "";
  const admin = postgres(target.href, { max: 1 });
  const name = `native_edit_${process.pid}_${Date.now()}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  t.after(async () => {
    await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  });
  target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href;
  process.env.AGENT_MODE = "fake";
  process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
  const { sql, migrate } = await import("./db.js");
  const app = Fastify();
  const upstream = Fastify();
  t.after(async () => { await app.close(); await upstream.close(); await sql.end(); });
  await migrate();
  const { registerCredentialRoutes } = await import("./domains/credential/routes.js");
  const { registerGateway, mintJobToken } = await import("./gateway.js");
  const { freezeRuntimeKnobs, resolveRuntimeKnobs } = await import("./runtime-knobs.js");
  const { createAttempt } = await import("./domains/job-attempt/application.js");
  const { freezeGatewayProviderBinding, assertGatewayProviderBinding } = await import("./gateway-provider-binding.js");
  const { providerSettingsForJobSnapshot } = await import("./provider-settings.js");
  registerCredentialRoutes(app);
  registerGateway(app);
  const projectId = randomUUID();
  await sql`INSERT INTO projects(id, name) VALUES (${projectId}, '原生凭据编辑')`;
  const received: unknown[] = [];
  upstream.post("/:target/v1/chat/completions", async (req, reply) => {
    received.push([req.url, req.headers["x-route"]]);
    if (!req.headers["x-route"]) return reply.code(403).send({ error: { message: "缺少业务路由头" } });
    return { object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { content: "正常" } }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } };
  });
  const address = await upstream.listen({ port: 0, host: "127.0.0.1" });
  const oldUrl = `${address}/old`;
  const newUrl = `${address}/new`;
  const stored = async (id: string) => {
    const [row] = await sql<GatewayProviderCredential[]>`SELECT id, provider, agent_cli, public_metadata_json,
      settings_config_json FROM credentials WHERE id = ${id}`;
    assert.ok(row);
    return row;
  };

  for (const cli of ["pi", "dsh"] as const) {
    const settings = nativeSettings(cli, oldUrl, "old");
    const create = async () => {
      const response = await app.inject({ method: "POST", url: "/credentials", payload: {
        kind: "llm_provider", name: `${cli}-${randomUUID()}`, provider: "openai", agent_cli: cli,
        secret: randomUUID(), settings_config: settings,
      } });
      assert.equal(response.statusCode, 201, response.body);
      return response.json<{ id: string }>().id;
    };
    await t.test(`${cli} 更新请求头与地址后，探活和 Gateway 都访问对应地址并发送新请求头`, async () => {
      const id = await create();
      for (const path of ["old", "new"]) {
        const baseUrl = `${address}/${path}`;
        const updated = nativeSettings(cli, baseUrl, "updated");
        const patch = await app.inject({ method: "PATCH", url: `/credentials/${id}`, payload: {
          settings_config: updated, ...(path === "new" ? { metadata: { base_url: baseUrl } } : {}),
        } });
        assert.equal(patch.statusCode, 200, patch.body);
        const credential = await stored(id);
        assert.deepEqual(credential.settings_config_json, updated);
        const binding = freezeGatewayProviderBinding(credential);
        const expected = [`/${path}/v1/chat/completions`, "updated"];
        received.length = 0;
        const probe = await app.inject({ method: "POST", url: `/credentials/${id}/test` });
        assert.equal(probe.json().ok, true, probe.body);
        assert.deepEqual(received, [expected]);
        const jobId = randomUUID();
        const snapshot = { name: "audit", agent_cli: cli, pi_extensions: [], model, upstream_model: model, credential_id: id,
          credential_provider: "openai", gateway_provider_binding: binding, ...(cli === "pi" ? { pi_provider: "local" } : {}),
          runtime_knobs: freezeRuntimeKnobs(resolveRuntimeKnobs({ jobType: "audit", job: { timeoutSec: 3600 } })),
          settings_config_json: providerSettingsForJobSnapshot(credential.settings_config_json, cli) };
        await sql`INSERT INTO jobs(id, project_id, type, status, agent_snapshot_json, started_at, timeout_sec, lease_expires_at)
          VALUES (${jobId}, ${projectId}, 'audit', 'running', ${sql.json(snapshot as never)}, now(), 3600, now()+interval '1 hour')`;
        await sql.begin(tx => createAttempt(tx as unknown as typeof sql, jobId));
        const token = await mintJobToken({ jobId, projectId, credentialId: id });
        const result = await app.inject({ method: "POST", url: "/gateway/v1/chat/completions",
          headers: { authorization: `Bearer ${token.plaintext}` }, payload: { model, messages: [] } });
        assert.equal(result.statusCode, 200, result.body);
        assert.deepEqual(received, [expected, expected]);
        await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${jobId}`;
      }
    });

    for (const [label, patch, reason] of [
      ["顶层请求头", { settings_config: { ...settings, headers: { "x-route": "ignored" } } }, /headers|请求头/],
      ["只改元数据地址", { metadata: { base_url: newUrl } }, /地址.*原生|原生.*地址/],
      ["只改原生地址", { settings_config: nativeSettings(cli, newUrl, "old") }, /地址.*原生|原生.*地址/],
      ["仅含顶层请求头的替换", { settings_config: { headers: { "x-route": "ignored" } } }, /headers|请求头/],
      ["多路由顶层请求头", { settings_config: { ...nativeSettings(cli, oldUrl, "old", true), headers: {} } }, /headers|请求头/],
      ["多路由地址冲突", { settings_config: nativeSettings(cli, oldUrl, "old", true), metadata: { base_url: newUrl } },
        cli === "pi" ? /地址.*原生/ : /只能声明所选的一个/],
    ] as const) {
      await t.test(`${cli} 拒绝${label}，改名和备注保留排队及等待人工处理的任务绑定`, async () => {
        const id = await create();
        const url = `/credentials/${id}`;
        const before = await stored(id);
        const binding = freezeGatewayProviderBinding(before);
        const snapshot = { agent_cli: cli, model, credential_id: id, gateway_provider_binding: binding };
        for (const status of ["pending", "waiting_human"]) {
          await sql`INSERT INTO jobs (id, project_id, type, status, agent_snapshot_json)
            VALUES (${randomUUID()}, ${projectId}, 'audit', ${status}, ${sql.json(snapshot)})`;
        }
        const rejected = await app.inject({ method: "PATCH", url, payload: patch });
        assert.equal(rejected.statusCode, 400, rejected.body);
        assert.match(rejected.json().error, reason);
        assert.deepEqual(await stored(id), before);
        const renamed = await app.inject({ method: "PATCH", url, payload: { name: `新名称-${id}`, meta: { note: "新备注" } } });
        assert.equal(renamed.statusCode, 200, renamed.body);
        const current = await stored(id);
        assert.deepEqual(current, before);
        const jobs = await sql`SELECT agent_snapshot_json FROM jobs WHERE agent_snapshot_json->>'credential_id' = ${id}`;
        assert.equal(jobs.length, 2);
        for (const job of jobs) {
          assert.deepEqual(job.agent_snapshot_json, snapshot);
          assertGatewayProviderBinding(job.agent_snapshot_json.gateway_provider_binding, current);
        }
      });
    }
  }
});
