import { z } from "zod";

const nonEmptyText = (max: number) => z.string().min(1).max(max).regex(/\S/u);

/** 域无关托管确定性复现验证器平台角色标识：严格区分于 Maker / Worker 自述。 */
export const PLATFORM_VERIFIER_SOURCE_ROLE = "platform_verifier" as const;

/** 域无关受控复现允许的 4 类客观预言机。 */
export const DETERMINISTIC_ORACLE_KINDS = [
  "exit_code_crash",
  "differential_response",
  "oast_receipt",
  "log_pattern",
] as const;
export type DeterministicOracleKind = (typeof DETERMINISTIC_ORACLE_KINDS)[number];

/** 复现命令结构化表示：优先参数数组（无隐式 shell 拼接），也可由受控镜像解析。 */
export const DeterministicReplayCommand = z
  .object({
    argv: z.array(nonEmptyText(1000)).min(1).max(64),
    workdir: z
      .string()
      .min(1)
      .max(240)
      .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/u, "workdir 必须是安全的相对路径")
      .optional(),
    env_keys: z.array(z.string().min(1).max(80).regex(/^[A-Z0-9_]+$/u)).max(32).optional(),
    timeout_sec: z.number().int().min(1).max(300).optional(),
  })
  .strict();
export type DeterministicReplayCommand = z.infer<typeof DeterministicReplayCommand>;

/** 1. 崩溃/信号类预言机（C/C++ ASan/UBSan、二进制仿真、原生崩溃、异常退出信号）。 */
export const ExitCodeCrashOracle = z
  .object({
    kind: z.literal("exit_code_crash"),
    /** 崩溃/异常退出码或信号退出码（如 139=SIGSEGV、134=SIGABRT、ASan exit 1/非 0 崩溃码）；0 恒为非法。 */
    expected_exit_codes: z.array(z.number().int().min(1).max(255)).min(1).max(16),
    /** 可选崩溃特征标记（如 AddressSanitizer / SEGV / panic 签名，禁止恒真弱匹配）。 */
    crash_signature_pattern: nonEmptyText(300).optional(),
    /** 阴性对照组期望退出码（默认 0，禁止与触发退出码重叠）。 */
    control_expected_exit_code: z.number().int().min(0).max(255).default(0),
  })
  .strict();
export type ExitCodeCrashOracle = z.infer<typeof ExitCodeCrashOracle>;

/** 2. 差分响应类预言机（Web HTTP 跨租户差分、RPC/CLI/API 授权差分、文件/协议输出差分）。 */
export const DifferentialResponseOracle = z
  .object({
    kind: z.literal("differential_response"),
    /** 触发组与对照组在受控执行中的预期状态码（可选，如 HTTP 200 vs 403 或进程状态码）。 */
    attack_status_code: z.number().int().min(0).max(999).optional(),
    control_status_code: z.number().int().min(0).max(999).optional(),
    /** 仅触发组必须出现且对照组不得出现的可判定标记（防恒真）。 */
    attack_must_contain: nonEmptyText(400),
    control_must_not_contain: nonEmptyText(400).optional(),
    /** 要求触发组与对照组留存字节 SHA-256 严格不同。 */
    require_distinct_body_digest: z.boolean().default(true),
  })
  .strict();
export type DifferentialResponseOracle = z.infer<typeof DifferentialResponseOracle>;

/** 3. 带外回执类预言机（SSRF/DNS/HTTP OAST、移动 Intent/深链回调、异步外连回执）。 */
export const OastReceiptOracle = z
  .object({
    kind: z.literal("oast_receipt"),
    /** 平台可控回执通道标识（禁止外部不受控地址）。 */
    channel: z.enum(["dns", "http", "callback_ipc", "custom_managed"]),
    /** 必须由平台一次性 nonce 绑定的关联令牌（长度 >= 12，防猜测与重放）。 */
    correlation_token: z.string().min(12).max(128).regex(/^[A-Za-z0-9._-]+$/u),
    /** 回执协议最小命中次数（默认 1）。 */
    min_receipts: z.number().int().min(1).max(16).default(1),
    /** 要求阴性对照组 0 回执。 */
    require_zero_control_receipts: z.boolean().default(true),
  })
  .strict();
export type OastReceiptOracle = z.infer<typeof OastReceiptOracle>;

/** 4. 日志/轨迹模式类预言机（移动 logcat、内核/审计日志、仿真 trace、运行时告警输出）。 */
export const LogPatternOracle = z
  .object({
    kind: z.literal("log_pattern"),
    /** 触发组日志必须命中的精确子串或受限正则（防恒真通配符）。 */
    pattern: nonEmptyText(300),
    match_mode: z.enum(["literal", "regex"]).default("literal"),
    /** 日志来源标识（如 logcat / stderr / stdout / audit_log）。 */
    stream: z.enum(["stdout", "stderr", "combined", "logcat", "trace_file"]).default("combined"),
    /** 要求阴性对照组不得命中同一模式。 */
    must_not_match_control: z.boolean().default(true),
  })
  .strict();
export type LogPatternOracle = z.infer<typeof LogPatternOracle>;

export const DeterministicExpectedOracle = z.discriminatedUnion("kind", [
  ExitCodeCrashOracle,
  DifferentialResponseOracle,
  OastReceiptOracle,
  LogPatternOracle,
]);
export type DeterministicExpectedOracle = z.infer<typeof DeterministicExpectedOracle>;

/** 阴性对照组规范：证明正常/未授权/安全输入下不触发，防止恒真假阳性。 */
export const DeterministicControlBaseline = z
  .object({
    description: nonEmptyText(500),
    replay_command: DeterministicReplayCommand,
  })
  .strict();
export type DeterministicControlBaseline = z.infer<typeof DeterministicControlBaseline>;

/** 100% 域无关的受控确定性复现规范（由平台可信内核校验并托管执行）。 */
export const DeterministicPocSpec = z
  .object({
    schema_version: z.literal(1).default(1),
    runtime_image_key: z.string().min(1).max(120).regex(/^[a-z0-9][a-z0-9._-]{0,119}$/u),
    subject_revision: nonEmptyText(500),
    /** 可选目标范围标识（必须落在任务冻结授权范围内）。 */
    target_scope: nonEmptyText(500).optional(),
    replay_command: DeterministicReplayCommand,
    expected_oracle: DeterministicExpectedOracle,
    control_baseline: DeterministicControlBaseline.optional(),
    /** 外部副作用重放策略：never / unknown 严禁自动托管重放。 */
    replay_policy: z.enum(["safe_replay", "idempotent_only", "never"]).default("safe_replay"),
    effect_state: z.enum(["none", "read_only", "idempotent", "effect_pending", "unknown"]).default("read_only"),
  })
  .strict();
export type DeterministicPocSpec = z.infer<typeof DeterministicPocSpec>;

/** 托管确定性执行器单次运行的客观观测结果（仅由平台可信内核采集）。 */
export const DeterministicRunObservation = z
  .object({
    exit_code: z.number().int().min(-2147483648).max(2147483647),
    status_code: z.number().int().min(0).max(999).optional(),
    stdout: z.string().max(131072).default(""),
    stderr: z.string().max(131072).default(""),
    logcat: z.string().max(131072).optional(),
    trace_output: z.string().max(131072).optional(),
    oast_receipts: z
      .array(
        z
          .object({
            channel: z.enum(["dns", "http", "callback_ipc", "custom_managed"]),
            token: nonEmptyText(200),
            received_at: nonEmptyText(80),
          })
          .strict(),
      )
      .max(64)
      .optional(),
    /** 平台留存原始观测字节的权威 SHA-256 与 URI。 */
    artifact_uri: nonEmptyText(2000),
    artifact_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    /** 平台校验实测字节后写入的观测摘要（缺省或与声明不符即 fail closed）。 */
    observed_sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    /** 显式证明本次托管执行已通过冻结目标授权核验；缺失或非 true 一律 fail closed，不授予快车道或通过资格。 */
    authorization_verified: z.boolean(),
    runtime_digest: nonEmptyText(128),
    /** 托管沙箱执行实际耗时（毫秒）。 */
    duration_ms: z.number().int().min(0).max(3600000).optional(),
  })
  .strict();
export type DeterministicRunObservation = z.infer<typeof DeterministicRunObservation>;
