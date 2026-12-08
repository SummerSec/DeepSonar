import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RuntimeHost, RuntimeProcess, RuntimeProcessDiagnostic } from "../../packages/runtime-sandbox/src/index.js";
import { RuntimeProcessFailure } from "../../packages/runtime-sandbox/dist/runtime-process-diagnostic.js";

const requireScheduler = createRequire(new URL("../../apps/scheduler/package.json", import.meta.url));
const image = process.env.NATIVE_STATUS_SUMMARY_IMAGE ?? "";
const database = process.env.TEST_DATABASE_URL;
assert.ok(database && process.env.OPEN_SANDBOX_API_KEY);
assert.match(image, /^127\.0\.0\.1:15000\/native-summary-base@sha256:[a-f0-9]{64}$/u);
const imageDigest = image.split("@")[1]!;
const expectedConfigId = process.env.NATIVE_STATUS_SUMMARY_EXPECTED_CONFIG_ID ?? "";
assert.match(expectedConfigId, /^sha256:[a-f0-9]{64}$/u);
const imageId = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", image], { encoding: "utf8" }).trim();
assert.ok([expectedConfigId, imageDigest].includes(imageId));
const toolManifestBytes = execFileSync("docker", ["run", "--rm", "--network", "none", "--entrypoint", "cat", image, "/opt/deepsonar/tool-manifest.json"]);
const toolManifest = JSON.parse(toolManifestBytes.toString("utf8"));
assert.equal(toolManifest.image_key ?? toolManifest.imageKey, "deepsonar-base");
const sourceRoot = await mkdtemp(join(tmpdir(), "deepsonar-native-recovery-"));
const modelId = "claude-sonnet-4-5";
const modelSecret = "native-summary-integration-fixture";
const modelCalls: { history: boolean; summary: string }[] = [];
let currentSummary = "";

const model = createServer(async (request, response) => {
  try {
    const route = new URL(request.url!, "http://127.0.0.1").pathname;
    assert.equal(request.headers["x-api-key"], modelSecret);
    if (route.endsWith("/count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":20}');
      return;
    }
    assert.ok(route.endsWith("/messages"));
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(body.model, modelId);
    assert.equal(body.tools?.length ?? 0, 0);
    const assistants = body.messages.filter((entry: { role: string }) => entry.role === "assistant");
    assert.ok(assistants.length <= 1);
    if (assistants.length) assert.ok(JSON.stringify(assistants).includes(currentSummary));
    const text = assistants.length ? currentSummary : JSON.stringify(body.messages).match(/待处理 \d+，运行中 \d+。/u)?.[0];
    assert.ok(text);
    currentSummary = text;
    modelCalls.push({ history: assistants.length === 1, summary: text });
    response.writeHead(200, { "content-type": "text/event-stream" });
    const events = [
      { type: "message_start", message: { id: `summary-${modelCalls.length}`, type: "message", role: "assistant",
        model: modelId, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 15 } },
      { type: "message_stop" },
    ];
    for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  } catch (error) {
    console.error("只读回环模型校验失败", error);
    if (!response.headersSent) response.writeHead(400);
    response.end();
  }
});
await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
const listening = model.address();
assert.ok(listening && typeof listening !== "string");
const modelPort = listening.port;
const postgres = (await import(requireScheduler.resolve("postgres"))).default;
const adminUrl = new URL(database!);
adminUrl.pathname = "/postgres";
const admin = postgres(adminUrl.toString(), { max: 1 });
const databaseName = `native_summary_${randomUUID().replaceAll("-", "")}`;
await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
const dbUrl = new URL(database!);
dbUrl.pathname = `/${databaseName}`;
Object.assign(process.env, {
  DATABASE_URL: dbUrl.toString(), AGENT_MODE: "real", SANDBOX_PROVIDER: "opensandbox",
  BLOB_STORE: "fs", BLOB_DIR: sourceRoot, DEEPSONAR_MASTER_KEY: "23".repeat(32),
  DEEPSONAR_GATEWAY_PROXY_UPSTREAM_URL: "http://host.docker.internal:3100/gateway",
  DEEPSONAR_GATEWAY_SANDBOX_URL: "http://deepsonar-gateway-proxy:3100/gateway",
  DEEPSONAR_HUB_ENABLED: "false",
  DEEPSONAR_AUTH_REQUIRED: "true", DEEPSONAR_ADMIN_TOKEN: "native-summary-bootstrap-fixture",
});

const [databaseModule, runtime, dispatcher, gateway, credentials, worker, consent, routes, auth, users, replay, lifecycle, reconcile, reaper, images] = await Promise.all([
  import("../../apps/scheduler/src/db.js"), import("../../apps/scheduler/src/runtime.js"), import("../../apps/scheduler/src/dispatcher.js"),
  import("../../apps/scheduler/src/gateway.js"), import("../../apps/scheduler/src/credentials.js"),
  import("../../apps/scheduler/src/domains/worker-nodes/index.js"),
  import("../../apps/scheduler/src/domains/job-lifecycle/pty-continuation-consent.js"),
  import("../../apps/scheduler/src/domains/job-control/routes.js"), import("../../apps/scheduler/src/auth.js"), import("../../apps/scheduler/src/users.js"),
  import("../../apps/scheduler/src/domains/job-lifecycle/replay-licence.js"),
  import("../../apps/scheduler/src/domains/job-lifecycle/application.js"), import("../../apps/scheduler/src/reconcile.js"),
  import("../../apps/scheduler/src/reaper.js"), import("../../apps/scheduler/src/runtime-images.js"),
]);
const { sql } = databaseModule;
const Fastify = (await import(requireScheduler.resolve("fastify"))).default;
const app = Fastify({ logger: false });
const ensureHost = runtime.runner.ensureHost.bind(runtime.runner);
const destroy = runtime.runner.destroy.bind(runtime.runner);
const destroyResource = runtime.runner.destroyResource.bind(runtime.runner);
let injectDrop = false;
let rejectCleanup = false;
let drops = 0;
const sandboxIds = new Set<string>();

// 只在测试进程注入传输丢帧。CLI 输出、沙箱清理、凭据、状态和数据库均使用真实入口。
function dropBeforeTerminal(process: RuntimeProcess): RuntimeProcess {
  let dropped = false;
  const diagnostic: RuntimeProcessDiagnostic = {
    source: "opensandbox_pty", phase: "stream", termination: "transport_error", exit_frame: null,
    websocket_close: null, websocket_error: null, connection_lifetime_ms: 100,
    host_kill_requested: false, close_requested: false,
  };
  return {
    id: process.id, get stdinClosed() { return process.stdinClosed; },
    write: value => process.write(value), closeStdin: () => process.closeStdin(), kill: reason => process.kill(reason),
    getTerminationDiagnostic: () => dropped ? diagnostic : process.getTerminationDiagnostic?.(),
    getCleanupDiagnostic: () => process.getCleanupDiagnostic?.(),
    async *[Symbol.asyncIterator]() {
      let pending = "";
      for await (const frame of process) {
        if (frame.type !== "stdout") { yield frame; continue; }
        pending += frame.chunk;
        let newline: number;
        while ((newline = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, newline + 1);
          pending = pending.slice(newline + 1);
          let type: string | undefined;
          try { type = JSON.parse(line).type; } catch { /* 驱动层仍校验原始输入。 */ }
          if (type && ["turn_end", "agent_end", "agent_settled", "result"].includes(type)) {
            dropped = true;
            drops++;
            throw new RuntimeProcessFailure("OPENSANDBOX_PTY_TRANSPORT_ERROR", diagnostic, process.id);
          }
          yield { type: "stdout", chunk: line };
        }
      }
      if (pending) yield { type: "stdout", chunk: pending };
    },
  };
}
runtime.runner.ensureHost = async input => {
  sandboxIds.add(input.sandboxId);
  const host = await ensureHost(input);
  const wrapper: RuntimeHost = {
    run: (command, options) => host.run(command, options),
    uploadFile: (content, file) => host.uploadFile(content, file),
    readWorkspaceFile: (file, max) => host.readWorkspaceFile(file, max),
    writeHumanInboxFile: (file, bytes) => host.writeHumanInboxFile(file, bytes),
    async runAsync(command, options) {
      const process = await host.runAsync(command, options);
      if (!injectDrop || !/\b(pi --mode rpc|claude -p)\b/u.test(command)) return process;
      injectDrop = false;
      return dropBeforeTerminal(process);
    },
  };
  return wrapper;
};
runtime.runner.destroy = async input => {
  if (rejectCleanup) throw new Error("隔离测试的清理失败");
  await destroy(input);
  sandboxIds.delete(input.sandboxId);
};
runtime.runner.destroyResource = async input => {
  if (rejectCleanup) throw new Error("隔离测试的启动清理失败");
  await destroyResource(input);
  sandboxIds.delete(input.resourceId);
};

try {
  await databaseModule.migrate();
  assert.ok(await worker.seedLocalWorkerNode());
  app.addHook("onRequest", auth.authHook);
  routes.registerJobControlRoutes(app);
  gateway.registerGateway(app);
  await app.listen({ host: "0.0.0.0", port: 3100 });
  const actorId = randomUUID(), operatorId = randomUUID();
  await sql`INSERT INTO users(id,username,password_hash,password_salt,role,status)
    VALUES(${actorId},'native-recovery-fixture','fixture','fixture','admin','active'),
          (${operatorId},'native-recovery-operator','fixture','fixture','operator','active')`;
  const adminToken = (await users.issueUserSession(actorId)).token;
  const operatorToken = (await users.issueUserSession(operatorId)).token;
  const type = replay.NATIVE_PLATFORM_STATUS_SUMMARY;
  const [catalog] = await sql`SELECT id FROM runtime_images WHERE image_key='deepsonar-base'`;
  assert.ok(catalog);
  // 回环仓库是隔离项目镜像夹具，平台正式镜像的发布记录不参与测试。
  await sql`UPDATE runtime_images SET official=false,source_kind='third_party',enabled=true WHERE id=${catalog.id}`;
  await sql`UPDATE runtime_image_versions SET trust_status='disabled' WHERE runtime_image_id=${catalog.id}`;
  await sql`INSERT INTO runtime_image_versions(runtime_image_id,version,image_ref,resolved_ref,digest,platforms_json,
    trust_status,tools_manifest_sha256,scan_summary_json,promoted_at)
    VALUES(${catalog.id},'999.0.0',${image},${image},${imageDigest},${sql.json([images.hostRuntimePlatform()])},'trusted',
      ${createHash("sha256").update(toolManifestBytes).digest("hex")},${sql.json({ manual: toolManifest.manual })},now())`;
  const request = (payload: Record<string, unknown>, token?: string) => app.inject({
    method: "POST", url: "/jobs", payload, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });
  let checkedAdmission = false;

  async function enqueue(cli: "pi" | "claude-code") {
    const projectId = randomUUID(), credentialId = randomUUID();
    const encrypted = credentials.encryptSecret(modelSecret);
    await sql`INSERT INTO projects(id,name,config_json) VALUES(${projectId},'PTY 只读验收',${sql.json({
      enabled_agent_clis: [cli], enabled_credential_ids: [credentialId], default_agent_cli: cli,
      default_credential_id: credentialId, default_model_ref: modelId, rules: { hubEnabled: false },
    })})`;
    await sql`UPDATE runtime_images SET visible_project_ids=array_append(visible_project_ids,${projectId}::uuid) WHERE id=${catalog.id}`;
    await sql`INSERT INTO project_runtime_images(project_id,runtime_image_id,enabled) VALUES(${projectId},${catalog.id},true)`;
    const settings = cli === "pi" ? { providers: { anthropic: { models: [{ id: modelId }] } } } :
      { env: { ANTHROPIC_MODEL: modelId } };
    await sql`INSERT INTO credentials(id,name,kind,provider,project_id,ciphertext,nonce,auth_tag,
      fingerprint,last4,status,agent_cli,settings_config_json,public_metadata_json,model_catalog_json)
      VALUES(${credentialId},'隔离回环模型','llm_provider','anthropic',
        ${projectId},${encrypted.ciphertext},${encrypted.nonce},${encrypted.auth_tag},${credentials.fingerprintOf(modelSecret)},
        ${credentials.last4Of(modelSecret)},'active',${cli},${sql.json(settings)},
        ${sql.json({ base_url: `http://127.0.0.1:${modelPort}` })},${sql.json([modelId])})`;
    const body = { project_id: projectId, type, pty_continuation: "checkpoint_once" };
    if (!checkedAdmission) {
      assert.equal((await request(body)).statusCode, 401);
      assert.equal((await request(body, operatorToken)).statusCode, 403);
      assert.equal((await request(body, "native-summary-bootstrap-fixture")).statusCode, 403);
      assert.equal((await request({ project_id: projectId, type }, adminToken)).statusCode, 400);
      assert.equal((await request({ ...body, timeout_sec: 999 }, adminToken)).statusCode, 400);
      assert.equal((await request({ ...body, payload: { prompt: "测试输入" } }, adminToken)).statusCode, 400);
      assert.equal((await request({ ...body, payload: { target: "测试目标" } }, adminToken)).statusCode, 400);
      await sql`UPDATE projects SET config_json=jsonb_set(config_json,'{enabled_credential_ids}','[]') WHERE id=${projectId}`;
      assert.equal((await request(body, adminToken)).json().error_code, "NATIVE_STATUS_SUMMARY_UNAVAILABLE");
      await sql`UPDATE projects SET config_json=jsonb_set(config_json,'{enabled_credential_ids}',${sql.json([credentialId])})
        WHERE id=${projectId}`;
      assert.equal((await sql`SELECT id FROM jobs WHERE project_id=${projectId}`).length, 0);
      assert.equal((await sql`SELECT id FROM canvases WHERE project_id=${projectId}`).length, 0);
      assert.equal((await sql`SELECT id FROM audit_logs WHERE project_id=${projectId}
        AND action IN ('job.pty_continuation_consent','job.native_status_summary_registered')`).length, 0);
      checkedAdmission = true;
    }
    const accepted = await request(body, adminToken);
    assert.equal(accepted.statusCode, 201, accepted.body);
    const { id, canvas_id: canvasId } = accepted.json() as { id: string; canvas_id: string };
    const [job] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id=${id}`;
    assert.equal(job?.agent_snapshot_json.agent_cli, cli);
    assert.equal(job?.agent_snapshot_json.credential_id, credentialId);
    assert.equal(job?.agent_snapshot_json.runtime_image.image_digest, imageDigest);
    assert.equal((await consent.readPtyContinuationConsent(sql, id))?.actor_user_id, actorId);
    return { id, projectId, canvasId };
  }

  const state = async (id: string) => (await sql`SELECT j.status,j.error,j.canvas_id,j.execution_deadline_at,c.budget_ms,c.used_ms
    FROM jobs j JOIN job_execution_clocks c ON c.job_id=j.id WHERE j.id=${id}`)[0]!;
  const dispatch = async () => {
    const n = await dispatcher.dispatchOnce();
    await dispatcher.drainInFlight(90_000);
    return n;
  };
  // #1339：注入的传输丢帧会按「不同任务」累计到宿主隔离里，上一轮的失败会暂停派发，
  // 让下一轮拿不到容量。本 e2e 验证的是原生状态恢复，不是隔离口径，每轮开始前复位归因与停派。
  const resetWorkerIsolation = async () => {
    worker.resetWorkerPtyCircuitForTests();
    await sql`UPDATE worker_nodes
      SET dispatch_paused_at = NULL,
          dispatch_pause_reason = NULL,
          dispatch_resume_passes = 0,
          dispatch_probe_started_at = NULL,
          dispatch_probe_attempted_at = NULL,
          dispatch_probe_unknown_at = NULL
      WHERE dispatch_paused_at IS NOT NULL
         OR dispatch_resume_passes <> 0
         OR dispatch_probe_started_at IS NOT NULL
         OR dispatch_probe_attempted_at IS NOT NULL
         OR dispatch_probe_unknown_at IS NOT NULL`;
  };
  for (const [cli, trigger] of [["pi", "重启"], ["claude-code", "重启"], ["pi", "运行期回收"]] as const) {
    await resetWorkerIsolation();
    const job = await enqueue(cli);
    const start = modelCalls.length;
    injectDrop = true;
    assert.equal(await dispatch(), 1);
    const first = await state(job.id);
    assert.equal(first.status, "failed", String(first.error));
    assert.match(String(first.error), /OPENSANDBOX_PTY_TRANSPORT_ERROR/u);
    const [origin] = await sql`SELECT id,sandbox_id,session_id FROM job_attempts WHERE job_id=${job.id} AND attempt_no=1`;
    assert.ok(origin?.session_id);
    const [cleaned] = await sql`SELECT settlement_json FROM job_attempt_effects WHERE attempt_id=${origin.id} AND effect_id='agent_run:1'`;
    assert.equal(cleaned?.settlement_json?.sandbox_destroyed, true);
    assert.equal((await runtime.runner.listResources()).some(resource => resource.resourceId === origin.sandbox_id), false);
    assert.equal((await sql`SELECT count(*)::int AS n FROM job_tokens WHERE job_id=${job.id} AND status='active'`)[0]!.n, 0);
    assert.equal((await sql`SELECT count(*)::int AS n FROM job_capability_tokens WHERE job_id=${job.id}`)[0]!.n, 0);
    if (trigger === "运行期回收") {
      await reaper.reapOnce();
      assert.equal((await state(job.id)).status, "pending");
      assert.equal((await Promise.all([dispatcher.dispatchOnce(), dispatcher.dispatchOnce()])).reduce((sum, n) => sum + n), 1);
      await dispatcher.drainInFlight(90_000);
    } else try {
      const workerPath = fileURLToPath(new URL("./native-status-recovery-worker.ts", import.meta.url));
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--import", "tsx", workerPath, job.id, String(origin.id),
      ], { timeout: 160_000, maxBuffer: 1024 * 1024 });
      if (stdout.trim()) console.log(stdout.trimEnd());
    } catch (error) {
      const result = error as { stdout?: string; stderr?: string };
      if (result.stdout) console.error(result.stdout.trimEnd());
      if (result.stderr) console.error(result.stderr.trimEnd());
      throw error;
    }
    const final = await state(job.id);
    assert.equal(final.status, "succeeded", String(final.error));
    assert.equal(String(final.execution_deadline_at), String(first.execution_deadline_at));
    assert.equal(String(final.budget_ms), String(first.budget_ms));
    assert.equal(final.canvas_id, job.canvasId);
    assert.ok(Number(final.used_ms) > Number(first.used_ms));
    const attempts = await sql`SELECT attempt_no,session_id FROM job_attempts WHERE job_id=${job.id} ORDER BY attempt_no`;
    assert.deepEqual(attempts.map(value => value.attempt_no), [1, 2]);
    assert.equal(attempts[1]?.session_id, origin.session_id);
    assert.equal((await sql`SELECT count(*)::int AS n FROM audit_logs WHERE resource_id=${job.id} AND action='job.native_status_summary_completed'`)[0]!.n, 1);
    assert.deepEqual(modelCalls.slice(start).map(value => value.history), [false, true]);
    await reconcile.reconcileOnBoot();
    assert.equal(await dispatch(), 0);
    console.log(`#1181 ${cli} ${trigger}验证通过，旧执行已清理，Dispatcher 续接原会话一次并保留原预算`);
  }

  for (const blocker of ["revoked", "cancelled", "unknown", "cleanup"] as const) {
    await resetWorkerIsolation();
    const job = await enqueue("pi");
    injectDrop = true;
    rejectCleanup = blocker === "cleanup";
    assert.equal(await dispatch(), 1);
    const interrupted = await state(job.id);
    assert.equal(interrupted.status, "failed", String(interrupted.error));
    assert.match(String(interrupted.error), /OPENSANDBOX_PTY_TRANSPORT_ERROR/u);
    if (blocker === "revoked" || blocker === "cancelled") {
      await reconcile.reconcileOnBoot();
      assert.equal((await state(job.id)).status, "pending");
      if (blocker === "revoked") await sql.begin(tx =>
        consent.revokePtyContinuationConsent(tx as unknown as typeof sql, job.id, job.projectId));
      else await lifecycle.createSqlJobLifecycleApplication().cancelJob(job.id, "隔离测试取消");
    }
    if (blocker === "unknown") await sql`UPDATE job_attempt_effects SET status='unknown' WHERE job_id=${job.id} AND effect_id='agent_run:1'`;
    await reconcile.reconcileOnBoot();
    const before = modelCalls.length;
    await dispatch();
    assert.equal(modelCalls.length, before);
    assert.equal((await sql`SELECT count(*)::int AS n FROM audit_logs WHERE resource_id=${job.id} AND action='job.native_status_summary_completed'`)[0]!.n, 0);
    rejectCleanup = false;
    console.log(`#1181 ${blocker} 时拒绝后继启动`);
  }
  assert.equal(drops, 7);
} finally {
  rejectCleanup = false;
  for (const sandboxId of sandboxIds) await destroy({ sandboxId }).catch(() => {});
  await app.close();
  model.closeAllConnections();
  await new Promise<void>(resolve => model.close(() => resolve()));
  await sql.end({ timeout: 2 });
  await admin.unsafe(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
  await admin.end({ timeout: 2 });
  await rm(sourceRoot, { recursive: true, force: true });
}
