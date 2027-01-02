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
  { skip: !databaseUrl, timeout: 120_000 }, async (t) => {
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
    let queueBody: Record<string, unknown> | null = null;
    let calls = 0;
    let rejection: { status: number; body: string } | "disconnect" | null = null;
    let discoveries = 0;
    let mode: "plain" | "text" | "gzip" | "truncate" | "sse_upstream_error" | "sse_truncated" | "sse_invalid_json" | "sse_complete" = "plain";
    let streamTail = "";
    const upstream = http.createServer((req, res) => {
      req.resume();
      calls++;
      if (req.url === "/v1/models") {
        discoveries++;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "main-model" }, { id: "peer" }] }));
        return;
      }
      if (rejection === "disconnect") { req.socket.destroy(); return; }
      if (rejection) {
        res.writeHead(rejection.status, { "content-type": "application/json" }).end(rejection.body);
        return;
      }
      if (queueBody) {
        res.writeHead(406, { "content-type": "application/json" }).end(JSON.stringify(queueBody));
        return;
      }
      if (mode === "sse_upstream_error") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ type: "response.failed", response: { error: { message: marker } } })}\n\n`);
        return;
      }
      if (mode === "sse_truncated") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", note: marker } })}\n\n${streamTail}`);
        return;
      }
      if (mode === "sse_invalid_json") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: {"broken": "${marker}\n\n`);
        return;
      }
      if (mode === "sse_complete") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_ok" } })}\n\n` +
          `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_ok", object: "response", status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })}\n\n`,
        );
        return;
      }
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

    // ④ #1677: Responses SSE 流内诊断（upstream_error / truncated / invalid_json / normal / fail-then-succeed）
    // 关联到同 Attempt、同最后一次请求的 Job 失败详情，保留脱敏计数，不泄露响应正文，且先失败后成功不挪用前一次失败原因。
    const sendResponsesSse = async (jobId: string, tokenPlaintext?: string) => {
      const plaintext = tokenPlaintext ?? (await gateway.mintJobToken({ jobId, projectId, credentialId, maxRequests: 10 })).plaintext;
      return {
        plaintext,
        res: await app.inject({
          method: "POST",
          url: "/gateway/v1/responses",
          headers: { authorization: `Bearer ${plaintext}`, "content-type": "application/json" },
          payload: { model: "main-model", stream: true, max_output_tokens: 64, input: "fixture" },
        }),
      };
    };

    for (const [sseMode, expectedReason, expectedCategory, attemptError, expectedClientCategory] of [
      ["sse_partial_frame", "truncated", "stream_truncated", "Auto-compaction failed: Summarization failed: Error reading response: malformed server-sent event JSON.", "compaction_failed"],
      ["sse_empty_error", "upstream_error", "upstream_error", "Error reading response: malformed server-sent event JSON.", "malformed_sse_json"],
      ["sse_partial_frame", "truncated", "stream_truncated", "Error reading response: malformed server-sent event JSON.", "malformed_sse_json"],
      ["sse_upstream_error", "upstream_error", "upstream_error", "Error reading response: malformed server-sent event JSON.", "malformed_sse_json"],
      ["sse_truncated", "truncated", "stream_truncated", "Error reading response: malformed server-sent event JSON.", "malformed_sse_json"],
      ["sse_invalid_json", "invalid_json", "malformed_json", "Pi context compaction failed: Error reading response: malformed server-sent event JSON.", "malformed_sse_json"],
    ] as const) {
      mode = sseMode === "sse_empty_error" || sseMode === "sse_partial_frame" ? "sse_truncated" : sseMode;
      streamTail = sseMode === "sse_empty_error" ? "event: error\n\n" : sseMode === "sse_partial_frame" ? 'data: {"broken":' : "";
      const sseJob = await createJob();
      const token = await gateway.mintJobToken({ jobId: sseJob.id, projectId, credentialId, maxRequests: 10 });
      const { res } = await sendResponsesSse(sseJob.id, token.plaintext);
      streamTail = "";
      assert.equal(res.statusCode, 200);
      if (sseMode === "sse_partial_frame") assert.ok(res.body.endsWith('data: {"broken":'));
      else assert.ok(res.body.endsWith("\n\n"), `${sseMode} 转发帧边界必须保持完整 SSE 帧分隔`);
      await sql`UPDATE job_attempts SET status = 'failed', error = ${attemptError}, finished_at = now() WHERE id = ${sseJob.attemptId}`;
      await sql`UPDATE jobs SET status = 'failed', error = ${attemptError}, finished_at = now() WHERE id = ${sseJob.id}`;
      const jobDetail = await detailApp.inject({
        method: "GET",
        url: `/jobs/${sseJob.id}`,
        headers: { authorization: `Bearer ${readerToken.plaintext}` },
      });
      assert.equal(jobDetail.statusCode, 200, jobDetail.body);
      const diag = (jobDetail.json() as { gateway_stream_diagnostic: Record<string, unknown> | null }).gateway_stream_diagnostic;
      assert.ok(diag, `${sseMode} 必须产出 gateway_stream_diagnostic`);
      assert.equal(diag.match_status, "matched");
      assert.equal(diag.attempt_id, sseJob.attemptId);
      assert.equal(diag.gateway_reason, expectedReason);
      assert.equal(diag.category, expectedCategory);
      assert.equal(diag.client_error_category, expectedClientCategory);
      assert.equal(diag.protocol, "responses");
      assert.equal(diag.sse, true);
      assert.ok(Number(diag.observed_bytes) > 0);
      assert.ok(Number(diag.scanned_frames) >= 1);
      assert.equal(diag.final_usage_seen, false);
      assert.equal(JSON.stringify(diag).includes(marker), false, "诊断不得包含任何上游响应正文");
    }

    // #1665: prior successful usage is retained. Provider claims of a query
    // handle or no-start are not scheduler receipts and cannot enable replay.
    for (const [type, fields, queued] of [
      ["NotAcceptable", {}, false],
      ["WaitingInLine", {}, true],
      ["WaitingInLine", { queue_id: marker, queryable: true }, true],
      ["WaitingInLine", { started: false, retryable: true }, true],
    ] as const) {
      const job = await createJob();
      mode = "sse_complete";
      const success = await sendResponsesSse(job.id);
      assert.equal(success.res.statusCode, 200);
      queueBody = { error: { code: "406", type, message: marker, ...fields } };
      const before = calls;
      const captured = await (async () => {
        console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
        try { return await sendResponsesSse(job.id, success.plaintext); }
        finally { console.error = originalError; }
      })();
      const { res } = captured;
      assert.equal(res.statusCode, 406);
      assert.equal(res.body, JSON.stringify(queueBody));
      queueBody = null;
      const audit = await auditFor(job.id);
      assert.equal(audit.after_json.code, queued ? "gateway_upstream_queue_reported" : "gateway_upstream_rejected");
      assert.equal(JSON.stringify(audit).includes(marker), false);
      const read = await readAudits(job.id, readerToken.plaintext);
      assert.equal(read.json().items[0].code, audit.after_json.code);
      const ledger = await sql`SELECT l.settlement_status, l.total_tokens, e.status, e.replay_policy
        FROM job_usage_ledger l JOIN job_attempt_effects e ON e.job_id=l.job_id AND e.effect_id=l.effect_id
        WHERE l.job_id=${job.id} ORDER BY e.step, e.created_at`;
      assert.deepEqual(ledger.map(row => [row.settlement_status, row.status]), [["settled", "settled"], ["unknown", "unknown"]]);
      assert.equal(Number(ledger[0]!.total_tokens), 15);
      assert.equal(ledger[1]!.replay_policy, "never");
      if (queued) {
        // A later background request has its own diagnostic and must not mask the queued main request.
        const memoryEffect = `gateway_model_request:${randomUUID()}:1`;
        await sql`INSERT INTO job_attempt_effects (job_id, attempt_id, effect_id, effect_kind, intent_json, status)
          VALUES (${job.id}, ${job.attemptId}, ${memoryEffect}, 'gateway_model_request',
                  ${sql.json({ workload: "observational_memory" })}, 'settled')`;
        await sql`INSERT INTO audit_logs (actor_type, actor_id, action, project_id, resource_type, resource_id, after_json, result, error_code)
          VALUES ('system', 'gateway', 'gateway.usage_unconfirmed', ${projectId}, 'job', ${job.id}, ${sql.json({
            attempt_id: job.attemptId, effect_id: memoryEffect, request_no: 1,
            workload: "observational_memory", http_status: 200, scan: { reason: "truncated" },
          })}, 'error', 'truncated')`;
      }
      await sql`UPDATE job_attempts SET status='failed', finished_at=now() WHERE id=${job.attemptId}`;
      await sql`UPDATE jobs SET status='failed', finished_at=now() WHERE id=${job.id}`;
      const row = await detailApp.inject({ method: "GET", url: `/jobs/${job.id}`,
        headers: { authorization: `Bearer ${readerToken.plaintext}` } });
      const diag = row.json().gateway_stream_diagnostic;
      assert.equal(diag.workload, "main");
      assert.equal(diag.request_no, 2);
      assert.equal(diag.http_status, 406);
      assert.equal(diag.category, queued ? "upstream_queue_reported" : "upstream_error");
      assert.equal(diag.ledger_settlement_status, "unknown");
      assert.doesNotMatch(JSON.stringify(diag), /synthetic-upstream-body-marker|WaitingInLine/);
      assert.equal(calls, before + 1);
    }
    assert.match(logs.join("\n"), /gateway_upstream_queue_reported/);
    assert.doesNotMatch(logs.join("\n"), /synthetic-upstream-body-marker|WaitingInLine/);

    // 先失败后成功：请求 1 为 upstream_error，请求 2 为完整 response.completed；
    // 随后若 Attempt 因其他原因失败，不得挪用请求 1 的 upstream_error。
    const mixedJob = await createJob();
    mode = "sse_upstream_error";
    const firstSse = await sendResponsesSse(mixedJob.id);
    assert.equal(firstSse.res.statusCode, 200);
    mode = "sse_complete";
    const secondSse = await sendResponsesSse(mixedJob.id, firstSse.plaintext);
    assert.equal(secondSse.res.statusCode, 200);
    await sql`UPDATE job_attempts SET status = 'failed', error = 'later runner failure', finished_at = now() WHERE id = ${mixedJob.attemptId}`;
    await sql`UPDATE jobs SET status = 'failed', error = 'later runner failure', finished_at = now() WHERE id = ${mixedJob.id}`;
    const mixedDetail = await detailApp.inject({
      method: "GET",
      url: `/jobs/${mixedJob.id}`,
      headers: { authorization: `Bearer ${readerToken.plaintext}` },
    });
    assert.equal(mixedDetail.statusCode, 200, mixedDetail.body);
    const mixedDiag = (mixedDetail.json() as { gateway_stream_diagnostic: Record<string, unknown> | null }).gateway_stream_diagnostic;
    assert.ok(mixedDiag);
    assert.equal(mixedDiag.match_status, "unknown", "最后一次请求已完成且无未确认诊断时不得挪用前一次请求的失败原因");
    assert.equal(mixedDiag.gateway_reason, "unknown");
    assert.equal(mixedDiag.unmatched_reason, "no_matching_gateway_diagnostic");

    // A later independent request does not settle the earlier interrupted stream.
    const live = await createJob();
    const liveToken = await gateway.mintJobToken({ jobId: live.id, projectId, credentialId, maxRequests: 10 });
    mode = "sse_truncated";
    await sendResponsesSse(live.id, liveToken.plaintext);
    mode = "sse_complete";
    await sendResponsesSse(live.id, liveToken.plaintext);
    const ledger = await sql`SELECT settlement_status FROM job_usage_ledger WHERE job_id=${live.id} ORDER BY request_no`;
    assert.deepEqual(ledger.map(row => row.settlement_status), ["not_reported", "settled"]);

    // 超过 20 条不相关审计下，目标唯一仍应准确 matched；同一目标存在冲突审计时必须判 unknown（ambiguous）。
    const crowdedJob = await createJob();
    mode = "sse_truncated";
    const crowdedSse = await sendResponsesSse(crowdedJob.id);
    assert.equal(crowdedSse.res.statusCode, 200);
    const [targetEffect] = await sql`
      SELECT effect_id FROM job_attempt_effects
      WHERE job_id = ${crowdedJob.id} AND attempt_id = ${crowdedJob.attemptId}
        AND effect_kind = 'gateway_model_request'
      ORDER BY step, created_at DESC LIMIT 1`;
    assert.ok(targetEffect?.effect_id);
    for (let i = 0; i < 25; i++) {
      await sql`
        INSERT INTO audit_logs (actor_type, actor_id, action, project_id, resource_type, resource_id, after_json, result, error_code)
        VALUES ('system', 'gateway', 'gateway.usage_unconfirmed', ${projectId}, 'job', ${crowdedJob.id}, ${sql.json({
          job_id: crowdedJob.id,
          attempt_id: crowdedJob.attemptId,
          effect_id: `gateway_model_request:noise:${i}`,
          request_no: 100 + i,
          workload: "main",
          http_status: 200,
          scan: { protocol: "responses", sse: true, reason: "upstream_error", observed_bytes: 16, scanned_frames: 1, final_usage_seen: false, stopped_early: true },
        })}, 'error', 'upstream_error')`;
    }
    await sql`UPDATE job_attempts SET status = 'failed', error = 'Error reading response: malformed server-sent event JSON.', finished_at = now() WHERE id = ${crowdedJob.attemptId}`;
    await sql`UPDATE jobs SET status = 'failed', error = 'Error reading response: malformed server-sent event JSON.', finished_at = now() WHERE id = ${crowdedJob.id}`;
    const crowdedUniqueDetail = await detailApp.inject({
      method: "GET",
      url: `/jobs/${crowdedJob.id}`,
      headers: { authorization: `Bearer ${readerToken.plaintext}` },
    });
    assert.equal(crowdedUniqueDetail.statusCode, 200, crowdedUniqueDetail.body);
    const crowdedUniqueDiag = (crowdedUniqueDetail.json() as { gateway_stream_diagnostic: Record<string, unknown> | null }).gateway_stream_diagnostic;
    assert.equal(crowdedUniqueDiag?.match_status, "matched", "超 20 条无关审计不得挤出唯一目标");
    assert.equal(crowdedUniqueDiag?.gateway_reason, "truncated");
    assert.equal(crowdedUniqueDiag?.category, "stream_truncated");

    // 同一目标再写入一条冲突审计（此时两条目标审计之间隔着 25 条无关审计）：必须返回 unknown / ambiguous
    await sql`
      INSERT INTO audit_logs (actor_type, actor_id, action, project_id, resource_type, resource_id, after_json, result, error_code)
      VALUES ('system', 'gateway', 'gateway.usage_unconfirmed', ${projectId}, 'job', ${crowdedJob.id}, ${sql.json({
        job_id: crowdedJob.id,
        attempt_id: crowdedJob.attemptId,
        effect_id: String(targetEffect.effect_id),
        request_no: 1,
        workload: "main",
        http_status: 200,
        scan: { protocol: "responses", sse: true, reason: "upstream_error", observed_bytes: 32, scanned_frames: 1, final_usage_seen: false, stopped_early: true },
      })}, 'error', 'upstream_error')`;
    const crowdedConflictDetail = await detailApp.inject({
      method: "GET",
      url: `/jobs/${crowdedJob.id}`,
      headers: { authorization: `Bearer ${readerToken.plaintext}` },
    });
    assert.equal(crowdedConflictDetail.statusCode, 200, crowdedConflictDetail.body);
    const crowdedConflictDiag = (crowdedConflictDetail.json() as { gateway_stream_diagnostic: Record<string, unknown> | null }).gateway_stream_diagnostic;
    assert.equal(crowdedConflictDiag?.match_status, "unknown", "同一目标跨超 20 条无关审计存在两条冲突记录时必须判 unknown");
    assert.equal(crowdedConflictDiag?.gateway_reason, "unknown");
    assert.equal(crowdedConflictDiag?.unmatched_reason, "ambiguous_gateway_diagnostic");

    await t.test("#2199 真实网关只冷却当前来源的缺失模型，不改写请求、绑定或同名模型", async (t) => {
      const { listHubProviderCatalog } = await import("./domains/project-agent-allowlist/index.js");
      const { resolveAgentSnapshotForJob } = await import("./domains/role-runtime-snapshot/application.js");
      const other = randomUUID();
      await sql`INSERT INTO credentials(id,name,kind,provider,ciphertext,nonce,auth_tag,fingerprint,last4,public_metadata_json,settings_config_json)
        SELECT ${other},'second','llm_provider',provider,ciphertext,nonce,auth_tag,'second',last4,public_metadata_json,settings_config_json
        FROM credentials WHERE id=${credentialId}`;
      await sql`UPDATE credentials SET model_catalog_json='["main-model","peer"]', model_catalog_fetched_at=now() - interval '1 minute', health_status='ok'
        WHERE id IN (${credentialId}, ${other})`;
      const list = async (id: string) => (await listHubProviderCatalog(sql, projectId))
        .find(entry => entry.credential_id === id)?.models.map(model => model.model_id);
      await sql`UPDATE projects SET config_json=${sql.json({ enabled_credential_ids: [credentialId, other],
        default_credential_id: credentialId, allow_model_catalog_passthrough: true })} WHERE id=${projectId}`;
      const resolve = (existingCredentialId?: string) => resolveAgentSnapshotForJob(undefined, projectId, "audit", {
        provider: "openai", modelRef: "main-model", agentCli: "pi", existingCredentialId,
      });
      const missing = JSON.stringify({ error: { message: `this magpie doesn't serve "main-model" now; ${marker}` } });
      const job = await createJob();
      for (const [status, body] of [[404, '{"error":{"message":"Not Found"}}'], [403, missing], [429, missing], [503, missing]] as const) {
        rejection = { status, body };
        assert.equal((await send(job.id, randomUUID())).statusCode, status);
        assert.deepEqual(await list(credentialId), ["main-model", "peer"]);
      }
      rejection = "disconnect";
      assert.equal((await send((await createJob()).id, randomUUID())).statusCode, 502);
      assert.deepEqual(await list(credentialId), ["main-model", "peer"]);
      assert.equal(discoveries, 0);
      const now = Date.now();
      const clock = t.mock.method(Date, "now", () => now);
      rejection = { status: 404, body: missing };
      for (let i = 0; i < 2; i++) {
        const response = await send(job.id, randomUUID());
        assert.equal(response.statusCode, 404);
        assert.equal(response.body, missing);
        assert.deepEqual(await list(credentialId), ["peer"]);
      }
      assert.deepEqual(await list(other), ["main-model", "peer"]);
      assert.equal((await resolve()).credential_id, other);
      await assert.rejects(resolve(credentialId), { code: "provider_credential_health_unavailable" });
      await t.waitFor(async () => {
        const [audit] = await sql`SELECT result FROM audit_logs WHERE resource_id=${credentialId} AND action='credential.models_discover'`;
        assert.equal(audit?.result, "ok");
      });
      assert.equal(discoveries, 1);
      assert.deepEqual(await list(credentialId), ["peer"], "目录仍包含该模型，不能提前解除冷却");
      const [row] = await sql`SELECT model_catalog_json,health_status FROM credentials WHERE id=${credentialId}`;
      assert.equal(row.health_status, "ok");
      assert.deepEqual(credentials.normalizeModelCatalog(row.model_catalog_json), ["main-model", "peer"]);
      clock.mock.mockImplementation(() => now + 5 * 60_000);
      assert.deepEqual(await list(credentialId), ["main-model", "peer"]);
      assert.equal((await resolve(credentialId)).credential_id, credentialId);
    });
  } finally {
    await close();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end({ timeout: 5 });
  }
});
