import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AGENT_CLI_RUNTIME_ADAPTERS } from "../packages/runtime-sandbox/src/runtime-adapters.js";
import { projectPtyCheckpointSession } from "../apps/scheduler/src/domains/job-lifecycle/pty-checkpoint.js";
import { materializePtyCheckpoint } from "../apps/scheduler/src/domains/job-lifecycle/pty-checkpoint-restore.js";

const run = promisify(execFile);
const harness = fileURLToPath(new URL(".", import.meta.url));
const modules = join(harness, "base-cli-runtime", "node_modules");
const summary = "待处理 17，运行中 3。";
const resumed = "已从封存摘要读取。";
const fixtureToken = "native-pty-summary-fixture";
const claudeModel = "claude-sonnet-4-5";
const piModel = "summary-fixture";

function respondClaude(response: ServerResponse, text: string, id: string) {
  const events = [
    { type: "message_start", message: { id, type: "message", role: "assistant", model: claudeModel,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
}

function respondPi(response: ServerResponse, text: string, id: string) {
  const envelope = { id, object: "chat.completion.chunk", created: 1, model: piModel };
  const parts = [
    { ...envelope, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { ...envelope, choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ];
  for (const part of parts) response.write(`data: ${JSON.stringify(part)}\n\n`);
  response.end("data: [DONE]\n\n");
}

for (const cli of ["pi", "claude-code"] as const) {
  test(`#1181 ${cli} 在 PTY 断开后加载只读原会话`, { timeout: 60_000 }, async () => {
    const isPi = cli === "pi";
    const root = await mkdtemp(join(tmpdir(), "deepsonar-native-pty-"));
    const executable = isPi ? join(modules, ".bin", "pi") :
      join(modules, "@anthropic-ai", `claude-code-${process.platform}-${process.arch}`, "claude");
    const calls: number[] = [];
    const errors: unknown[] = [];
    const server = createServer(async (request, response) => {
      try {
        const endpoint = new URL(request.url!, "http://127.0.0.1").pathname;
        assert.equal(isPi ? request.headers.authorization : request.headers["x-api-key"],
          isPi ? `Bearer ${fixtureToken}` : fixtureToken);
        if (!isPi && endpoint === "/v1/messages/count_tokens") {
          response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
          return;
        }
        assert.equal(endpoint, isPi ? "/v1/chat/completions" : "/v1/messages");
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of request) {
          bytes += chunk.length;
          assert.ok(bytes < 128 * 1024);
          chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        assert.equal(body.model, isPi ? piModel : claudeModel);
        assert.equal(body.stream, true);
        assert.equal(body.tools?.length ?? 0, 0);
        const assistant = body.messages.filter((message: { role: string }) => message.role === "assistant");
        assert.ok(calls.length < 2, "多余的续做请求");
        assert.equal(assistant.length, calls.length);
        if (calls.length) assert.ok(JSON.stringify(assistant).includes(summary));
        const text = calls.length ? resumed : summary;
        calls.push(assistant.length);
        response.writeHead(200, { "content-type": "text/event-stream" });
        (isPi ? respondPi : respondClaude)(response, text, `summary-${calls.length}`);
      } catch (error) {
        errors.push(error);
        if (!response.headersSent) response.writeHead(400, { "content-type": "application/json" });
        response.end('{"type":"error","error":{"type":"invalid_request_error","message":"只读测试输入有误"}}');
      }
    });

    try {
      const imagePins = JSON.parse(await readFile(join(harness, "runtime-images.json"), "utf8"));
      const packageName = isPi ? "@earendil-works/pi-coding-agent" : "@anthropic-ai/claude-code";
      const { stdout: versionOutput } = await run(executable, ["--version"], {
        timeout: 10_000, env: { PATH: process.env.PATH, HOME: root },
      });
      assert.equal(versionOutput.trim().split(/\s+/u)[0], imagePins.npm[packageName].version);
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const workspace = process.env.DEEPSONAR_NATIVE_PTY_CWD ?? join(root, "workspace");
      if (workspace === join(root, "workspace")) await mkdir(workspace);
      const cwd = await realpath(workspace);
      const oldHome = join(root, "old");
      const newHome = join(root, "new");
      await Promise.all([mkdir(oldHome), mkdir(newHome)]);
      const mcp = join(root, "mcp.json");
      await writeFile(mcp, '{"mcpServers":{}}');
      const sessionId = randomUUID();
      const archiveDir = (home: string) => isPi ? join(home, "sessions") :
        join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/gu, "-"));
      async function invoke(home: string, args: string[], input: string) {
        const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, TERM: "dumb", NO_COLOR: "1" };
        let flags: string[];
        if (isPi) {
          const sessions = archiveDir(home);
          await mkdir(sessions, { recursive: true });
          await writeFile(join(home, "models.json"), JSON.stringify({ providers: { local: {
            baseUrl: `${base}/v1`, api: "openai-completions", apiKey: fixtureToken,
            models: [{ id: piModel, name: piModel, input: ["text"], contextWindow: 4096, maxTokens: 64 }],
          } } }));
          Object.assign(env, { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: home });
          flags = ["--mode", "rpc", "--no-approve", "--provider", "local", "--model", piModel, "--no-tools",
            "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--session-dir", sessions];
        } else {
          Object.assign(env, { CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: fixtureToken,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1",
            DISABLE_ERROR_REPORTING: "1", MAX_THINKING_TOKENS: "0" });
          flags = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages",
            "--verbose", "--model", claudeModel, "--mcp-config", mcp, "--strict-mcp-config", "--tools", "",
            "--disable-slash-commands", "--setting-sources", ""];
        }
        return run("python3", [join(harness, "native-pty-checkpoint.py"), cli, input, executable, ...flags, ...args],
          { cwd, env, timeout: 22_000, maxBuffer: 256 * 1024 });
      }

      const first = await invoke(oldHome, ["--session-id", sessionId], "返回固定的内部状态摘要。");
      assert.ok(first.stdout.includes(summary));
      const oldArchive = archiveDir(oldHome);
      const archive = (await readdir(oldArchive)).find(name => name.endsWith(`${sessionId}.jsonl`));
      assert.ok(archive);
      const sourcePath = join(oldArchive, archive);
      const source = await readFile(sourcePath, "utf8");
      const adapterVersion = AGENT_CLI_RUNTIME_ADAPTERS[cli].version;
      // GitHub 测试使用真实 /workspace。其他主机本地运行时只映射 Pi 的会话目录字段。
      function piCwd(content: string, from: string, to: string) {
        if (!isPi || from === to) return content;
        const firstLine = content.indexOf("\n");
        const header = JSON.parse(content.slice(0, firstLine));
        assert.equal(header.cwd, from);
        return JSON.stringify({ ...header, cwd: to }) + content.slice(firstLine);
      }
      const projected = projectPtyCheckpointSession({ cli, sessionId,
        artifacts: [{ kind: "main", name: archive, sourcePath, content: piCwd(source, cwd, "/workspace") }],
      }, sessionId, cli, adapterVersion, [fixtureToken]);
      const hash = createHash("sha256").update(projected).digest("hex");
      const restored = await materializePtyCheckpoint({
        manifest: {
          schema: "deepsonar.pty-checkpoint/v1", checkpoint_id: randomUUID(), job_id: randomUUID(),
          attempt_id: randomUUID(), project_id: randomUUID(), canvas_id: "summary", sandbox_id: "test-pty",
          session_id: sessionId, cli, adapter_version: adapterVersion, snapshot_sha256: hash, payload_sha256: hash,
          canvas_target_sha256: hash, consent_sha256: hash, other_effects_sha256: hash, usage_sha256: hash,
          events_sha256: hash, observation_audit_id: "1", deadline: new Date().toISOString(),
          session: { bytes: projected.length, sha256: hash }, files: [],
        },
        nativeSession: { cli, version: adapterVersion, sessionId, content: projected.toString("utf8") },
        async readFile() { throw new Error("只读摘要没有工作区文件"); },
      });
      assert.ok(restored);
      const newArchive = archiveDir(newHome);
      await mkdir(newArchive, { recursive: true });
      const destination = join(newArchive, `${sessionId}.jsonl`);
      await writeFile(destination, piCwd(restored.session.content, "/workspace", cwd), { mode: 0o600 });
      const next = await invoke(newHome, isPi ? ["--session", destination] : ["--resume", sessionId],
        "从上一个已完成回合读取固定摘要。");
      assert.ok(next.stdout.includes(resumed));
      assert.deepEqual(calls, [0, 1]);
      assert.deepEqual(errors, []);
    } finally {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
}
