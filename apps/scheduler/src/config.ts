import { existsSync, readFileSync } from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import { allDeviceRigs, defaultDeviceRig, parseDeviceRigs } from "./device-rigs.js";
import path from "node:path";
import { RUNTIME_IMAGE_REGISTRY_DEFAULT_SYNC_SEC, RUNTIME_IMAGE_REGISTRY_MAX_SYNC_SEC } from "./runtime-image-registry-timing.js";
import { parsePlatformSandboxLimitsEnv } from "./domains/role-runtime-snapshot/sandbox-limits.js";

const DEFAULT_SHARED_ASSETS_HELPER_IMAGE =
  "docker.io/library/busybox@sha256:d08c8fa1bd2ff48a2e28bab531d5076edf66eed42730a526557206210ebe529c";

/** 无依赖 .env 加载（Node 20+；不覆盖已有环境变量） */
function loadEnvFile() {
  // The offline upgrade CLI supplies the entire Compose environment via stdin.
  if (process.env.DEEPSONAR_OFFLINE_PREFLIGHT === "1") return;
  const candidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "../../.env"), // 从 apps/scheduler 启动时
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || line.trim().startsWith("#")) continue;
      if (process.env[m[1]] === undefined) process.env[m[1]] = m[2];
    }
    return;
  }
}
loadEnvFile();

// Record malformed explicit bootstrap values without changing normal fallback
// behavior. The offline preflight reports only names, never raw values.
export const configInputErrors = new Set<string>();
function recordConfigInput(name: string, valid: boolean): void {
  if (process.env[name] !== undefined && process.env[name] !== "" && !valid) configInputErrors.add(name);
}

function str(name: string, dflt = ""): string {
  return process.env[name] ?? dflt;
}
function int(name: string, dflt: number): number {
  const v = Number(process.env[name]);
  recordConfigInput(name, Number.isFinite(v) && v > 0);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}
/** Usage quotas are opt-in. Invalid explicit input must never widen a limit. */
function usageLimit(name: string, max: number, allowUnlimited = false): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return 0;
  if (allowUnlimited && /^unlimited$/i.test(raw.trim())) return 0;
  const value = Number(raw);
  if (Number.isSafeInteger(value) && value >= 0 && value <= max) return value;
  configInputErrors.add(name);
  // Offline validation reports sanitized field errors instead of starting a runtime.
  if (process.env.DEEPSONAR_OFFLINE_PREFLIGHT === "1") return 0;
  throw new Error(`[config] ${name} must be an integer between 0 and ${max}`);
}
/** 沙箱启动并发默认值（覆盖 #1123 单项）：削平并发冷启动尖峰，显式 unlimited 或库内 null 仍表示不限。 */
export const DEFAULT_PROVISION_CONCURRENCY = 2;

/** Missing concurrency caps use defaultValue (null=unlimited). Explicit invalid caps reject startup. */
function concurrencyLimit(
  name: string,
  defaultValue: number | null = null,
  options?: { allowUnlimitedKeyword?: boolean },
): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return defaultValue;
  if (options?.allowUnlimitedKeyword && /^unlimited$/i.test(raw.trim())) return null;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= 1 && value <= 1000) return value;
  configInputErrors.add(name);
  if (process.env.DEEPSONAR_OFFLINE_PREFLIGHT === "1") return defaultValue;
  throw new Error(
    `[config] ${name} must be an integer between 1 and 1000${options?.allowUnlimitedKeyword ? ", unlimited" : ""}, or blank`,
  );
}
/** Bounded positive integer configuration; invalid or out-of-range values use the safe default. */
function boundedInt(name: string, dflt: number, max: number): number {
  const v = Number(process.env[name]);
  recordConfigInput(name, Number.isSafeInteger(v) && v > 0 && v <= max);
  return Number.isSafeInteger(v) && v > 0 && v <= max ? v : dflt;
}
/** Safety controls reject invalid explicit values; offline preflight keeps a positive fallback. */
function strictBoundedInt(name: string, dflt: number, max: number): number {
  if (process.env[name] === undefined || process.env[name]!.trim() === "") return dflt;
  const value = boundedInt(name, dflt, max);
  if (configInputErrors.has(name) && process.env.DEEPSONAR_OFFLINE_PREFLIGHT !== "1") {
    throw new Error(`[config] ${name} must be an integer between 1 and ${max}`);
  }
  return value;
}
function boundedNonNegativeInt(
  name: string,
  dflt: number,
  max: number,
): number {
  const v = Number(process.env[name]);
  recordConfigInput(name, Number.isSafeInteger(v) && v >= 0 && v <= max);
  return Number.isSafeInteger(v) && v >= 0 && v <= max ? v : dflt;
}
function percent(name: string, dflt: number): number {
  const v = Number(process.env[name]);
  recordConfigInput(name, Number.isFinite(v) && v > 0 && v <= 100);
  return Number.isFinite(v) && v > 0 && v <= 100 ? v : dflt;
}
function bool(name: string, dflt: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return dflt;
  recordConfigInput(name, ["1", "true", "yes", "on", "0", "false", "no", "off"].includes(v.toLowerCase()));
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}
/** Comma-separated allowlist. Empty/missing means "not configured". */
function csv(name: string): { configured: boolean; values: string[] } {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "")
    return { configured: false, values: [] };
  return {
    configured: true,
    values: raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
/** 配置的多 rig 注册表：默认 rig（单 URL 模式）+ `DEEPSONAR_DEVICE_RIGS` 里的具名 rig。 */
function deviceRigs() {
  const parsed = parseDeviceRigs(process.env.DEEPSONAR_DEVICE_RIGS);
  return allDeviceRigs(
    defaultDeviceRig(process.env.DEEPSONAR_DEVICE_BROKER_URL, process.env.DEEPSONAR_DEVICE_BROKER_TOKEN),
    parsed.rigs,
  );
}
/** 被丢弃的 `DEEPSONAR_DEVICE_RIGS` 条目原因（形状描述，不含凭据），供启动日志暴露配置错误。 */
function invalidDeviceRigEntries(): string[] {
  return parseDeviceRigs(process.env.DEEPSONAR_DEVICE_RIGS).invalid;
}

/** 平台允许的设备 transport；未配置时只开 adb（hdc 需显式加入）。 */
function deviceTransports(): string[] {
  const { values } = csv("DEEPSONAR_DEVICE_TRANSPORTS");
  return values.length > 0 ? values : ["adb"];
}
/** Hop count for Fastify trustProxy; 0 disables. Invalid values use the default. */
function trustProxyHops(name: string, dflt: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return dflt;
  const v = Number(raw);
  recordConfigInput(name, Number.isSafeInteger(v) && v >= 0 && v <= 8);
  return Number.isSafeInteger(v) && v >= 0 && v <= 8 ? v : dflt;
}

const PRIVATE_IPV4_RE = /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[0-1])\.)/;
const PRIVATE_IPV6_RE = /^(?:::1|(?:0+:){7}0*1|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/;

function isTrustedProxyPeer(address: string): boolean {
  const normalized = address.trim().toLowerCase().replace(/^::ffff:/, "");
  if (isIPv4(normalized)) return PRIVATE_IPV4_RE.test(normalized);
  if (isIPv6(normalized)) return PRIVATE_IPV6_RE.test(normalized);
  return false;
}

/** Fastify 5.12+ 移除了纯数字 hop trustProxy；仅在代理对端属于本地/内网且未超跳数上限时信任转发头。 */
export function buildTrustProxyOption(hops: number): false | ((address: string, hop: number) => boolean) {
  if (!Number.isSafeInteger(hops) || hops <= 0) return false;
  return (address: string, hop: number) => hop < hops && isTrustedProxyPeer(address);
}

const configuredDiskWarningPercent = percent(
  "DEEPSONAR_HOST_DISK_WARNING_PERCENT",
  85,
);
const configuredDiskErrorPercent = percent(
  "DEEPSONAR_HOST_DISK_ERROR_PERCENT",
  90,
);
const hostDiskWarningPercent =
  configuredDiskWarningPercent < configuredDiskErrorPercent
    ? configuredDiskWarningPercent
    : 85;
const hostDiskErrorPercent =
  configuredDiskWarningPercent < configuredDiskErrorPercent
    ? configuredDiskErrorPercent
    : 90;

const createCircuitCooldownSec = strictBoundedInt("OPENSANDBOX_CREATE_CIRCUIT_COOLDOWN_SECS", 30, 300);
const createCircuitMaxCooldownSec = strictBoundedInt("OPENSANDBOX_CREATE_CIRCUIT_MAX_COOLDOWN_SECS", 300, 300);
if (createCircuitMaxCooldownSec < createCircuitCooldownSec) {
  configInputErrors.add("OPENSANDBOX_CREATE_CIRCUIT_MAX_COOLDOWN_SECS");
  if (process.env.DEEPSONAR_OFFLINE_PREFLIGHT !== "1") {
    throw new Error("[config] OPENSANDBOX_CREATE_CIRCUIT_MAX_COOLDOWN_SECS must be at least OPENSANDBOX_CREATE_CIRCUIT_COOLDOWN_SECS");
  }
}

const storageBlobDir = path.resolve(process.cwd(), str("BLOB_DIR", "./data/blobs"));

export const config = {
  databaseUrl: str(
    "DATABASE_URL",
    "postgres://deepsonar:deepsonar@localhost:5432/deepsonar",
  ),
  port: int("SCHEDULER_PORT", 3100),
  /** 监听地址：默认只绑回环（P0 可信网络）；容器部署显式设 0.0.0.0 */
  host: str("SCHEDULER_HOST", "127.0.0.1"),
  /**
   * Official compose is Browser → Web → Scheduler. Trust exactly that one hop
   * so `req.ip` is the TCP peer Web observed. Extra untrusted proxies collapse
   * the login IP bucket to the last hop Web sees. 0 disables (direct access).
   */
  http: {
    trustProxyHops: trustProxyHops("DEEPSONAR_TRUST_PROXY_HOPS", 1),
  },

  /** 平台 API Token 鉴权（SEC-01/§6.1）；跨出回环部署必须 DEEPSONAR_AUTH_REQUIRED=true */
  auth: {
    required: bool("DEEPSONAR_AUTH_REQUIRED", false),
    /** 引导管理员 token（不落库）；用于首次创建 DB token 与应急 */
    adminToken: str("DEEPSONAR_ADMIN_TOKEN"),
    /** token 格式中的环境段：deepsonar_<env>_<prefix>_<secret> */
    tokenEnv: str("DEEPSONAR_TOKEN_ENV", "dev"),
  },

  /** Provider Credential 主密钥（§6.2：与密文不同库；文件优先） */
  credentials: {
    masterKeyFile: str("DEEPSONAR_MASTER_KEY_FILE"),
    masterKey: str("DEEPSONAR_MASTER_KEY"),
  },

  limits: {
    maxGlobalJobs: concurrencyLimit("MAX_GLOBAL_JOBS"),
    maxJobsPerProject: concurrencyLimit("MAX_JOBS_PER_PROJECT"),
    /** Provisioning admission 兜底（默认 2）；落库的全局规则拥有最终权威，显式 null 表示不限。 */
    maxConcurrentProvisioning: concurrencyLimit("PROVISION_CONCURRENCY", DEFAULT_PROVISION_CONCURRENCY, {
      allowUnlimitedKeyword: true,
    }),
    maxFollowupsPerJob: int("MAX_FOLLOWUPS_PER_JOB", 60),
    maxFollowupDepth: int("MAX_FOLLOWUP_DEPTH", 12),
    maxAutoRetries: int("MAX_AUTO_RETRIES", 6),
  },

  timeouts: {
    auditSec: int("DEFAULT_AUDIT_TIMEOUT_SEC", 18_000),
    verifySec: int("DEFAULT_VERIFY_TIMEOUT_SEC", 10_800),
    /** provision（起沙箱）独立超时（§8.3）；claimed/provisioning 超过该时长由 reaper 判 failed */
    provisionSec: int("PROVISION_TIMEOUT_SEC", 300),
    /** 单条 Shell 命令执行默认超时（秒，仅限 bash/shell 命令，跨受治理 CLI 统一生效）；Chrome 镜像另有 per-image 下限。 */
    shellCommandTimeoutSec: Math.max(10, boundedInt("DEFAULT_SHELL_COMMAND_TIMEOUT_SEC", 300, 10_800)),
    leaseTtlSec: int("LEASE_TTL_SEC", 120),
    reaperIntervalSec: int("REAPER_INTERVAL_SEC", 30),
    /** running Job 无语义事件且无在飞 tool.call 超过此时长则判失败；0 关闭。默认 15 分钟。chrome 镜像另有 per-image 下限。 */
    stallSec:
      Number(process.env.DEEPSONAR_JOB_STALL_SEC) === 0
        ? 0
        : int("DEEPSONAR_JOB_STALL_SEC", 900),
    /**
     * waiting_human 独立预算（#536）：从最近一次 `human` 事件起算，超时 Job → failed(human_timeout)。
     * 0 关闭。默认 30 分钟。不占用 5 小时 audit timeout，也不与 Finding needs_human / 画布 human 投影共用时钟。
     */
    waitingHumanSec:
      Number(process.env.DEEPSONAR_WAITING_HUMAN_TIMEOUT_SEC) === 0
        ? 0
        : int("DEEPSONAR_WAITING_HUMAN_TIMEOUT_SEC", 1_800),
    /** 任务领取的兜底轮询（默认 0=关闭，纯 LISTEN/NOTIFY 事件驱动） */
    dispatchPollSec: int("DEEPSONAR_DISPATCH_POLL_SEC", 0),
  },

  rules: {
    /** 默认自动验证中危及以上；项目/全局 `minVerifySeverity` 可覆盖 */
    minVerifySeverity: str("MIN_VERIFY_SEVERITY", "medium"),
    /**
     * wait_evidence 门禁结论不变的连续轮次上限（#519）。
     * 默认 2；0 关闭该刹车。范围 0..5。
     */
    maxNoProgressRounds: boundedNonNegativeInt("DEEPSONAR_MAX_NO_PROGRESS_ROUNDS", 2, 5),
  },

  /** hub 循环（Cairn 式图语义）：角色 job 成功后触发 hub_reason 读图决策 */
  hub: {
    enabled: bool("DEEPSONAR_HUB_ENABLED", true),
    /** 0 = unlimited。未设置或 `unlimited`/`0` 都不按轮次停；正整数才是护栏。 */
    maxRounds: usageLimit("DEEPSONAR_HUB_MAX_ROUNDS", 10_000, true),
    maxIntents: int("DEEPSONAR_HUB_MAX_INTENTS", 6),
  },

  /** Server-side graph prompt budgets (Issue #30). */
  graph: {
    maxYamlCharsHub: int("MAX_GRAPH_YAML_CHARS_HUB", 48_000),
    maxYamlCharsAgent: int("MAX_GRAPH_YAML_CHARS_AGENT", 16_000),
    maxYamlCharsVerify: int("MAX_GRAPH_YAML_CHARS_VERIFY", 24_000),
    maxYamlCharsReport: int("MAX_GRAPH_YAML_CHARS_REPORT", 8_000),
    maxFindingReportInputChars: int("MAX_FINDING_REPORT_INPUT_CHARS", 40_000),
    queryMaxCalls: usageLimit("DEEPSONAR_GRAPH_QUERY_MAX_CALLS", Number.MAX_SAFE_INTEGER),
    queryMaxBytes: usageLimit("DEEPSONAR_GRAPH_QUERY_MAX_BYTES", Number.MAX_SAFE_INTEGER),
  },

  modelCatalogTtlMs: boundedInt("DEEPSONAR_MODEL_CATALOG_TTL_SEC", 1_800, 86_400) * 1000,

  /**
   * 凭据 model_catalog_json 非空时，Job 冻结前校验解析模型是否在目录内（#570）。
   * 设为 true 时关闭 fail-closed，供 alias 网关直通。#697 起 RoleConfig 字段不再授权；另见管理员项目 Agent allowlist。
   */
  allowModelCatalogPassthrough: bool("DEEPSONAR_ALLOW_MODEL_CATALOG_PASSTHROUGH", false),

  /** Model Gateway（§6.3）：沙箱持短期 DEEPSONAR_JOB_TOKEN 经网关调用模型，不持有长期 Key */
  gateway: {
    /** Opt-in repair allowance; absent/0 is unlimited. Frozen on first rejection. */
    repairMaxTokens: usageLimit("DEEPSONAR_REPAIR_MAX_TOKENS", 2_000_000),
    /**
     * #1476：注入沙箱的模型请求重试次数（含第一次）。Pi 与 DSH 同源读取；
     * 非法值由沙箱侧按默认 30 处理并记告警，不阻塞执行。
     */
    modelRetryMaxAttempts: str("DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS", "30"),
    /** Endpoint injected into every real sandbox CLI configuration. */
    sandboxUrl: str(
      "DEEPSONAR_GATEWAY_SANDBOX_URL",
      "http://deepsonar-gateway-proxy:3100/gateway",
    ),
    /** URL used only by the managed proxy to reach Scheduler /gateway. */
    proxyUpstreamUrl: str(
      "DEEPSONAR_GATEWAY_PROXY_UPSTREAM_URL",
      "http://host.docker.internal:3100/gateway",
    ),
    /** Job Token 默认请求上限；0 = 不限制。落库后由配置中心覆盖。 */
    maxRequests: usageLimit("DEEPSONAR_JOB_TOKEN_MAX_REQUESTS", 1_000_000),
    /** Job Token 生命周期（秒），应 ≥ job timeout */
    tokenTtlSec: int("DEEPSONAR_JOB_TOKEN_TTL_SEC", 4 * 3600),
    /** 转发上游超时（毫秒；流式为首字节超时） */
    upstreamTimeoutMs: int("DEEPSONAR_GATEWAY_UPSTREAM_TIMEOUT_MS", 3_000_000),
    /** managed gateway `docker run` 独立超时，不占用 Job provision 预算（vfs/慢盘可加大） */
    createTimeoutSec: int("DEEPSONAR_GATEWAY_CREATE_TIMEOUT_SEC", 600),
  },

  /** Job-scoped runtime control API (never the management API). */
  platformApi: {
    /** Fixed sidecar URL reachable from restricted sandboxes; no localhost fallback. */
    sandboxUrl: str(
      "DEEPSONAR_API_SANDBOX_URL",
      "http://deepsonar-gateway-proxy:3100/control/v1",
    ),
  },

  /**
   * 真实设备接入（#495）：调度器不直连物理设备，只用 broker 暴露的可租借端点。
   * 默认关闭；未配置 broker 时所有设备需求 fail closed（device_not_authorized）。
   */
  device: {
    enabled: bool("DEEPSONAR_DEVICE_ENABLED", false),
    /**
     * 平台允许的 transport 白名单（逗号分隔）。默认只开 adb（与 #495 行为一致），hdc 需显式加入；
     * 未实现的 transport 无论怎么配都会被拒（#504）。
     */
    transports: deviceTransports(),
    brokerUrl: str("DEEPSONAR_DEVICE_BROKER_URL"),
    /** Scheduler → broker 的入站凭据（broker 自己的短期凭据，不是 Provider/模型密钥）。 */
    brokerToken: str("DEEPSONAR_DEVICE_BROKER_TOKEN"),
    /** 目标 rig 注册表；默认 rig 来自上面的 brokerUrl/brokerToken，其余来自 DEEPSONAR_DEVICE_RIGS。 */
    rigs: deviceRigs(),
    invalidRigEntries: invalidDeviceRigEntries(),
    /** 租约 token HMAC 共享密钥；只用于 mint/verify 租约 token。 */
    leaseSecret: str("DEEPSONAR_DEVICE_LEASE_SECRET"),
    acquireTimeoutMs: int("DEEPSONAR_DEVICE_ACQUIRE_TIMEOUT_MS", 15_000),
    releaseTimeoutMs: int("DEEPSONAR_DEVICE_RELEASE_TIMEOUT_MS", 5_000),
  },

  /** 数据库连接治理（§12.3）：池上限、语句/空闲超时 */
  db: {
    poolMax: int("DEEPSONAR_DB_POOL_MAX", 20),
    statementTimeoutMs: int("DEEPSONAR_DB_STATEMENT_TIMEOUT_MS", 60_000),
    idleTimeoutSec: int("DEEPSONAR_DB_IDLE_TIMEOUT_SEC", 30),
    connectTimeoutSec: int("DEEPSONAR_DB_CONNECT_TIMEOUT_SEC", 10),
  },

  runtime: {
    provider: str("SANDBOX_PROVIDER", "opensandbox"),
    /** fake=内置假 agent（联调用）；real=OpenSandbox 真实沙箱 */
    agentMode: str("AGENT_MODE", "real"),
    workerNodes: {
      bootstrapToken: str("DEEPSONAR_WORKER_BOOTSTRAP_TOKEN"),
      seedLocal: bool("DEEPSONAR_WORKER_SEED_LOCAL", true),
      localNodeId: str("DEEPSONAR_WORKER_LOCAL_ID", "local"),
      staleAfterSec: boundedInt("DEEPSONAR_WORKER_STALE_SEC", 45, 3600),
      maxSandboxes: int("DEEPSONAR_WORKER_MAX_SANDBOXES", 8),
      memoryMib: int("DEEPSONAR_WORKER_MEMORY_MIB", 16_384),
      cpu: int("DEEPSONAR_WORKER_CPU", 8),
      endpointAllowCidrs: csv("DEEPSONAR_WORKER_ENDPOINT_CIDRS"),
      endpointAllowHosts: csv("DEEPSONAR_WORKER_ENDPOINT_HOSTS"),
      gateways: csv("DEEPSONAR_WORKER_GATEWAYS").values,
      registerLimitPerWindow: boundedInt(
        "DEEPSONAR_WORKER_REGISTER_LIMIT",
        10,
        1_000,
      ),
      heartbeatLimitPerWindow: boundedInt(
        "DEEPSONAR_WORKER_HEARTBEAT_LIMIT",
        120,
        10_000,
      ),
      rateLimitWindowSec: boundedInt(
        "DEEPSONAR_WORKER_RATE_WINDOW_SEC",
        60,
        3_600,
      ),
    },
    openSandbox: {
      createCircuit: {
        failuresToTrip: strictBoundedInt("OPENSANDBOX_CREATE_CIRCUIT_FAILURES", 2, 100),
        windowMs: strictBoundedInt("OPENSANDBOX_CREATE_CIRCUIT_WINDOW_SECS", 300, 3600) * 1000,
        cooldownMs: createCircuitCooldownSec * 1000,
        maxCooldownMs: Math.max(createCircuitCooldownSec, createCircuitMaxCooldownSec) * 1000,
      },
      domain: str("OPEN_SANDBOX_DOMAIN", "127.0.0.1:18081"),
      apiKey: str("OPEN_SANDBOX_API_KEY", ""),
      protocol: (str("OPEN_SANDBOX_PROTOCOL", "http") === "https"
        ? "https"
        : "http") as "http" | "https",
      useServerProxy: bool("OPEN_SANDBOX_USE_SERVER_PROXY", true),
      sdkVersion: str("OPEN_SANDBOX_SDK_VERSION", ""),
      serverImage: str("OPENSANDBOX_SERVER_IMAGE", ""),
      execdImage: str("OPENSANDBOX_EXECD_IMAGE", ""),
      egressImage: str("OPENSANDBOX_EGRESS_IMAGE", ""),
      /**
       * #605/#609：上传熔断后是否 `docker restart` **scheduler**（进程级最后手段）。
       * 主修复是 SDK 客户端 closeTransport + 新 ConnectionConfig 重连；opensandbox
       * 容器重启不能清空 scheduler 内 undici keep-alive 池。Docker 单机默认开；
       * K8s 默认关。环境变量名保留 DEEPSONAR_OPENSANDBOX_AUTO_RESTART 以免破坏部署。
       * 目标容器：DEEPSONAR_SCHEDULER_CONTAINER_NAME（默认 deepsonar-scheduler-1）。
       */
      autoRestart: bool(
        "DEEPSONAR_OPENSANDBOX_AUTO_RESTART",
        !bool("OPEN_SANDBOX_KUBERNETES", false),
      ),
      /** 可选：派发前 1KB 上传探针镜像；未设置则跳过主动探针，仍走失败路径熔断。探针是健康信号；根因在 client-pool。 */
      uploadProbeImage: str("DEEPSONAR_OPENSANDBOX_UPLOAD_PROBE_IMAGE", ""),
      /**
       * #1339 宿主健康探针镜像。默认用仓库已固定摘要的 busybox（和 shared-assets
       * 助手同一个 pin），这样常规部署也能真正跑探针；显式设为空串可关闭探针
       * （此时停派的宿主只能靠人工/后续版本恢复）。
       */
      ptyProbeImage: str("DEEPSONAR_OPENSANDBOX_PTY_PROBE_IMAGE", DEFAULT_SHARED_ASSETS_HELPER_IMAGE),
      /** OpenSandbox compose 容器名（运维/文档；#609 起不再作为上传熔断自愈目标）。 */
      containerName: str("OPEN_SANDBOX_CONTAINER_NAME", "deepsonar-opensandbox"),
      /** 上传熔断进程级自愈目标：scheduler 容器（清空 undici 池）。 */
      schedulerContainerName: str("DEEPSONAR_SCHEDULER_CONTAINER_NAME", "deepsonar-scheduler-1"),
      /** Kubernetes 后端省略 Docker 专有 ResourceName=`pids`；仍要求冻结 pidsLimit。 */
      kubernetes: bool("OPEN_SANDBOX_KUBERNETES", false),
      /** 可选洁净预热沙箱池单桶容量（默认 2，范围 0..8；设 0 可显式关闭）；仅服务零挂载、零凭据、不可变摘要请求且严格一次性销毁。 */
      warmPoolSize: boundedNonNegativeInt("DEEPSONAR_SANDBOX_WARM_POOL_SIZE", 2, 8),
      /** 洁净预热沙箱池空闲容器存活上限（秒，默认 300，范围 30..3600）。 */
      warmPoolIdleTtlSec: Math.max(30, boundedInt("DEEPSONAR_SANDBOX_WARM_POOL_IDLE_TTL_SEC", 300, 3600)),
    },
    /** SEC-03 沙箱平台默认限制与硬上限（#1534：未设 MAX 时等于默认，非法或 default > max 启动即 fail closed） */
    ...(() => {
      const parsed = parsePlatformSandboxLimitsEnv(process.env, {
        throwOnError: process.env.DEEPSONAR_OFFLINE_PREFLIGHT !== "1",
      });
      for (const key of parsed.errors) configInputErrors.add(key);
      return {
        sandboxLimits: parsed.defaults,
        sandboxMaxLimits: parsed.max,
      };
    })(),
    /**
     * profile env_keys 白名单（P0：暂停任意环境变量下发，SEC 方案 §6.2 过渡措施）。
     * 逗号分隔，支持前缀通配（如 ANTHROPIC_*）；profile 里不在白名单的变量名会被拒绝注入。
     */
    allowedEnvKeys: str("DEEPSONAR_ALLOWED_ENV_KEYS", "ANTHROPIC_*,OPENAI_*"),
    isEnvKeyAllowed(key: string): boolean {
      return this.allowedEnvKeys
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .some((p) =>
          p.endsWith("*") ? key.startsWith(p.slice(0, -1)) : key === p,
        );
    },
  },

  events: {
    /** Persistent per-Job semantic-event fixed-window budgets (Issue #57). */
    rateLimitWindowSec: boundedInt("EVENT_RATE_LIMIT_WINDOW_SEC", 60, 3600),
    rateLimitProgressPerWindow: boundedInt(
      "EVENT_RATE_LIMIT_PROGRESS_PER_WINDOW",
      30,
      10_000,
    ),
    rateLimitStandardPerWindow: boundedInt(
      "EVENT_RATE_LIMIT_STANDARD_PER_WINDOW",
      120,
      10_000,
    ),
    // Reserved terminal bucket keeps done/human semantics available even when
    // progress is noisy. It is intentionally independent, not a shared pool.
    rateLimitTerminalPerWindow: boundedInt(
      "EVENT_RATE_LIMIT_TERMINAL_PER_WINDOW",
      8,
      1000,
    ),
  },

  /**
   * Cold storage roots.
   * - Evidence / reports always use local `blobDir`.
   * - Shared-asset CAS bytes use pluggable `blobStore` (`fs` | `s3`).
   *   `s3` is any S3-compatible API (AWS S3, MinIO, Garage, SeaweedFS S3 gateway, cloud OSS, …).
   */
  storage: {
    blobDir: storageBlobDir,
    /**
     * Shared-asset backend: `fs` (default, local disk under BLOB_DIR) or `s3`
     * (S3-compatible object store). Only `fs` and `s3` are accepted.
     */
    blobStore: str("BLOB_STORE", "fs").toLowerCase() || "fs",
    transcriptRetentionDays: int("TRANSCRIPT_RETENTION_DAYS", 90),
    s3: {
      endpoint: str("BLOB_S3_ENDPOINT"),
      region: str("BLOB_S3_REGION", "us-east-1"),
      bucket: str("BLOB_S3_BUCKET"),
      /** Optional key prefix inside the bucket (e.g. deepsonar/blobs). */
      prefix: str("BLOB_S3_PREFIX"),
      accessKeyId: str("BLOB_S3_ACCESS_KEY_ID", str("AWS_ACCESS_KEY_ID")),
      secretAccessKey: str(
        "BLOB_S3_SECRET_ACCESS_KEY",
        str("AWS_SECRET_ACCESS_KEY"),
      ),
      sessionToken: str("BLOB_S3_SESSION_TOKEN", str("AWS_SESSION_TOKEN")),
      /**
       * Path-style addressing. Default true when an endpoint is set (MinIO and
       * most self-hosted S3 APIs); false for virtual-hosted AWS-style endpoints.
       */
      forcePathStyle: (() => {
        const raw = process.env.BLOB_S3_FORCE_PATH_STYLE;
        if (raw !== undefined && raw !== "") {
          recordConfigInput("BLOB_S3_FORCE_PATH_STYLE", ["1", "0", "true", "false", "yes", "no", "on", "off"].includes(raw.toLowerCase()));
          return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
        }
        return Boolean(str("BLOB_S3_ENDPOINT"));
      })(),
      /** Local materialize cache for Job volume injection when backend is s3. */
      cacheDir: path.resolve(
        process.cwd(),
        str("BLOB_S3_CACHE_DIR", str("BLOB_DIR", "./data/blobs")),
      ),
    },
  },

  hostDisk: {
    path: path.resolve(str("DEEPSONAR_HOST_DISK_PATH", "/")),
    warningPercent: hostDiskWarningPercent,
    errorPercent: hostDiskErrorPercent,
    checkIntervalSec: boundedInt(
      "DEEPSONAR_HOST_DISK_CHECK_INTERVAL_SEC",
      30,
      3600,
    ),
  },

  sharedAssets: {
    /** 用于填充共享资产卷的不可变 helper 镜像。 */
    helperImage: str(
      "DEEPSONAR_SHARED_ASSETS_HELPER_IMAGE",
      DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
    ),
    maxFileBytes: boundedInt(
      "DEEPSONAR_SHARED_ASSET_MAX_FILE_BYTES",
      64 * 1024 * 1024,
      1024 * 1024 * 1024,
    ),
    projectQuotaBytes: boundedInt(
      "DEEPSONAR_SHARED_ASSET_PROJECT_QUOTA_BYTES",
      2 * 1024 * 1024 * 1024,
      20 * 1024 * 1024 * 1024,
    ),
    findingQuotaBytes: boundedInt(
      "DEEPSONAR_SHARED_ASSET_FINDING_QUOTA_BYTES",
      256 * 1024 * 1024,
      2 * 1024 * 1024 * 1024,
    ),
    platformQuotaBytes: boundedInt(
      "DEEPSONAR_SHARED_ASSET_PLATFORM_QUOTA_BYTES",
      5 * 1024 * 1024 * 1024,
      50 * 1024 * 1024 * 1024,
    ),
    maxCatalogEntries: boundedInt(
      "DEEPSONAR_SHARED_ASSET_MAX_CATALOG_ENTRIES",
      500,
      5000,
    ),
    /** 单 Attempt 按需交付（含初始必需原件）文件数量上限（平台内核执行，不向项目暴露配置）。 */
    maxJobDeliveredFiles: boundedInt(
      "DEEPSONAR_SHARED_ASSET_MAX_JOB_FILES",
      64,
      500,
    ),
    /** 单 Attempt 按需交付（含初始必需原件）总字节上限（平台内核执行，不向项目暴露配置）。 */
    maxJobDeliveredBytes: boundedInt(
      "DEEPSONAR_SHARED_ASSET_MAX_JOB_BYTES",
      256 * 1024 * 1024,
      4 * 1024 * 1024 * 1024,
    ),
    /** 单 Attempt 并发按需交付请求上限。 */
    maxConcurrentDeliveriesPerJob: boundedInt(
      "DEEPSONAR_SHARED_ASSET_MAX_CONCURRENT_DELIVERIES",
      2,
      16,
    ),
    /** 共享资产保留期后台巡检周期（秒，0 表示关闭；对默认开启或显式启用 retention_enabled=true 的活跃项目生效）。 */
    retentionCleanupIntervalSec: boundedNonNegativeInt(
      "DEEPSONAR_SHARED_ASSET_RETENTION_INTERVAL_SEC",
      3600,
      7 * 24 * 3600,
    ),
    /** 共享资产不可变 CAS 卷周期 GC 间隔（秒，0 表示关闭，#1797 / #2014）。 */
    casVolumeGcIntervalSec: boundedNonNegativeInt(
      "DEEPSONAR_SHARED_ASSETS_CAS_GC_INTERVAL_SEC",
      3600,
      7 * 24 * 3600,
    ),
    /** 共享资产不可变 CAS 卷最小空闲保留时长（秒，默认 24 小时，#1797 / #2014）。 */
    casVolumeMaxIdleSec: boundedNonNegativeInt(
      "DEEPSONAR_SHARED_ASSETS_CAS_MAX_IDLE_SEC",
      86_400,
      30 * 24 * 3600,
    ),
  },

  workspaceSnapshots: {
    /** 单个 source_baseline 归档字节上限（默认 128 MiB）。 */
    maxArchiveBytes: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_MAX_ARCHIVE_BYTES",
      128 * 1024 * 1024,
      1024 * 1024 * 1024,
    ),
    /** 单个 source_baseline 解压后总字节上限（默认 512 MiB）。 */
    maxUnpackedBytes: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_MAX_UNPACKED_BYTES",
      512 * 1024 * 1024,
      4 * 1024 * 1024 * 1024,
    ),
    /** 单个 build_and_index_cache 归档字节上限（默认 256 MiB）。 */
    cacheMaxArchiveBytes: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_CACHE_MAX_ARCHIVE_BYTES",
      256 * 1024 * 1024,
      2 * 1024 * 1024 * 1024,
    ),
    /** 单个 build_and_index_cache 解压后总字节上限（默认 1 GiB）。 */
    cacheMaxUnpackedBytes: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_CACHE_MAX_UNPACKED_BYTES",
      1024 * 1024 * 1024,
      8 * 1024 * 1024 * 1024,
    ),
    /** 单个 build_and_index_cache 最大文件条目数（默认 50,000）。 */
    cacheMaxFileCount: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_CACHE_MAX_FILE_COUNT",
      50_000,
      250_000,
    ),
    /** 单个 analysis_context 归档字节上限（默认 32 MiB）。 */
    contextMaxArchiveBytes: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_CONTEXT_MAX_ARCHIVE_BYTES",
      32 * 1024 * 1024,
      128 * 1024 * 1024,
    ),
    /** 单个 analysis_context 解压后总字节上限（默认 64 MiB）。 */
    contextMaxUnpackedBytes: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_CONTEXT_MAX_UNPACKED_BYTES",
      64 * 1024 * 1024,
      256 * 1024 * 1024,
    ),
    /** 单个 analysis_context 最大文件条目数（默认 2,000）。 */
    contextMaxFileCount: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_CONTEXT_MAX_FILE_COUNT",
      2_000,
      20_000,
    ),
    /** 单 Canvas 所有工作区快照累计归档配额（默认 512 MiB）。 */
    canvasQuotaBytes: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_CANVAS_QUOTA_BYTES",
      512 * 1024 * 1024,
      8 * 1024 * 1024 * 1024,
    ),
    /** 单 Canvas 每个类别最大快照版本数上限（默认 50）。 */
    maxVersionsPerKind: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_MAX_VERSIONS_PER_KIND",
      50,
      500,
    ),
    /** 无引用归档/撤销快照元数据及 CAS blob 的保留宽限小时数（默认 24 小时）。 */
    inactiveBlobRetentionHours: boundedNonNegativeInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_INACTIVE_RETENTION_HOURS",
      24,
      365 * 24,
    ),
    /** 单快照最大文件条目数（默认 20,000）。 */
    maxFileCount: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_MAX_FILE_COUNT",
      20_000,
      200_000,
    ),
    /** 单快照最大目录深度（默认 32 层）。 */
    maxPathDepth: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_MAX_PATH_DEPTH",
      32,
      64,
    ),
    /** 解压膨胀比硬上限（防 tar bomb，默认 20 倍）。 */
    maxCompressionRatio: boundedInt(
      "DEEPSONAR_WORKSPACE_SNAPSHOT_MAX_COMPRESSION_RATIO",
      20,
      100,
    ),
  },

  skillSources: {
    /** 逗号分隔的 Git host 允许列表；空 = 任意 HTTPS host。 */
    allowedGitHosts: str("DEEPSONAR_GIT_ALLOWED_HOSTS", ""),
    /** 启动时对已信任且启用的模块源默认执行一次同步。 */
    bootSync: bool("DEEPSONAR_SKILL_SOURCE_BOOT_SYNC", true),
    /** 启动同步单次超时（秒）；超时后后台重试，不阻塞 listen。 */
    bootSyncTimeoutSec: int("DEEPSONAR_SKILL_SOURCE_BOOT_SYNC_TIMEOUT_SEC", 20),
    /** #954：模块源周期刷新间隔（秒）；0 = 关闭。刷新是周期行为，不依赖启动同步。 */
    refreshIntervalSec: boundedNonNegativeInt(
      "DEEPSONAR_SKILL_SOURCE_REFRESH_INTERVAL_SEC",
      3600,
      7 * 24 * 3600,
    ),
    /** #954：周期刷新单个源的超时（秒）；超时只影响本轮的该源。 */
    refreshTimeoutSec: boundedInt("DEEPSONAR_SKILL_SOURCE_REFRESH_TIMEOUT_SEC", 60, 600),
    /** #954：Job 快照内的 skill 目录超过该天数视为陈旧，在画布 Job 节点留 warning。 */
    staleAfterDays: boundedInt("DEEPSONAR_SKILL_SOURCE_STALE_AFTER_DAYS", 7, 365),
  },

  /** Lean 4 形式化漏洞与门禁验证内核（DeepSonar-Vulnology serve；试用阶段默认观察兼容模式）。 */
  vulnology: {
    enabled: bool("DEEPSONAR_VULNOLOGY_ENABLED", true),
    /** 默认自动为可适配的策略/结构化独立 Fact 组装 Vulnology 核验请求（#1809）。 */
    autoRequest: bool("DEEPSONAR_VULNOLOGY_AUTO_REQUEST", true),
    enforce: bool("DEEPSONAR_VULNOLOGY_ENFORCE", false),
    /** 逗号分隔的 Profile 白名单；命中时对明确矛盾/完整性冲突启用 enforce 阻断，其余 profile 保持 advisory。 */
    enforceProfiles: csv("DEEPSONAR_VULNOLOGY_ENFORCE_PROFILES").values,
    requireRequest: bool("DEEPSONAR_VULNOLOGY_REQUIRE_REQUEST", false),
    /** 逗号分隔的 Profile 列表（如 security.vulnerability），在 enforce=true 时命中即要求提交 vulnology 块。 */
    requireForProfiles: csv("DEEPSONAR_VULNOLOGY_REQUIRE_FOR_PROFILES").values,
    bin: str("DEEPSONAR_VULNOLOGY_BIN", ""),
    oleanDir: str("DEEPSONAR_VULNOLOGY_OLEAN_DIR", ""),
    baseDir: str("DEEPSONAR_VULNOLOGY_BASE_DIR", ""),
    blobDir: (() => {
      const raw = str("DEEPSONAR_VULNOLOGY_BLOB_DIR", "");
      return raw ? path.resolve(process.cwd(), raw) : storageBlobDir;
    })(),
    timeoutMs: boundedInt("DEEPSONAR_VULNOLOGY_TIMEOUT_MS", 5000, 60_000),
    /** 常驻 serve 客户端最大排队长度（超出即背压失败并降级为 unavailable，绝不无限堆积）。 */
    maxPending: boundedInt("DEEPSONAR_VULNOLOGY_MAX_PENDING", 16, 256),
  },

  /** 网络流量审计过期证据后台自动清理配置；默认每小时执行一次，0 关闭。 */
  trafficAudit: {
    cleanupIntervalSec: boundedNonNegativeInt(
      "DEEPSONAR_TRAFFIC_AUDIT_CLEANUP_INTERVAL_SEC",
      3600,
      7 * 24 * 3600,
    ),
  },

  /** 可信运行镜像目录由数据库管理；环境变量只负责引导官方 digest 与 registry 边界。 */
  images: {
    officialBaseRef: str("DEEPSONAR_OFFICIAL_BASE_IMAGE"),
    officialAuditRef: str("DEEPSONAR_OFFICIAL_AUDIT_IMAGE"),
    officialKaliMinimalRef: str("DEEPSONAR_OFFICIAL_KALI_MINIMAL_IMAGE"),
    /** 部署使用的 registry/namespace 基址；官方清单同步时只选择该基址下的已核验 ref。 */
    preferredRegistry: str("DEEPSONAR_IMAGE_REGISTRY")
      .trim()
      .replace(/\/+$/, ""),
    /** 私有 GitHub Release 清单的短期/部署级读取凭据；永不返回 API。 */
    registryGithubToken: str("DEEPSONAR_RUNTIME_REGISTRY_GITHUB_TOKEN"),
    /** #761：清单拉取尝试次数（包含首次），夹到 1–5；1 等于关闭重试。 */
    registryFetchAttempts: boundedInt("DEEPSONAR_RUNTIME_REGISTRY_FETCH_ATTEMPTS", 3, 5),
    registrySyncSec: boundedInt("DEEPSONAR_RUNTIME_REGISTRY_SYNC_SEC", RUNTIME_IMAGE_REGISTRY_DEFAULT_SYNC_SEC, RUNTIME_IMAGE_REGISTRY_MAX_SYNC_SEC),
    /** 0 disables safe DB-known runtime image GC. */
    gcIntervalSec: boundedNonNegativeInt(
      "DEEPSONAR_RUNTIME_IMAGE_GC_INTERVAL_SEC",
      21_600,
      31 * 24 * 3600,
    ),
    allowedRegistries: str(
      "DEEPSONAR_ALLOWED_IMAGE_REGISTRIES",
      "ghcr.io,docker.io,registry-1.docker.io",
    ),
    isRegistryAllowed(imageRef: string): boolean {
      const trimmed = imageRef.trim();
      if (!trimmed) return false;
      const first = trimmed.split("/")[0]?.toLowerCase() ?? "";
      const registry =
        first.includes(".") || first.includes(":") ? first : "docker.io";
      const allowed = new Set(
        this.allowedRegistries
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      );
      return allowed.has(registry);
    },
  },
} as const;

/** OpenSandbox Docker shares the Scheduler host engine; Kata does not. */
export function managesHostDockerRuntime(
  runtime: {
    agentMode: string;
    provider: string;
    openSandbox?: { kubernetes?: boolean };
  } = config.runtime,
): boolean {
  return (
    runtime.agentMode === "real" &&
    runtime.provider === "opensandbox" &&
    runtime.openSandbox?.kubernetes !== true
  );
}
