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
  // Job 详情路由走真实 scope 与项目边界判定（#1346 r1）。
  process.env.DEEPSONAR_AUTH_REQUIRED = "true";
  let close = async () => {};
  try {
    const [{ default: Fastify }, { default: websocket }, db, gateway, credentials, attempts, binding, knobs,
      { registerRoutes }, { generateToken }] = await Promise.all([
      import("fastify"), import("@fastify/websocket"), import("./db.js"), import("./gateway.js"), import("./credentials.js"),
      import("./domains/job-attempt/application.js"), import("./gateway-provider-binding.js"), import("./runtime-knobs.js"),
      import("./routes.js"), import("./auth.js"),
    ]);
    const { sql } = db;
    const app = Fastify();
    let mode: "plain" | "text" | "gzip" | "truncate" = "plain";
    const upstream = http.createServer((req, res) => {
      req.resume();
      if (mode === "gzip") {
        const body = gzipSync(Buffer.from(JSON.stringify({ error: { message: marker } })));
        res.writeHead(502, { "content-type": "application/json", "content-encoding": "gzip" }).end(body);
        return;
      }
      if (mode === "text") {
        // #1346：纯文本 400（无 JSON 结构）——平台不得据此推断「已知成因」。
        res.writeHead(400, { "content-type": "text/plain" }).end(`${marker} arbitrary provider prose`);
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
    close = async () => { await stop(upstream); await app.close(); await detailApp.close(); await sql.end({ timeout: 5 }); };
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
    // 独立实例：Job 详情路由带全局 authHook，不能与 /gateway 的 job token 注入混在一个实例。
    const detailApp = Fastify();
    await detailApp.register(websocket);
    registerRoutes(detailApp);
    await detailApp.ready();
    gateway.registerGateway(app);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const send = async (jobId: string, callerId: string) => {
      const token = await gateway.mintJobToken({ jobId, projectId, credentialId, workload: "main", maxRequests: 10, ttlSec: 600 });
      return app.inject({ method: "POST", url: "/gateway/v1/chat/completions",
        headers: { authorization: `Bearer ${token.plaintext}`, "x-deepsonar-request-id": callerId },
        payload: { model: "main-model", messages: [], max_tokens: 1 } });
    };
    // 审计写入是尽力而为、不参与响应等待：必须按本次 Job 查，并给它一个有界窗口，
    // 不能用全局最新行（可能读到上一场景，也可能还没提交）。
    const auditFor = async (jobId: string) => {
      for (let i = 0; i < 100; i += 1) {
        const [row] = await sql`SELECT action,project_id,resource_type,resource_id,after_json FROM audit_logs
          WHERE action='gateway.upstream_error' AND resource_id=${jobId} ORDER BY id DESC LIMIT 1`;
        if (row) return row;
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error(`审计行未在 5s 内出现：${jobId}`);
    };

    // 捕获网关日志，验证上游正文不会经 console 泄漏。
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    try {
    // ① 明文 400：稳定码 + observed + 调用方 ID + Job/Attempt 归属，正文不外泄。
    const plainJob = await createJob();
    const callerId = randomUUID();
    const plainResponse = await send(plainJob.id, callerId);
    assert.equal(plainResponse.statusCode, 400);
    const plain = await auditFor(plainJob.id);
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

    // ①b 纯文本 400 对照：与结构化 400 落到同一个平台码，不冒充「已知成因」。
    mode = "text";
    const textJob = await createJob();
    const textResponse = await send(textJob.id, randomUUID());
    assert.equal(textResponse.statusCode, 400);
    const textAudit = await auditFor(textJob.id);
    const textAfter = textAudit.after_json as Record<string, unknown>;
    assert.equal(textAfter.status, 400);
    assert.equal(textAfter.body_state, "observed");
    assert.equal(Number(textAfter.body_bytes) > 0, true, "纯文本正文同样只记字节数");
    assert.equal(textAfter.code, after.code,
      "结构化与纯文本 400 必须落到同一个平台码：不允许据正文推断成因");
    assert.equal(JSON.stringify(textAfter).includes(marker), false, "纯文本正文不得进入审计");
    assert.equal(logs.some(line => line.includes(marker)), false, "纯文本正文不得经 console 泄漏");
    mode = "plain";

    // ② 压缩 502：正文不计数，必须显式标 not_counted，不能与空响应混同。
    mode = "gzip";
    const gzipJob = await createJob();
    const gzipResponse = await send(gzipJob.id, randomUUID());
    assert.equal(gzipResponse.statusCode, 502);
    const gzipAfter = (await auditFor(gzipJob.id)).after_json as Record<string, unknown>;
    assert.equal(gzipAfter.code, "gateway_upstream_unavailable");
    assert.equal(gzipAfter.body_state, "not_counted");
    assert.equal(gzipAfter.body_bytes, 0);
    assert.equal(JSON.stringify(gzipAfter).includes(marker), false);

    // ③ 读完响应头后中断：必须标 incomplete，而不是当成完整观测。
    mode = "truncate";
    const cutJob = await createJob();
    await send(cutJob.id, randomUUID()).catch(() => undefined);
    const cutAfter = (await auditFor(cutJob.id)).after_json as Record<string, unknown>;
    assert.equal(cutAfter.body_state, "incomplete", "中断必须与完整观测区分");
    assert.equal(JSON.stringify(cutAfter).includes(marker), false);
    } finally { console.error = originalError; }
    assert.equal(logs.join("\n").includes(marker), false, "上游正文不得进入网关日志");
    assert.ok(logs.some(line => line.includes("gateway_upstream_rejected")), "日志确实打印了稳定码");

    // ④ Job 详情回读：走真实 GET /jobs/:id（含 scope 与项目边界），审计历史与终态成因分开。
    mode = "plain";
    const replayJob = await createJob();
    const replaySend = await send(replayJob.id, randomUUID());
    assert.equal(replaySend.statusCode, 400, "先确认这次调用真的拿到 400");
    await auditFor(replayJob.id); // 有界等待：审计是尽力写入，不能拿到响应就立刻查
    const readerToken = generateToken();
    await sql`INSERT INTO api_tokens(id,name,project_id,token_prefix,token_hash,scopes)
      VALUES(${randomUUID()},'upstream audit reader',${projectId},${readerToken.prefix},${readerToken.hash},ARRAY['tasks:read'])`;
    const foreignProjectId = randomUUID();
    await sql`INSERT INTO projects(id,name) VALUES(${foreignProjectId},'upstream audit foreign')`;
    const foreignToken = generateToken();
    await sql`INSERT INTO api_tokens(id,name,project_id,token_prefix,token_hash,scopes)
      VALUES(${randomUUID()},'upstream audit foreign',${foreignProjectId},${foreignToken.prefix},${foreignToken.hash},ARRAY['tasks:read'])`;

    const readAudits = (jobId: string, token: string) => detailApp.inject({
      method: "GET", url: `/jobs/${jobId}/gateway-upstream-errors`,
      headers: { authorization: `Bearer ${token}` } });

    const detail = await readAudits(replayJob.id, readerToken.plaintext);
    assert.equal(detail.statusCode, 200, detail.body);
    const history = (detail.json() as { items: Array<Record<string, unknown>> }).items;
    assert.equal(history.length, 1, "同项目必须读到这次上游失败的审计，且只读到它");
    const first = history[0]!;
    assert.equal(first.code, "gateway_upstream_rejected", "4xx 归为 rejected");
    assert.equal(first.status, 400, "保留真实 HTTP 状态");
    assert.equal(first.attempt_id, replayJob.attemptId, "必须指到本次 Attempt");
    assert.equal(JSON.stringify(history).includes(marker), false, "回读不得带上游正文");

    // 轮询的详情响应里不再带这次无界回读（#1346 r3）。
    const plainDetail = await detailApp.inject({ method: "GET", url: `/jobs/${replayJob.id}`,
      headers: { authorization: `Bearer ${readerToken.plaintext}` } });
    assert.equal(plainDetail.statusCode, 200, plainDetail.body);
    assert.equal(Object.hasOwn(plainDetail.json() as Record<string, unknown>, "gateway_upstream_errors"), false,
      "Job 详情响应不得再挂无界回读");

    // 同项目、本 Job 创建之后的无关审计行：候选变多，结果必须仍只有 1 条。
    for (let i = 0; i < 30; i += 1) {
      await sql`INSERT INTO audit_logs(actor_type,actor_id,action,project_id,resource_type,resource_id,result,after_json)
        VALUES('scheduler','system','gateway.upstream_error',${projectId},'job',${randomUUID()},'ok',
          ${sql.json({ status: 502, code: "gateway_upstream_unavailable", body_state: "not_counted" })})`;
    }
    const afterNoise = await readAudits(replayJob.id, readerToken.plaintext);
    assert.equal((afterNoise.json() as { items: unknown[] }).items.length, 1,
      "同项目后期的无关审计行不得进入结果");

    // 旧 Job 零命中：created_at 回拨 60 天，其自身没有任何上游错误 → 必须返回空列表。
    const oldJob = await createJob();
    await sql`UPDATE jobs SET created_at = now() - interval '60 days' WHERE id = ${oldJob.id}`;
    const oldRead = await readAudits(oldJob.id, readerToken.plaintext);
    assert.equal(oldRead.statusCode, 200, oldRead.body);
    assert.deepEqual((oldRead.json() as { items: unknown[] }).items, [], "旧 Job 零命中必须返回空列表");

    // 项目不一致的审计行必须排除。
    await sql`INSERT INTO audit_logs(actor_type,actor_id,action,project_id,resource_type,resource_id,result,after_json)
      VALUES('scheduler','system','gateway.upstream_error',${foreignProjectId},'job',${replayJob.id},'ok',
        ${sql.json({ status: 400, code: "gateway_upstream_rejected", body_state: "observed" })})`;
    const scoped = await readAudits(replayJob.id, readerToken.plaintext);
    assert.equal((scoped.json() as { items: unknown[] }).items.length, 1, "项目不一致的审计行必须被排除");

    const foreign = await readAudits(replayJob.id, foreignToken.plaintext);
    assert.ok([403, 404].includes(foreign.statusCode), `跨项目必须拒绝：${foreign.statusCode}`);

    // 同项目但 token 缺 tasks:read：验的是 scope 这道门，与跨项目 404 不是同一道。
    const weakToken = generateToken();
    await sql`INSERT INTO api_tokens(id,name,project_id,token_prefix,token_hash,scopes)
      VALUES(${randomUUID()},'upstream audit weak',${projectId},${weakToken.prefix},${weakToken.hash},ARRAY['projects:read'])`;
    const weak = await readAudits(replayJob.id, weakToken.plaintext);
    assert.equal(weak.statusCode, 403, `同项目缺 tasks:read 必须 403：${weak.statusCode} ${weak.body}`);

    // ③ 审计写失败不得改变原 HTTP 结果（响应路径不依赖审计成功）。
    await sql`CREATE OR REPLACE FUNCTION fixture_fail_upstream_audit() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'gateway.upstream_error' THEN RAISE EXCEPTION 'fixture: audit blocked'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql`;
    try {
      // 先取一次「无触发器」的对照响应，再让审计失败，逐字比对状态与响应体。
      mode = "plain";
      const controlJob = await createJob();
      const control = await send(controlJob.id, randomUUID());
      assert.equal(control.statusCode, 400, "对照组本身必须先拿到上游 400");
      // 对照组这一侧也要证：审计确实成功落库（不是「谁都没写」）。
      await auditFor(controlJob.id);

      await sql`CREATE TRIGGER fixture_fail_upstream_audit BEFORE INSERT ON audit_logs
        FOR EACH ROW EXECUTE FUNCTION fixture_fail_upstream_audit()`;
      // 审计写入是后台的：必须等到「本次确实被触发器拒绝」再拆触发器，否则这条用例可能是空跑。
      const auditErrors: string[] = [];
      const originalAuditError = console.error;
      console.error = (...args: unknown[]) => { auditErrors.push(args.map(String).join(" ")); };
      try {
        const blockedJob = await createJob();
        const blocked = await send(blockedJob.id, randomUUID());
        assert.equal(blocked.statusCode, control.statusCode, "审计写失败不得改变上游响应状态");
        assert.equal(blocked.body, control.body, "审计失败不得改变响应体（仍由上游决定）");
        let rejected = false;
        for (let i = 0; i < 100 && !rejected; i += 1) {
          rejected = auditErrors.some(line => line.includes("fixture: audit blocked"));
          if (!rejected) await new Promise(r => setTimeout(r, 50));
        }
        assert.equal(rejected, true, "必须观察到本次审计写入被拒绝，才能证明审计失败未影响响应");
      } finally { console.error = originalAuditError; }
    } finally {
      await sql`DROP TRIGGER fixture_fail_upstream_audit ON audit_logs`;
      await sql`DROP FUNCTION fixture_fail_upstream_audit()`;
    }
  } finally {
    await close();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end({ timeout: 5 });
  }
});
