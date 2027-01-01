import { CONTROL_REQUEST_BODY_MAX_BYTES } from "@deepsonar/shared-types";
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
 * - 在本进程内存中通过受审计的 readPrivateCredential 读取 DEEPSONAR_CONTROL_TOKEN_FILE，采用最小化固定错误码输出并对当前令牌与常见凭据模式脱敏（不直接回显原始异常文本或堆栈）；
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
const MAX_PAYLOAD_BYTES = ${CONTROL_REQUEST_BODY_MAX_BYTES};
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;
const REDACTED = '[REDACTED]';

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const QUOTED_JSON_CRED_RE =
  /((?:\\\\?["'])([A-Za-z0-9_-]*(?:api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|csrf[-_]?token|client[-_]?secret|private[-_]?key|secret[-_]?key|password|passwd|secret|credential|authorization|cookie))(?:\\\\?["'])\\s*:\\s*(?:\\\\?["']))([^"'\\\\]*)(?=\\\\?["'])/giu;
const QUOTED_ASSIGN_CRED_RE =
  /((?:api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|csrf[-_]?token|client[-_]?secret|private[-_]?key|secret[-_]?key|password|passwd|secret|credential|authorization|cookie)\\s*(?:=|:)\\s*\\\\?["'])([^"'\\\\]*)(?=\\\\?["'])/giu;
const AUTH_HEADER_CRED_RE =
  /((?:^|[^A-Za-z0-9_-])authorization\\s*[:=]\\s*(?:(?:Bearer|Basic|Token|Digest|ApiKey)\\s+)?)([^\\s"'\\\\,;}\\])<>\`&]+)/giu;
const COOKIE_HEADER_CRED_RE =
  /((?:^|[^A-Za-z0-9_-])(?:set-)?cookie\\s*[:=]\\s*)([^\\r\\n"'\\\\}\\])<>]+)/giu;
const UNQUOTED_ASSIGN_CRED_RE =
  /((?:^|[^A-Za-z0-9_-])(?:[A-Za-z0-9_-]*(?:api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|csrf[-_]?token|client[-_]?secret|private[-_]?key|secret[-_]?key|password|passwd|secret|credential))\\s*[:=]\\s*(?:(?:Bearer|Basic)\\s+)?)([^\\s"'\\\\,;}\\])<>\`&]+)/giu;
const STANDALONE_BEARER_RE = /(\\bBearer\\s+)([A-Za-z0-9._~+/=-]{8,})/giu;
const TRIVIAL_VALUE_RE = /^(?:true|false|null|undefined|none|n\\/a|ok|yes|no|string|object|boolean|number|integer|array)$/iu;

class ControlCliError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const USAGE = [
  'Usage: deepsonar-ctl <command> [options]',
  '  capabilities [--compact|--full]                 GET /agent/capabilities_list (default: --compact)',
  '  schema <operationId>                            GET /operations/<operationId>',
  '  op <operationId> [--json <json>|--file <path>|--stdin] [--idempotency-key <uuid>] [--revision <n>] [--timeout-ms <ms>]',
  '                                                  POST /operations/<operationId> (default payload: {})',
  '  receipt <operationId> <receiptKey>              GET /operations/<operationId>?receipt_key=<uuid>',
  'Notes: Reads token in-process from DEEPSONAR_CONTROL_TOKEN_FILE; emits minimal error codes and redacts known token/common credential patterns; never auto-replays POST.',
].join('\\n') + '\\n';

function isRedactedOrTrivial(value) {
  const trimmed = String(value ?? '').trim();
  return !trimmed
    || trimmed === REDACTED
    || trimmed.startsWith('[REDACTED')
    || trimmed.startsWith('[已保存密钥')
    || trimmed.startsWith('[Excluded')
    || TRIVIAL_VALUE_RE.test(trimmed);
}

/** 对已知当前令牌与常见凭据模式执行就地脱敏，不回显底层异常原文。 */
function redactOutputText(text, secret) {
  let out = typeof text === 'string' ? text : String(text ?? '');
  if (secret) {
    out = out.split(secret).join(REDACTED);
  }
  out = out.replace(PEM_PRIVATE_KEY_RE, REDACTED);
  out = out.replace(QUOTED_JSON_CRED_RE, (full, prefix, _key, rawVal) => {
    if (isRedactedOrTrivial(rawVal)) return full;
    return \`\${prefix}\${REDACTED}\`;
  });
  out = out.replace(QUOTED_ASSIGN_CRED_RE, (full, prefix, rawVal) => {
    if (isRedactedOrTrivial(rawVal)) return full;
    return \`\${prefix}\${REDACTED}\`;
  });
  out = out.replace(AUTH_HEADER_CRED_RE, (full, prefix, rawVal) => {
    if (isRedactedOrTrivial(rawVal)) return full;
    return \`\${prefix}\${REDACTED}\`;
  });
  out = out.replace(COOKIE_HEADER_CRED_RE, (full, prefix, rawVal) => {
    const trimmed = rawVal.trim();
    if (isRedactedOrTrivial(trimmed) || /^\\d{1,4}$/u.test(trimmed)) return full;
    return \`\${prefix}\${REDACTED}\`;
  });
  out = out.replace(UNQUOTED_ASSIGN_CRED_RE, (full, prefix, rawVal) => {
    if (isRedactedOrTrivial(rawVal)) return full;
    return \`\${prefix}\${REDACTED}\`;
  });
  out = out.replace(STANDALONE_BEARER_RE, (full, prefix, rawVal) => {
    if (isRedactedOrTrivial(rawVal)) return full;
    if (!/[0-9._~+/=-]|[A-Z].*[a-z]|[a-z].*[A-Z]/u.test(rawVal)) return full;
    return \`\${prefix}\${REDACTED}\`;
  });
  return out;
}

function sanitizeDiagnosticField(value, secret) {
  if (typeof value !== 'string') return undefined;
  const cleaned = redactOutputText(value, secret).replace(/[\\u0000-\\u001f\\u007f\\s]+/gu, '_').slice(0, 120);
  return cleaned || undefined;
}

function validateBaseUrl(raw) {
  const trimmed = String(raw ?? '').trim().replace(/\\/+$/u, '');
  if (!trimmed) throw new ControlCliError('invalid_base_url');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ControlCliError('invalid_base_url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ControlCliError('invalid_base_url');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ControlCliError('invalid_base_url');
  }
  if (!/\\/control\\/v1\\/jobs\\/[^/]+$/u.test(parsed.pathname)) {
    throw new ControlCliError('invalid_base_url');
  }
  return trimmed;
}

function validateOperationId(value) {
  const op = String(value ?? '').trim();
  if (!OP_ID_RE.test(op)) throw new ControlCliError('invalid_operation_id');
  return op;
}

function validateUuid(value) {
  const id = String(value ?? '').trim();
  if (!UUID_RE.test(id)) throw new ControlCliError('invalid_uuid');
  return id;
}

function parseTimeoutMs(raw) {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  const text = String(raw).trim();
  if (!NON_NEG_INT_RE.test(text)) throw new ControlCliError('invalid_timeout_ms');
  const num = Number(text);
  if (!Number.isSafeInteger(num) || num < MIN_TIMEOUT_MS || num > MAX_TIMEOUT_MS) {
    throw new ControlCliError('invalid_timeout_ms');
  }
  return num;
}

function readBoundedInput(reader) {
  let raw;
  try {
    raw = reader();
  } catch {
    throw new ControlCliError('payload_read_failed');
  }
  if (typeof raw !== 'string') throw new ControlCliError('payload_read_failed');
  if (Buffer.byteLength(raw, 'utf8') > MAX_PAYLOAD_BYTES) {
    throw new ControlCliError('payload_too_large');
  }
  return raw;
}

function parseJsonObject(raw) {
  if (Buffer.byteLength(raw, 'utf8') > MAX_PAYLOAD_BYTES) {
    throw new ControlCliError('payload_too_large');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ControlCliError('invalid_json_input');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ControlCliError('invalid_json_object');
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
        if (i + 1 >= rest.length) throw new ControlCliError('invalid_timeout_ms');
        timeoutMs = parseTimeoutMs(rest[++i]);
      } else {
        throw new ControlCliError('invalid_arguments');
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
        if (i + 1 >= rest.length) throw new ControlCliError('invalid_timeout_ms');
        timeoutMs = parseTimeoutMs(rest[++i]);
      } else if (arg.startsWith('-')) {
        throw new ControlCliError('invalid_arguments');
      } else if (!opId) {
        opId = validateOperationId(arg);
      } else {
        throw new ControlCliError('invalid_arguments');
      }
    }
    if (!opId) throw new ControlCliError('invalid_operation_id');
    return { kind: 'schema', operationId: opId, timeoutMs };
  }
  if (subcommand === 'receipt') {
    const positionals = [];
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--timeout-ms') {
        if (i + 1 >= rest.length) throw new ControlCliError('invalid_timeout_ms');
        timeoutMs = parseTimeoutMs(rest[++i]);
      } else if (arg.startsWith('-')) {
        throw new ControlCliError('invalid_arguments');
      } else {
        positionals.push(arg);
      }
    }
    if (positionals.length !== 2) throw new ControlCliError('invalid_arguments');
    return {
      kind: 'receipt',
      operationId: validateOperationId(positionals[0]),
      receiptKey: validateUuid(positionals[1]),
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
        if (i + 1 >= rest.length) throw new ControlCliError('invalid_arguments');
        jsonArg = rest[++i];
      } else if (arg === '--file' || arg === '-f') {
        if (i + 1 >= rest.length) throw new ControlCliError('invalid_arguments');
        fileArg = rest[++i];
      } else if (arg === '--stdin') {
        useStdin = true;
      } else if (arg === '--idempotency-key' || arg === '-k') {
        if (i + 1 >= rest.length) throw new ControlCliError('invalid_uuid');
        idempotencyKey = validateUuid(rest[++i]);
      } else if (arg === '--revision' || arg === '-r') {
        if (i + 1 >= rest.length) throw new ControlCliError('invalid_revision');
        const rawRev = String(rest[++i]).trim();
        if (!NON_NEG_INT_RE.test(rawRev) || !Number.isSafeInteger(Number(rawRev))) {
          throw new ControlCliError('invalid_revision');
        }
        revision = rawRev;
      } else if (arg === '--timeout-ms') {
        if (i + 1 >= rest.length) throw new ControlCliError('invalid_timeout_ms');
        timeoutMs = parseTimeoutMs(rest[++i]);
      } else if (arg.startsWith('-')) {
        throw new ControlCliError('invalid_arguments');
      } else if (!operationId) {
        operationId = validateOperationId(arg);
      } else {
        throw new ControlCliError('invalid_arguments');
      }
    }
    if (!operationId) throw new ControlCliError('invalid_operation_id');
    const inputSources = [jsonArg !== undefined, fileArg !== undefined, useStdin].filter(Boolean).length;
    if (inputSources > 1) throw new ControlCliError('conflicting_payload_sources');
    if (revision !== undefined && operationId !== 'mark_job_done') {
      throw new ControlCliError('revision_not_allowed');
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
  throw new ControlCliError('invalid_subcommand');
}

function summarizeRepair(bodyText, secret) {
  try {
    const parsed = JSON.parse(bodyText);
    const repair = parsed && typeof parsed === 'object' ? parsed.repair : undefined;
    if (repair && typeof repair === 'object') {
      return {
        category: sanitizeDiagnosticField(repair.category, secret),
        code: sanitizeDiagnosticField(repair.code, secret),
        nextAction: sanitizeDiagnosticField(repair.next_action, secret),
      };
    }
  } catch {
    // Non-JSON error bodies still surface redacted on stdout.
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
    const code = error instanceof ControlCliError ? error.code : 'invalid_arguments';
    err(\`[deepsonar-ctl] error=\${code}\\n\${USAGE}\`);
    return { exitCode: 1, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  if (parsed.kind === 'help') {
    out(USAGE);
    return { exitCode: 0, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  let baseUrl;
  try {
    baseUrl = validateBaseUrl(env.DEEPSONAR_API_BASE_URL);
  } catch (error) {
    const code = error instanceof ControlCliError ? error.code : 'invalid_base_url';
    err(\`[deepsonar-ctl] error=\${code}\\n\`);
    return { exitCode: 1, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  let token;
  try {
    token = String(readToken(env.DEEPSONAR_CONTROL_TOKEN_FILE) ?? '').trim();
    if (!token) throw new Error('PRIVATE_CREDENTIAL_REJECTED');
  } catch (error) {
    const suffix = error instanceof Error && error.message === 'PRIVATE_CREDENTIAL_REJECTED'
      ? ' reason=PRIVATE_CREDENTIAL_REJECTED'
      : '';
    err(\`[deepsonar-ctl] error=token_read_failed\${suffix}\\n\`);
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
        payloadObj = parseJsonObject(parsed.jsonArg);
      } else if (parsed.fileArg !== undefined) {
        payloadObj = parseJsonObject(readBoundedInput(() => readFile(parsed.fileArg)));
      } else if (parsed.useStdin) {
        payloadObj = parseJsonObject(readBoundedInput(() => (readStdin ? readStdin() : readFileSync(0, 'utf8'))));
      }
      body = JSON.stringify(payloadObj);
      if (Buffer.byteLength(body, 'utf8') > MAX_PAYLOAD_BYTES) {
        throw new ControlCliError('payload_too_large');
      }
      idempotencyKey = parsed.idempotencyKey ?? makeUuid();
      headers['content-type'] = 'application/json';
      headers['idempotency-key'] = idempotencyKey;
      if (parsed.operationId === 'mark_job_done') {
        headers['x-deepsonar-proposal-revision'] = parsed.revision ?? '0';
      }
    }
  } catch (error) {
    const code = error instanceof ControlCliError ? error.code : 'invalid_payload_input';
    err(\`[deepsonar-ctl] error=\${code}\\n\`);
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
    responseText = redactOutputText(await response.text(), token);
  } catch (error) {
    const diagnosticCode = error && typeof error === 'object' && (error.name === 'TimeoutError' || error.name === 'AbortError')
      ? 'transport_timeout'
      : 'transport_error';
    const transportInfo = {
      ok: false,
      error: 'control_api_transport_error',
      diagnostic_code: diagnosticCode,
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
    const repair = summarizeRepair(responseText, token);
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
    () => {
      process.stderr.write('[deepsonar-ctl] error=unexpected_cli_error\\n');
      process.exitCode = 1;
    },
  );
}
`;
