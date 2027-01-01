import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEEPSONAR_CONTROL_CLI_DIR,
  DEEPSONAR_CONTROL_CLI_ENV,
  DEEPSONAR_CONTROL_CLI_PATH,
  DEEPSONAR_CONTROL_CLI_SCRIPT_PATH,
  DEEPSONAR_CONTROL_CLI_SHIM_SOURCE,
  DEEPSONAR_CONTROL_CLI_SOURCE,
  prependControlCliPath,
} from "./control-cli.js";
import { runRealAgent } from "./runtime-agent.js";
import type { RuntimeHost, RuntimeProcess, RuntimeProcessChunk } from "./runtime-host.js";

type ControlCliRunner = (
  argv: string[],
  deps?: {
    env?: Record<string, string | undefined>;
    fetch?: typeof fetch;
    readToken?: (file: string | undefined) => string;
    readFile?: (filePath: string) => string;
    readStdin?: () => string;
    randomUUID?: () => string;
  },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

async function loadControlCliModule(): Promise<{ runControlCli: ControlCliRunner }> {
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(DEEPSONAR_CONTROL_CLI_SOURCE, "utf8").toString("base64")}`
  );
  return mod as { runControlCli: ControlCliRunner };
}

function startMockControlServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("mock control server address unavailable"));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/control/v1/jobs/11111111-1111-4111-8111-111111111111`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test("deepsonar-ctl 支持 capabilities / schema / op (--json/--file/--stdin/空载荷) 与 receipt 查询，严格携带鉴权与幂等头", async () => {
  const { runControlCli } = await loadControlCliModule();
  const token = "ctl-secret-token-9f8e7d6c5b";
  const tokenFile = "/workspace/.deepsonar-credentials-11111111-1111-4111-8111-111111111111/control-token";
  const observed: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }> = [];

  const server = await startMockControlServer((req, body, res) => {
    observed.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: false, error: "unauthorized" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true, url: req.url, echoed_body: body ? JSON.parse(body) : null }));
  });

  try {
    const env = {
      DEEPSONAR_API_BASE_URL: server.baseUrl,
      DEEPSONAR_CONTROL_TOKEN_FILE: tokenFile,
    };
    const deps = {
      env,
      readToken: (file: string | undefined) => {
        assert.equal(file, tokenFile);
        return token;
      },
      readFile: (p: string) => {
        assert.equal(p, "/workspace/payload.json");
        return JSON.stringify({ title: "来自文件", description: "通过 --file 传递的完整 JSON 载荷内容。" });
      },
      readStdin: () => JSON.stringify({ message: "stdin 进度", percent: 50 }),
    };

    // 1. capabilities 默认 compact，--full 拉完整目录
    const capCompact = await runControlCli(["capabilities"], deps);
    assert.equal(capCompact.exitCode, 0);
    assert.match(observed.at(-1)!.url, /\/agent\/capabilities_list\?view=compact$/);

    const capFull = await runControlCli(["capabilities", "--full"], deps);
    assert.equal(capFull.exitCode, 0);
    assert.match(observed.at(-1)!.url, /\/agent\/capabilities_list$/);

    // 2. schema 查询单操作完整定义
    const schemaRes = await runControlCli(["schema", "emit_fact"], deps);
    assert.equal(schemaRes.exitCode, 0);
    assert.match(observed.at(-1)!.url, /\/operations\/emit_fact$/);

    // 3. op 无载荷默认发送 {}（适合 list_available_roles 等只读查询）
    const emptyOp = await runControlCli(["op", "list_available_roles"], deps);
    assert.equal(emptyOp.exitCode, 0);
    assert.equal(observed.at(-1)!.method, "POST");
    assert.equal(observed.at(-1)!.body, "{}");
    assert.match(String(observed.at(-1)!.headers["idempotency-key"]), /^[0-9a-f-]{36}$/i);
    assert.equal(observed.at(-1)!.headers["x-deepsonar-proposal-revision"], undefined);

    // 4. op --json / --file / --stdin
    const jsonOp = await runControlCli(["op", "emit_progress", "--json", '{"message":"开始扫描","percent":10}'], deps);
    assert.equal(jsonOp.exitCode, 0);
    assert.equal(JSON.parse(observed.at(-1)!.body).percent, 10);

    const fileOp = await runControlCli(["op", "emit_fact", "--file", "/workspace/payload.json"], deps);
    assert.equal(fileOp.exitCode, 0);
    assert.equal(JSON.parse(observed.at(-1)!.body).title, "来自文件");

    const stdinOp = await runControlCli(["op", "emit_progress", "--stdin"], deps);
    assert.equal(stdinOp.exitCode, 0);
    assert.equal(JSON.parse(observed.at(-1)!.body).percent, 50);

    // 5. receipt 只读查询
    const receiptKey = randomUUID();
    const receiptRes = await runControlCli(["receipt", "mark_job_done", receiptKey], deps);
    assert.equal(receiptRes.exitCode, 0);
    assert.equal(observed.at(-1)!.method, "GET");
    assert.equal(observed.at(-1)!.url, `/control/v1/jobs/11111111-1111-4111-8111-111111111111/operations/mark_job_done?receipt_key=${receiptKey}`);
  } finally {
    await server.close();
  }
});

test("deepsonar-ctl 发送 4 MiB 请求并提取 413 修正提示，多 1 字节时本地拒绝", async () => {
  const { runControlCli } = await loadControlCliModule();
  const max = 4 * 1024 * 1024;
  const nextAction = "缩短内联 payload、改用 payload_file 或拆分事件，修正后用新的 Idempotency-Key 重新提交。";
  const code = "CONTROL_BODY_TOO_LARGE";
  const requests: number[] = [];
  const server = await startMockControlServer((_req, body, res) => {
    requests.push(Buffer.byteLength(body));
    res.writeHead(413, { "content-type": "application/json" });
    res.end(JSON.stringify({
      accepted: false, error_code: code, retryable: false, note: nextAction,
      repair: { category: "model_correctable", code, next_action: nextAction },
    }));
  });
  try {
    const send = (bytes: number) => runControlCli(["op", "emit_fact", "--stdin"], {
      env: { DEEPSONAR_API_BASE_URL: server.baseUrl },
      readToken: () => randomUUID(),
      readStdin: () => JSON.stringify({ description: "x".repeat(bytes - Buffer.byteLength('{"description":""}')) }),
    });
    const rejected = await send(max);
    assert.equal(rejected.exitCode, 2);
    assert.equal(JSON.parse(rejected.stdout).repair.next_action, nextAction);
    assert.match(rejected.stderr, /status=413 .*category=model_correctable code=CONTROL_BODY_TOO_LARGE/);
    assert.ok(rejected.stderr.includes(`next_action=${nextAction.replaceAll(" ", "_")}`));
    const local = await send(max + 1);
    assert.equal(local.exitCode, 1);
    assert.match(local.stderr, /error=payload_too_large/);
    assert.deepEqual(requests, [max]);
  } finally {
    await server.close();
  }
});

test("deepsonar-ctl 完整闭环：mark_job_done 首次 revision=0 被拒 → 读取 RepairFeedback → 换新 key + revision=1 修正后被接受", async () => {
  const { runControlCli } = await loadControlCliModule();
  const token = "ctl-repair-loop-secret-777";
  const tokenFile = "/workspace/.deepsonar-credentials-11111111-1111-4111-8111-111111111111/control-token";
  const seenKeys = new Set<string>();

  const server = await startMockControlServer((req, body, res) => {
    const rev = req.headers["x-deepsonar-proposal-revision"];
    const key = String(req.headers["idempotency-key"] ?? "");
    const payload = JSON.parse(body) as { summary?: string };
    seenKeys.add(key);

    if (rev === "0" && (!payload.summary || payload.summary.length < 8)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({
        accepted: false,
        repair: {
          category: "model_correctable",
          code: "invalid_done_summary",
          next_action: "provide_summary_at_least_8_chars_and_retry_with_revision_1",
        },
        note: "修正 summary 后携带新 Idempotency-Key 与 X-DeepSonar-Proposal-Revision: 1 重提。",
      }));
      return;
    }
    if (rev === "1" && payload.summary && payload.summary.length >= 8) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true, receipt_status: "persisted_deferred", proposal_revision: 1 }));
      return;
    }
    res.writeHead(409, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: false, error: "unexpected_revision" }));
  });

  try {
    const deps = {
      env: {
        DEEPSONAR_API_BASE_URL: server.baseUrl,
        DEEPSONAR_CONTROL_TOKEN_FILE: tokenFile,
      },
      readToken: () => token,
    };

    // 第 1 次提交（默认 revision=0）触发可修正拒绝（exit 2）并透出 RepairFeedback
    const rejected = await runControlCli(["op", "mark_job_done", "--json", '{"summary":"太短"}'], deps);
    assert.equal(rejected.exitCode, 2);
    const rejectedJson = JSON.parse(rejected.stdout) as { accepted: boolean; repair: { category: string; code: string } };
    assert.equal(rejectedJson.accepted, false);
    assert.equal(rejectedJson.repair.category, "model_correctable");
    assert.match(rejected.stderr, /category=model_correctable/);
    assert.match(rejected.stderr, /proposal_revision=0/);

    // 按反馈修正后使用 --revision 1 与自动生成的新 Idempotency-Key 重提并被接受（exit 0）
    const accepted = await runControlCli(
      ["op", "mark_job_done", "--revision", "1", "--json", '{"summary":"已完成全量接口排查并提交新增事实证据。"}'],
      deps,
    );
    assert.equal(accepted.exitCode, 0);
    const acceptedJson = JSON.parse(accepted.stdout) as { accepted: boolean; proposal_revision: number };
    assert.equal(acceptedJson.accepted, true);
    assert.equal(acceptedJson.proposal_revision, 1);
    assert.equal(seenKeys.size, 2, "可修正拒绝后的重提必须使用新 Idempotency-Key");
  } finally {
    await server.close();
  }
});

test("deepsonar-ctl 对 5xx/传输超时严禁自动重放 POST，并永不泄露 token 且对非法参数 fail closed", async () => {
  const { runControlCli } = await loadControlCliModule();
  const token = "super-secret-ctl-token-never-leak";
  const tokenFile = "/workspace/.deepsonar-credentials-11111111-1111-4111-8111-111111111111/control-token";
  let postCount = 0;

  const server = await startMockControlServer((_req, _body, res) => {
    postCount += 1;
    // 故意在错误响应体中回显 token，验证客户端输出层二次脱敏防线
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `upstream unavailable echo=${token}` }));
  });

  try {
    const fixedKey = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const deps = {
      env: {
        DEEPSONAR_API_BASE_URL: server.baseUrl,
        DEEPSONAR_CONTROL_TOKEN_FILE: tokenFile,
      },
      readToken: () => token,
      randomUUID: () => fixedKey,
    };

    const serverErr = await runControlCli(["op", "request_shared_asset", "--json", '{"version_id":"11111111-1111-4111-8111-111111111111"}'], deps);
    assert.equal(serverErr.exitCode, 3);
    assert.equal(postCount, 1, "5xx 响应严禁自动重放 POST");
    assert.doesNotMatch(serverErr.stdout, new RegExp(token));
    assert.doesNotMatch(serverErr.stderr, new RegExp(token));
    const errPayload = JSON.parse(serverErr.stderr) as {
      do_not_replay_with_new_key: boolean;
      idempotency_key: string;
      receipt_command: string;
    };
    assert.equal(errPayload.do_not_replay_with_new_key, true);
    assert.equal(errPayload.idempotency_key, fixedKey);
    assert.equal(errPayload.receipt_command, `deepsonar-ctl receipt request_shared_asset ${fixedKey}`);

    // 网络传输失败同样不重放且给出 receipt 引导
    const netErr = await runControlCli(["op", "emit_fact", "--json", '{"title":"ok","description":"enough text here"}'], {
      ...deps,
      fetch: async () => { throw new Error(`socket hang up secret=${token}`); },
    });
    assert.equal(netErr.exitCode, 3);
    assert.doesNotMatch(netErr.stderr, new RegExp(token));
    assert.match(netErr.stderr, /control_api_transport_error/);
    assert.match(netErr.stderr, /deepsonar-ctl receipt emit_fact/);

    // 非法参数与非 mark_job_done 的 --revision 必须 fail closed（不发任何 HTTP）
    const beforeInvalid = postCount;
    assert.equal((await runControlCli(["op", "emit_fact", "--revision", "0"], deps)).exitCode, 1);
    assert.equal((await runControlCli(["op", "../admin"], deps)).exitCode, 1);
    assert.equal((await runControlCli(["op", "emit_fact", "--idempotency-key", "not-a-uuid"], deps)).exitCode, 1);
    assert.equal((await runControlCli(["op", "emit_fact", "--json", "[]"], deps)).exitCode, 1);
    assert.equal((await runControlCli(["receipt", "mark_job_done", "bad-uuid"], deps)).exitCode, 1);
    assert.equal(
      (await runControlCli(["capabilities"], {
        env: { DEEPSONAR_API_BASE_URL: "http://127.0.0.1:3100/api/admin", DEEPSONAR_CONTROL_TOKEN_FILE: tokenFile },
        readToken: () => token,
      })).exitCode,
      1,
      "禁止非 /control/v1/jobs/:jobId 管理面地址",
    );
    assert.equal(postCount, beforeInvalid);

    // 真实默认 readPrivateCredential 在非法凭据路径下 fail closed
    const badCred = await runControlCli(["capabilities"], {
      env: { DEEPSONAR_API_BASE_URL: server.baseUrl, DEEPSONAR_CONTROL_TOKEN_FILE: "/tmp/forged-token" },
    });
    assert.equal(badCred.exitCode, 1);
    assert.match(badCred.stderr, /error=token_read_failed/);
    assert.match(badCred.stderr, /PRIVATE_CREDENTIAL_REJECTED/);
  } finally {
    await server.close();
  }
});

test("deepsonar-ctl 最小化固定错误诊断与通用凭据模式脱敏：绝不回显原始异常自由文本或第三方凭据", async () => {
  const { runControlCli } = await loadControlCliModule();
  const token = "active-control-token-xyz-123";
  const tokenFile = "/workspace/.deepsonar-credentials-11111111-1111-4111-8111-111111111111/control-token";
  const server = await startMockControlServer((_req, _body, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      idempotency_key: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      max_tokens: 4096,
      type: "object",
      leaked_header: "Authorization: Bearer foreign_bearer_12345",
      leaked_basic: "Authorization: Basic dXNlcjpwYXNz",
      leaked_cookie: "Cookie: sid=foreign_cookie_678; csrf=foreign_csrf_901",
      leaked_kv: 'api_key=foreign_key_999 password="foreign_pass_111" secret=foreign_sec_222',
      leaked_pem: "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSi\n-----END PRIVATE KEY-----",
      leaked_active: token,
    }));
  });

  try {
    const baseDeps = {
      env: { DEEPSONAR_API_BASE_URL: server.baseUrl, DEEPSONAR_CONTROL_TOKEN_FILE: tokenFile },
      readToken: () => token,
    };

    // 1. 响应体脱敏：除当前控制 token 外，第三方 Bearer/Basic/Cookie/密钥键值/PEM 私钥均被脱敏且保持合法 JSON
    const res = await runControlCli(["capabilities"], baseDeps);
    assert.equal(res.exitCode, 0);
    const parsedOut = JSON.parse(res.stdout) as Record<string, unknown>;
    assert.equal(parsedOut.ok, true);
    assert.equal(parsedOut.max_tokens, 4096);
    assert.equal(parsedOut.type, "object");
    for (const secretText of [
      token,
      "foreign_bearer_12345",
      "dXNlcjpwYXNz",
      "foreign_cookie_678",
      "foreign_csrf_901",
      "foreign_key_999",
      "foreign_pass_111",
      "foreign_sec_222",
      "MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSi",
    ]) {
      assert.ok(!res.stdout.includes(secretText), `响应输出未脱敏: ${secretText}`);
    }

    // 2. 合成异常自由文本严禁进入 stdout/stderr，统一映射为固定可信诊断码
    const tokenErr = await runControlCli(["capabilities"], {
      env: baseDeps.env,
      readToken: () => { throw new Error("EACCES /root/vault raw_token_read_free_text_leak_1"); },
    });
    assert.equal(tokenErr.exitCode, 1);
    assert.match(tokenErr.stderr, /error=token_read_failed/);
    assert.doesNotMatch(tokenErr.stdout + tokenErr.stderr, /raw_token_read_free_text_leak_1|EACCES|\/root\/vault/);

    const urlErr = await runControlCli(["capabilities"], {
      env: { DEEPSONAR_API_BASE_URL: "not-a-url://raw_url_free_text_leak_2", DEEPSONAR_CONTROL_TOKEN_FILE: tokenFile },
      readToken: () => token,
    });
    assert.equal(urlErr.exitCode, 1);
    assert.match(urlErr.stderr, /error=invalid_base_url/);
    assert.doesNotMatch(urlErr.stdout + urlErr.stderr, /raw_url_free_text_leak_2/);

    const fileErr = await runControlCli(["op", "emit_fact", "--file", "/secret/path/raw_path_leak_3.json"], {
      ...baseDeps,
      readFile: () => { throw new Error("ENOENT: /secret/path/raw_path_leak_3.json raw_fs_err_leak_3"); },
    });
    assert.equal(fileErr.exitCode, 1);
    assert.match(fileErr.stderr, /error=payload_read_failed/);
    assert.doesNotMatch(fileErr.stdout + fileErr.stderr, /raw_path_leak_3|raw_fs_err_leak_3|ENOENT/);

    const jsonErr = await runControlCli(["op", "emit_fact", "--json", '{"secret":"raw_json_snippet_leak_4"'], baseDeps);
    assert.equal(jsonErr.exitCode, 1);
    assert.match(jsonErr.stderr, /error=invalid_json_input/);
    assert.doesNotMatch(jsonErr.stdout + jsonErr.stderr, /raw_json_snippet_leak_4/);

    const argErr = await runControlCli(["op", "emit_fact", "--unknown-flag-raw_arg_leak_5"], baseDeps);
    assert.equal(argErr.exitCode, 1);
    assert.match(argErr.stderr, /error=invalid_arguments/);
    assert.doesNotMatch(argErr.stdout + argErr.stderr, /raw_arg_leak_5/);

    const transportErr = await runControlCli(["op", "emit_fact", "--json", '{"title":"ok"}'], {
      ...baseDeps,
      fetch: async () => { throw new Error("ECONNRESET internal-host.local raw_transport_free_text_leak_6"); },
    });
    assert.equal(transportErr.exitCode, 3);
    const transportJson = JSON.parse(transportErr.stderr) as { error: string; diagnostic_code: string; detail?: string };
    assert.equal(transportJson.error, "control_api_transport_error");
    assert.equal(transportJson.diagnostic_code, "transport_error");
    assert.equal(transportJson.detail, undefined);
    assert.doesNotMatch(transportErr.stdout + transportErr.stderr, /raw_transport_free_text_leak_6|internal-host\.local/);

    const timeoutErr = await runControlCli(["op", "emit_fact", "--json", '{"title":"ok"}'], {
      ...baseDeps,
      fetch: async () => {
        const err = new Error("aborted raw_timeout_leak_7");
        err.name = "TimeoutError";
        throw err;
      },
    });
    assert.equal(timeoutErr.exitCode, 3);
    const timeoutJson = JSON.parse(timeoutErr.stderr) as { diagnostic_code: string };
    assert.equal(timeoutJson.diagnostic_code, "transport_timeout");
    assert.doesNotMatch(timeoutErr.stdout + timeoutErr.stderr, /raw_timeout_leak_7/);

    assert.doesNotMatch(DEEPSONAR_CONTROL_CLI_SOURCE, /unexpected_failure:\s*\$\{/);
    assert.match(DEEPSONAR_CONTROL_CLI_SOURCE, /error=unexpected_cli_error/);
  } finally {
    await server.close();
  }
});

test("deepsonar-ctl Linux 子进程真实通过 readPrivateCredential 读取 0700/0600 私有令牌并访问 Control API", { skip: process.platform !== "linux" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "deepsonar-ctl-linux-"));
  const credDir = path.join(root, `.deepsonar-credentials-${randomUUID()}`);
  const tokenFile = path.join(credDir, "control-token");
  const scriptPath = path.join(root, "deepsonar-ctl.mjs");
  const token = "linux-real-subproc-secret-999";
  const server = await startMockControlServer((req, _body, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end('{"error":"unauthorized"}');
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, operations: ["mark_job_done"] }));
  });
  try {
    await mkdir(credDir, { mode: 0o700 });
    await chmod(credDir, 0o700);
    await writeFile(tokenFile, token, { mode: 0o600 });
    await chmod(tokenFile, 0o600);
    await writeFile(scriptPath, DEEPSONAR_CONTROL_CLI_SOURCE, { mode: 0o755 });

    const output = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        [scriptPath, "capabilities"],
        {
          env: {
            PATH: process.env.PATH,
            DEEPSONAR_API_BASE_URL: server.baseUrl,
            DEEPSONAR_CONTROL_TOKEN_FILE: tokenFile,
          },
        },
        (error, stdout, stderr) => {
          if (error) reject(Object.assign(error, { stdout, stderr }));
          else resolve({ stdout, stderr });
        },
      );
    });
    assert.equal(JSON.parse(output.stdout).ok, true);
    assert.doesNotMatch(output.stdout + output.stderr, new RegExp(token));
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("runRealAgent 在授权控制 API Job 中自动物化 deepsonar-ctl 并前置 PATH，只读会话禁止物化", async () => {
  assert.equal(prependControlCliPath("pi --mode rpc", {}), "pi --mode rpc");
  assert.equal(
    prependControlCliPath("pi --mode rpc", { [DEEPSONAR_CONTROL_CLI_ENV]: DEEPSONAR_CONTROL_CLI_PATH }),
    `PATH='${DEEPSONAR_CONTROL_CLI_DIR}':"$PATH" pi --mode rpc`,
  );
  assert.match(DEEPSONAR_CONTROL_CLI_SHIM_SOURCE, /deepsonar-ctl\.mjs/);

  const uploaded = new Map<string, string>();
  const runCommands: string[] = [];
  let launchedCommand = "";
  let launchedEnv: Record<string, string> = {};
  const sessionId = randomUUID();
  const sessionFile = `/workspace/.deepsonar-home/.pi/agent/sessions/--workspace--/${sessionId}.jsonl`;

  const host = {
    async run(command: string) {
      runCommands.push(command);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async uploadFile(content: string | Buffer, destPath: string) {
      uploaded.set(destPath, typeof content === "string" ? content : content.toString("utf8"));
    },
    async runAsync(command: string, options?: { env?: Record<string, string> }) {
      launchedCommand = command;
      launchedEnv = options?.env ?? {};
      const events: RuntimeProcessChunk[] = [];
      let notify: (() => void) | null = null;
      let done = false;
      let closed = false;
      const push = (item: RuntimeProcessChunk) => {
        events.push(item);
        notify?.();
        notify = null;
      };
      const proc: RuntimeProcess = {
        get stdinClosed() { return closed; },
        async write(data: string) {
          for (const line of data.split("\n").filter(Boolean)) {
            const msg = JSON.parse(line) as { id?: string; type?: string };
            if (msg.type === "get_state") {
              push({
                type: "stdout",
                chunk: `${JSON.stringify({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionId, sessionFile } })}\n`,
              });
            } else if (msg.type === "prompt") {
              push({
                type: "stdout",
                chunk: `${JSON.stringify({ type: "response", id: msg.id, command: "prompt", success: true, data: { disposition: "started" } })}\n`,
              });
              push({ type: "stdout", chunk: `${JSON.stringify({ type: "agent_start" })}\n` });
              push({
                type: "stdout",
                chunk: `${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } })}\n`,
              });
              push({ type: "stdout", chunk: `${JSON.stringify({ type: "agent_settled" })}\n` });
              push({ type: "exit", exitCode: 0 });
              done = true;
            }
          }
        },
        async closeStdin() {
          closed = true;
        },
        async kill() {
          done = true;
          notify?.();
        },
        async *[Symbol.asyncIterator]() {
          while (!done || events.length > 0) {
            if (events.length === 0) {
              await new Promise<void>((resolve) => { notify = resolve; });
            }
            while (events.length > 0) {
              yield events.shift()!;
            }
          }
        },
      };
      return proc;
    },
  } as unknown as RuntimeHost;

  const credTokenFile = `/workspace/.deepsonar-credentials-${randomUUID()}/control-token`;
  await runRealAgent(host, {
    provider: "pi",
    env: {
      DEEPSONAR_API_BASE_URL: "http://deepsonar-gateway-proxy:3100/control/v1/jobs/11111111-1111-4111-8111-111111111111",
      DEEPSONAR_CONTROL_TOKEN_FILE: credTokenFile,
    },
    input: "test control cli materialization",
    completionGate: () => true,
  });

  assert.ok(uploaded.has(DEEPSONAR_CONTROL_CLI_SCRIPT_PATH), "应物化 deepsonar-ctl.mjs");
  assert.ok(uploaded.has(DEEPSONAR_CONTROL_CLI_PATH), "应物化 deepsonar-ctl 可执行入口");
  assert.equal(launchedEnv[DEEPSONAR_CONTROL_CLI_ENV], DEEPSONAR_CONTROL_CLI_PATH);
  assert.ok(launchedCommand.startsWith(`PATH='${DEEPSONAR_CONTROL_CLI_DIR}':"$PATH" pi --mode rpc`), launchedCommand);
  assert.ok(runCommands.some((cmd) => cmd.includes("chmod 0755") && cmd.includes(DEEPSONAR_CONTROL_CLI_PATH)));

  // 只读会话不得物化 deepsonar-ctl
  uploaded.clear();
  runCommands.length = 0;
  launchedCommand = "";
  launchedEnv = {};
  await runRealAgent(host, {
    provider: "pi",
    readOnlyConversation: true,
    env: {
      DEEPSONAR_API_BASE_URL: "http://deepsonar-gateway-proxy:3100/control/v1/jobs/11111111-1111-4111-8111-111111111111",
      DEEPSONAR_CONTROL_TOKEN_FILE: credTokenFile,
    },
    input: "read-only probe",
  });
  assert.equal(uploaded.has(DEEPSONAR_CONTROL_CLI_SCRIPT_PATH), false, "readOnlyConversation 不得物化 deepsonar-ctl");
  assert.equal(uploaded.has(DEEPSONAR_CONTROL_CLI_PATH), false);
  assert.equal(launchedEnv[DEEPSONAR_CONTROL_CLI_ENV], undefined);
  assert.match(launchedCommand, /^pi --mode rpc /);
});
