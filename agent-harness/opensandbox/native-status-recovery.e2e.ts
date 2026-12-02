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
import type { AgentRuntimeSnapshot } from "../../apps/scheduler/src/domains/role-runtime-snapshot/index.js";
import { RuntimeProcessFailure } from "../../packages/runtime-sandbox/dist/runtime-process-diagnostic.js";

const requireScheduler = createRequire(new URL("../../apps/scheduler/package.json", import.meta.url));
const image = process.env.NATIVE_STATUS_SUMMARY_IMAGE;
const database = process.env.TEST_DATABASE_URL;
assert.ok(database && process.env.OPEN_SANDBOX_API_KEY);
assert.match(image ?? "", /^sha256:[a-f0-9]{64}$/u);
const toolManifestBytes = execFileSync("docker", ["run", "--rm", "--network", "none", "--entrypoint", "cat", image!, "/opt/deepsonar/tool-manifest.json"]);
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
});

const [databaseModule, runtime, dispatcher, gateway, credentials, worker, sandbox, binding, consent, recovery, replay, lifecycle, reconcile, reaper] = await Promise.all([
  import("../../apps/scheduler/src/db.js"), import("../../apps/scheduler/src/runtime.js"), import("../../apps/scheduler/src/dispatcher.js"),
  import("../../apps/scheduler/src/gateway.js"), import("../../apps/scheduler/src/credentials.js"),
  import("../../apps/scheduler/src/domains/worker-nodes/index.js"), import(requireScheduler.resolve("@deepsonar/runtime-sandbox")),
  import("../../apps/scheduler/src/gateway-provider-binding.js"), import("../../apps/scheduler/src/domains/job-lifecycle/pty-continuation-consent.js"),
  import("../../apps/scheduler/src/domains/job-lifecycle/native-status-recovery.js"),
  import("../../apps/scheduler/src/domains/job-lifecycle/replay-licence.js"),
  import("../../apps/scheduler/src/domains/job-lifecycle/application.js"), import("../../apps/scheduler/src/reconcile.js"),
  import("../../apps/scheduler/src/reaper.js"),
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
  gateway.registerGateway(app);
  await app.listen({ host: "0.0.0.0", port: 3100 });
  const actorId = randomUUID();
  await sql`INSERT INTO users(id,username,password_hash,password_salt,role,status)
    VALUES(${actorId},'native-recovery-fixture','fixture','fixture','admin','active')`;

  async function enqueue(cli: "pi" | "claude-code") {
    const projectId = randomUUID(), canvasId = randomUUID(), credentialId = randomUUID();
    const encrypted = credentials.encryptSecret(modelSecret);
    await sql`INSERT INTO projects(id,name,config_json) VALUES(${projectId},'PTY 只读验收',${sql.json({ rules: { hubEnabled: false } })})`;
    await sql`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvasId},${projectId},'内部状态',${sql.json({
      network_policy: { allow_egress: false }, convergence: { hub_paused: true },
    })})`;
    const [credential] = await sql`INSERT INTO credentials(id,name,kind,provider,project_id,ciphertext,nonce,auth_tag,
      fingerprint,last4,status,agent_cli,public_metadata_json) VALUES(${credentialId},'隔离回环模型','llm_provider','anthropic',
        ${projectId},${encrypted.ciphertext},${encrypted.nonce},${encrypted.auth_tag},${credentials.fingerprintOf(modelSecret)},
        ${credentials.last4Of(modelSecret)},'active',${cli},${sql.json({ base_url: `http://127.0.0.1:${modelPort}` })}) RETURNING *`;
    const type = replay.NATIVE_PLATFORM_STATUS_SUMMARY;
    const snapshot = {
      name: type, role_kind: "system", agent_cli: cli, agent_runtime: sandbox.freezeAgentCliRuntime(sandbox.AGENT_CLI_RUNTIME_ADAPTERS[cli]),
      credential_id: credentialId, credential_provider: "anthropic", gateway_provider_binding: { ...binding.freezeGatewayProviderBinding({
        id: credentialId, provider: "anthropic", agent_cli: cli, settings_config_json: credential!.settings_config_json,
        public_metadata_json: credential!.public_metadata_json,
      }) },
      model: modelId, upstream_model: modelId, pi_provider: cli === "pi" ? "anthropic" : null,
      runtime_knobs: { job_token_max_requests: 4, timeout_sec: 240, stall_sec: 120, provision_timeout_sec: 90, sources: {} },
      env_vars: {}, env_keys: [], platform_tools: [], skills: [], commands: [], mcps: [], subagents: [], pi_extensions: [],
      config_files: [], shared_assets: [], settings_config_json: {}, network_policy: { allow_egress: false },
      job_replay_policy: { ...replay.freezeJobReplayPolicy(type) },
      sandbox_limits: { cpu: 2, memoryMiB: 4096, pidsLimit: 512, capDropAll: true, noNewPrivileges: true },
      runtime_image: { image_key: "deepsonar-base", image_ref: image, image_digest: image,
        runtime_image_id: null, runtime_image_version_id: null, admission_scan_id: null, manual: toolManifest.manual,
        tools_manifest_sha256: createHash("sha256").update(toolManifestBytes).digest("hex"),
        contract_version: "deepsonar.runtime.contract/v1" },
    };
    const id = await recovery.enqueueNativeStatusSummary(sql, {
      projectId, canvasId, actorId, snapshot: snapshot as unknown as AgentRuntimeSnapshot, timeoutSec: 240,
    });
    return { id, projectId, canvasId };
  }

  const state = async (id: string) => (await sql`SELECT j.status,j.error,j.canvas_id,j.execution_deadline_at,c.budget_ms,c.used_ms
    FROM jobs j JOIN job_execution_clocks c ON c.job_id=j.id WHERE j.id=${id}`)[0]!;
  const dispatch = async () => {
    const n = await dispatcher.dispatchOnce();
    await dispatcher.drainInFlight(90_000);
    return n;
  };
  for (const [cli, trigger] of [["pi", "重启"], ["claude-code", "重启"], ["pi", "运行期回收"]] as const) {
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
