import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import test from "node:test";
import postgres from "postgres";

// #1346 r2：上游 4xx/5xx 经真实 Gateway 入口后，只留平台稳定码与审计，正文不外泄。
const databaseUrl = process.env.TEST_DATABASE_URL;
const marker = "synthetic-upstream-body-marker";

test("#1346 上游错误正文不进日志/审计，审计带稳定码、归属与字节语义",
  { skip: !databaseUrl, timeout: 120_000 }, async () => {
  const adminUrl = new URL(databaseUrl!); adminUrl.pathname = "/postgres";
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const name = `gateway_upstream_audit_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const isolated = new URL(databaseUrl!); isolated.pathname = `/${name}`;
  process.env.DATABASE_URL = isolated.toString();
  process.env.AGENT_MODE = "fake";
  process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
  let close = async () => {};
  try {
    const [{ default: Fastify }, db, gateway, credentials, attempts, binding, knobs] = await Promise.all([
      import("fastify"), import("./db.js"), import("./gateway.js"), import("./credentials.js"),
      import("./domains/job-attempt/application.js"), import("./gateway-provider-binding.js"), import("./runtime-knobs.js"),
    ]);
    const { sql } = db;
    const app = Fastify();
    let mode: "plain" | "gzip" | "truncate" = "plain";
    const upstream = http.createServer((req, res) => {
      req.resume();
      if (mode === "gzip") {
        const body = gzipSync(Buffer.from(JSON.stringify({ error: { message: marker } })));
        res.writeHead(502, { "content-type": "application/json", "content-encoding": "gzip" }).end(body);
        return;
      }
      if (mode === "truncate") {
        res.writeHead(400, { "content-type": "application/json" });
        res.write('{"error":{"message":"' + marker);
        setTimeout(() => req.socket.destroy(), 20);
        return;
      }
      res.writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { type: "invalid_request_error", message: marker } }));
    });
    const listen = (server: http.Server) => new Promise<void>((resolve, reject) => {
      server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const stop = async (server: http.Server) => {
      if (server.listening) { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
    };
    close = async () => { await stop(upstream); await app.close(); await sql.end({ timeout: 5 }); };
    await db.migrate();
    await listen(upstream);
    const port = (upstream.address() as AddressInfo).port;
    const projectId = randomUUID(), credentialId = randomUUID();
    const settings = { providers: { openai: { api: "openai-completions", models: [{ id: "main-model" }] } } };
    const encrypted = credentials.encryptSecret("synthetic-upstream-audit-key");
    await sql`INSERT INTO projects(id,name) VALUES(${projectId},'upstream audit')`;
    await sql`INSERT INTO credentials(id,name,kind,provider,ciphertext,nonce,auth_tag,fingerprint,last4,public_metadata_json,settings_config_json)
      VALUES(${credentialId},'upstream audit','llm_provider','openai',${encrypted.ciphertext},${encrypted.nonce},${encrypted.auth_tag},
      'fixture','only',${sql.json({ base_url: `http://127.0.0.1:${port}` })},${sql.json(settings)})`;
    const [credential] = await sql`SELECT * FROM credentials WHERE id=${credentialId}`;
    const snapshot = { agent_cli: "pi", name: "audit", model: "main-model", pi_provider: "openai", credential_id: credentialId,
      settings_config_json: settings, config_files: [], pi_extensions: [],
      gateway_provider_binding: binding.freezeGatewayProviderBinding(credential as never),
      runtime_knobs: knobs.freezeRuntimeKnobs(knobs.resolveRuntimeKnobs({ jobType: "audit", job: { jobTokenMaxRequests: 100, timeoutSec: 3600 } })) };
    const createJob = async () => {
      const id = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,type,status,agent_snapshot_json,started_at,timeout_sec,lease_expires_at)
        VALUES(${id},${projectId},'audit','running',${sql.json(JSON.parse(JSON.stringify(snapshot)))},now(),3600,now()+interval '1 hour')`;
      const a = await sql.begin(tx => attempts.createAttempt(tx as unknown as typeof sql, id));
      return { id, attemptId: String(a.id) };
    };
    gateway.registerGateway(app);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const send = async (jobId: string, callerId: string) => {
      const token = await gateway.mintJobToken({ jobId, projectId, credentialId, workload: "main", maxRequests: 10, ttlSec: 600 });
      return app.inject({ method: "POST", url: "/gateway/v1/chat/completions",
        headers: { authorization: `Bearer ${token.plaintext}`, "x-deepsonar-request-id": callerId },
        payload: { model: "main-model", messages: [], max_tokens: 1 } });
    };
    const lastAudit = async () => {
      const [row] = await sql`SELECT action,project_id,resource_type,resource_id,after_json FROM audit_logs
        WHERE action='gateway.upstream_error' ORDER BY id DESC LIMIT 1`;
      return row!;
    };

    // ① 明文 400：稳定码 + observed + 调用方 ID + Job/Attempt 归属，正文不外泄。
    const plainJob = await createJob();
    const callerId = randomUUID();
    const plainResponse = await send(plainJob.id, callerId);
    assert.equal(plainResponse.statusCode, 400);
    const plain = await lastAudit();
    assert.equal(plain.project_id, projectId);
    assert.equal(plain.resource_type, "job");
    assert.equal(plain.resource_id, plainJob.id);
    const after = plain.after_json as Record<string, unknown>;
    assert.equal(after.code, "gateway_upstream_rejected");
    assert.equal(after.status, 400);
    assert.equal(after.body_state, "observed");
    assert.equal(after.caller_request_id, callerId, "审计记录调用方 ID（不是网关签发）");
    assert.equal(after.attempt_id, plainJob.attemptId, "审计保留 Attempt 归属");
    assert.equal(JSON.stringify(after).includes(marker), false, "上游正文不得进入审计");

    // ② 压缩 502：正文不计数，必须显式标 not_counted，不能与空响应混同。
    mode = "gzip";
    const gzipJob = await createJob();
    const gzipResponse = await send(gzipJob.id, randomUUID());
    assert.equal(gzipResponse.statusCode, 502);
    const gzipAfter = (await lastAudit()).after_json as Record<string, unknown>;
    assert.equal(gzipAfter.code, "gateway_upstream_unavailable");
    assert.equal(gzipAfter.body_state, "not_counted");
    assert.equal(gzipAfter.body_bytes, 0);
    assert.equal(JSON.stringify(gzipAfter).includes(marker), false);

    // ③ 读完响应头后中断：必须标 incomplete，而不是当成完整观测。
    mode = "truncate";
    const cutJob = await createJob();
    await send(cutJob.id, randomUUID()).catch(() => undefined);
    const cutAfter = (await lastAudit()).after_json as Record<string, unknown>;
    assert.equal(cutAfter.body_state, "incomplete", "中断必须与完整观测区分");
    assert.equal(JSON.stringify(cutAfter).includes(marker), false);
  } finally {
    await close();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end({ timeout: 5 });
  }
});
