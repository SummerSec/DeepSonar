import assert from "node:assert/strict";
import { access, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_SHELL_OUTPUT_SPILL_CHARS,
  DEFAULT_SPILL_HEAD_CHARS,
  DEFAULT_SPILL_TAIL_CHARS,
  PI_SHELL_OUTPUT_SPILL_DIR,
  PI_SHELL_OUTPUT_SPILL_ENV,
  PI_SHELL_OUTPUT_SPILL_PATH,
  PI_SHELL_OUTPUT_SPILL_SOURCE,
} from "./pi-shell-output-spill.js";
import { runRealAgent } from "./runtime-agent.js";
import type { RuntimeHost } from "./runtime-host.js";

type SpillExtensionModule = {
  resolvePiShellOutputSpillChars: (env?: Record<string, string | undefined>) => number;
  createPiShellOutputSpillExtension: (
    env?: Record<string, string | undefined>,
    options?: {
      spillDir?: string;
      headChars?: number;
      tailChars?: number;
      nowFn?: () => number;
      fs?: {
        mkdirSync: (dir: string, opts?: { recursive?: boolean; mode?: number }) => void;
        writeFileSync: (file: string, data: string, opts?: { encoding: string; mode?: number }) => void;
        renameSync: (oldPath: string, newPath: string) => void;
        unlinkSync: (file: string) => void;
      };
    },
  ) => (pi: { on: (name: string, fn: (event: any) => any) => void }) => void;
};

async function loadSpillModule(): Promise<SpillExtensionModule> {
  const encoded = Buffer.from(PI_SHELL_OUTPUT_SPILL_SOURCE, "utf8").toString("base64");
  return (await import(`data:text/javascript;base64,${encoded}`)) as SpillExtensionModule;
}

function registerToolResultHandler(
  mod: SpillExtensionModule,
  env?: Record<string, string | undefined>,
  options?: Parameters<SpillExtensionModule["createPiShellOutputSpillExtension"]>[1],
): (event: any) => any {
  const handlers: Array<(event: any) => any> = [];
  const install = mod.createPiShellOutputSpillExtension(env, options);
  install({
    on: (name, fn) => {
      if (name === "tool_result") handlers.push(fn);
    },
  });
  assert.equal(handlers.length, 1);
  return handlers[0]!;
}

test("Pi shell output spill 阈值解析与默认值符合契约", async () => {
  const mod = await loadSpillModule();
  assert.equal(DEFAULT_SHELL_OUTPUT_SPILL_CHARS, 15_360);
  assert.equal(DEFAULT_SPILL_HEAD_CHARS, 6_000);
  assert.equal(DEFAULT_SPILL_TAIL_CHARS, 4_000);
  assert.equal(PI_SHELL_OUTPUT_SPILL_DIR, "/workspace/.deepsonar-tool-output");
  assert.equal(
    PI_SHELL_OUTPUT_SPILL_PATH,
    "/workspace/.deepsonar-home/.pi/agent/extensions/deepsonar-shell-output-spill.mjs",
  );

  assert.equal(mod.resolvePiShellOutputSpillChars({}), DEFAULT_SHELL_OUTPUT_SPILL_CHARS);
  assert.equal(mod.resolvePiShellOutputSpillChars({ [PI_SHELL_OUTPUT_SPILL_ENV]: "" }), DEFAULT_SHELL_OUTPUT_SPILL_CHARS);
  assert.equal(mod.resolvePiShellOutputSpillChars({ [PI_SHELL_OUTPUT_SPILL_ENV]: "0" }), DEFAULT_SHELL_OUTPUT_SPILL_CHARS);
  assert.equal(mod.resolvePiShellOutputSpillChars({ [PI_SHELL_OUTPUT_SPILL_ENV]: "-1" }), DEFAULT_SHELL_OUTPUT_SPILL_CHARS);
  assert.equal(mod.resolvePiShellOutputSpillChars({ [PI_SHELL_OUTPUT_SPILL_ENV]: "abc" }), DEFAULT_SHELL_OUTPUT_SPILL_CHARS);
  assert.equal(mod.resolvePiShellOutputSpillChars({ [PI_SHELL_OUTPUT_SPILL_ENV]: "20000" }), 20_000);
});

test("Pi shell output spill 对阈值内输出原样透传，并忽略非 shell 工具", async () => {
  const mod = await loadSpillModule();
  const spillDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-spill-pass-"));
  try {
    const onToolResult = registerToolResultHandler(mod, {}, { spillDir });

    // 恰好等于默认阈值 15,360 字符：原样透传，不落盘
    const exact = "a".repeat(DEFAULT_SHELL_OUTPUT_SPILL_CHARS);
    assert.equal(
      onToolResult({ toolName: "bash", content: [{ type: "text", text: exact }] }),
      undefined,
    );
    assert.equal(
      onToolResult({ toolName: "powershell", content: [{ type: "text", text: "short" }] }),
      undefined,
    );

    // 非 shell 工具即使超长也完全忽略
    const huge = "x".repeat(DEFAULT_SHELL_OUTPUT_SPILL_CHARS + 5_000);
    assert.equal(
      onToolResult({ toolName: "read", content: [{ type: "text", text: huge }] }),
      undefined,
    );
    assert.equal(
      onToolResult({ toolName: "grep", content: [{ type: "text", text: huge }] }),
      undefined,
    );

    assert.deepEqual(await readdir(spillDir), []);
  } finally {
    await rm(spillDir, { recursive: true, force: true });
  }
});

test("Pi shell output spill 超 15K 输出原子落盘且字节一致，并返回有界首尾与元信息", async () => {
  const mod = await loadSpillModule();
  const spillDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-spill-ok-"));
  try {
    const onToolResult = registerToolResultHandler(mod, {}, { spillDir, nowFn: () => 1700000000001 });
    const lines = Array.from({ length: 400 }, (_, i) => `line-${String(i + 1).padStart(4, "0")}: 中文输出-${"Z".repeat(40)}`);
    const raw = `${lines.join("\n")}\n`;
    assert.ok(raw.length > DEFAULT_SHELL_OUTPUT_SPILL_CHARS);
    const rawBytes = Buffer.byteLength(raw, "utf8");

    const imageBlock = { type: "image", mimeType: "image/png", data: "stub" };
    const result = onToolResult({
      toolName: "bash",
      content: [{ type: "text", text: raw }, imageBlock],
    });

    assert.ok(result && Array.isArray(result.content));
    assert.equal(result.content.length, 2, "必须保留非文本 block");
    assert.deepEqual(result.content[1], imageBlock);

    const returnedText = result.content[0].text as string;
    const expectedPath = path.join(spillDir, "shell-1-1700000000001.log");

    // 磁盘文件必须完整且字节一致，无残留临时文件
    const files = await readdir(spillDir);
    assert.deepEqual(files, ["shell-1-1700000000001.log"]);
    const diskBytes = await readFile(expectedPath);
    assert.deepEqual(diskBytes, Buffer.from(raw, "utf8"));

    // 返回文本有界，包含头部 6K、尾部 4K、落盘路径、字符数、字节数、行数及 sed/grep 提示
    assert.ok(returnedText.length < DEFAULT_SHELL_OUTPUT_SPILL_CHARS, `返回长度 ${returnedText.length} 应小于阈值`);
    assert.ok(returnedText.startsWith(raw.slice(0, DEFAULT_SPILL_HEAD_CHARS)));
    assert.ok(returnedText.endsWith(raw.slice(-DEFAULT_SPILL_TAIL_CHARS)));
    assert.ok(returnedText.includes(expectedPath));
    assert.ok(returnedText.includes(`${raw.length} 字符`));
    assert.ok(returnedText.includes(`${rawBytes} 字节`));
    assert.ok(returnedText.includes("400 行"));
    assert.match(returnedText, /sed -n/);
    assert.match(returnedText, /grep -n/);

    // powershell 工具与递增 seq 同样生效
    const psResult = onToolResult({
      toolName: "powershell",
      content: [{ type: "text", text: raw }],
    });
    assert.ok(psResult.content[0].text.includes(path.join(spillDir, "shell-2-1700000000001.log")));
  } finally {
    await rm(spillDir, { recursive: true, force: true });
  }
});

test("Pi shell output spill 落盘失败时不抛异常崩溃，且仍返回有界截断输出", async () => {
  const mod = await loadSpillModule();
  let unlinked = "";
  const onToolResult = registerToolResultHandler(
    mod,
    {},
    {
      spillDir: "/workspace/.deepsonar-tool-output",
      nowFn: () => 1700000000002,
      fs: {
        mkdirSync: () => {},
        writeFileSync: () => {
          throw new Error("ENOSPC: no space left on device");
        },
        renameSync: () => {
          throw new Error("should not be called");
        },
        unlinkSync: (file: string) => {
          unlinked = file;
        },
      },
    },
  );

  const raw = "H".repeat(DEFAULT_SPILL_HEAD_CHARS) + "M".repeat(20_000) + "T".repeat(DEFAULT_SPILL_TAIL_CHARS);
  const result = onToolResult({ toolName: "bash", content: [{ type: "text", text: raw }] });
  assert.ok(result && Array.isArray(result.content));
  const text = result.content[0].text as string;
  assert.ok(text.length < DEFAULT_SHELL_OUTPUT_SPILL_CHARS);
  assert.ok(text.startsWith("H".repeat(DEFAULT_SPILL_HEAD_CHARS)));
  assert.ok(text.endsWith("T".repeat(DEFAULT_SPILL_TAIL_CHARS)));
  assert.match(text, /落盘失败/);
  assert.ok(unlinked.includes("shell-1-1700000000002.log.tmp-"));
});

test("Pi shell output spill 自定义小阈值时按比例缩放首尾长度", async () => {
  const mod = await loadSpillModule();
  const spillDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-spill-small-"));
  try {
    const onToolResult = registerToolResultHandler(
      mod,
      { [PI_SHELL_OUTPUT_SPILL_ENV]: "1000" },
      { spillDir, nowFn: () => 1700000000003 },
    );
    const raw = "A".repeat(3000);
    const result = onToolResult({ toolName: "bash", content: [{ type: "text", text: raw }] });
    assert.ok(result && Array.isArray(result.content));
    const text = result.content[0].text as string;
    assert.ok(text.length < raw.length);
    assert.ok(text.includes("3000 字符"));
    assert.equal(await readFile(path.join(spillDir, "shell-1-1700000000003.log"), "utf8"), raw);
  } finally {
    await rm(spillDir, { recursive: true, force: true });
  }
});

test("Pi shell output spill 落盘前脱敏敏感凭据、收紧权限并在会话结束时清理", async () => {
  const mod = await loadSpillModule();
  let seenDirMode: number | undefined;
  let seenFileMode: number | undefined;
  let writtenText = "";
  const env = { DEEPSONAR_TEST_TOKEN: "synth-env-secret-value-99999" };
  const onToolResult = registerToolResultHandler(mod, env, {
    spillDir: "/workspace/.deepsonar-tool-output",
    nowFn: () => 1700000000099,
    fs: {
      mkdirSync: (_dir, opts) => { seenDirMode = opts?.mode; },
      writeFileSync: (_file, data, opts) => { writtenText = data; seenFileMode = opts?.mode; },
      renameSync: () => {},
      unlinkSync: () => {},
    },
  });

  const secretBearer = "synth-bearer-token-abcdef123";
  const secretApiKey = "synth_api_key_xyz987";
  const secretUrlPass = "synth-url-pass-456";
  const raw = [
    `Authorization: Bearer ${secretBearer}`,
    `api_key=${secretApiKey}`,
    `endpoint=https://demo:${secretUrlPass}@127.0.0.1:8443/v1`,
    `env_leak=${env.DEEPSONAR_TEST_TOKEN}`,
    "padding-".repeat(2500),
  ].join("\n");

  const result = onToolResult({ toolName: "bash", content: [{ type: "text", text: raw }] });
  const returned = result.content[0].text as string;
  assert.equal(seenDirMode, 0o700);
  assert.equal(seenFileMode, 0o600);
  for (const leak of [secretBearer, secretApiKey, secretUrlPass, env.DEEPSONAR_TEST_TOKEN]) {
    assert.equal(writtenText.includes(leak), false, `落盘内容不应保留敏感标记 ${leak}`);
    assert.equal(returned.includes(leak), false, `返回预览不应保留敏感标记 ${leak}`);
  }
  assert.match(writtenText, /\[REDACTED\]/);
  assert.match(returned, /已脱敏并截断/);
});

test("Pi shell output spill 真实临时目录写入脱敏、POSIX 0o700/0o600 权限与删除后零残留", async () => {
  const mod = await loadSpillModule();
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "deepsonar-spill-real-fs-"));
  const spillDir = path.join(tmpRoot, "spill");
  const env = { DEEPSONAR_TEST_TOKEN: "synth-real-fs-secret-11111" };
  try {
    const onToolResult = registerToolResultHandler(mod, env, {
      spillDir,
      nowFn: () => 1700000000123,
    });
    const secretBearer = "synth-real-bearer-22222";
    const secretApiKey = "synth_real_api_key_33333";
    const raw = [
      `Authorization: Bearer ${secretBearer}`,
      `api_key=${secretApiKey}`,
      `env_leak=${env.DEEPSONAR_TEST_TOKEN}`,
      "data-line-".repeat(2500),
    ].join("\n");

    const result = onToolResult({ toolName: "bash", content: [{ type: "text", text: raw }] });
    assert.ok(result && Array.isArray(result.content));
    const spillFile = path.join(spillDir, "shell-1-1700000000123.log");
    const diskText = await readFile(spillFile, "utf8");
    const returned = result.content[0].text as string;

    for (const secret of [secretBearer, secretApiKey, env.DEEPSONAR_TEST_TOKEN]) {
      assert.equal(diskText.includes(secret), false, `磁盘文件不得包含明文凭据 ${secret}`);
      assert.equal(returned.includes(secret), false, `返回文本不得包含明文凭据 ${secret}`);
    }
    assert.match(diskText, /\[REDACTED\]/);

    if (process.platform !== "win32") {
      const dirStat = await stat(spillDir);
      const fileStat = await stat(spillFile);
      assert.equal(dirStat.mode & 0o777, 0o700, "spill 目录必须为 POSIX 0o700");
      assert.equal(fileStat.mode & 0o777, 0o600, "spill 文件必须为 POSIX 0o600");
    }

    await rm(spillDir, { recursive: true, force: true });
    await assert.rejects(() => access(spillFile));
    await assert.rejects(() => access(spillDir));
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("runRealAgent 在非只读 Pi 会话上传并挂载 deepsonar-shell-output-spill 扩展", async () => {
  const uploaded = new Map<string, string>();
  const commands: string[] = [];
  const runCommands: string[] = [];
  const envs: Array<Record<string, string> | undefined> = [];
  const host = {
    run: async (command: string) => {
      runCommands.push(command);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    runAsync: async (command: string, options?: { env?: Record<string, string> }) => {
      commands.push(command);
      envs.push(options?.env);
      return {
        stdinClosed: false,
        write: async () => {},
        closeStdin: async () => {},
        kill: async () => {},
        async *[Symbol.asyncIterator]() {
          yield { type: "stdout" as const, chunk: `${JSON.stringify({ type: "agent_settled", result: "ok" })}\n` };
          yield { type: "exit" as const, exitCode: 0 };
        },
      };
    },
    uploadFile: async (content: string | Buffer, destPath: string) => {
      uploaded.set(destPath, String(content));
    },
    readWorkspaceFile: async () => Buffer.alloc(0),
    writeHumanInboxFile: async () => {},
  } as unknown as RuntimeHost;

  await runRealAgent(host, { provider: "pi", env: {}, input: "hi" });
  assert.ok(uploaded.has(PI_SHELL_OUTPUT_SPILL_PATH));
  assert.equal(envs[0]?.[PI_SHELL_OUTPUT_SPILL_ENV], String(DEFAULT_SHELL_OUTPUT_SPILL_CHARS));
  assert.match(commands[0] ?? "", new RegExp(`-e '${PI_SHELL_OUTPUT_SPILL_PATH.replaceAll(".", "\\.")}'`));
  assert.ok(
    runCommands.some((cmd) => cmd.includes("rm -rf --") && cmd.includes(PI_SHELL_OUTPUT_SPILL_DIR)),
    "非只读 Pi 会话结束时应清理 shell output spill 目录",
  );

  // 只读会话不上传也不挂载
  uploaded.clear();
  commands.length = 0;
  envs.length = 0;
  await runRealAgent(host, { provider: "pi", readOnlyConversation: true, env: {}, input: "hi" });
  assert.equal(uploaded.has(PI_SHELL_OUTPUT_SPILL_PATH), false);
  assert.equal(envs[0]?.[PI_SHELL_OUTPUT_SPILL_ENV], undefined);
  assert.doesNotMatch(commands[0] ?? "", /deepsonar-shell-output-spill\.mjs/);
});
