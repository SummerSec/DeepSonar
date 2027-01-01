/**
 * #1957 镜像单工具使用观测（宿主侧白名单抽取）。
 * 遵循 ADR-0035 宿主机横切切面契约：以冻结 `tools_json` 为唯一白名单真相源。
 *
 * 硬边界：
 * - 只从顶层 Shell 命令提取命令名，并仅保留命中当前 Job 冻结 `tools_json` 白名单的规范工具名；
 * - 严禁保存、记录或返回任何原始命令文本、参数或敏感输出；
 * - 所有持久化失败通过 `warnSwallowedError` 吞掉，绝不阻塞或改变主任务执行结果。
 */
import path from "node:path";
import type { sql as DbClient } from "../../db.js";
import { normalizeRuntimeImageTools, type RuntimeImageToolEntry } from "../../runtime-image-tools.js";
import { warnSwallowedError } from "../../safe-error-log.js";

/**
 * 已知安全的软件包/清单工具名 -> 可执行命令别名映射。
 * 仅当对应的清单工具本身存在于当前镜像冻结的 `tools_json` 时才会注册别名，绝不扩张白名单。
 */
const SAFE_COMMAND_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ripgrep: ["rg"],
  "fd-find": ["fd", "fdfind"],
  python3: ["python", "python3"],
  python: ["python", "python3"],
  nodejs: ["node", "nodejs"],
  node: ["node"],
  chromium: ["chromium", "google-chrome", "chromium-browser"],
  "google-chrome": ["google-chrome", "chromium"],
  iproute2: ["ip"],
  "netcat-openbsd": ["nc", "netcat"],
  "netcat-traditional": ["nc", "netcat"],
  "openssh-client": ["ssh", "scp", "sftp"],
  dnsutils: ["dig", "nslookup", "host"],
  "bind9-dnsutils": ["dig", "nslookup", "host"],
  procps: ["ps"],
  "bsdmainutils": ["hexdump"],
  "util-linux": ["lsblk", "mount"],
  "coreutils": [],
});

const SHELL_TOOL_NAMES = new Set(["bash", "shell", "sh", "run_command", "exec"]);

/** 常见只包裹子命令的命令行前缀；解析时跳过自身参数后继续取实际命令名。 */
const SIMPLE_WRAPPERS = new Set(["env", "timeout", "nice", "nohup", "time", "command", "exec", "sudo", "stdbuf", "xargs"]);

/** 某些包装器会吞掉一个独立的参数值（如 `timeout 30 cmd`、`sudo -u root cmd`）。 */
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type"]),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  xargs: new Set(["-I", "-n", "--max-args", "-P", "--max-procs", "-d", "--delimiter", "-L", "--max-lines", "-s", "--max-chars", "-E", "--eof"]),
});

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const REDIRECTION_TOKEN_RE = /^(?:[0-9]*>>?|[0-9]*<<?-?|[0-9]*<>|&>>?|>>?|<<?-?)$/;
const OBSERVE_FLUSH_INTERVAL_MS = 10_000;
const MAX_COMMAND_SCAN_CHARS = 16_384;

/** 将当前镜像版本冻结的 `tools_json` 构建为 `lowercaseAlias -> canonicalToolName` 白名单。 */
export function buildRuntimeImageToolWhitelist(tools: readonly RuntimeImageToolEntry[]): Map<string, string> {
  const whitelist = new Map<string, string>();
  for (const entry of normalizeRuntimeImageTools(tools)) {
    const canonical = entry.name.trim();
    if (!canonical) continue;
    const lower = canonical.toLowerCase();
    if (!whitelist.has(lower)) whitelist.set(lower, canonical);
    const aliases = SAFE_COMMAND_ALIASES[lower];
    if (aliases) {
      for (const alias of aliases) {
        const aliasLower = alias.toLowerCase();
        if (!whitelist.has(aliasLower)) whitelist.set(aliasLower, canonical);
      }
    }
  }
  return whitelist;
}

/** 从归一化工具调用事件中提取顶层 Shell 命令字符串；非 Shell 工具返回 null。 */
export function extractShellCommandFromToolEvent(toolName: string, input: unknown): string | null {
  if (typeof toolName !== "string") return null;
  if (!SHELL_TOOL_NAMES.has(toolName.trim().toLowerCase())) return null;
  if (typeof input === "string") {
    return input.length > 0 ? input.slice(0, MAX_COMMAND_SCAN_CHARS) : null;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const raw = typeof record.command === "string"
    ? record.command
    : typeof record.cmd === "string"
      ? record.cmd
      : null;
  return raw && raw.length > 0 ? raw.slice(0, MAX_COMMAND_SCAN_CHARS) : null;
}

/**
 * 词法切分 Shell 命令段：正确尊重单/双引号与反斜杠转义，仅在非引号内识别
 * `;`、`\n`、`|`、`||`、`&&`、`$(`、`` ` `` 作为新命令起点。
 */
function splitShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let currentSegment: string[] = [];
  let currentToken = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasTokenChar = false;

  const pushToken = () => {
    if (hasTokenChar) {
      currentSegment.push(currentToken);
      currentToken = "";
      hasTokenChar = false;
    }
  };
  const pushSegment = () => {
    pushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  const text = command.length > MAX_COMMAND_SCAN_CHARS ? command.slice(0, MAX_COMMAND_SCAN_CHARS) : command;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      currentToken += ch;
      hasTokenChar = true;
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else {
        currentToken += ch;
        hasTokenChar = true;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inDouble = false;
      } else {
        currentToken += ch;
        hasTokenChar = true;
      }
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasTokenChar = true;
      continue;
    }
    if (ch === "\"") {
      inDouble = true;
      hasTokenChar = true;
      continue;
    }
    if (ch === "#") {
      // 非引号且位于 token 边界的 # 视为注释，直到换行
      if (!hasTokenChar) {
        pushSegment();
        while (i < text.length && text[i] !== "\n") i += 1;
        continue;
      }
    }
    if (ch === "\n" || ch === ";" || ch === "`") {
      pushSegment();
      continue;
    }
    if (ch === "|" || ch === "&") {
      if (text[i + 1] === ch) i += 1;
      pushSegment();
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      i += 1;
      pushSegment();
      continue;
    }
    if (ch === "(" || ch === ")") {
      pushSegment();
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      pushToken();
      continue;
    }
    currentToken += ch;
    hasTokenChar = true;
  }
  pushSegment();
  return segments;
}

function extractPrimaryCommandToken(tokens: readonly string[]): string | null {
  let idx = 0;
  let wrapperDepth = 0;
  while (idx < tokens.length && wrapperDepth < 8) {
    const raw = tokens[idx]!;
    if (!raw) {
      idx += 1;
      continue;
    }
    if (REDIRECTION_TOKEN_RE.test(raw)) {
      idx += 2;
      continue;
    }
    if (ENV_ASSIGNMENT_RE.test(raw)) {
      idx += 1;
      continue;
    }
    const base = path.posix.basename(raw).toLowerCase();
    if (!SIMPLE_WRAPPERS.has(base)) {
      return raw;
    }
    // 跳过包装器自身及其选项和独立参数
    wrapperDepth += 1;
    idx += 1;
    const valueFlags = WRAPPER_VALUE_FLAGS[base];
    while (idx < tokens.length) {
      const arg = tokens[idx]!;
      if (arg === "--") {
        idx += 1;
        break;
      }
      if (base === "env" && ENV_ASSIGNMENT_RE.test(arg)) {
        idx += 1;
        continue;
      }
      if (base === "timeout" && /^[0-9]+(?:\.[0-9]+)?[smhd]?$/i.test(arg)) {
        idx += 1;
        break;
      }
      if (arg.startsWith("-") && arg.length > 1) {
        if (valueFlags?.has(arg) && !arg.includes("=")) {
          idx += 2;
        } else {
          idx += 1;
        }
        continue;
      }
      break;
    }
  }
  return null;
}

/**
 * 从单条 Shell 命令中抽取命中的白名单规范工具名。
 * 返回值只包含 `whitelist` 的 value（规范工具名），严禁返回原始命令或参数。
 */
export function extractMatchedToolsFromShellCommand(
  command: string,
  whitelist: ReadonlyMap<string, string>,
): string[] {
  if (!command || whitelist.size === 0) return [];
  const matched: string[] = [];
  for (const segment of splitShellSegments(command)) {
    const token = extractPrimaryCommandToken(segment);
    if (!token) continue;
    const candidate = path.posix.basename(token).trim().toLowerCase();
    if (!candidate) continue;
    const canonical = whitelist.get(candidate);
    if (canonical) matched.push(canonical);
  }
  return matched;
}

export interface RuntimeImageToolUsageObserverDeps {
  db: typeof DbClient;
  projectId: string;
  jobId: string;
  attemptId: string;
  runtimeImageId: string;
  runtimeImageVersionId: string;
  imageKey: string;
  toolsManifestSha256: string | null;
  flushIntervalMs?: number;
}

export interface RuntimeImageToolUsageObserver {
  observeStreamEvent(toolName: string, input: unknown): void;
  flush(): Promise<void>;
}

/** ADR-0035：宿主机侧镜像工具观测横切切面契约别名。 */
export type RuntimeToolObservationAspect = RuntimeImageToolUsageObserver;

const NOOP_OBSERVER: RuntimeImageToolUsageObserver = {
  observeStreamEvent() {},
  async flush() {},
};

/**
 * 为单次 Job Attempt 创建镜像工具白名单观测器。
 * 仅在结束时 flush 且清单、命令缓冲及写入均完整时登记 `runtime_image_tool_usage_runs`
 * 以区分「已覆盖运行但未观测到直接调用」与「未采集的历史运行」。
 */
export type RuntimeImageToolUsageObserverInit = {
  db: typeof DbClient;
  jobId: string;
  projectId?: string | null;
  attemptId?: string | null;
  runtimeImageId?: string | null;
  runtimeImageVersionId?: string | null;
  imageKey?: string | null;
  toolsManifestSha256?: string | null;
  flushIntervalMs?: number;
};

export function createRuntimeImageToolUsageObserver(
  deps: RuntimeImageToolUsageObserverInit,
): RuntimeImageToolUsageObserver {
  if (
    !deps.projectId
    || !deps.attemptId
    || !deps.runtimeImageId
    || !deps.runtimeImageVersionId
    || !deps.imageKey
  ) {
    return NOOP_OBSERVER;
  }
  const resolved: RuntimeImageToolUsageObserverDeps = {
    db: deps.db,
    projectId: deps.projectId,
    jobId: deps.jobId,
    attemptId: deps.attemptId,
    runtimeImageId: deps.runtimeImageId,
    runtimeImageVersionId: deps.runtimeImageVersionId,
    imageKey: deps.imageKey,
    toolsManifestSha256: deps.toolsManifestSha256 ?? null,
    flushIntervalMs: deps.flushIntervalMs ?? OBSERVE_FLUSH_INTERVAL_MS,
  };

  let whitelistPromise: Promise<Map<string, string> | null> | null = null;
  let whitelistLoaded: Map<string, string> | null = null;
  const pendingShellCommands: string[] = [];
  let commandCount = 0;
  let overflowed = false;
  // 每个规范工具最多一个累计值。按快照写入，提交结果不明时再次刷新也不会重复累计。
  const toolCounts = new Map<string, number>();
  const persistedCounts = new Map<string, number>();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let flushTail: Promise<void> = Promise.resolve();

  const loadWhitelist = (): Promise<Map<string, string> | null> => {
    if (!whitelistPromise) {
      whitelistPromise = (async () => {
        try {
          const rows = await resolved.db`
            SELECT tools_json
            FROM runtime_image_versions
            WHERE id = ${resolved.runtimeImageVersionId}
            LIMIT 1
          `;
          const rawTools = rows[0]?.tools_json;
          if (!Array.isArray(rawTools)) throw new Error("runtime image tool manifest unavailable");
          const entries = normalizeRuntimeImageTools(rawTools);
          whitelistLoaded = buildRuntimeImageToolWhitelist(entries);
          return whitelistLoaded;
        } catch (err) {
          warnSwallowedError("runtime-image-tool-observer", "load_whitelist", err, {
            jobId: resolved.jobId,
            versionId: resolved.runtimeImageVersionId,
          });
          return null;
        }
      })().finally(() => { whitelistPromise = null; });
    }
    return whitelistPromise;
  };

  const recordCommandMatches = (command: string, whitelist: ReadonlyMap<string, string>) => {
    for (const canonical of extractMatchedToolsFromShellCommand(command, whitelist)) {
      toolCounts.set(canonical, (toolCounts.get(canonical) ?? 0) + 1);
    }
  };

  const scheduleFlush = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void queueFlush(false);
    }, resolved.flushIntervalMs);
    if (typeof flushTimer.unref === "function") flushTimer.unref();
  };

  const performFlush = async (final: boolean): Promise<void> => {
    const whitelist = whitelistLoaded ?? (await loadWhitelist());
    if (!whitelist) return;
    while (pendingShellCommands.length > 0) {
      const cmd = pendingShellCommands.shift()!;
      recordCommandMatches(cmd, whitelist);
    }
    const seen = commandCount;
    const entries = [...toolCounts].filter(([name, count]) => persistedCounts.get(name) !== count);
    const complete = final && !overflowed;
    if (!complete && !entries.length) return;
    const matched = [...toolCounts.values()].reduce((sum, count) => sum + count, 0);

    try {
      await resolved.db.begin(async (tx) => {
        for (const [toolName, count] of entries) {
          await tx`
            INSERT INTO runtime_image_tool_usages (
              project_id, job_id, attempt_id, runtime_image_id, runtime_image_version_id,
              image_key, tool_name, invocation_count, source_kind, first_observed_at, last_observed_at
            ) VALUES (
              ${resolved.projectId}, ${resolved.jobId}, ${resolved.attemptId},
              ${resolved.runtimeImageId}, ${resolved.runtimeImageVersionId},
              ${resolved.imageKey}, ${toolName}, ${count}, 'shell_command_whitelist', now(), now()
            )
            ON CONFLICT (job_id, attempt_id, runtime_image_version_id, tool_name) DO UPDATE SET
              invocation_count = GREATEST(runtime_image_tool_usages.invocation_count, EXCLUDED.invocation_count),
              last_observed_at = now()
          `;
        }
        // 周期刷新仅保存已观测的正向证据。执行器的 finally 才有资格登记完整覆盖。
        if (!complete || seen !== commandCount) return;
        await tx`
          INSERT INTO runtime_image_tool_usage_runs (
            job_id, attempt_id, project_id, runtime_image_id, runtime_image_version_id,
            image_key, tools_manifest_sha256, shell_commands_seen, matched_tool_invocations,
            first_observed_at, last_observed_at
          ) VALUES (
            ${resolved.jobId}, ${resolved.attemptId}, ${resolved.projectId},
            ${resolved.runtimeImageId}, ${resolved.runtimeImageVersionId},
            ${resolved.imageKey}, ${resolved.toolsManifestSha256},
            ${seen}, ${matched}, now(), now()
          )
          ON CONFLICT (job_id, attempt_id) DO UPDATE SET
            shell_commands_seen = GREATEST(runtime_image_tool_usage_runs.shell_commands_seen, EXCLUDED.shell_commands_seen),
            matched_tool_invocations = GREATEST(runtime_image_tool_usage_runs.matched_tool_invocations, EXCLUDED.matched_tool_invocations),
            last_observed_at = now()
        `;
      });
      for (const [name, count] of entries) persistedCounts.set(name, count);
    } catch (err) {
      warnSwallowedError("runtime-image-tool-observer", "flush_usage", err, {
        jobId: resolved.jobId,
        attemptId: resolved.attemptId,
      });
    }
  };

  const queueFlush = (final: boolean): Promise<void> => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    const run = () => performFlush(final);
    flushTail = flushTail.then(run, run);
    return flushTail;
  };

  // 提前异步预热白名单，不阻塞 Job 启动。
  void loadWhitelist();

  return {
    observeStreamEvent(toolName: string, input: unknown): void {
      const command = extractShellCommandFromToolEvent(toolName, input);
      if (!command) return;
      commandCount += 1;
      if (whitelistLoaded) {
        recordCommandMatches(command, whitelistLoaded);
      } else if (pendingShellCommands.length < 256) {
        // 仅在首次异步白名单加载完成前的极短窗口内存暂存，flush 时立即清空，绝不落库。
        pendingShellCommands.push(command);
      } else {
        overflowed = true;
      }
      scheduleFlush();
    },
    flush: () => queueFlush(true),
  };
}
