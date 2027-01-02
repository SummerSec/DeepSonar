import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AGENT_CLI_RUNTIME_ADAPTERS, runRealAgent, type PiRpcLimits, type RuntimeHost } from "@deepsonar/runtime-sandbox";
import type { JobEvidenceWriter } from "./evidence.js";

const size = 80 * 1024 * 1024;
const pattern = "0123456789abcdef-";
const secret = "offline-redaction-marker";

/** 临时目录映射沙箱文件根，本地模型只请求一次合成工具。工具进度由固定 Pi 发出，不写入会话。 */
export async function captureLargePiEvent(writer: JobEvidenceWriter, piRpc: PiRpcLimits) {
  const bin = fileURLToPath(new URL("../../../agent-harness/base-cli-runtime/node_modules/.bin/", import.meta.url));
  const pi = JSON.parse(await readFile(path.join(bin, "../@earendil-works/pi-coding-agent/package.json"), "utf8"));
  assert.equal(pi.version, AGENT_CLI_RUNTIME_ADAPTERS.pi.version);
  const root = await mkdtemp(path.join(tmpdir(), "pi-rpc-"));
  const local = (value: string) => value.replaceAll("/workspace", root);
  const env = { HOME: local("/workspace/.deepsonar-home"), PATH: `${bin}:${path.dirname(process.execPath)}:/bin:/usr/bin`, PI_OFFLINE: "1" };
  let turns = 0;
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    const call = { index: 0, id: "offline-call", type: "function", function: { name: "payload", arguments: "{}" } };
    const choices = ++turns === 1
      ? [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }]
      : [{ index: 0, delta: { role: "assistant", content: "完成" }, finish_reason: "stop" }];
    response.end(`data: ${JSON.stringify({ id: "offline", model: "fixture", choices })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const home = "/workspace/.deepsonar-home/.pi/agent";
  const extension = `${home}/extensions/payload.ts`;
  const provider = { baseUrl: `http://127.0.0.1:${address.port}`, api: "openai-completions", apiKey: "offline",
    models: [{ id: "fixture", name: "fixture", input: ["text"], contextWindow: 65536, maxTokens: 256 }] };
  let frames = 0, maxBytes = 0;
  let evidencePath = "", sha256 = "";
  let stopChild: (() => Promise<void>) | undefined;
  const host: RuntimeHost = {
    async run(command) {
      const output = await promisify(execFile)("/bin/sh", ["-c", local(command)], { cwd: root, env });
      return { exitCode: 0, ...output };
    },
    async uploadFile(content, dest) {
      await mkdir(path.dirname(local(dest)), { recursive: true });
      await writeFile(local(dest), content);
    },
    async readWorkspaceFile(file) { return readFile(local(file)); },
    async writeHumanInboxFile() { assert.fail(); },
    async runAsync(command) {
      assert.equal(stopChild, undefined, "真实回读不得重启 Pi");
      const child = spawn("/bin/sh", ["-c", local(command)], { cwd: root, detached: true, env });
      const exit = once(child, "close").then(([code]) => code ?? 1, () => 1);
      stopChild = async () => {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
          }
        }
        await exit;
      };
      child.stdout.setEncoding("utf8");
      let stderr = "";
      child.stderr.on("data", data => { stderr = (stderr + data).slice(-2048); });
      return {
        get stdinClosed() { return child.stdin.writableEnded; },
        async write(data) { if (!child.stdin.write(data)) await once(child.stdin, "drain"); },
        async closeStdin() { child.stdin.end(); },
        kill: stopChild,
        async *[Symbol.asyncIterator]() {
          let bytes = 0, prefix = "";
          for await (const chunk of child.stdout) {
            for (const [index, part] of String(chunk).split("\n").entries()) {
              if (index) {
                if (prefix.startsWith('{"type":"chunk"')) frames++;
                maxBytes = Math.max(maxBytes, bytes);
                bytes = 0;
                prefix = "";
              }
              bytes += Buffer.byteLength(part);
              prefix += part.slice(0, 24 - prefix.length);
            }
            // 还原 get_state 中的沙箱会话路径。分片为 base64，原字节不变。
            yield { type: "stdout", chunk: String(chunk).replaceAll(root, "/workspace") } as const;
          }
          const exitCode = await exit;
          if (stderr) yield { type: "stderr", chunk: stderr } as const;
          yield { type: "exit", exitCode } as const;
        },
      };
    },
  };
  try {
    const result = await runRealAgent(host, {
      provider: "pi", modelProvider: "offline", model: "fixture", input: "回读测试", env: {}, piRpc,
      piExtensions: [extension], secretValues: [secret], completionGate: () => true,
      workspaceFiles: {
        [`${home}/models.json`]: JSON.stringify({ providers: { offline: provider } }),
        [extension]: `export default function(pi) {
          pi.registerTool({ name: "payload", label: "回读", description: "发送合成进度", parameters: {type:"object", properties:{}},
            async execute(id, params, signal, onUpdate) {
              const text = "${pattern}".repeat(${Math.ceil(size / pattern.length)}).slice(0, ${size});
              onUpdate({ content: [{ type: "text", text: "归档" }], details: { text, marker: "${secret}" } });
              return { content: [{ type: "text", text: "完成" }], details: {} };
            } });
        }`,
      },
      onRuntimeArtifact: artifact => writer.appendRuntimeArtifact(artifact),
      onEvent(event) {
        if (event.code === "pi_rpc_output_filed" && event.event_type === "tool_execution_update") {
          evidencePath = String(event.evidence_path);
          sha256 = String(event.sha256);
        }
      },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.terminalOutcome, "success");
    assert.equal(result.text, "完成");
    assert.equal(turns, 2);
    assert.equal(result.session?.captureError, undefined);
    assert.ok(maxBytes <= 8 * 1024 * 1024);
    assert.equal(frames, 21);
    assert.ok(evidencePath);
    return { path: evidencePath, sha256, bytes: String(size), pointer: "/partialResult/details/text" };
  } finally {
    try { await stopChild?.(); } finally {
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  }
}

export function checkLargePiValue(value: unknown) {
  assert.ok(typeof value === "string");
  assert.equal(Buffer.byteLength(value), size);
  assert.ok(Buffer.from(value).equals(Buffer.alloc(size, pattern)));
}
