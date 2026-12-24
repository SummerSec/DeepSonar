import { PRIVATE_CREDENTIAL_READER_SOURCE } from "./private-credential-reader.js";
import { shellQuote } from "./runtime-host.js";

/** 平台注入的受治理沙箱控制面 CLI 所在目录（仅含只读辅助脚本，不含任何凭据）。 */
export const DEEPSONAR_CONTROL_CLI_DIR = "/workspace/.deepsonar/bin";
/** 沙箱 PATH 可直接执行的受治理控制面 CLI 入口（POSIX sh 包装器，委托 Node 执行 .mjs）。 */
export const DEEPSONAR_CONTROL_CLI_PATH = `${DEEPSONAR_CONTROL_CLI_DIR}/deepsonar-ctl`;
/** 沙箱内独立的受治理控制面 CLI ESM 脚本路径（不依赖额外 npm 包或镜像重构建）。 */
export const DEEPSONAR_CONTROL_CLI_SCRIPT_PATH = `${DEEPSONAR_CONTROL_CLI_DIR}/deepsonar-ctl.mjs`;
/** 暴露给受治理 CLI 环境的只读路径指针（非凭据）。 */
export const DEEPSONAR_CONTROL_CLI_ENV = "DEEPSONAR_CONTROL_CLI";

/** POSIX 壳包装器：保证任意 Node 版本与 POSIX sh 下均可直接运行 `deepsonar-ctl`。 */
export const DEEPSONAR_CONTROL_CLI_SHIM_SOURCE =
  `#!/bin/sh\nexec node ${shellQuote(DEEPSONAR_CONTROL_CLI_SCRIPT_PATH)} "$@"\n`;

/** 当沙箱注入了 DEEPSONAR_CONTROL_CLI 时，安全前置其目录到子进程 PATH（不覆盖原 PATH）。 */
export function prependControlCliPath(command: string, env: Record<string, string>): string {
  if (!env[DEEPSONAR_CONTROL_CLI_ENV]) return command;
  return `PATH=${shellQuote(DEEPSONAR_CONTROL_CLI_DIR)}:"$PATH" ${command}`;
}

/**
 * 平台注入的零摩擦受治理控制面客户端（deepsonar-ctl）：
 * - 仅调用当前 Job 冻结注入的 HTTP Control API（DEEPSONAR_API_BASE_URL），绝不绕过或增加第二通道；
 * - 在本进程内存中通过受审计的 readPrivateCredential 读取 DEEPSONAR_CONTROL_TOKEN_FILE，永不打印或传参泄露 token；
 * - 自动生成规范 UUID Idempotency-Key，支持显式 --idempotency-key 用于原样传输恢复；
 * - 仅对 mark_job_done 设置 X-DeepSonar-Proposal-Revision（默认 0，支持 --revision <n>）；
 * - 严禁对 5xx/超时/未知效果自动重放 POST，失败时输出原 idempotency_key 与只读 receipt 查询命令。
 */
export const DEEPSONAR_CONTROL_CLI_SOURCE = `#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
${PRIVATE_CREDENTIAL_READER_SOURCE}

const OP_ID_RE = /^[a-z][a-z0-9_]{0,63}$/u;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const NON_NEG_INT_RE = /^\\d+$/u;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;

const USAGE = [
  'Usage: deepsonar-ctl <command> [options]',
  '  capabilities [--compact|--full]                 GET /agent/capabilities_list (default: --compact)',
  '  schema <operationId>                            GET /operations/<operationId>',
  '  op <operationId> [--json <json>|--file <path>|--stdin] [--idempotency-key <uuid>] [--revision <n>] [--timeout-ms <ms>]',
  '                                                  POST /operations/<operationId> (default payload: {})',
  '  receipt <operationId> <receiptKey>              GET /operations/<operationId>?receipt_key=<uuid>',
  'Notes: Reads token in-process from DEEPSONAR_CONTROL_TOKEN_FILE; never prints token; never auto-replays POST.',
].join('\\n') + '\\n';

function redactSecret(text, secret) {
  if (!secret || typeof text !== 'string') return String(text ?? '');
  return text.split(secret).join('[REDACTED]');
}

function validateBaseUrl(raw) {
  const trimmed = String(raw ?? '').trim().replace(/\\/+$/u, '');
  if (!trimmed) throw new Error('DEEPSONAR_API_BASE_URL is missing');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw new Error(\`DEEPSONAR_API_BASE_URL is invalid: \${error instanceof Error ? error.message : 'parse_error'}\`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('DEEPSONAR_API_BASE_URL must use http or https');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('DEEPSONAR_API_BASE_URL must not contain credentials, query, or hash');
  }
  if (!/\\/control\\/v1\\/jobs\\/[^/]+$/u.test(parsed.pathname)) {
    throw new Error('DEEPSONAR_API_BASE_URL must point to /control/v1/jobs/:jobId');
  }
  return trimmed;
}

function validateOperationId(value) {
  const op = String(value ?? '').trim();
  if (!OP_ID_RE.test(op)) throw new Error(\`invalid operationId: \${op || '(empty)'}\`);
  return op;
}

function validateUuid(value, label) {
  const id = String(value ?? '').trim();
  if (!UUID_RE.test(id)) throw new Error(\`invalid \${label}: must be a canonical UUID\`);
  return id;
}

function parseTimeoutMs(raw) {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  const text = String(raw).trim();
  if (!NON_NEG_INT_RE.test(text)) throw new Error('invalid --timeout-ms: must be a positive integer');
  const num = Number(text);
  if (!Number.isSafeInteger(num) || num < MIN_TIMEOUT_MS || num > MAX_TIMEOUT_MS) {
    throw new Error(\`invalid --timeout-ms: must be between \${MIN_TIMEOUT_MS} and \${MAX_TIMEOUT_MS}\`);
  }
  return num;
}

function readBoundedStdin(readStdinFn) {
  const raw = readStdinFn ? readStdinFn() : readFileSync(0, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') > MAX_PAYLOAD_BYTES) {
    throw new Error('payload exceeds 4 MiB limit');
  }
  return raw;
}

function parseJsonObject(raw, sourceLabel) {
  if (Buffer.byteLength(raw, 'utf8') > MAX_PAYLOAD_BYTES) {
    throw new Error(\`\${sourceLabel} exceeds 4 MiB limit\`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(\`invalid JSON in \${sourceLabel}: \${error instanceof Error ? error.message : 'parse_error'}\`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(\`\${sourceLabel} must be a JSON object\`);
  }
  return parsed;
}

function parseArgs(argv) {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    return { kind: 'help' };
  }
  if (subcommand === 'capabilities') {
    let view = 'compact';
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--compact') view = 'compact';
      else if (arg === '--full') view = 'full';
      else if (arg === '--timeout-ms') {
        if (i + 1 >= rest.length) throw new Error('--timeout-ms requires a value');
        timeoutMs = parseTimeoutMs(rest[++i]);
      } else {
        throw new Error(\`unknown argument for capabilities: \${arg}\`);
      }
    }
    return { kind: 'capabilities', view, timeoutMs };
  }
  if (subcommand === 'schema') {
    let opId;
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--timeout-ms') {
        if (i + 1 >= rest.length) throw new Error('--timeout-ms requires a value');
        timeoutMs = parseTimeoutMs(rest[++i]);
      } else if (arg.startsWith('-')) {
        throw new Error(\`unknown argument for schema: \${arg}\`);
      } else if (!opId) {
        opId = validateOperationId(arg);
      } else {
        throw new Error(\`unexpected extra argument for schema: \${arg}\`);
      }
    }
    if (!opId) throw new Error('schema requires <operationId>');
    return { kind: 'schema', operationId: opId, timeoutMs };
  }
  if (subcommand === 'receipt') {
    const positionals = [];
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--timeout-ms') {
        if (i + 1 >= rest.length) throw new Error('--timeout-ms requires a value');
        timeoutMs = parseTimeoutMs(rest[++i]);
      } else if (arg.startsWith('-')) {
        throw new Error(\`unknown argument for receipt: \${arg}\`);
      } else {
        positionals.push(arg);
      }
    }
    if (positionals.length !== 2) throw new Error('receipt requires <operationId> <receiptKey>');
    return {
      kind: 'receipt',
      operationId: validateOperationId(positionals[0]),
      receiptKey: validateUuid(positionals[1], 'receiptKey'),
      timeoutMs,
    };
  }
  if (subcommand === 'op') {
    let operationId;
    let jsonArg;
    let fileArg;
    let useStdin = false;
    let idempotencyKey;
    let revision;
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--json' || arg === '-d') {
        if (i + 1 >= rest.length) throw new Error(\`\${arg} requires a JSON string\`);
        jsonArg = rest[++i];
      } else if (arg === '--file' || arg === '-f') {
        if (i + 1 >= rest.length) throw new Error(\`\${arg} requires a file path\`);
        fileArg = rest[++i];
      } else if (arg === '--stdin') {
        useStdin = true;
      } else if (arg === '--idempotency-key' || arg === '-k') {
        if (i + 1 >= rest.length) throw new Error(\`\${arg} requires a UUID\`);
        idempotencyKey = validateUuid(rest[++i], '--idempotency-key');
      } else if (arg === '--revision' || arg === '-r') {
        if (i + 1 >= rest.length) throw new Error(\`\${arg} requires a non-negative integer\`);
        const rawRev = String(rest[++i]).trim();
        if (!NON_NEG_INT_RE.test(rawRev) || !Number.isSafeInteger(Number(rawRev))) {
          throw new Error('invalid --revision: must be a non-negative integer');
        }
        revision = rawRev;
      } else if (arg === '--timeout-ms') {
        if (i + 1 >= rest.length) throw new Error('--timeout-ms requires a value');
        timeoutMs = parseTimeoutMs(rest[++i]);
      } else if (arg.startsWith('-')) {
        throw new Error(\`unknown argument for op: \${arg}\`);
      } else if (!operationId) {
        operationId = validateOperationId(arg);
      } else {
        throw new Error(\`unexpected extra argument for op: \${arg}\`);
      }
    }
    if (!operationId) throw new Error('op requires <operationId>');
    const inputSources = [jsonArg !== undefined, fileArg !== undefined, useStdin].filter(Boolean).length;
    if (inputSources > 1) throw new Error('specify at most one of --json, --file, or --stdin');
    if (revision !== undefined && operationId !== 'mark_job_done') {
      throw new Error('--revision is only allowed for mark_job_done');
    }
    return {
      kind: 'op',
      operationId,
      jsonArg,
      fileArg,
      useStdin,
      idempotencyKey,
      revision: operationId === 'mark_job_done' ? (revision ?? '0') : undefined,
      timeoutMs,
    };
  }
  throw new Error(\`unknown subcommand: \${subcommand}\`);
}

function summarizeRepair(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    const repair = parsed && typeof parsed === 'object' ? parsed.repair : undefined;
    if (repair && typeof repair === 'object') {
      return {
        category: typeof repair.category === 'string' ? repair.category : undefined,
        code: typeof repair.code === 'string' ? repair.code : undefined,
        nextAction: typeof repair.next_action === 'string' ? repair.next_action : undefined,
      };
    }
  } catch {
    // Non-JSON error bodies still surface verbatim on stdout.
  }
  return null;
}

export async function runControlCli(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const readToken = deps.readToken ?? readPrivateCredential;
  const readFile = deps.readFile ?? ((p) => readFileSync(p, 'utf8'));
  const readStdin = deps.readStdin;
  const makeUuid = deps.randomUUID ?? randomUUID;
  const stdout = [];
  const stderr = [];
  const out = (text) => {
    stdout.push(text);
    if (deps.writeStdout) deps.writeStdout(text);
  };
  const err = (text) => {
    stderr.push(text);
    if (deps.writeStderr) deps.writeStderr(text);
  };

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    err(\`[deepsonar-ctl] \${error instanceof Error ? error.message : String(error)}\\n\${USAGE}\`);
    return { exitCode: 1, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  if (parsed.kind === 'help') {
    out(USAGE);
    return { exitCode: 0, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  let baseUrl;
  let token;
  try {
    baseUrl = validateBaseUrl(env.DEEPSONAR_API_BASE_URL);
    token = String(readToken(env.DEEPSONAR_CONTROL_TOKEN_FILE) ?? '').trim();
    if (!token) throw new Error('PRIVATE_CREDENTIAL_REJECTED');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    err(\`[deepsonar-ctl] \${redactSecret(msg, token)}\\n\`);
    return { exitCode: 1, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  let method = 'GET';
  let url = '';
  const headers = {
    accept: 'application/json',
    authorization: \`Bearer \${token}\`,
  };
  let body;
  let idempotencyKey;

  try {
    if (parsed.kind === 'capabilities') {
      url = \`\${baseUrl}/agent/capabilities_list\${parsed.view === 'compact' ? '?view=compact' : ''}\`;
    } else if (parsed.kind === 'schema') {
      url = \`\${baseUrl}/operations/\${encodeURIComponent(parsed.operationId)}\`;
    } else if (parsed.kind === 'receipt') {
      url = \`\${baseUrl}/operations/\${encodeURIComponent(parsed.operationId)}?receipt_key=\${encodeURIComponent(parsed.receiptKey)}\`;
    } else if (parsed.kind === 'op') {
      method = 'POST';
      url = \`\${baseUrl}/operations/\${encodeURIComponent(parsed.operationId)}\`;
      let payloadObj = {};
      if (parsed.jsonArg !== undefined) {
        payloadObj = parseJsonObject(parsed.jsonArg, '--json');
      } else if (parsed.fileArg !== undefined) {
        payloadObj = parseJsonObject(readFile(parsed.fileArg), \`--file (\${parsed.fileArg})\`);
      } else if (parsed.useStdin) {
        payloadObj = parseJsonObject(readBoundedStdin(readStdin), '--stdin');
      }
      body = JSON.stringify(payloadObj);
      if (Buffer.byteLength(body, 'utf8') > MAX_PAYLOAD_BYTES) {
        throw new Error('serialized JSON payload exceeds 4 MiB limit');
      }
      idempotencyKey = parsed.idempotencyKey ?? makeUuid();
      headers['content-type'] = 'application/json';
      headers['idempotency-key'] = idempotencyKey;
      if (parsed.operationId === 'mark_job_done') {
        headers['x-deepsonar-proposal-revision'] = parsed.revision ?? '0';
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    err(\`[deepsonar-ctl] \${redactSecret(msg, token)}\\n\`);
    return { exitCode: 1, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  let response;
  let responseText;
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(parsed.timeoutMs),
    });
    responseText = redactSecret(await response.text(), token);
  } catch (error) {
    const safeError = redactSecret(error instanceof Error ? error.message : String(error), token);
    const transportInfo = {
      ok: false,
      error: 'control_api_transport_error',
      detail: safeError,
      ...(parsed.kind === 'op'
        ? {
            operation: parsed.operationId,
            idempotency_key: idempotencyKey,
            ...(parsed.revision !== undefined ? { proposal_revision: Number(parsed.revision) } : {}),
            do_not_replay_with_new_key: true,
            receipt_command: \`deepsonar-ctl receipt \${parsed.operationId} \${idempotencyKey}\`,
          }
        : {}),
    };
    err(\`\${JSON.stringify(transportInfo)}\\n\`);
    return { exitCode: 3, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  if (responseText) {
    out(responseText.endsWith('\\n') ? responseText : \`\${responseText}\\n\`);
  }

  if (response.status >= 200 && response.status < 300) {
    return { exitCode: 0, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  if (response.status >= 400 && response.status < 500) {
    const repair = summarizeRepair(responseText);
    const metaParts = [
      \`status=\${response.status}\`,
      ...(parsed.kind === 'op' ? [\`operation=\${parsed.operationId}\`, \`idempotency_key=\${idempotencyKey}\`] : []),
      ...(parsed.kind === 'op' && parsed.revision !== undefined ? [\`proposal_revision=\${parsed.revision}\`] : []),
      ...(repair?.category ? [\`category=\${repair.category}\`] : []),
      ...(repair?.code ? [\`code=\${repair.code}\`] : []),
      ...(repair?.nextAction ? [\`next_action=\${repair.nextAction}\`] : []),
    ];
    err(\`[deepsonar-ctl] rejected \${metaParts.join(' ')}\\n\`);
    return { exitCode: 2, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  const serverError = {
    ok: false,
    error: 'control_api_server_error',
    status: response.status,
    ...(parsed.kind === 'op'
      ? {
          operation: parsed.operationId,
          idempotency_key: idempotencyKey,
          ...(parsed.revision !== undefined ? { proposal_revision: Number(parsed.revision) } : {}),
          do_not_replay_with_new_key: true,
          receipt_command: \`deepsonar-ctl receipt \${parsed.operationId} \${idempotencyKey}\`,
        }
      : {}),
  };
  err(\`\${JSON.stringify(serverError)}\\n\`);
  return { exitCode: 3, stdout: stdout.join(''), stderr: stderr.join('') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runControlCli(process.argv.slice(2), {
    writeStdout: (chunk) => process.stdout.write(chunk),
    writeStderr: (chunk) => process.stderr.write(chunk),
  }).then(
    (result) => {
      process.exitCode = result.exitCode;
    },
    (error) => {
      process.stderr.write(\`[deepsonar-ctl] unexpected_failure: \${error instanceof Error ? error.message : String(error)}\\n\`);
      process.exitCode = 1;
    },
  );
}
`;
