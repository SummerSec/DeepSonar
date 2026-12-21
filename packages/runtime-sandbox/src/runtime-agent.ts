/**
 * Provider-neutral Agent execution. Scheduler and OpenSandbox hosts
 * call runRealAgent(host, spec).
 */
import { PI_RPC_INLINE_BYTES, PiRpcOutputCapture, type RuntimeArtifactWriter } from "./pi-rpc-output.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { CLI_SESSION_ADAPTERS, type SessionBundle } from "./cli-session-adapters.js";
import { assertContextResume, type ContextIdentity } from "./context-contract.js";
import type {
  AgentCommandConfig,
  AgentMcpConfig,
  AgentSkillConfig,
  AgentSubAgentConfig,
} from "./runtime-agent-config.js";
import {
  applyRuntimeOutput,
  parsePiJsonlRecord,
  piRpcMaxEventBytes,
  PiJsonlFramer,
  requireAgentCliRuntimeAdapter,
  type AgentCliRuntimeSnapshot,
  type DshProviderRuntimeConfig,
  type AdapterRuntimeState,
} from "./runtime-adapters.js";
import type { AgentRuntimeLaunchSpecification } from "./agent-runtime-profile-adapters.js";
import { StdinClosedBeforeWriteError, assertWorkspaceWritePath, shellQuote, type RuntimeHost } from "./runtime-host.js";
import { PiRpcDriver } from "./pi-rpc-driver.js";
import { PiLengthRecovery, PI_LENGTH_RECOVERY_MESSAGE, PI_LENGTH_COMPACTION_INSTRUCTIONS,
  piRecoveryGuardReason, type PiRecoveryAction, type RuntimeModelBudget } from "./pi-length-recovery.js";
import { PiRpcChunkAssembler, isPiRpcChunkFrame, piRpcChunkingEnabled, type PiRpcChunkFrame } from "./pi-rpc-chunking.js";
import { createStdinCloseKiller } from "./runtime-stdin-close.js";
import { PiObservationalMemoryTextRedactor } from "./pi-observational-memory.js";
import { redactPiObservationalMemory, redactPiObservationalMemoryText } from "@deepsonar/shared-types";
import { canRetainTerminalResult, observeRuntimeProcesses, ptyCheckpointOutputBlocksCapture, ptyTransportFailureCode, runtimeOutputShowsToolActivity } from "./runtime-process-diagnostic.js";
import { createRuntimeStreamCheckpoint } from "./runtime-stream-fairness.js";
import { MODEL_REQUEST_POLICY_PATH, MODEL_REQUEST_POLICY_SOURCE } from "./model-request-policy.js";
import { PI_MAIN_REQUEST_BUDGET_PATH, PI_MAIN_REQUEST_BUDGET_SOURCE } from "./pi-main-request-budget.js";
import { DEFAULT_SHELL_COMMAND_TIMEOUT_SEC, PI_SHELL_COMMAND_TIMEOUT_ENV, PI_SHELL_COMMAND_TIMEOUT_PATH, PI_SHELL_COMMAND_TIMEOUT_SOURCE } from "./pi-shell-timeout.js";
import { createRuntimeWarningReporter, type RuntimeWarning } from "./runtime-warnings.js";
import { classifyCliSessionResumeError, runtimeErrorText } from "./runtime-error-classification.js";
import {
  COMPLETION_ALREADY_ACCEPTED_CODE,
  isPiStructuredCompletionRefusal,
  type StructuredRunnerErrorCode,
} from "./completion-refusal.js";
import { materializePrivateJobFiles, privateCredentialEnvironment } from "./private-job-files.js";
import { nativeHumanSessionPath, projectNativeHumanSession, type NativeHumanSession } from "./human-session-import.js";
export { classifyCliSessionResumeError, type CliSessionResumeReason } from "./runtime-error-classification.js";
export type ReasoningEffort = string;
export { createStdinCloseKiller, DEFAULT_STDIN_CLOSE_KILL_MS } from "./runtime-stdin-close.js";
export const PI_THINKING_ONLY_MAX_RECOVERIES = 2;
export const PI_THINKING_ONLY_MAX_TOTAL_RECOVERIES = 6;
export const PI_THINKING_ONLY_RECOVERY_MESSAGE = "你上一轮仅输出了思考过程，没有产生正式工具调用或可见正文。请不要在思考块中手写原始工具标签（如 XML 工具调用）；请直接发起合法的结构化工具调用，或直接输出明确正文与阻塞说明。不要重复已成功的副作用，原完成门与预算不变。";
export interface RealAgentSpec {
  /** Scheduler-owned, bounded and filtered conversation from an acknowledged human checkpoint. */
  humanSession?: NativeHumanSession;
  /** 可信调度器的只读文本回合。此标记不授予续做权限。 */
  readOnlyConversation?: true;
  /** 调度器已验证的一次性原生断点，只允许只读回合使用。 */
  nativeCheckpointSession?: NativeHumanSession;
  /** 导入现场后、启动进程前的调度器归属复核。 */
  beforeNativeConversationStart?: () => Promise<void>;
  provider: "dsh" | "pi";
  adapter?: AgentCliRuntimeSnapshot;
  /** Scheduler-frozen unified Provider/CLI launch contract (#613/#617). */
  agentRuntimeLaunch?: AgentRuntimeLaunchSpecification;
  runtimeImageKey?: string;
  /** 模型 ID（如 claude-sonnet-4-5、gpt-5） */
  model?: string;
  /** Frozen Pi models.json route; adapter passes `--provider`. */
  modelProvider?: string;
  /** 思考/推理强度；缺省由 provider 默认 */
  reasoning?: ReasoningEffort;
  /** Frozen llm-pi-ai provider route and profile for DSH. */
  dshProvider?: DshProviderRuntimeConfig;
  /** DSH tool presentation preset; ignored by other providers. */
  dshTaskMode?: "standard" | "ptc";
  env: Record<string, string>;
  /** Host-only current Job authentication. Never forwarded as CLI environment values. */
  privateCredentials?: { controlToken?: string; gatewayToken?: string; observationalMemoryToken?: string };
  /** Hub 为本 Job 生成的本轮任务消息，等价于各 CLI 的非交互 prompt/input。 */
  input: string;
  /** 平台不可变安全边界；与 /workspace 下的角色说明文件分层。 */
  systemPrompt?: string;
  /** Agent 配置下发（CLI 本地组件文件，内容来自冻结 RoleConfig） */
  skills?: AgentSkillConfig[];
  commands?: AgentCommandConfig[];
  mcps?: AgentMcpConfig[];
  subAgents?: AgentSubAgentConfig[];
  /** Pi 仅显式加载由 Scheduler 冻结的 Extension，项目 .pi 不参与自动发现。 */
  piExtensions?: readonly string[];
  /** 平台冻结的单条 Shell 命令超时（秒），跨受治理 CLI 统一生效（仅限 bash/shell 命令）。 */
  shellCommandTimeoutSec?: number;
  /** 本 Job 动态工作区：指令文件、Provider 配置等；只允许 /workspace 下的绝对路径。 */
  workspaceFiles?: Record<string, string>;
  /** 运行后要读回的文件 */
  resultFiles?: string[];
  /**
   * Run 建立后注册外部增量消息源；消息经 stdin stream-json 注入同一会话。
   * `readWorkspaceFile` 复用语义事件的安全读取边界，供 Job-scoped API
   * handler 处理 payload_file；它不会暴露宿主文件系统。
   */
  onRunReady?: (control: {
    sendMessage(content: string): Promise<void>;
    readWorkspaceFile(filePath: string, maxBytes: number): Promise<Buffer>;
    /** Scheduler-only binary write into the immutable human-message inbox. */
    writeWorkspaceFile(filePath: string, bytes: Buffer): Promise<void>;
  }) =>
    void | RunReadyCleanup | Promise<void | RunReadyCleanup>;
  /**
   * 完成门禁：result 事件到达时调用。返回 false 表示协议要求的语义事件（如
   * mark_job_done）还没齐，驱动层会用 nudgeMessage 催促同一会话继续，最多 3 次。
   */
  completionGate?: () => boolean;
  /** Scheduler-owned lifecycle/effect/budget authority, rechecked before each Pi recovery command. */
  recoveryGuard?: () => { allowed: boolean; reason?: string } | Promise<{ allowed: boolean; reason?: string }>;
  /** Diagnostic copy of immutable Job model limits; never used to expand a request allowance. */
  modelBudget?: RuntimeModelBudget;
  /** 门禁未过时的催促消息（executor 按角色协议给出） */
  nudgeMessage?: string;
  /** 流式进度回调（已节流） */
  onProgress?: (message: string) => void;
  /** 全量规范化事件回调（text.delta / tool.call.* / run.* 等，未节流，供实时流转发） */
  onEvent?: (event: Record<string, unknown>) => void;
  /** Trusted host observations. CLI output never invokes this callback. */
  onProcessDiagnostic?: (observation: import("./runtime-process-diagnostic.js").RuntimeProcessObservation) => Promise<void>;
  /** Host-only checkpoint capture before runtime-home removal. Never retry the old process. */
  onPtyCheckpoint?: (input: { sessionId:string; readSession:()=>Promise<SessionBundle> }) => Promise<void>;
  /** 上下文压缩摘要；不得携带原始 prompt 或 provider 原文。可返回更新后的身份。 */
  onContextEvent?: (event: Record<string, unknown>) => void | ContextIdentity | Promise<void | ContextIdentity>;
  /** 恢复前由调度器冻结的上下文身份。 */
  contextIdentity?: ContextIdentity;
  /** 恢复前查询适配器实际身份；返回不一致或缺失时 fail closed。 */
  getResumeContextIdentity?: (input: {
    sessionId: string;
    sessionFile?: string;
  }) => ContextIdentity | Promise<ContextIdentity>;
  /** 首次观察到稳定会话身份时持久化；同一运行内身份变化会失败关闭。 */
  onSessionIdentity?: (input: { sessionId: string; sessionFile?: string }) => void | Promise<void>;
  /** telemetry/evidence/session 输出前必须精确脱敏的短期密钥。 */
  secretValues?: readonly string[];
  /** Persist redacted large RPC payload before its control event is consumed. */
  onRuntimeArtifact?: RuntimeArtifactWriter;
  /** 非语义运行流告警；告警不会进入控制事件或写库。 */
  onWarning?: (warning: RuntimeWarning) => void;
  /**
   * closeStdin("terminal_result") 后若 CLI 仍驻留等 stdin，有界等待再 kill。
   * 仅测试注入短超时；默认约 8s。initial_input 不会触发。
   */
  stdinCloseKillMs?: number;
}
export type RunReadyCleanup =
  | (() => void | Promise<void>)
  | {
      /** 关闭 stdin 前同步摘除入站增量消息订阅（广播与人工消息），保留控制面 handler 至进程退出。 */
      closeMessageIntake?: () => void | Promise<void>;
      dispose: () => void | Promise<void>;
    };
export interface RealAgentResult {
  text: string;
  files: Record<string, string>;
  /** CLI 原始 Session；由 provider 专属 Adapter 在沙箱销毁前读回。 */
  session?: SessionBundle;
  sessionFile?: string;
  error?: string;
  /** 区分宿主语义校验失败关闭与 Provider/CLI 运行失败。 */
  errorKind?: "semantic" | "runner";
  /** 当前 runner 失败的来源；宿主退出/传输/捕获错误不能作为结构化完成拒绝。 */
  runnerErrorSource?: AdapterRuntimeState["runnerErrorSource"];
  /** 运行时适配层产出的结构化稳定错误码（仅限可信结构化终态或其安全普通退出传递）。 */
  runnerErrorCode?: StructuredRunnerErrorCode;
  /** 最后一次 CLI 终态尝试；旧 runner 错误跨重试残留时仍以此为准。 */
  terminalOutcome?: "success" | "failure";
  /** Scheduler 管理的语义失败详情；不携带任意 Error 字段。 */
  errorDetails?: RuntimeErrorDetails;
}
export interface RuntimeErrorDetails {
  code: "event_rate_limited";
  metadata?: {
    bucket?: "progress" | "standard" | "terminal";
    retry_after_sec?: number;
    limit?: number;
    window_seconds?: number;
  };
}
export type ObservedSessionIdentity = { sessionId: string; sessionFile?: string };

export function mergeObservedSessionIdentity(
  current: ObservedSessionIdentity | undefined,
  observed: { sessionId?: string; sessionFile?: string },
): ObservedSessionIdentity | undefined {
  const observedSessionId = observed.sessionId?.trim();
  const observedSessionFile = observed.sessionFile?.trim();
  if (!current) {
    if (!observedSessionId) return undefined;
    return { sessionId: observedSessionId, ...(observedSessionFile ? { sessionFile: observedSessionFile } : {}) };
  }
  if (observedSessionId && observedSessionId !== current.sessionId) throw new Error("CONTEXT_SESSION_IDENTITY_CHANGED");
  if (current.sessionFile && observedSessionFile && observedSessionFile !== current.sessionFile) {
    throw new Error("CONTEXT_SESSION_FILE_CHANGED");
  }
  return current.sessionFile || !observedSessionFile ? current : { ...current, sessionFile: observedSessionFile };
}

const RATE_LIMIT_BUCKETS = new Set(["progress", "standard", "terminal"]);

function boundedRateLimitNumber(value: unknown, max: number): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= max
    ? value as number
    : undefined;
}

/**
 * 语义回调跨越通用沙箱结果边界时，只保留 Scheduler 管理的限流码和有界元数据；
 * 丢弃错误栈、任意属性和携带 payload 的元数据。
 */
export function normalizeRuntimeErrorDetails(error: unknown): RuntimeErrorDetails | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { code?: unknown; metadata?: unknown };
  if (candidate.code !== "event_rate_limited") return undefined;
  const metadata = candidate.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return { code: "event_rate_limited" };
  }
  const source = metadata as Record<string, unknown>;
  const normalized: NonNullable<RuntimeErrorDetails["metadata"]> = {};
  if (typeof source.bucket === "string" && RATE_LIMIT_BUCKETS.has(source.bucket)) {
    normalized.bucket = source.bucket as "progress" | "standard" | "terminal";
  }
  const retryAfter = boundedRateLimitNumber(source.retry_after_sec, 3600);
  if (retryAfter !== undefined) normalized.retry_after_sec = retryAfter;
  const limit = boundedRateLimitNumber(source.limit, 10000);
  if (limit !== undefined) normalized.limit = limit;
  const windowSeconds = boundedRateLimitNumber(source.window_seconds, 3600);
  if (windowSeconds !== undefined) normalized.window_seconds = windowSeconds;
  return Object.keys(normalized).length > 0
    ? { code: "event_rate_limited", metadata: normalized }
    : { code: "event_rate_limited" };
}

/**
 * Resolve the error represented by one terminal CLI result. Completion-gate
 * retries replace this value, so a later successful result clears an earlier
 * transient Provider error and a final failed result remains authoritative.
 */
export function resolveTerminalRunError(
  outcome: { isError?: boolean; errorDetail?: string },
): string | undefined {
  return outcome.isError ? outcome.errorDetail ?? "agent 执行失败" : undefined;
}

/** CLI 同会话恢复只允许有限、明确的上游瞬态错误。 */
export const CLI_SESSION_RESUME_MAX_ATTEMPTS = 3;
export const CLI_SESSION_RESUME_BASE_DELAY_MS = 1_000;
export const CLI_SESSION_RESUME_MAX_DELAY_MS = 4_000;

/** 计算第 N 次同会话恢复前的固定指数退避（1s、2s、4s）。 */
export function cliSessionResumeDelayMs(attempt: number): number {
  const normalizedAttempt = Number.isFinite(attempt) ? Math.floor(attempt) : 1;
  const exponent = Math.max(0, Math.min(2, normalizedAttempt - 1));
  return Math.min(CLI_SESSION_RESUME_MAX_DELAY_MS, CLI_SESSION_RESUME_BASE_DELAY_MS * 2 ** exponent);
}

async function waitForCliSessionResume(attempt: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, cliSessionResumeDelayMs(attempt)));
}

export type TerminalAttemptCloseReason = "initial_input" | "terminal_result";

export interface TerminalProcessAttempt {
  /** Diagnostic text from this process; never used to infer success. */
  finalText?: string;
  exitCode?: number;
  terminalResult?: {
    isError?: boolean;
    errorDetail?: string;
    runnerErrorSource?: RealAgentResult["runnerErrorSource"];
    runnerErrorCode?: StructuredRunnerErrorCode;
  };
  closeReason?: TerminalAttemptCloseReason;
  stderrTail?: string;
}

export interface TerminalProcessOutcome {
  /** Whether this attempt produced an authoritative terminal observation. */
  observed: boolean;
  error?: string;
  terminalOutcome?: "success" | "failure";
  runnerErrorSource?: RealAgentResult["runnerErrorSource"];
  runnerErrorCode?: StructuredRunnerErrorCode;
}

/**
 * Resolve one CLI process attempt without consulting text from an earlier
 * attempt.  A terminal success followed by the intentional stdin close is a
 * valid completion even if the SDK reports a non-zero close code; a later
 * process exit without a terminal result is always a runner failure.
 */
export function resolveTerminalProcessOutcome(
  input: TerminalProcessAttempt,
): TerminalProcessOutcome {
  const exitCode = input.exitCode ?? 0;
  const terminalResult = input.terminalResult;
  const stderr = input.stderrTail?.trim();
  const exitError = `agent CLI 退出码 ${exitCode}${stderr ? `: ${stderr.slice(-300)}` : ""}`;
  if (terminalResult) {
    if (exitCode !== 0 && (terminalResult.isError || input.closeReason !== "terminal_result")) {
      let error = exitError;
      let runnerErrorCode: StructuredRunnerErrorCode | undefined;
      // Retain the structured rejection for bounded session recovery, without turning
      // the non-zero process exit into a structured-terminal success/override source.
      if (terminalResult.isError) {
        const detail = resolveTerminalRunError(terminalResult);
        if (detail) error += `: ${detail}`;
        // #1045/#1393/#1740：仅在 Pi 结构化完成拒绝后出现无 stderr 污染的普通非零退出（1..127）时
        // 保留结构化拒绝码；DSH、信号退出（>=128）、stderr 污染或 process 来源错误一律丢弃。
        if (
          exitCode > 0 && exitCode < 128 && !stderr
          && terminalResult.runnerErrorSource !== "process"
          && terminalResult.runnerErrorCode === COMPLETION_ALREADY_ACCEPTED_CODE
          && detail
          && isPiStructuredCompletionRefusal(detail)
        ) {
          runnerErrorCode = COMPLETION_ALREADY_ACCEPTED_CODE;
        }
      }
      return {
        observed: true,
        error,
        terminalOutcome: "failure",
        runnerErrorSource: "process",
        ...(runnerErrorCode ? { runnerErrorCode } : {}),
      };
    }
    if (terminalResult.isError) {
      const runnerErrorSource = terminalResult.runnerErrorSource ?? "structured_terminal";
      return {
        observed: true,
        error: resolveTerminalRunError(terminalResult),
        terminalOutcome: "failure",
        runnerErrorSource,
        ...(runnerErrorSource === "structured_terminal" && terminalResult.runnerErrorCode
          ? { runnerErrorCode: terminalResult.runnerErrorCode }
          : {}),
      };
    }
    return { observed: true, terminalOutcome: "success" };
  }
  if (exitCode !== 0) {
    return { observed: true, error: exitError, terminalOutcome: "failure", runnerErrorSource: "process" };
  }
  return {
    observed: true,
    error: `agent CLI exited without a structured terminal result${stderr ? `: ${stderr.slice(-300)}` : ""}`,
    terminalOutcome: "failure",
    runnerErrorSource: "process",
  };
}

const PLAIN_FINAL_MAX_BYTES = 1024 * 1024;

export interface PlainFinalOutputResult {
  text: string;
  stderr: string;
  events: Array<Record<string, unknown>>;
  error?: string;
  terminalOutcome?: "success" | "failure";
}

export interface PlainFinalOutputOptions {
  adapterId?: string;
  completionGate?: boolean;
}

/** Normalize a one-shot CLI's plain stdout without interpreting prose as control events. */
export function normalizePlainFinalOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  options: PlainFinalOutputOptions = {},
): PlainFinalOutputResult {
  if (Buffer.byteLength(stdout, "utf8") > PLAIN_FINAL_MAX_BYTES) {
    throw new Error("AGENT_CLI_PLAIN_OUTPUT_TOO_LARGE");
  }
  const text = stdout.trim();
  const adapterId = options.adapterId ?? "dsh";
  const error = exitCode !== 0
    ? (stderr.trim() || `agent CLI exited with code ${exitCode}`)
    : !text
      ? `AGENT_CLI_PLAIN_OUTPUT_EMPTY: ${adapterId}`
      : options.completionGate === false
        ? `AGENT_CLI_COMPLETION_GATE_UNSATISFIED: ${adapterId}`
        : undefined;
  const events = !error
    ? [
        { type: "run.started" },
        { type: "run.completed", text },
        { type: "run.settled" },
      ]
    : [
        { type: "run.started" },
        { type: "run.failed", error },
      ];
  return {
    text,
    stderr,
    events,
    ...(error ? { error, terminalOutcome: "failure" as const } : { terminalOutcome: "success" as const }),
  };
}

/**
 * 读沙箱内文本文件。SDK 的 downloadFile 直接返回 docker getArchive 的原始 tar 字节
 * （首行是 tar 头里的文件名），不能当文件内容用；这里走 exec cat。
 * 文件不存在返回 null（调用方区分「尚未创建」与「读失败」）。
 */
async function readSandboxFileText(host: Pick<RuntimeHost, "run">, filePath: string): Promise<string | null> {
  const q = `'${filePath.replace(/'/g, `'\\''`)}'`;
  const res = await host.run(`if [ -f ${q} ]; then cat ${q}; else exit 44; fi`, { timeoutMs: 15000 });
  if (res.exitCode === 44) return null;
  if (res.exitCode !== 0) {
    throw new Error(`RUNTIME_FILE_READ_FAILED:${res.exitCode}`);
  }
  return res.stdout;
}

/** 系统拥有的可写 CLI 环境；不依赖镜像继承的 HOME（非 root 镜像常仍错误指向 /root）。 */
export function runtimeCliEnv(env: Record<string, string>): Record<string, string> {
  const {
    CLAUDE_CONFIG_DIR: _ignoredClaudeConfigDir,
    PI_OBSERVATIONAL_MEMORY_PASSIVE: _ignoredObservationalMemoryPassive,
    ...rest
  } = env;
  return {
    ...rest,
    HOME: RUNTIME_HOME,
  };
}

export async function ensureRuntimeHome(host: Pick<RuntimeHost, "run">): Promise<void> {
  let result: { exitCode: number };
  try {
    result = await host.run(
      `mkdir -p -- ${shellQuote(RUNTIME_HOME)} && test -d ${shellQuote(RUNTIME_HOME)} && test -w ${shellQuote(RUNTIME_HOME)}`,
      { timeoutMs: 15_000 },
    );
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new Error(`runtime_directory_not_writable: ${RUNTIME_HOME}${detail}`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`runtime_directory_not_writable: ${RUNTIME_HOME}`);
  }
}

/** claude CLI --mcp-config 格式（与 SDK buildClaudeMcpConfig 等价） */
function buildMcpConfigJson(mcps: AgentMcpConfig[]): string {
  const mcpServers = Object.fromEntries(
    mcps.filter((m) => (m as { enabled?: boolean }).enabled !== false).map((m) => {
      if (m.type === "remote") {
        return [m.name, { type: "http", url: m.url, ...(m.headers ? { headers: m.headers } : {}) }];
      }
      return [
        m.name,
        {
          type: "stdio",
          command: m.command,
          ...(m.args?.length ? { args: m.args } : {}),
          ...(m.env ? { env: m.env } : {}),
        },
      ];
    }),
  );
  return JSON.stringify({ mcpServers }, null, 2);
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

import { RUNTIME_DIR, RUNTIME_HOME, commandMaterializationPath, duplicatePaths, materializationPaths, skillMaterializationPath, subAgentMaterializationPath} from "./runtime-agent-paths.js";
export { materializationPathCollisions, skillMaterializationPath } from "./runtime-agent-paths.js";

/**
 * claude CLI 的本地组件文件（替代 SDK daemon setup 的产物上传）：
 * commands → .claude/commands/<name>.md；subAgents → .claude/agents/<name>.md；
 * embedded skills → 当前 CLI 的标准 skills 目录（Claude `.claude/skills`、
 * Pi `.pi/agent/skills`、DSH `.dsh/skills`）；repo skills 禁止 Job 内动态安装（#615）。
 */
async function materializeAgentFiles(
  host: Pick<RuntimeHost, "run" | "uploadFile">,
  spec: RealAgentSpec,
  cliEnv: Record<string, string>,
): Promise<void> {
  // Validate every component and normalize every target before the first mkdir
  // or upload. A malformed later component therefore cannot cause partial writes.
  const paths = materializationPaths(spec);
  const collisions = duplicatePaths(paths);
  if (collisions.length > 0) {
    throw new Error(`拒绝 materialize 组件路径冲突（不会执行覆盖写入）: ${collisions.join(", ")}`);
  }
  const writes: Array<[string, string]> = [];
  const provider = spec.provider;
  for (const command of spec.commands ?? []) {
    const frontmatter = command.description ? `---\ndescription: ${yamlScalar(command.description)}\n---\n\n` : "";
    writes.push([commandMaterializationPath(command.name), frontmatter + command.template]);
  }
  for (const sub of spec.subAgents ?? []) {
    const lines = [
      `name: ${yamlScalar(sub.name)}`,
      `description: ${yamlScalar(sub.description)}`,
      ...(sub.model ? [`model: ${yamlScalar(sub.model)}`] : []),
      ...(sub.tools?.length ? [`tools: ${sub.tools.join(", ")}`] : []),
    ];
    writes.push([subAgentMaterializationPath(sub.name), `---\n${lines.join("\n")}\n---\n\n${sub.instructions.trim()}\n`]);
  }
  for (const skill of spec.skills ?? []) {
    if (!("files" in skill) || !skill.files) continue; // repo skill 走下方安装命令
    for (const [rel, content] of Object.entries(skill.files)) {
      writes.push([skillMaterializationPath(skill.name, rel, provider), content]);
    }
  }
  for (const [filePath, content] of writes) {
    const dir = path.posix.dirname(filePath);
    await host.run(`mkdir -p -- ${shellQuote(dir)}`);
    await host.uploadFile(content, filePath);
  }
  // repo 形式 skill：Job 运行时禁止 npx/npm/pip 动态安装（#615）。
  // 必须在 Job 创建时冻结进 Extension Materialization Registry / 使用 embedded files。
  for (const skill of spec.skills ?? []) {
    if ("files" in skill || !skill.repo) continue;
    throw new Error(
      `component_materialization_failed: runtime_install_forbidden: skill ${skill.name} `
      + `declares repo=${skill.repo}; Job runtime must not execute npx/npm/pip installs. `
      + `Register an embedded or image-preinstall component instead.`,
    );
  }
}

const SETTLED_CONTROL_TOOL_LIMIT = 4096;

type PartialAssistantMessage = {
  text: string;
  reasoning: string;
};

type ObservedToolKind = "control" | "other";

/** Stream-local state for CLI telemetry; forged control-MCP names never become semantic events. */
export interface SemanticToolState {
  /** Calls that received a result (success or error), preventing replay. */
  settledToolUseIds: Set<string>;
  /** Bounded raw ids for control-namespace calls, which are length-validated before storage. */
  observedToolUses: Map<string, ObservedToolKind>;
  /** Hash-only tracking for ordinary tool calls; raw ids remain telemetry-compatible. */
  observedNonControlToolUseHashes: Set<string>;
  /** Bounded tool names for ordinary tool completion normalization. */
  observedNonControlToolUseNames: Map<string, string>;
  /** Hash-only settled ids for ordinary tool calls, preventing replay without raw-id retention. */
  settledNonControlToolUseHashes: Set<string>;
  /** Claude stream-json partial content used to suppress its later full block. */
  partialAssistantMessages: Map<string, PartialAssistantMessage>;
  currentPartialAssistantMessage?: string;
  nextPartialAssistantMessage: number;
}

export function createSemanticToolState(): SemanticToolState {
  return {
    settledToolUseIds: new Set(),
    observedToolUses: new Map(),
    observedNonControlToolUseHashes: new Set(),
    observedNonControlToolUseNames: new Map(),
    settledNonControlToolUseHashes: new Set(),
    partialAssistantMessages: new Map(),
    nextPartialAssistantMessage: 0,
  };
}

/** Drop unresolved control observations at run end without exposing their payloads. */
export function discardPendingSemanticTools(state: SemanticToolState): void {
  state.observedToolUses.clear();
  state.observedNonControlToolUseHashes.clear();
  state.observedNonControlToolUseNames.clear();
  state.settledNonControlToolUseHashes.clear();
  state.partialAssistantMessages.clear();
  state.currentPartialAssistantMessage = undefined;
}

function rememberToolId(set: Set<string>, callId: string): void {
  set.add(callId);
  if (set.size <= SETTLED_CONTROL_TOOL_LIMIT) return;
  const oldest = set.values().next().value;
  if (typeof oldest === "string") set.delete(oldest);
}

function rememberObservedToolUse(state: SemanticToolState, callId: string, kind: ObservedToolKind): void {
  state.observedToolUses.set(callId, kind);
  if (state.observedToolUses.size <= SETTLED_CONTROL_TOOL_LIMIT) return;
  const oldest = state.observedToolUses.keys().next().value;
  if (typeof oldest === "string") state.observedToolUses.delete(oldest);
}

function telemetryToolHash(callId: string): string {
  return createHash("sha256").update(`deepsonar-tool-telemetry:${callId}`).digest("hex");
}

function rememberToolHash(set: Set<string>, callId: string): void {
  set.add(telemetryToolHash(callId));
  if (set.size <= SETTLED_CONTROL_TOOL_LIMIT) return;
  const oldest = set.values().next().value;
  if (typeof oldest === "string") set.delete(oldest);
}

const MAX_CONTROL_CALL_ID_LENGTH = 256;

function validControlCallId(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_CONTROL_CALL_ID_LENGTH;
}

function safeRuntimeValueKind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

const PARTIAL_ASSISTANT_MAX = 64_000;
const PARTIAL_ASSISTANT_MESSAGE_LIMIT = 32;

function partialAssistantKey(state: SemanticToolState): string {
  if (state.currentPartialAssistantMessage) return state.currentPartialAssistantMessage;
  state.nextPartialAssistantMessage += 1;
  const key = `stream-${state.nextPartialAssistantMessage}`;
  state.currentPartialAssistantMessage = key;
  return key;
}

function rememberPartialAssistant(
  state: SemanticToolState,
  kind: "text" | "reasoning",
  delta: string,
  messageId?: string,
): void {
  const key = messageId || partialAssistantKey(state);
  state.currentPartialAssistantMessage = key;
  const current = state.partialAssistantMessages.get(key) ?? { text: "", reasoning: "" };
  const previous = kind === "text" ? current.text : current.reasoning;
  const next = `${previous}${delta}`;
  if (kind === "text") current.text = next.length > PARTIAL_ASSISTANT_MAX ? next.slice(-PARTIAL_ASSISTANT_MAX) : next;
  else current.reasoning = next.length > PARTIAL_ASSISTANT_MAX ? next.slice(-PARTIAL_ASSISTANT_MAX) : next;
  state.partialAssistantMessages.set(key, current);
  while (state.partialAssistantMessages.size > PARTIAL_ASSISTANT_MESSAGE_LIMIT) {
    const oldest = state.partialAssistantMessages.keys().next().value;
    if (typeof oldest !== "string") break;
    state.partialAssistantMessages.delete(oldest);
  }
}

function completeAssistantText(
  state: SemanticToolState,
  kind: "text" | "reasoning",
  value: string,
  messageId?: string,
): string | undefined {
  if (!value) return undefined;
  const key = partialAssistantKeyForComplete(state, messageId);
  const partial = key ? state.partialAssistantMessages.get(key) : undefined;
  const streamed = partial ? (kind === "text" ? partial.text : partial.reasoning) : "";
  let unseen = value;
  if (streamed === value) unseen = "";
  else if (streamed && value.startsWith(streamed)) unseen = value.slice(streamed.length);
  return unseen || undefined;
}

function partialAssistantKeyForComplete(
  state: SemanticToolState,
  messageId?: string,
): string | undefined {
  if (messageId && state.partialAssistantMessages.has(messageId)) return messageId;
  if (state.currentPartialAssistantMessage && state.partialAssistantMessages.has(state.currentPartialAssistantMessage)) {
    return state.currentPartialAssistantMessage;
  }
  if (state.partialAssistantMessages.size === 1) return state.partialAssistantMessages.keys().next().value as string | undefined;
  return messageId || state.currentPartialAssistantMessage;
}

function partialAssistantMessagesDelete(state: SemanticToolState, key: string): void {
  state.partialAssistantMessages.delete(key);
  if (state.currentPartialAssistantMessage === key) state.currentPartialAssistantMessage = undefined;
}

function streamMessageId(
  state: SemanticToolState,
  value: unknown,
): string {
  if (typeof value === "string" && value) {
    state.currentPartialAssistantMessage = value;
    return value;
  }
  return partialAssistantKey(state);
}

const TOOL_DETAIL_MAX = 4000;
const SENSITIVE_TOOL_KEY = /pass(word)?|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key|client[-_]?secret/i;

function redactSecretValues(value: string, secretValues: readonly string[]): string {
  let redacted = value;
  // Sort longest first so a token prefix cannot leave the secret suffix in
  // telemetry when a caller supplied both a token and a derived prefix.
  for (const secret of [...secretValues].filter((entry) => typeof entry === "string" && entry.length > 0).sort((a, b) => b.length - a.length)) {
    redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}

function redactRuntimeText(value: string, secretValues: readonly string[]): string {
  return redactSecretValues(redactPiObservationalMemoryText(value), secretValues);
}

export const RUNTIME_STDERR_EVIDENCE_MAX_BYTES = 1024 * 1024;

function utf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, mid), "utf8") <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0 && /[\uD800-\uDBFF]/u.test(value[end - 1]!)) end--;
  return value.slice(0, end);
}

/**
 * Preserve the CLI stderr stream in normalized evidence without retaining an
 * unbounded in-memory copy. Exact runtime secrets are redacted across arbitrary
 * SDK chunk boundaries before the total UTF-8 byte budget is applied.
 */
export class BoundedRuntimeStderrEvidence {
  private readonly secrets: string[];
  private readonly maxSecretLength: number;
  private readonly omTextRedactor?: PiObservationalMemoryTextRedactor;
  private pending = "";
  private capturedBytes = 0;
  private truncated = false;

  constructor(
    secretValues: readonly string[],
    private readonly emit: (event: Record<string, unknown>) => void,
    private readonly maxBytes = RUNTIME_STDERR_EVIDENCE_MAX_BYTES,
    observationalMemory = false,
  ) {
    if (observationalMemory) this.omTextRedactor = new PiObservationalMemoryTextRedactor();
    this.secrets = [...new Set(secretValues.filter((entry) => entry.length > 0))]
      .sort((left, right) => right.length - left.length);
    this.maxSecretLength = this.secrets[0]?.length ?? 0;
  }

  push(chunk: string): string {
    if (!chunk || this.truncated) return "";
    this.pending += this.omTextRedactor?.push(chunk) ?? chunk;
    return this.flush(false);
  }

  finish(): string {
    if (this.truncated) return "";
    this.pending += this.omTextRedactor?.finish() ?? "";
    return this.flush(true);
  }

  /** Flush a process-local partial line before calculating its terminal outcome. */
  flushPending(): string {
    if (this.truncated) return "";
    this.pending += this.omTextRedactor?.finish() ?? "";
    return this.flush(true);
  }

  private flush(final: boolean): string {
    let output = "";
    const requiredLookahead = Math.max(1, this.maxSecretLength);
    while (this.pending && (final || this.pending.length >= requiredLookahead)) {
      const secret = this.secrets.find((candidate) => this.pending.startsWith(candidate));
      if (secret) {
        output += "[REDACTED]";
        this.pending = this.pending.slice(secret.length);
        continue;
      }
      const codePoint = String.fromCodePoint(this.pending.codePointAt(0)!);
      output += codePoint;
      this.pending = this.pending.slice(codePoint.length);
    }
    return this.emitBounded(output);
  }

  private emitBounded(value: string): string {
    if (!value || this.truncated) return "";
    const remaining = Math.max(0, this.maxBytes - this.capturedBytes);
    const captured = utf8Prefix(value, remaining);
    if (captured) {
      const bytes = Buffer.byteLength(captured, "utf8");
      this.capturedBytes += bytes;
      this.emit({ type: "runtime.stderr", chunk: captured });
    }
    if (captured.length !== value.length) {
      this.truncated = true;
      this.pending = "";
      this.emit({
        type: "runtime.stderr.truncated",
        captured_bytes: this.capturedBytes,
        max_bytes: this.maxBytes,
      });
    }
    return captured;
  }
}

/** Exact-value redaction that preserves result/session object shape and size. */
function redactSecretsDeep(value: unknown, secretValues: readonly string[], seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactSecretValues(redactPiObservationalMemoryText(value), secretValues);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => redactSecretsDeep(entry, secretValues, seen));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, redactSecretsDeep(entry, secretValues, seen)]),
  );
}

/** Exact secret redaction for result files and archived CLI session bundles. */
export function redactRuntimeSecrets(value: unknown, secretValues: readonly string[]): unknown {
  return redactSecretsDeep(redactPiObservationalMemory(value), secretValues);
}

/** Redact and bound ordinary tool telemetry before it crosses the runtime boundary. */
export function redactToolTelemetry(
  value: unknown,
  key?: string,
  depth = 0,
  secretValues: readonly string[] = [],
): unknown {
  value = redactPiObservationalMemory(value);
  if (key && SENSITIVE_TOOL_KEY.test(key)) return "[REDACTED]";
  if (depth > 5) return "[TRUNCATED]";
  if (typeof value === "string") {
    return redactSecretValues(redactPiObservationalMemoryText(value), secretValues)
      .replace(/\b(?:deepsonar_(?:prod|dev|user|job)_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})\b/gi, "[REDACTED]")
      .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
      .replace(/((?:api[-_]?key|token|secret|password|authorization|cookie)\s*[:=]\s*)(?!Bearer\b|Basic\b)([^\s,;]+)/gi, "$1[REDACTED]");
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((entry) => redactToolTelemetry(entry, undefined, depth + 1, secretValues));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 100).map(([entryKey, entryValue]) => [entryKey, redactToolTelemetry(entryValue, entryKey, depth + 1, secretValues)]));
  }
  return value;
}

function boundedToolText(value: unknown, secretValues: readonly string[] = []): string | undefined {
  if (value === undefined || value === null) return undefined;
  const redacted = redactToolTelemetry(value, undefined, 0, secretValues);
  const text = typeof redacted === "string" ? redacted : JSON.stringify(redacted);
  return text && text.length > TOOL_DETAIL_MAX ? `${text.slice(0, TOOL_DETAIL_MAX)}...` : text;
}

function toolResultText(block: Record<string, unknown>, secretValues: readonly string[] = []): string | undefined {
  const value = block.result ?? block.output ?? block.content ?? block.stdout ?? block.text;
  if (Array.isArray(value)) {
    const normalized = value
      .map((entry) => entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).text === "string" ? (entry as Record<string, unknown>).text : entry)
      .filter((entry) => entry !== undefined && entry !== null);
    return boundedToolText(normalized, secretValues);
  }
  return boundedToolText(value, secretValues);
}

function toolExitCode(block: Record<string, unknown>): number | undefined {
  const value = block.exit ?? block.exit_code ?? block.exitCode ?? block.code;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= -255 && value <= 255 ? value : undefined;
}

function runtimeContentBlocks(
  line: Record<string, unknown>,
  role: "assistant" | "user",
  warnings: Array<{ code: string; detail?: string }>,
): Array<Record<string, unknown>> {
  const message = line.message;
  if (!message || typeof message !== "object" || Array.isArray(message)) return [];
  const messageRecord = message as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(messageRecord, "content")) return [];
  const content = messageRecord.content;
  if (!Array.isArray(content)) {
    warnings.push({ code: "malformed_runtime_block", detail: `${role}_content_type=${safeRuntimeValueKind(content)}` });
    return [];
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (const block of content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      warnings.push({ code: "malformed_runtime_block", detail: `${role}_content_block_type=${safeRuntimeValueKind(block)}` });
      continue;
    }
    blocks.push(block as Record<string, unknown>);
  }
  return blocks;
}

/** Parse one CLI stream line without letting malformed/legacy control-file
 * text poison the following structured line. */
export function parseRuntimeLine(line: string): {
  parsed?: Record<string, unknown>;
  warning?: { code: "malformed_runtime_line" | "forbidden_control_file"; detail: string };
} {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { warning: { code: "malformed_runtime_line", detail: `line_length=${line.length}` } };
    }
    return { parsed: parsed as Record<string, unknown> };
  } catch {
    const forbidden = /\.deepsonar[\\/]+control(?:-|\.)|control-events\.jsonl/i.test(line);
    return {
      warning: {
        code: forbidden ? "forbidden_control_file" : "malformed_runtime_line",
        detail: `line_length=${line.length}`,
      },
    };
  }
}

const CLAUDE_STREAM_EVENT_TYPES = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
]);

function mapClaudeStreamEvent(
  line: Record<string, unknown>,
  emit: (e: Record<string, unknown>) => void,
  state: SemanticToolState,
  warnings: Array<{ code: string; detail?: string }>,
): boolean {
  const event = line.event;
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    warnings.push({ code: "malformed_runtime_event", detail: "stream_event_payload" });
    return true;
  }
  const eventRecord = event as Record<string, unknown>;
  const eventType = typeof eventRecord.type === "string" ? eventRecord.type : "";
  if (!CLAUDE_STREAM_EVENT_TYPES.has(eventType)) {
    warnings.push({ code: "unknown_runtime_event", detail: "stream_event_type" });
    return true;
  }
  if (eventType === "message_start") {
    const message = eventRecord.message;
    const messageId = message && typeof message === "object" && !Array.isArray(message)
      ? (message as Record<string, unknown>).id
      : undefined;
    streamMessageId(state, messageId);
    return true;
  }
  if (eventType !== "content_block_delta") return true;
  const delta = eventRecord.delta;
  if (!delta || typeof delta !== "object" || Array.isArray(delta)) {
    warnings.push({ code: "malformed_runtime_event", detail: "content_block_delta_payload" });
    return true;
  }
  const deltaRecord = delta as Record<string, unknown>;
  const deltaType = typeof deltaRecord.type === "string" ? deltaRecord.type : "";
  if (deltaType === "thinking_delta") {
    if (typeof deltaRecord.thinking !== "string" || !deltaRecord.thinking) return true;
    const value = deltaRecord.thinking;
    rememberPartialAssistant(state, "reasoning", value);
    emit({ type: "reasoning.delta", delta: value });
    return true;
  }
  if (deltaType === "text_delta") {
    if (typeof deltaRecord.text !== "string" || !deltaRecord.text) return true;
    const value = deltaRecord.text;
    rememberPartialAssistant(state, "text", value);
    emit({ type: "text.delta", delta: value });
    return true;
  }
  // Future content block delta types are intentionally ignored. They must not
  // become fabricated text or semantic events.
  return true;
}

export function mapCliEvent(
  line: Record<string, unknown>,
  emit: (e: Record<string, unknown>) => void,
  state: SemanticToolState = createSemanticToolState(),
  secretValues: readonly string[] = [],
): {
  finalText?: string;
  isError?: boolean;
  errorDetail?: string;
  runnerErrorSource?: RealAgentResult["runnerErrorSource"];
  runnerErrorCode?: StructuredRunnerErrorCode;
  sessionId?: string;
  sessionFile?: string;
  settled?: boolean;
  semanticEvents: Array<Record<string, unknown>>;
  warnings: Array<{ code: string; detail?: string }>;
} {
  const semanticEvents: Array<Record<string, unknown>> = [];
  const warnings: Array<{ code: string; detail?: string }> = [];
  const type = line.type as string;
  if (type === "runtime.diagnostic") {
    emit(redactToolTelemetry(line, undefined, 0, secretValues) as Record<string, unknown>);
    return { semanticEvents, warnings };
  }
  if (type === "stream_event") {
    mapClaudeStreamEvent(line, emit, state, warnings);
    return { semanticEvents, warnings };
  }
  if (type === "text.delta" || type === "reasoning.delta") {
    const delta = line.delta;
    if (typeof delta === "string" && delta) emit({ type, delta });
    return { semanticEvents, warnings };
  }
  if (type === "tool_progress") {
    emit({
      type: "tool.call.progress",
      callId: typeof line.tool_use_id === "string" ? line.tool_use_id : undefined,
      toolName: typeof line.tool_name === "string" ? line.tool_name : undefined,
      ...(line.content !== undefined ? { content: redactToolTelemetry(line.content, undefined, 0, secretValues) } : {}),
    });
    return { semanticEvents, warnings };
  }
  if (type === "system" && line.subtype === "init") {
    emit({ type: "run.started", sessionId: line.session_id });
    return { sessionId: typeof line.session_id === "string" ? line.session_id : undefined, semanticEvents, warnings };
  }
  if (type === "assistant") {
    const message = line.message;
    const messageId = message && typeof message === "object" && !Array.isArray(message)
      ? (message as Record<string, unknown>).id
      : undefined;
    let completeAssistantMessage = false;
    for (const block of runtimeContentBlocks(line, "assistant", warnings)) {
      if (block.type === "text" && typeof block.text === "string" && block.text) {
        const value = completeAssistantText(state, "text", block.text, typeof messageId === "string" ? messageId : undefined);
        if (value) emit({ type: "text.delta", delta: value });
        completeAssistantMessage = true;
      } else if (
        (block.type === "thinking" || block.type === "reasoning") &&
        typeof (block.thinking ?? block.reasoning ?? block.text) === "string" &&
        (block.thinking ?? block.reasoning ?? block.text)
      ) {
        const raw = (block.thinking ?? block.reasoning ?? block.text) as string;
        const value = completeAssistantText(state, "reasoning", raw, typeof messageId === "string" ? messageId : undefined);
        if (value) emit({ type: "reasoning.delta", delta: value });
        completeAssistantMessage = true;
      } else if (block.type === "tool_use") {
        const toolName = typeof block.name === "string" ? block.name : "";
        const callId = typeof block.id === "string" ? block.id : "";
        const isControlNamespace = toolName.startsWith("mcp__deepsonar-control__");
        if (isControlNamespace) {
          if (!validControlCallId(callId)) {
            warnings.push({
              code: "malformed_control_tool_use",
              detail: callId ? `call_id_length=${callId.length}` : "call_id_missing",
            });
          } else {
            rememberObservedToolUse(state, callId, "control");
            warnings.push({ code: "unknown_control_tool", detail: "control_namespace" });
          }
        } else {
          const nonControlHash = callId ? telemetryToolHash(callId) : "";
          const duplicateToolStart = Boolean(
            nonControlHash && (
              state.observedNonControlToolUseHashes.has(nonControlHash)
              || state.settledNonControlToolUseHashes.has(nonControlHash)
            ),
          );
          if (!duplicateToolStart) {
            emit({ type: "tool.call.started", toolName: block.name, callId: block.id, input: redactToolTelemetry(block.input, undefined, 0, secretValues) });
            if (nonControlHash) {
              rememberToolHash(state.observedNonControlToolUseHashes, callId);
              state.observedNonControlToolUseNames.set(nonControlHash, toolName || "tool");
              if (state.observedNonControlToolUseNames.size > SETTLED_CONTROL_TOOL_LIMIT) {
                const oldest = state.observedNonControlToolUseNames.keys().next().value;
                if (typeof oldest === "string") state.observedNonControlToolUseNames.delete(oldest);
              }
            }
          }
        }
      }
    }
    if (completeAssistantMessage) {
      const key = partialAssistantKeyForComplete(
        state,
        typeof messageId === "string" && messageId ? messageId : undefined,
      );
      if (key) partialAssistantMessagesDelete(state, key);
    }
    return { semanticEvents, warnings };
  }
  if (type === "user") {
    for (const block of runtimeContentBlocks(line, "user", warnings)) {
      if (block.type === "tool_result") {
        const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
        if (!callId) continue;
        const isControlSizedId = validControlCallId(callId);
        if (isControlSizedId && state.settledToolUseIds.has(callId)) continue;
        const observedKind = isControlSizedId ? state.observedToolUses.get(callId) : undefined;
        if (observedKind === "control") {
          state.observedToolUses.delete(callId);
          rememberToolId(state.settledToolUseIds, callId);
          continue;
        }
        const nonControlHash = telemetryToolHash(callId);
        if (!state.observedNonControlToolUseHashes.delete(nonControlHash)) continue;
        if (!state.settledNonControlToolUseHashes.has(nonControlHash)) {
          rememberToolHash(state.settledNonControlToolUseHashes, callId);
          const result = toolResultText(block, secretValues);
          const error = block.is_error === true ? result : boundedToolText(block.error, secretValues);
          emit({
            type: "tool.call.completed",
            callId,
            toolName: state.observedNonControlToolUseNames.get(nonControlHash),
            ...(result ? { result } : {}),
            ...(toolExitCode(block) !== undefined ? { exit: toolExitCode(block) } : {}),
            ...(error ? { error } : {}),
            isError: block.is_error === true,
          });
        }
        state.observedNonControlToolUseNames.delete(nonControlHash);
      }
    }
    return { semanticEvents, warnings };
  }
  if (type === "result") {
    const text = typeof line.result === "string" ? line.result : "";
    const safeText = redactSecretValues(text, secretValues);
    const isError = line.is_error === true || (line.subtype as string) !== "success";
    const runnerErrorSource = line.runnerErrorSource === "process" ? "process" as const : undefined;
    const runnerErrorCode = isError && !runnerErrorSource && line.runnerErrorCode === COMPLETION_ALREADY_ACCEPTED_CODE
      ? COMPLETION_ALREADY_ACCEPTED_CODE
      : undefined;
    emit({ type: "run.completed", text: safeText || (line.subtype as string) });
    return {
      finalText: safeText,
      isError,
      errorDetail: isError ? safeText || `agent result: ${String(line.subtype)}` : undefined,
      ...(runnerErrorSource ? { runnerErrorSource } : {}),
      ...(runnerErrorCode ? { runnerErrorCode } : {}),
      semanticEvents,
      warnings,
    };
  }
  if (type === "agent_settled") {
    const text = typeof line.result === "string" ? redactSecretValues(line.result, secretValues) : "";
    emit({ type: "run.settled", sessionId: line.session_id, sessionFile: line.session_file });
    return {
      finalText: text,
      isError: false,
      sessionId: typeof line.session_id === "string" ? line.session_id : undefined,
      sessionFile: typeof line.session_file === "string" ? line.session_file : undefined,
      settled: true,
      semanticEvents,
      warnings,
    };
  }
  if (type === "agent_end") {
    emit({ type: "run.agent_end" });
    return { semanticEvents, warnings };
  }
  if (type !== "system") warnings.push({ code: "unknown_runtime_event", detail: "unrecognized_stream_type" });
  return { semanticEvents, warnings };
}

export async function runRealAgent(host: RuntimeHost, spec: RealAgentSpec): Promise<RealAgentResult> {
  const credentials = spec.privateCredentials;
  if ((spec.nativeCheckpointSession || spec.beforeNativeConversationStart) && !spec.readOnlyConversation) {
    throw new Error("READ_ONLY_CHECKPOINT_REQUIRED");
  }
  if (spec.readOnlyConversation && (spec.provider === "dsh" || spec.humanSession || credentials?.controlToken
    || credentials?.observationalMemoryToken || spec.skills?.length || spec.commands?.length || spec.mcps?.length
    || spec.subAgents?.length || spec.piExtensions?.length || spec.onRunReady || spec.completionGate)) {
    throw new Error("READ_ONLY_CONVERSATION_CONFIGURATION_DENIED");
  }
  const files: Record<string, string> = {};
  if (credentials?.controlToken) files["control-token"] = credentials.controlToken;
  if (credentials?.gatewayToken) files["gateway-token"] = credentials.gatewayToken;
  if (credentials?.observationalMemoryToken) files["om-token"] = credentials.observationalMemoryToken;
  const workspaceFiles = { ...(spec.workspaceFiles ?? {}) };
  for (const [filename, content] of Object.entries(workspaceFiles)) {
    if (filename.endsWith("/.pi/agent/auth.json")) {
      if (files["pi-auth.json"] && files["pi-auth.json"] !== content) throw new Error("PRIVATE_PI_AUTH_MISMATCH");
      files["pi-auth.json"] = content;
      delete workspaceFiles[filename];
    }
  }
  if (!Object.keys(files).length) return runAgentWithPrivateFiles(host, spec);
  const privateFiles = await materializePrivateJobFiles(host, files);
  try {
    await ensureRuntimeHome(host);
    if (files["pi-auth.json"]) await privateFiles.installPiAuth();
    await privateFiles.check();
    const env = privateCredentialEnvironment(spec.env, privateFiles);
    return await runAgentWithPrivateFiles(host, { ...spec, env, workspaceFiles });
  } finally {
    await privateFiles.cleanup().catch(() => {
      // The dispatcher still destroys this Job's sandbox. Cleanup diagnostics
      // cannot replace an accepted terminal result or the original startup error.
      try { spec.onWarning?.({ code: "private_credentials_cleanup_failed", detail: "sandbox_teardown_required" }); }
      catch { /* A diagnostic callback has no authority over the Job outcome. */ }
    });
  }
}

async function runAgentWithPrivateFiles(host: RuntimeHost, spec: RealAgentSpec): Promise<RealAgentResult> {
  const secretValues = [...new Set((spec.secretValues ?? []).filter((value): value is string => typeof value === "string" && value.length > 0))];
  const adapter = requireAgentCliRuntimeAdapter(spec.provider, spec.runtimeImageKey);
  if (spec.agentRuntimeLaunch) {
    if (spec.agentRuntimeLaunch.adapter_id !== adapter.id || spec.agentRuntimeLaunch.adapter_version !== adapter.version) {
      throw new Error(`AGENT_RUNTIME_LAUNCH_SNAPSHOT_MISMATCH: ${adapter.id}`);
    }
    if (!spec.agentRuntimeLaunch.profile_fingerprint.startsWith("sha256:")) {
      throw new Error("AGENT_RUNTIME_LAUNCH_FINGERPRINT_INVALID");
    }
  }
  // 按键比较能力映射，不使用 JSON.stringify：Postgres JSONB 不保留对象键插入顺序，
  // 单纯字符串比较会误拒绝所有经过数据库往返的冻结 Job。
  const capabilityValues = (value: object | undefined): Map<string, unknown> => {
    const out = new Map<string, unknown>();
    if (!value) return out;
    for (const [key, entry] of Object.entries(value)) {
      // Leftover snapshot key from the deleted MCP control channel. `false` is
      // equivalent to absence; `true` still mismatches and fail-closes.
      if (key === "controlMcp" && entry !== true) continue;
      out.set(key, entry);
    }
    return out;
  };
  const capabilityMismatch = (left: object | undefined, right: object) => {
    const a = capabilityValues(left);
    const b = capabilityValues(right);
    if (a.size !== b.size) return true;
    for (const [key, entry] of a) {
      if (b.get(key) !== entry) return true;
    }
    return false;
  };
  if (spec.adapter && (
    spec.adapter.adapter_id !== adapter.id ||
    spec.adapter.adapter_version !== adapter.version ||
    capabilityMismatch(spec.adapter.capabilities, adapter.capabilities)
  )) {
    throw new Error(`AGENT_CLI_SNAPSHOT_MISMATCH: ${adapter.id}`);
  }
  // 1. 从冻结快照生成本 Job 的完整 /workspace。目标内容不由 Scheduler 预下载，
  // Worker 根据 Hub prompt 与网络策略自行决定如何取材。
  for (const [filePath, content] of Object.entries(spec.workspaceFiles ?? {})) {
    const normalized = assertWorkspaceWritePath(filePath);
    const dir = path.posix.dirname(normalized);
    if (dir !== "/workspace") await host.run(`mkdir -p -- ${shellQuote(dir)}`);
    await host.uploadFile(content, normalized);
  }

  // 2. Runtime Adapter 驱动官方 CLI 协议；HTTP 准入层不改写已形成请求。
  //    语义事件只接受 Job 级控制 API；CLI 流里的伪造控制 MCP tool call 只告警，不映射为事件。
  const resolvedShellCommandTimeoutSec =
    typeof spec.shellCommandTimeoutSec === "number" && Number.isInteger(spec.shellCommandTimeoutSec) && spec.shellCommandTimeoutSec > 0
      ? spec.shellCommandTimeoutSec
      : DEFAULT_SHELL_COMMAND_TIMEOUT_SEC;
  const piShellTimeoutEnabled = spec.provider === "pi" && !spec.readOnlyConversation;
  const cliEnv: Record<string, string> = {
    ...runtimeCliEnv(spec.env),
    ...(piShellTimeoutEnabled ? { [PI_SHELL_COMMAND_TIMEOUT_ENV]: String(resolvedShellCommandTimeoutSec) } : {}),
  };
  const piMainBudgetEnabled = spec.provider === "pi" && Boolean(cliEnv.DEEPSONAR_REQUEST_POLICY_UPSTREAM);
  if (cliEnv.DEEPSONAR_REQUEST_POLICY_UPSTREAM) {
    if (!cliEnv.DEEPSONAR_GATEWAY_TOKEN_FILE) throw new Error("MODEL_REQUEST_POLICY_TOKEN_MISSING");
    await host.run(`mkdir -p -- ${shellQuote(RUNTIME_DIR)}`);
    await host.uploadFile(MODEL_REQUEST_POLICY_SOURCE, MODEL_REQUEST_POLICY_PATH);
  }
  await ensureRuntimeHome(host);
  if (piMainBudgetEnabled || piShellTimeoutEnabled) {
    await host.run(`mkdir -p -- ${shellQuote(path.posix.dirname(PI_MAIN_REQUEST_BUDGET_PATH))}`);
  }
  if (piMainBudgetEnabled) {
    await host.uploadFile(PI_MAIN_REQUEST_BUDGET_SOURCE, PI_MAIN_REQUEST_BUDGET_PATH);
  }
  if (piShellTimeoutEnabled) {
    await host.uploadFile(PI_SHELL_COMMAND_TIMEOUT_SOURCE, PI_SHELL_COMMAND_TIMEOUT_PATH);
  }
  await materializeAgentFiles(host, spec, cliEnv);
  const mcpConfigPath = `${RUNTIME_DIR}/mcp.json`;
  if (spec.provider !== "pi") {
    await host.uploadFile(buildMcpConfigJson(spec.mcps ?? []), mcpConfigPath);
  }
  let systemPromptPath: string | null = null;
  if (spec.systemPrompt) {
    systemPromptPath = `${RUNTIME_DIR}/system-prompt.txt`;
    await host.uploadFile(spec.systemPrompt, systemPromptPath);
  }
  await adapter.materialize?.({
    host,
    cwd: "/workspace",
    env: cliEnv,
    model: spec.model,
    ...(spec.modelProvider ? { modelProvider: spec.modelProvider } : {}),
    reasoning: spec.reasoning,
    dshProvider: spec.dshProvider,
    dshTaskMode: spec.dshTaskMode,
    input: spec.input,
    mcpConfigPath,
    shellCommandTimeoutSec: resolvedShellCommandTimeoutSec,
    ...(systemPromptPath ? { systemPromptPath } : {}),
  });

  let expectedContextIdentity = spec.contextIdentity;
  let observedSessionIdentity: ObservedSessionIdentity | undefined;
  let persistedSessionIdentity: ObservedSessionIdentity | undefined;
  const assertResumeIdentity = async (): Promise<void> => {
    if (!expectedContextIdentity) return;
    if (!spec.getResumeContextIdentity) throw new Error("CONTEXT_RESUME_IDENTITY_SOURCE_MISSING");
    const actual = await spec.getResumeContextIdentity({ sessionId, ...(sessionFile ? { sessionFile } : {}) });
    assertContextResume(expectedContextIdentity, actual);
    if (spec.provider === "pi") {
      if (!sessionFile) throw new Error("CONTEXT_RESUME_SESSION_FILE_MISSING");
      if (actual.session_file !== sessionFile) throw new Error("CONTEXT_RESUME_SESSION_FILE_MISMATCH");
      expectedContextIdentity = { ...expectedContextIdentity, session_file: sessionFile };
    }
  };
  const adapterContext = {
    host: observeRuntimeProcesses(host, secretValues, spec.onEvent, spec.onProcessDiagnostic),
    cwd: "/workspace",
    env: cliEnv,
    model: spec.model,
    ...(spec.modelProvider ? { modelProvider: spec.modelProvider } : {}),
    reasoning: spec.reasoning,
    dshProvider: spec.dshProvider,
    dshTaskMode: spec.dshTaskMode,
    input: spec.input,
    mcpConfigPath,
    shellCommandTimeoutSec: resolvedShellCommandTimeoutSec,
    ...(spec.readOnlyConversation ? { readOnlyConversation: spec.readOnlyConversation } : {}),
    ...(systemPromptPath ? { systemPromptPath } : {}),
    ...(spec.contextIdentity ? { contextIdentity: spec.contextIdentity } : {}),
    // Runtime-owned protocol adapter, separate from optional frozen capability extensions.
    ...(spec.piExtensions || piMainBudgetEnabled || piShellTimeoutEnabled ? {
      piExtensions: [
        ...(spec.piExtensions ?? []),
        ...(piMainBudgetEnabled ? [PI_MAIN_REQUEST_BUDGET_PATH] : []),
        ...(piShellTimeoutEnabled ? [PI_SHELL_COMMAND_TIMEOUT_PATH] : []),
      ],
    } : {}),
  };
  const importedSession = spec.nativeCheckpointSession ?? spec.humanSession;
  let importedSessionFile: string | undefined;
  if (importedSession) {
    if (!spec.contextIdentity || !spec.onSessionIdentity || importedSession.cli !== adapter.id || importedSession.version !== adapter.version)
      throw new Error("HUMAN_NATIVE_SESSION_IDENTITY");
    const checked = projectNativeHumanSession(importedSession.cli, importedSession.version, importedSession.sessionId, importedSession.content);
    if (checked.status !== "supported" || !checked.content) throw new Error("HUMAN_NATIVE_SESSION_FORMAT");
    const safeContent = redactSecretValues(checked.content, secretValues);
    if (spec.nativeCheckpointSession && safeContent !== importedSession.content) throw new Error("PTY_CHECKPOINT_SESSION_CHANGED");
    importedSessionFile = nativeHumanSessionPath(importedSession);
    await host.run(`mkdir -p -- ${shellQuote(path.posix.dirname(importedSessionFile))}`);
    await host.uploadFile(safeContent, importedSessionFile);
    await spec.onSessionIdentity({sessionId:importedSession.sessionId,
      ...(spec.provider === "pi" ? {sessionFile:importedSessionFile} : {})});
  }
  await spec.beforeNativeConversationStart?.();
  let exec = importedSession ? await adapter.resume({...adapterContext, sessionId:importedSession.sessionId,sessionFile:importedSessionFile}) : await adapter.start(adapterContext);
  const adapterState: AdapterRuntimeState = {
    sessionId: importedSession?.sessionId ?? spec.contextIdentity?.session_id,
    sessionFile: importedSessionFile ?? spec.contextIdentity?.session_file,
    model: spec.dshProvider?.model ?? spec.model,
    modelProvider: spec.dshProvider?.provider,
    cwd: "/workspace",
    ...(spec.contextIdentity ? { contextIdentity: spec.contextIdentity } : {}),
  };
  // CLI stdin 在 result 后会 closeStdin()；画布增量仍可能异步 sendMessage。
  const writeEncoded = async (encoded: string) => {
    if (!encoded) return;
    if (exec.stdinClosed) throw new StdinClosedBeforeWriteError();
    await exec.write(encoded);
  };
  const resetPiTurn = () => {
    Object.assign(adapterState, {
      piPendingMessageError: undefined, piMessageOutput: undefined, failed: false, errorDetail: undefined,
      runnerErrorSource: undefined, finalText: undefined, streamedText: undefined, streamedReasoning: undefined,
    });
  };
  let piDriver = spec.provider === "pi" ? new PiRpcDriver(exec, resetPiTurn,
    importedSession && importedSessionFile ? {sessionId:importedSession.sessionId,sessionFile:importedSessionFile} : undefined) : undefined;
  const writeInitialMessage = async (content: string) => {
    if (piDriver) await piDriver.initialize(content, assertPiResumeAllowed);
    else await writeEncoded(adapter.encodeInput(content, adapterState));
  };
  const writeSteerMessage = async (content: string) => {
    if (piDriver && messageIntakeClosed) throw new StdinClosedBeforeWriteError();
    if (piDriver) await piDriver.send(content);
    else await writeEncoded(adapter.encodeSteer ? adapter.encodeSteer(content, adapterState) : adapter.encodeInput(content, adapterState));
  };
  const writeFollowUpMessage = async (content: string) => {
    if (piDriver) await piDriver.send(content);
    else await writeEncoded(adapter.encodeFollowUp ? adapter.encodeFollowUp(content, adapterState) : adapter.encodeInput(content, adapterState));
  };
  let disposeMessageSource: void | RunReadyCleanup;
  let messageIntakeClosed = false;
  const closeMessageIntake = () => {
    if (messageIntakeClosed) return;
    messageIntakeClosed = true;
    if (disposeMessageSource && typeof disposeMessageSource === "object" && typeof disposeMessageSource.closeMessageIntake === "function") {
      void Promise.resolve(disposeMessageSource.closeMessageIntake()).catch(() => {});
    }
  };
  const disposeSource = async () => {
    closeMessageIntake();
    if (typeof disposeMessageSource === "function") await disposeMessageSource();
    else if (disposeMessageSource && typeof disposeMessageSource === "object") await disposeMessageSource.dispose();
  };
  const registerMessageSource = async () => { disposeMessageSource = await spec.onRunReady?.({
    sendMessage: writeSteerMessage,
    readWorkspaceFile: (filePath, maxBytes) => host.readWorkspaceFile(filePath, maxBytes),
    writeWorkspaceFile: (filePath, bytes) => host.writeHumanInboxFile(filePath, bytes),
  }); };
  try {
    // 在首条 prompt 写入 stdin 前注册 Job 级运行 handler，避免 CLI 的首次 API
    // 发现/调用与宿主注册发生竞态。
    if (piDriver) await piDriver.initialize(spec.input, registerMessageSource);
    else { await registerMessageSource(); await writeInitialMessage(spec.input); }
  } catch (error) {
    await disposeSource();
    throw error;
  }
  let checkpointBlocked = false;
  let semanticError: string | undefined;
  const semanticToolState = createSemanticToolState();
  const runtimeWarnings = createRuntimeWarningReporter(adapter, spec.onWarning, value => redactSecretValues(value, secretValues));
  const streamCheckpoint = createRuntimeStreamCheckpoint();
  // 3. 事件流 → 全量事件回调（实时流）+ 节流进度回调（§6.2：原始流不进 events 表）
  let lastPush = 0;
  let progressBuffer = "";
  let stdoutBuffer = "";
  let finalText = "";
  let sessionId = importedSession?.sessionId ?? "";
  let sessionFile = importedSessionFile ?? "";
  let runError: string | undefined;
  let terminalOutcome: RealAgentResult["terminalOutcome"];
  let runnerErrorSource: RealAgentResult["runnerErrorSource"];
  let runnerErrorCode: RealAgentResult["runnerErrorCode"];
  let semanticErrorDetails: RuntimeErrorDetails | undefined;
  const maxCompletionNudges = 3;
  let nudgesLeft = maxCompletionNudges;
  const piRecovery = spec.provider === "pi" && !spec.readOnlyConversation ? new PiLengthRecovery(spec.modelBudget,
    value => redactToolTelemetry(redactRuntimeSecrets(value, secretValues), undefined, 0, secretValues)) : undefined;
  let piRecoveryStopped = false;
  let piThinkingOnlyConsecutive = 0;
  let piThinkingOnlyRecoveriesTotal = 0;
  let sessionResumeAttempts = 0;
  let resumeSkipNotice: string | undefined;
  const sessionResumeMessage = "上游请求暂时失败，请在当前会话中继续完成原任务，不要开启新会话；不要重复已成功的工具调用或副作用，只继续未完成的步骤。";
  const piOutput = new PiRpcOutputCapture(host, secretValues, spec.onRuntimeArtifact, (e) => spec.onEvent?.(e));
  let fatalOutputError: string | undefined;
  const omEnabled = spec.provider === "pi" && Boolean(spec.piExtensions?.some((entry) => entry.endsWith("/pi-observational-memory.ts")));
  const stderrEvidence = new BoundedRuntimeStderrEvidence(
    secretValues,
    (event) => spec.onEvent?.(event),
    RUNTIME_STDERR_EVIDENCE_MAX_BYTES,
    omEnabled,
  );
  const bindObservedResumeIdentity = () => {
    if (!expectedContextIdentity || !sessionId) return;
    if (spec.provider === "pi" && !sessionFile) return;
    if (!expectedContextIdentity.session_id) {
      expectedContextIdentity = {
        ...expectedContextIdentity,
        session_id: sessionId,
        ...(spec.provider === "pi" ? { session_file: sessionFile } : {}),
      };
    }
  };
  const observeSessionIdentity = async (observed: { sessionId?: string; sessionFile?: string }) => {
    if (importedSession && observed.sessionId && observed.sessionId !== importedSession.sessionId) throw new Error("HUMAN_NATIVE_SESSION_IDENTITY_CHANGED");
    const next = mergeObservedSessionIdentity(observedSessionIdentity, observed);
    if (!next) return;
    observedSessionIdentity = next;
    if (spec.provider === "pi" && !next.sessionFile) return;
    if (persistedSessionIdentity?.sessionId === next.sessionId
      && persistedSessionIdentity.sessionFile === next.sessionFile) return;
    await spec.onSessionIdentity?.(next);
    persistedSessionIdentity = next;
    sessionId = next.sessionId;
    sessionFile = next.sessionFile ?? "";
  };
  // 这些值只描述当前消费的进程；每次完成门恢复前必须重置，避免旧进程的
  // final text/result 掩盖后续进程退出。
  let attemptFinalText = "";
  let attemptExitCode = 0;
  let attemptTerminalResult: TerminalProcessAttempt["terminalResult"];
  let attemptCloseReason: TerminalAttemptCloseReason | undefined;
  let attemptStderrTail = "";
  // result 到达后 CLI 在 stream-json 输入模式下驻留等 stdin：门禁未过则催促，否则关 stdin；
  // execd 没有 EOF 控制帧，terminal_result 后有界等待再 kill，避免成功路径挂到 Reaper。
  const stdinCloseKiller = createStdinCloseKiller({
    kill: () => { void exec.kill("terminal_result").catch(() => {}); },
    graceMs: spec.stdinCloseKillMs,
  });
  const closeStdin = (reason?: TerminalAttemptCloseReason) => {
    if (reason) attemptCloseReason = reason;
    if (reason === "terminal_result") closeMessageIntake();
    void exec.closeStdin().catch(() => {});
    stdinCloseKiller.afterClose(reason);
  };
  const recoveryEvent = (code: string, extra: Record<string, unknown> = {}) => spec.onEvent?.(
    redactRuntimeSecrets({ type: "runtime.diagnostic", code, ...piRecovery?.diagnostic(), ...extra }, secretValues) as Record<string, unknown>);
  const assertPiResumeAllowed = async (): Promise<void> => {
    if (!piRecovery?.lengthCount) return;
    const guard = await spec.recoveryGuard?.() ?? { allowed: false, reason: "guard_missing" };
    const reason = spec.completionGate?.() === true ? "completion_accepted" : guard.allowed !== true ? piRecoveryGuardReason(guard.reason) : undefined;
    if (!reason) return;
    piRecoveryStopped = true;
    recoveryEvent("PI_LENGTH_RECOVERY_STOPPED", { reason, cause: "process_resume" });
    attemptTerminalResult = { isError: true, errorDetail: `PI_LENGTH_RECOVERY_STOPPED: ${reason}; prior_runner_error=${runError ?? "unknown"}`, runnerErrorSource: "process" };
    throw new Error(attemptTerminalResult.errorDetail);
  };
  const performPiRecovery = async (action: PiRecoveryAction): Promise<void> => {
    checkpointBlocked = true;
    if (!piRecovery || !piDriver || piRecoveryStopped) return;
    const outcome = await piRecovery.perform(action, { guard: spec.recoveryGuard, completionGate: spec.completionGate,
      emit: recoveryEvent, state: () => piDriver!.queryState(),
      compact: () => piDriver!.compact(PI_LENGTH_COMPACTION_INSTRUCTIONS), send: () => writeFollowUpMessage(PI_LENGTH_RECOVERY_MESSAGE) });
    attemptFinalText = "";
    attemptTerminalResult = outcome.isError === undefined ? undefined : { isError: outcome.isError,
      ...(outcome.error ? { errorDetail: outcome.error, runnerErrorSource: "process" as const } : {}) };
    terminalOutcome = outcome.isError === undefined ? undefined : outcome.isError ? "failure" : "success";
    runnerErrorSource = outcome.isError ? "process" : undefined;
    runnerErrorCode = undefined;
    runError = outcome.error;
    if (outcome.isError !== undefined) { piRecoveryStopped = true; closeStdin("terminal_result"); }
  };
  if (!adapter.capabilities.incrementalMessages) closeStdin("initial_input");
  try {
    while (true) {
      let resumedExec: typeof exec | undefined;
      let resumedInput: string | undefined;
      let processError: unknown;
      let extensionLoadTail = "";
      const piFramer = spec.provider === "pi" ? new PiJsonlFramer(piRpcMaxEventBytes()) : undefined;
      // #944: opt-in reassembly; its deadline timer also fails a silent stream.
      const piChunks = spec.provider === "pi" && piRpcChunkingEnabled()
        ? new PiRpcChunkAssembler({ onExpire: () => {
            processError ??= new Error("PI_RPC_CHUNK_INCOMPLETE");
            fatalOutputError ??= "PI_RPC_CHUNK_INCOMPLETE";
            void exec.kill("output_capture_failure").catch(() => {});
          } })
        : undefined;
      try {
        for await (const chunk of exec) {
          await streamCheckpoint();
          if (chunk.type === "stderr") {
            const stderrChunk = chunk.chunk ?? "";
            attemptStderrTail = (attemptStderrTail + stderrEvidence.push(stderrChunk)).slice(-2000);
            if (omEnabled || piMainBudgetEnabled) {
              extensionLoadTail += stderrChunk;
              if (extensionLoadTail.includes("Failed to load extension:")) {
                fatalOutputError = omEnabled ? "PI_OM_EXTENSION_LOAD_FAILED" : "PI_MAIN_BUDGET_EXTENSION_LOAD_FAILED";
                throw new Error(fatalOutputError);
              }
              if (piMainBudgetEnabled && extensionLoadTail.includes("PI_MAIN_BUDGET_")) {
                fatalOutputError = "PI_MAIN_BUDGET_EXTENSION_FAILED";
                throw new Error(fatalOutputError);
              }
              extensionLoadTail = extensionLoadTail.slice(-128);
            }
            continue;
          }
          if (chunk.type === "exit") {
            attemptExitCode = chunk.exitCode ?? 0;
            continue;
          }
          if (adapter.outputMode === "plain-final") {
            const next = `${stdoutBuffer}${chunk.chunk ?? ""}`;
            if (Buffer.byteLength(next, "utf8") > PLAIN_FINAL_MAX_BYTES) {
              throw new Error("AGENT_CLI_PLAIN_OUTPUT_TOO_LARGE");
            }
            stdoutBuffer = next;
            continue;
          }
          const lines: string[] = [];
          if (!piFramer) {
            stdoutBuffer += chunk.chunk ?? "";
            // 其他 CLI 按行解析，未完成的行留给下一个 chunk。
            let idx: number;
            while ((idx = stdoutBuffer.indexOf("\n")) >= 0) {
              lines.push(stdoutBuffer.slice(0, idx));
              stdoutBuffer = stdoutBuffer.slice(idx + 1);
            }
          }
          const frames = piFramer ? piFramer.frames(chunk.chunk ?? "") : lines.map((line) => ({ line, bytes: Buffer.byteLength(line) }));
          for (const frame of frames) {
            await streamCheckpoint();
            const rawLine = frame.line;
            const line = piFramer ? rawLine : rawLine.trim();
            if (!line) continue;
            const parsedLine = piFramer ? { parsed: parsePiJsonlRecord(line, piFramer.limit) } : parseRuntimeLine(line);
            if (!parsedLine.parsed) {
              checkpointBlocked = true;
              if (parsedLine.warning) spec.onWarning?.(parsedLine.warning);
              continue; // CLI 的非 JSON 噪音行；后续合法行继续处理
            }
            let record = parsedLine.parsed;
            let recordBytes = frame.bytes;
            if (piChunks && isPiRpcChunkFrame(record)) {
              const reassembled = piChunks.accept(record as unknown as PiRpcChunkFrame);
              if (!reassembled) continue; // still buffering this record
              record = reassembled;
              recordBytes = Buffer.byteLength(JSON.stringify(record), "utf8");
            }
            if (spec.readOnlyConversation && runtimeOutputShowsToolActivity(record)) {
              checkpointBlocked = true;
              throw new Error("READ_ONLY_CONVERSATION_TOOL_OUTPUT");
            }
            if (spec.onPtyCheckpoint && ptyCheckpointOutputBlocksCapture(record)) checkpointBlocked = true;
            const rawParsed = piFramer && recordBytes > PI_RPC_INLINE_BYTES
              ? await piDriver!.whileCapturing(() => piOutput.prepare(record!, recordBytes))
              : record;
            if (piRecoveryStopped) continue;
            if (piDriver && !await piDriver.observe(rawParsed)) continue;
            const wasTruncated = piRecovery?.truncated;
            const recoveryAction = piRecovery?.observe(rawParsed);
            if (wasTruncated && piRecovery && !piRecovery.truncated) recoveryEvent("PI_LENGTH_RECOVERY_PROGRESS", { evidence: "valid_response" });
            if (piRecovery) adapterState.piLengthTruncated = piRecovery.truncated;
            const decodedEvents = recoveryAction && rawParsed.type === "response" && rawParsed.command === "compact"
              ? [] : applyRuntimeOutput(adapter, rawParsed, adapterState);
            // A terminal broken stream cannot authorize another model or tool turn (#1695).
            if (piDriver && decodedEvents.some(e => e.is_error === true && typeof e.result === "string" && /malformed server-sent event JSON/iu.test(e.result))) {
              piRecoveryStopped = true;
              closeMessageIntake();
              const summary = rawParsed.type === "compaction_end";
              if (summary) void exec.kill("terminal_result").catch(() => {});
              spec.onEvent?.({ type: "runtime.diagnostic", code: summary ? "PI_AUTO_COMPACTION_STREAM_INTERRUPTED" : "PI_RESPONSE_STREAM_INTERRUPTED",
                execution: "unknown", usage: "unknown", host_action: "stop" });
            }
            await observeSessionIdentity({ sessionId: adapterState.sessionId, sessionFile: adapterState.sessionFile });
            bindObservedResumeIdentity();
            if (recoveryAction) {
              await performPiRecovery(recoveryAction);
              continue;
            }
            for (const event of decodedEvents) {
              let parsed = event;
              const emptyStop = event.type === "agent_settled" && (
                adapter.id === "dsh"
                  ? adapterState.dshStepOutput?.stopWithoutOutput
                  : adapterState.piMessageOutput?.stopWithoutOutput
              );
              if (adapter.id === "pi" && event.type === "agent_settled" && !emptyStop && !adapterState.failed) {
                piThinkingOnlyConsecutive = 0;
              }
              if (emptyStop && spec.completionGate?.() !== true) {
                let thinkingOnlyGuardReason: string | undefined;
                if (adapter.id === "pi" && emptyStop === "thinking_only" && !spec.readOnlyConversation
                  && !adapterState.failed && !adapterState.piPendingMessageError && !piRecoveryStopped
                  && piThinkingOnlyConsecutive < PI_THINKING_ONLY_MAX_RECOVERIES
                  && piThinkingOnlyRecoveriesTotal < PI_THINKING_ONLY_MAX_TOTAL_RECOVERIES
                ) {
                  const guard = await spec.recoveryGuard?.() ?? { allowed: false, reason: "guard_missing" };
                  if (spec.completionGate?.() === true) {
                    // 异步复核期间完成门已被调度器接纳：走正常完成路径，不发纠偏也不报错。
                  } else if (guard.allowed === true) {
                    piThinkingOnlyConsecutive++;
                    piThinkingOnlyRecoveriesTotal++;
                    checkpointBlocked = true;
                    attemptFinalText = "";
                    attemptTerminalResult = undefined;
                    terminalOutcome = undefined;
                    runnerErrorSource = undefined;
                    runnerErrorCode = undefined;
                    runError = undefined;
                    recoveryEvent("PI_THINKING_ONLY_RECOVERY_SENT", {
                      stop_reason: "stop",
                      content_shape: "thinking_only",
                      thinking_only_consecutive: piThinkingOnlyConsecutive,
                      thinking_only_recoveries_used: piThinkingOnlyRecoveriesTotal,
                      thinking_only_max_consecutive: PI_THINKING_ONLY_MAX_RECOVERIES,
                      thinking_only_max_total: PI_THINKING_ONLY_MAX_TOTAL_RECOVERIES,
                    });
                    await writeFollowUpMessage(PI_THINKING_ONLY_RECOVERY_MESSAGE);
                    continue;
                  } else {
                    thinkingOnlyGuardReason = piRecoveryGuardReason(guard.reason);
                  }
                }
                if (spec.completionGate?.() !== true) {
                  const code = adapter.id === "dsh" ? "DSH_MODEL_RESPONSE_WITHOUT_OUTPUT" : "PI_MODEL_RESPONSE_WITHOUT_OUTPUT";
                  recoveryEvent(code, {
                    stop_reason: "stop",
                    content_shape: emptyStop,
                    completion_nudges_used: maxCompletionNudges - nudgesLeft,
                    ...(adapter.id === "pi" ? {
                      thinking_only_recoveries_used: piThinkingOnlyRecoveriesTotal,
                      thinking_only_consecutive: piThinkingOnlyConsecutive,
                      ...(thinkingOnlyGuardReason ? { guard_reason: thinkingOnlyGuardReason } : {}),
                    } : {}),
                  });
                  parsed = { type: "result", subtype: "error", is_error: true, result: `${code}: stop_reason=stop content=${emptyStop}` };
                }
              }
              if (parsed.type === "agent_settled" && piRecovery?.truncated && !adapterState.failed && spec.completionGate?.() !== true) {
                recoveryEvent("PI_RESPONSE_TRUNCATED");
                await performPiRecovery(piRecovery.begin());
                continue;
              }
              if (parsed.type === "runtime_outbound" && typeof parsed.content === "string") {
                await writeEncoded(parsed.content);
                continue;
              }
              if (parsed.type === "runtime_shutdown_ack") {
                closeStdin("terminal_result");
                continue;
              }
              if (parsed.type === "context.compacted" || parsed.type === "context.compaction_unknown") {
                const safeContextEvent = redactToolTelemetry(parsed, undefined, 0, secretValues) as Record<string, unknown>;
                spec.onEvent?.(safeContextEvent);
                const updatedContextIdentity = await spec.onContextEvent?.(safeContextEvent);
                if (parsed.type === "context.compacted" && expectedContextIdentity && updatedContextIdentity) {
                  expectedContextIdentity = updatedContextIdentity;
                } else if (parsed.type === "context.compacted" && expectedContextIdentity) {
                  expectedContextIdentity = {
                    ...expectedContextIdentity,
                    context_id: String(parsed.context_id ?? expectedContextIdentity.context_id),
                    context_revision: Number(parsed.context_revision ?? expectedContextIdentity.context_revision),
                    adapter_id: String(parsed.adapter_id ?? expectedContextIdentity.adapter_id),
                    adapter_version: String(parsed.adapter_version ?? expectedContextIdentity.adapter_version),
                    runtime_identity: String(parsed.runtime_identity ?? expectedContextIdentity.runtime_identity),
                    transform_chain_digest: String(parsed.transform_chain_digest ?? expectedContextIdentity.transform_chain_digest),
                  };
                }
                if (parsed.type === "context.compacted") bindObservedResumeIdentity();
                continue;
              }
              const outcome = mapCliEvent(parsed, (e) => {
                const safeEvent = redactToolTelemetry(e, undefined, 0, secretValues) as Record<string, unknown>;
                if (String(safeEvent.type).startsWith("tool.call.")) checkpointBlocked = true;
                spec.onEvent?.(safeEvent);
                if (safeEvent.type === "tool.call.started") {
                  const input = safeEvent.input && typeof safeEvent.input === "object" ? safeEvent.input as Record<string, unknown> : {};
                  const command = typeof input.command === "string" ? input.command : "";
                  if (/\.deepsonar[\\/]+control(?:-|\.)|control-events\.jsonl/i.test(command)) {
                    spec.onWarning?.({ code: "forbidden_control_file", detail: `command_length=${command.length}` });
                  }
                }
                if (safeEvent.type === "text.delta" && typeof safeEvent.delta === "string") {
                  progressBuffer += safeEvent.delta as string;
                }
              }, semanticToolState, secretValues);
              if (outcome.warnings.length || outcome.isError !== undefined) checkpointBlocked = true;
              for (const warning of outcome.warnings) runtimeWarnings.warn(warning, rawParsed);
              // 首次捕获后保持 session ID 不变；恢复进程只能继续原会话，不能把
              // 后续输出中的其他 ID 提升为新的恢复目标。
              await observeSessionIdentity({ sessionId: outcome.sessionId, sessionFile: outcome.sessionFile });
              bindObservedResumeIdentity();
              if (outcome.isError !== undefined) {
                attemptTerminalResult = {
                  isError: outcome.isError,
                  ...(outcome.errorDetail !== undefined ? { errorDetail: outcome.errorDetail } : {}),
                  ...(outcome.runnerErrorSource ? { runnerErrorSource: outcome.runnerErrorSource } : {}),
                  ...(outcome.runnerErrorCode ? { runnerErrorCode: outcome.runnerErrorCode } : {}),
                };
                terminalOutcome = outcome.isError ? "failure" : "success";
                runnerErrorSource = outcome.isError ? outcome.runnerErrorSource ?? "structured_terminal" : undefined;
                runnerErrorCode = outcome.isError && runnerErrorSource === "structured_terminal" ? outcome.runnerErrorCode : undefined;
                // 即使 Provider 省略最终文本，只要发出终态成功/失败，也覆盖上一轮结果。
                runError = resolveTerminalRunError(outcome);
              }
              if (outcome.finalText !== undefined) {
                if (outcome.isError !== true && piRecovery?.lengthCount && spec.completionGate?.() !== true) {
                  const authority = await spec.recoveryGuard?.() ?? { allowed: false, reason: "guard_missing" };
                  if (!authority.allowed || spec.completionGate?.() === true) { await performPiRecovery("stop"); continue; }
                }
                // 每次完成门尝试都有独立终态。后续成功清除临时 Provider 错误；
                // 重试耗尽时以最后一次失败为准。
                attemptFinalText = outcome.finalText;
                finalText = outcome.finalText;
                if (outcome.isError !== true && spec.completionGate && !spec.completionGate() && nudgesLeft > 0) {
                  nudgesLeft--;
                  const nudge = spec.nudgeMessage ??
                    "协议要求的系统工具调用还没有完成。请立即通过 Job 控制 API 提交（不要只用文本描述），然后结束本轮。";
                  if (adapter.capabilities.incrementalMessages) {
                    attemptFinalText = "";
                    attemptTerminalResult = undefined;
                    terminalOutcome = undefined;
                    runnerErrorSource = undefined;
                    runnerErrorCode = undefined;
                    await writeFollowUpMessage(nudge);
                  } else {
                    if (!sessionId) throw new Error(`AGENT_CLI_COMPLETION_GATE_SESSION_MISSING: ${adapter.id}`);
                    await assertResumeIdentity();
                    resumedExec = await adapter.resume({ ...adapterContext, ...(expectedContextIdentity ? { contextIdentity: expectedContextIdentity } : {}), input: nudge, sessionId, ...(sessionFile ? { sessionFile } : {}) });
                    resumedInput = nudge;
                  }
                } else if (adapter.encodeShutdown) {
                  closeMessageIntake();
                  await writeEncoded(adapter.encodeShutdown(adapterState));
                } else {
                  closeStdin("terminal_result");
                }
              }
              const now = Date.now();
              if (progressBuffer.length > 0 && now - lastPush > 4000) {
                lastPush = now;
                spec.onProgress?.(progressBuffer.slice(-200));
                progressBuffer = "";
              }
            }
          }
        }
      } catch (error) {
        processError = error;
        if (error instanceof Error && error.message.startsWith("PI_RPC_")) fatalOutputError = error.message;
        await exec.kill("runtime_exception").catch(() => {});
      } finally {
        processError ??= piDriver?.finishError();
        piDriver?.dispose();
        stdinCloseKiller.cancel();
        if (piFramer) {
          try {
            piFramer.finish();
          } catch (error) {
            processError ??= error;
            if (error instanceof Error && error.message.startsWith("PI_RPC_")) fatalOutputError = error.message;
          }
        }
        // #944: a half-received chunk group must fail closed, never dispatch partial data.
        if (piChunks && !piChunks.idle) {
          processError ??= new Error("PI_RPC_CHUNK_INCOMPLETE");
          fatalOutputError ??= "PI_RPC_CHUNK_INCOMPLETE";
        }
        piChunks?.dispose();
      }
      attemptStderrTail = (attemptStderrTail + stderrEvidence.flushPending()).slice(-2000);
      if (adapter.outputMode === "plain-final" && !processError) {
        const plainResult = normalizePlainFinalOutput(
          stdoutBuffer,
          attemptStderrTail,
          attemptExitCode,
          { adapterId: adapter.id, completionGate: spec.completionGate?.() ?? true },
        );
        for (const event of plainResult.events) spec.onEvent?.(event);
        attemptFinalText = plainResult.text;
        finalText = plainResult.text;
        attemptTerminalResult = {
          isError: plainResult.terminalOutcome !== "success",
          ...(plainResult.error ? { errorDetail: plainResult.error } : {}),
        };
      }
      const processErrorText = processError
        ? ptyTransportFailureCode(processError) ?? [runtimeErrorText(processError), attemptStderrTail].filter(Boolean).join(": ")
        : undefined;
      const attemptOutcome: TerminalProcessOutcome = semanticError
        ? { observed: false }
        : processError && !canRetainTerminalResult(processError, attemptTerminalResult, attemptCloseReason, Boolean(exec.getTerminationDiagnostic))
          ? {
              observed: true,
              error: piRecoveryStopped && attemptTerminalResult?.errorDetail
                ? `${attemptTerminalResult.errorDetail}; shutdown_transport=${processErrorText || "unknown"}` : processErrorText || "agent CLI 运行失败",
              terminalOutcome: "failure",
              runnerErrorSource: "process",
            }
          : resolveTerminalProcessOutcome({
              finalText: attemptFinalText,
              exitCode: attemptExitCode,
              terminalResult: attemptTerminalResult,
              closeReason: attemptCloseReason,
              stderrTail: attemptStderrTail,
            });
      if (attemptOutcome.observed) {
        runError = attemptOutcome.error;
        terminalOutcome = attemptOutcome.terminalOutcome;
        runnerErrorSource = adapter.outputMode === "plain-final" && attemptOutcome.error
          ? "process"
          : attemptOutcome.runnerErrorSource;
        runnerErrorCode = adapter.outputMode === "plain-final" ? undefined : attemptOutcome.runnerErrorCode;
      }
      if (!spec.readOnlyConversation && !resumedExec && !semanticError && !piRecoveryStopped && attemptOutcome.error) {
        const reason = classifyCliSessionResumeError(attemptOutcome.error);
        if (reason === "context_window_exceeded") {
          const notice = "context_window_exceeded:compaction_required";
          if (resumeSkipNotice !== notice) {
            resumeSkipNotice = notice;
            spec.onWarning?.({ code: "cli_session_resume_skipped", detail: notice });
            spec.onEvent?.({ type: "run.retry_skipped", reason, cause: "compaction_required" });
          }
        } else if (reason) {
          if (!adapter.persistentSessionResume) {
            runError = `CONTEXT_RESUME_UNSUPPORTED: ${adapter.id} SDK cannot reopen a persisted session after process exit; start a new Job explicitly.`;
            terminalOutcome = "failure";
            runnerErrorSource = "process";
            runnerErrorCode = undefined;
            break;
          }
          const canResume = Boolean(sessionId && sessionResumeAttempts < CLI_SESSION_RESUME_MAX_ATTEMPTS);
          if (canResume) {
            sessionResumeAttempts++;
            const attempt = sessionResumeAttempts;
            const delayMs = cliSessionResumeDelayMs(attempt);
            spec.onEvent?.({ type: "run.retrying", reason, attempt, delayMs });
            await waitForCliSessionResume(attempt);
            try {
              await assertPiResumeAllowed();
              await assertResumeIdentity();
              resumedExec = await adapter.resume({ ...adapterContext, ...(expectedContextIdentity ? { contextIdentity: expectedContextIdentity } : {}), input: sessionResumeMessage, sessionId, ...(sessionFile ? { sessionFile } : {}) });
              resumedInput = sessionResumeMessage;
            } catch (resumeError) {
              if (piRecoveryStopped || resumeError instanceof Error && resumeError.message.startsWith("CONTEXT_RESUME_")) throw resumeError;
              const detail = runtimeErrorText(resumeError).slice(0, 280) || "unknown_resume_error";
              spec.onWarning?.({ code: "cli_session_resume_failed", detail });
              runError = `AGENT_CLI_RESUME_FAILED: ${adapter.id}`;
              terminalOutcome = "failure";
              runnerErrorSource = "process";
              runnerErrorCode = undefined;
            }
          } else {
            const cause = !sessionId
              ? "session_missing"
              : "attempts_exhausted";
            const notice = `${reason}:${cause}`;
            if (resumeSkipNotice !== notice) {
              resumeSkipNotice = notice;
              spec.onWarning?.({ code: "cli_session_resume_skipped", detail: notice });
              spec.onEvent?.({ type: "run.retry_skipped", reason, cause });
            }
          }
        }
      }
      if (!resumedExec) break;
      checkpointBlocked = true;
      exec = resumedExec;
      if (spec.provider === "pi") {
        resetPiTurn();
        adapterState.sessionId = undefined;
        adapterState.sessionFile = undefined;
        piDriver = new PiRpcDriver(exec, resetPiTurn, { sessionId, sessionFile });
      }
      // 只有增量 CLI 通过 stream-json stdin 注入恢复消息；Codex/OpenCode
      // 已把恢复消息作为固定命令参数传入，不能再重复写入 stdin。
      stdoutBuffer = "";
      attemptFinalText = "";
      attemptExitCode = 0;
      attemptTerminalResult = undefined;
      attemptCloseReason = undefined;
      attemptStderrTail = "";
      if (adapter.capabilities.incrementalMessages && resumedInput) {
        await writeInitialMessage(resumedInput);
      }
    }
  } catch (e) {
    // An exception while handling the current attempt is the latest runner
    // failure. Keep semanticError separate so host validation remains
    // fail-closed even if the session emitted ordinary text afterwards.
    // A confirmed host kill preserves the observed terminal, including its
    // failure reason. Unexpected PTY loss cannot be hidden by closeStdin().
    if (!semanticError && !canRetainTerminalResult(e, attemptTerminalResult, attemptCloseReason, Boolean(exec.getTerminationDiagnostic))) {
      runError = e instanceof Error ? e.message : String(e);
      terminalOutcome = "failure";
      runnerErrorSource = "process";
      runnerErrorCode = undefined;
    }
  } finally {
    piDriver?.dispose();
    stdinCloseKiller.cancel();
    discardPendingSemanticTools(semanticToolState);
    await disposeSource();
    runtimeWarnings.flush();
  }
  stderrEvidence.finish();
  if (fatalOutputError) {
    runError = fatalOutputError;
    terminalOutcome = "failure";
    runnerErrorSource = "process";
    runnerErrorCode = undefined;
    spec.onEvent?.({ type: "runtime.diagnostic", code: fatalOutputError.split(":")[0], capture_complete: false });
  }

  // 4. 读回结果文件
  const files: Record<string, string> = {};
  for (const path of spec.resultFiles ?? []) {
    try {
      const text = await readSandboxFileText(host, path);
      if (text !== null) files[path] = redactRuntimeText(text, secretValues);
    } catch {
      // 文件不存在 = agent 没写，容忍
    }
  }
  // The host can seal the failed owner before runtime-home removal.
  const readSession = () => CLI_SESSION_ADAPTERS[spec.provider].exportSession({
    run: command => host.run(command, { timeoutMs: 20_000, env: cliEnv }),
    readText: filePath => readSandboxFileText(host, filePath),
  }, sessionId, sessionFile || undefined);
  const termination = exec.getTerminationDiagnostic?.();
  if (spec.onPtyCheckpoint && sessionId && !checkpointBlocked && !stdoutBuffer.length && !semanticError && !fatalOutputError
    && runnerErrorSource === "process" && /^OPENSANDBOX_PTY_TRANSPORT_(ERROR|CLOSED)(:|$)/u.test(runError ?? "")
    && termination?.source === "opensandbox_pty" && termination.phase === "stream"
    && ["transport_error","transport_closed"].includes(termination.termination)
    && !termination.host_kill_requested && !termination.close_requested && !termination.exit_frame?.valid) {
    try {
      await spec.onPtyCheckpoint({ sessionId, readSession });
    } catch {
      // A capture error must not replace the original transport failure.
      spec.onEvent?.({ type: "runtime.diagnostic", code: "PTY_CHECKPOINT_CAPTURE_FAILED" });
    }
  }
  // 在沙箱销毁前按 CLI 专属规则归档原始 Session。捕获失败不覆盖 Agent 的主运行结果。
  const rawSession = sessionId
    ? await readSession().catch((error) => ({
        cli: spec.provider,
        sessionId,
        artifacts: [],
        captureError: error instanceof Error ? error.message : String(error),
      }))
    : undefined;
  const session = rawSession
    ? redactRuntimeSecrets(rawSession, secretValues) as SessionBundle
    : undefined;
  await host.run(`rm -rf -- ${shellQuote(RUNTIME_HOME)}`).catch(() => {});
  // 结果已经进入调度器内存后立即从 Worker 工作区删除；即使后续解析失败也不遗留。
  // 每个 Job 随后还会由 dispatcher 销毁独立沙箱，这是显式清理之外的第二道保障。
  const cleanupPaths = [...(spec.resultFiles ?? [])]
    .filter((p) => p.startsWith("/workspace/"));
  if (cleanupPaths.length > 0) {
    await host.run(`rm -f -- ${cleanupPaths.map((p) => shellQuote(p)).join(" ")}`).catch(() => {});
  }

  // 诊断单独记录，保留完成拒绝码与 PTY 错误码的精确匹配（#1715）。
  if (piRecovery?.lengthCount) recoveryEvent("PI_LENGTH_RECOVERY_FINAL");
  return {
    text: redactRuntimeText(finalText, secretValues),
    files,
    session,
    ...(semanticError
      ? { error: `语义事件处理失败: ${redactRuntimeText(semanticError, secretValues)}` }
      : runError
        ? { error: redactRuntimeText(runError, secretValues) }
        : {}),
    ...(semanticError
      ? { errorKind: "semantic" as const }
      : runError
        ? { errorKind: "runner" as const }
        : {}),
    ...(semanticErrorDetails ? { errorDetails: redactRuntimeSecrets(semanticErrorDetails, secretValues) as RuntimeErrorDetails } : {}),
    ...(runError && !semanticError && runnerErrorSource ? { runnerErrorSource } : {}),
    ...(runError && !semanticError && runnerErrorCode ? { runnerErrorCode } : {}),
    ...(terminalOutcome ? { terminalOutcome } : {}),
    ...(sessionFile ? { sessionFile } : {}),
  };
}
