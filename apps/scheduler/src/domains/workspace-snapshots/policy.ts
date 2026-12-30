import {
  WORKSPACE_SNAPSHOT_KINDS,
  WORKSPACE_SNAPSHOT_MOUNT_PATHS,
  type WorkspaceSnapshotKind,
  type WorkspaceSnapshotMountPath,
  type WorkspaceSnapshotOrigin,
  type WorkspaceSnapshotStatus,
} from "@deepsonar/shared-types";

export class WorkspaceSnapshotError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly options: {
      statusCode?: number;
      retryable?: boolean;
      path?: string;
      details?: Record<string, unknown>;
    } = {},
  ) {
    super(message);
    this.name = "WorkspaceSnapshotError";
  }

  get statusCode(): number {
    return this.options.statusCode ?? 400;
  }

  get retryable(): boolean {
    return this.options.retryable ?? false;
  }
}

export interface WorkspaceSnapshotLimits {
  maxArchiveBytes: number;
  maxUnpackedBytes: number;
  maxFileCount: number;
  maxPathDepth: number;
  maxCompressionRatio: number;
}

export function isSupportedWorkspaceSnapshotKind(kind: string): kind is WorkspaceSnapshotKind {
  return (WORKSPACE_SNAPSHOT_KINDS as readonly string[]).includes(kind);
}

/**
 * 角色与来源边界硬门（#1512 / #399）：
 * - 开放三类只读快照：`source_baseline`、`build_and_index_cache`、`analysis_context`；
 * - 独立复核角色（`review` / `verify` / `verify_finding` / `system`）永远禁止读取 `analysis_context` 主观笔记；
 * - 独立复核角色对 `build_and_index_cache` 仅允许受控预处理来源（`human` / `system`），禁止继承 maker（`agent`）产出的缓存。
 */
export function assertWorkspaceSnapshotAllowedForRole(
  roleKind: string,
  roleName: string,
  snapshotKind: string,
  origin?: WorkspaceSnapshotOrigin | null,
): WorkspaceSnapshotKind {
  if (!isSupportedWorkspaceSnapshotKind(snapshotKind)) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_kind_unsupported",
      `工作区快照类别 ${snapshotKind} 不受支持；仅允许 source_baseline、build_and_index_cache 或 analysis_context。`,
      { statusCode: 400, retryable: true, path: "kind" },
    );
  }
  const independentReviewer =
    roleKind === "system" || roleName === "verify" || roleName === "verify_finding" || roleName === "review";
  if (independentReviewer) {
    if (snapshotKind === "analysis_context") {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_role_forbidden",
        `角色 ${roleName} 保持独立复核边界，禁止挂载 maker 产出的 analysis_context 主观笔记。`,
        { statusCode: 403, retryable: false, path: "kind" },
      );
    }
    if (snapshotKind === "build_and_index_cache" && origin !== "human" && origin !== "system") {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_cache_provenance_forbidden",
        `角色 ${roleName} 禁止挂载非受控预处理（agent）产出的 build_and_index_cache；请仅继承 source_baseline 或由 human/system 预置的只读缓存。`,
        { statusCode: 403, retryable: false, path: "kind" },
      );
    }
  }
  return snapshotKind;
}

export function mountPathForWorkspaceSnapshot(kind: WorkspaceSnapshotKind): WorkspaceSnapshotMountPath {
  const target = WORKSPACE_SNAPSHOT_MOUNT_PATHS[kind];
  if (!target) {
    throw new WorkspaceSnapshotError("workspace_snapshot_kind_unsupported", `不支持的工作区快照类别：${String(kind)}`, {
      statusCode: 400,
    });
  }
  return target;
}

/** 规范化归档内相对路径，严防路径穿越、绝对路径、控制字符与超深度。 */
export function normalizeSnapshotEntryPath(rawPath: string, maxPathDepth: number): string {
  if (!rawPath || rawPath.includes("\0") || /[\u0000-\u001f\u007f]/u.test(rawPath)) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_invalid_path",
      "快照条目路径包含非法控制字符或 NUL。",
      { statusCode: 400, retryable: true, path: "source_dir" },
    );
  }
  if (rawPath.includes("\\") || rawPath.startsWith("/")) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_path_traversal",
      "快照条目不得使用绝对路径或反斜杠。",
      { statusCode: 400, retryable: true, path: "source_dir" },
    );
  }
  const trimmed = rawPath.replace(/\/+$/u, "");
  if (!trimmed) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_invalid_path",
      "快照条目路径不能为空。",
      { statusCode: 400, retryable: true, path: "source_dir" },
    );
  }
  const segments = trimmed.split("/");
  if (segments.length > maxPathDepth) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_path_too_deep",
      `快照条目路径深度超过上限（${maxPathDepth}）。`,
      { statusCode: 400, retryable: true, path: "source_dir" },
    );
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_path_traversal",
        "快照条目包含非法路径段（. / .. / 空段）。",
        { statusCode: 400, retryable: true, path: "source_dir" },
      );
    }
  }
  const normalized = segments.join("/");
  if (Buffer.byteLength(normalized, "utf8") > 240) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_path_too_long",
      "快照条目路径长度超过 240 字节上限。",
      { statusCode: 400, retryable: true, path: "source_dir" },
    );
  }
  return normalized;
}

const FORBIDDEN_SEGMENT_NAMES = new Set([
  ".deepsonar",
  ".aws",
  ".ssh",
  ".kube",
  ".gnupg",
]);

const FORBIDDEN_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".dockercfg",
]);

const FORBIDDEN_BASENAME_PATTERNS = [
  /^\.env\..+$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
];

/** 命中禁止路径/凭据文件名时返回规则码，否则返回 null。 */
export function detectForbiddenSnapshotPath(relativePath: string): string | null {
  const segments = relativePath.split("/");
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (FORBIDDEN_SEGMENT_NAMES.has(lower)) {
      return lower === ".deepsonar" ? "forbidden_platform_dir" : "forbidden_credential_dir";
    }
  }
  if (relativePath === ".git/credentials" || relativePath.endsWith("/.git/credentials")) {
    return "forbidden_git_credentials";
  }
  const basename = segments[segments.length - 1] ?? "";
  const lowerBase = basename.toLowerCase();
  if (FORBIDDEN_BASENAMES.has(lowerBase)) {
    return "forbidden_credential_file";
  }
  if (FORBIDDEN_BASENAME_PATTERNS.some((pattern) => pattern.test(lowerBase))) {
    return "forbidden_credential_file";
  }
  return null;
}

const SECRET_CONTENT_RULES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: "embedded_url_credentials", pattern: /\bhttps?:\/\/[^\s/@:'"\\]+:[^\s/@'"\\]+@[^\s/'"\\]+/i },
  { rule: "private_key_block", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { rule: "github_token", pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { rule: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: "openai_or_api_secret", pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/ },
  { rule: "slack_token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
];

const GIT_CONFIG_AUTH_HEADER_RE = /extraheader\s*=\s*authorization\s*:/i;

/**
 * 持久化前扫描文件内容中的无效/内嵌凭据标记。
 * 绝不回显命中的秘密原文，仅返回稳定规则码。
 */
export function detectEmbeddedCredentialsInContent(
  relativePath: string,
  bytes: Buffer,
  managedSecrets: readonly string[] = [],
): string | null {
  // 对二进制文件跳过文本正则（仅对文本/常见配置及 <= 2 MiB 内容做扫描；.git/config 始终扫描）。
  const isGitConfig = relativePath === ".git/config" || relativePath.endsWith("/.git/config");
  if (!isGitConfig && bytes.byteLength > 2 * 1024 * 1024) return null;
  if (!isGitConfig && bytes.subarray(0, Math.min(bytes.byteLength, 8192)).includes(0)) return null;

  const text = bytes.toString("utf8");
  for (const secret of managedSecrets) {
    if (secret.length >= 8 && text.includes(secret)) {
      return "managed_secret_detected";
    }
  }
  if (isGitConfig && GIT_CONFIG_AUTH_HEADER_RE.test(text)) {
    return "git_config_auth_header";
  }
  for (const { rule, pattern } of SECRET_CONTENT_RULES) {
    if (pattern.test(text)) {
      return isGitConfig ? `git_config_${rule}` : rule;
    }
  }
  return null;
}

export type SnapshotAccessMode = "metadata" | "content" | "freeze" | "provision";

export interface SnapshotAccessSubject {
  project_id: string;
  canvas_id: string;
  kind: string;
  status: WorkspaceSnapshotStatus;
  content_sha256: string;
}

/**
 * 清单、详情、正文下载、Job 冻结与 provision 共享的唯一权威访问判定。
 * - 强制 project_id + canvas_id 双匹配（项目级授权不等于 Canvas 级授权）；
 * - content / freeze / provision 模式强制要求 status === 'active'，撤销后立即阻断新字节交付。
 */
export function assertSnapshotAccessAllowed(input: {
  snapshot: SnapshotAccessSubject | null | undefined;
  expectedProjectId: string;
  expectedCanvasId: string;
  mode: SnapshotAccessMode;
  expectedSha256?: string | null;
  actorProjectScope?: string | null;
}): void {
  const { snapshot, expectedProjectId, expectedCanvasId, mode, expectedSha256, actorProjectScope } = input;
  if (actorProjectScope && actorProjectScope !== expectedProjectId) {
    throw new WorkspaceSnapshotError("workspace_snapshot_project_scope_forbidden", "无权访问目标项目的工作区快照。", {
      statusCode: 403,
    });
  }
  if (!snapshot) {
    throw new WorkspaceSnapshotError("workspace_snapshot_not_found", "工作区快照不存在。", {
      statusCode: 404,
    });
  }
  if (snapshot.project_id !== expectedProjectId || snapshot.canvas_id !== expectedCanvasId) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_canvas_scope_forbidden",
      "禁止跨项目或跨 Canvas 访问工作区快照。",
      { statusCode: 403 },
    );
  }
  if (mode !== "metadata") {
    if (snapshot.status === "revoked") {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_revoked",
        "该工作区快照已撤销，停止一切新字节交付（不影响撤销前已运行 Job 的既有副本边界）。",
        { statusCode: 410 },
      );
    }
    if (snapshot.status !== "active") {
      throw new WorkspaceSnapshotError(
        "workspace_snapshot_inactive",
        `该工作区快照状态为 ${snapshot.status}，不允许冻结或交付新字节。`,
        { statusCode: 409 },
      );
    }
  }
  if (expectedSha256 && snapshot.content_sha256 !== expectedSha256) {
    throw new WorkspaceSnapshotError(
      "workspace_snapshot_digest_mismatch",
      "工作区快照内容摘要与预期不匹配。",
      { statusCode: 409, retryable: true, path: "expected_workspace_snapshot_sha256" },
    );
  }
}
