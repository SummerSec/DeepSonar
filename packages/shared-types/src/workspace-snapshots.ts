import { z } from "zod";

/**
 * Canvas 级不可变工作区快照共享契约（#1512）。
 *
 * 支持三类只读快照（`source_baseline`、`build_and_index_cache`、`analysis_context`），
 * 冻结四元组 `(project_id, canvas_id, snapshot_version, content_sha256)`，
 * 不自动漂移到最新版本，也不构成 Fact / Artifact / Finding。
 */
export const WORKSPACE_SNAPSHOT_KINDS = [
  "source_baseline",
  "build_and_index_cache",
  "analysis_context",
] as const;
export type WorkspaceSnapshotKind = (typeof WORKSPACE_SNAPSHOT_KINDS)[number];

export const WORKSPACE_SNAPSHOT_STATUSES = ["active", "revoked", "archived"] as const;
export type WorkspaceSnapshotStatus = (typeof WORKSPACE_SNAPSHOT_STATUSES)[number];

export const WORKSPACE_SNAPSHOT_ORIGINS = ["human", "agent", "system"] as const;
export type WorkspaceSnapshotOrigin = (typeof WORKSPACE_SNAPSHOT_ORIGINS)[number];

export const WORKSPACE_SNAPSHOT_MOUNT_ROOT = "/workspace/.deepsonar/snapshots" as const;
export const SOURCE_BASELINE_MOUNT_PATH = "/workspace/.deepsonar/snapshots/source_baseline" as const;
export const BUILD_AND_INDEX_CACHE_MOUNT_PATH = "/workspace/.deepsonar/snapshots/build_and_index_cache" as const;
export const ANALYSIS_CONTEXT_MOUNT_PATH = "/workspace/.deepsonar/snapshots/analysis_context" as const;
export const WorkspaceSnapshotMountPathSchema = z.enum([
  SOURCE_BASELINE_MOUNT_PATH,
  BUILD_AND_INDEX_CACHE_MOUNT_PATH,
  ANALYSIS_CONTEXT_MOUNT_PATH,
]);
export type WorkspaceSnapshotMountPath = z.infer<typeof WorkspaceSnapshotMountPathSchema>;
export const WORKSPACE_SNAPSHOT_MOUNT_PATHS: Record<WorkspaceSnapshotKind, WorkspaceSnapshotMountPath> = {
  source_baseline: SOURCE_BASELINE_MOUNT_PATH,
  build_and_index_cache: BUILD_AND_INDEX_CACHE_MOUNT_PATH,
  analysis_context: ANALYSIS_CONTEXT_MOUNT_PATH,
};
export const WORKSPACE_SNAPSHOT_CATALOG_PATH = "/workspace/.deepsonar/workspace-snapshots-catalog.json" as const;
export const WORKSPACE_SNAPSHOT_BENCHMARK_SCHEMA = "deepsonar.workspace-snapshot-benchmark/v1" as const;

const SHA256_RE = /^[0-9a-f]{64}$/;
const SAFE_RELATIVE_DIR_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)\.(?:\/|$))[A-Za-z0-9._/@+-]{1,200}$/;

export const WorkspaceSnapshotKindSchema = z.enum(WORKSPACE_SNAPSHOT_KINDS);
export const WorkspaceSnapshotStatusSchema = z.enum(WORKSPACE_SNAPSHOT_STATUSES);
export const WorkspaceSnapshotOriginSchema = z.enum(WORKSPACE_SNAPSHOT_ORIGINS);

/** 冻结进 Job `agent_snapshot_json` 的只读快照引用（无宿主路径与存储凭据）。 */
export const WorkspaceSnapshotFrozenRef = z
  .object({
    snapshot_id: z.string().uuid(),
    project_id: z.string().uuid(),
    canvas_id: z.string().min(1).max(128),
    kind: WorkspaceSnapshotKindSchema,
    snapshot_version: z.number().int().min(1),
    content_sha256: z.string().regex(SHA256_RE),
    manifest_sha256: z.string().regex(SHA256_RE),
    archive_bytes: z.number().int().min(0),
    unpacked_bytes: z.number().int().min(0),
    file_count: z.number().int().min(0),
    mount_path: WorkspaceSnapshotMountPathSchema,
    origin: WorkspaceSnapshotOriginSchema.optional(),
    source_revision: z.string().min(1).max(200).optional(),
    toolchain_digest: z.string().regex(SHA256_RE).optional(),
    tool_version: z.string().min(1).max(120).optional(),
  })
  .strict()
  .refine((val) => WORKSPACE_SNAPSHOT_MOUNT_PATHS[val.kind] === val.mount_path, {
    message: "mount_path must match snapshot kind",
    path: ["mount_path"],
  });
export type WorkspaceSnapshotFrozenRef = z.infer<typeof WorkspaceSnapshotFrozenRef>;

/**
 * Control API `publish_workspace_snapshot` 提案负载。
 * Agent 仅提案相对目录与可选修订/工具链标识，打包、安全扫描与摘要计算全由 Scheduler 宿主完成。
 */
export const PublishWorkspaceSnapshotPayload = z
  .object({
    kind: WorkspaceSnapshotKindSchema.default("source_baseline"),
    source_dir: z
      .string()
      .min(1)
      .max(200)
      .regex(SAFE_RELATIVE_DIR_RE, "source_dir must be a safe relative directory path under /workspace"),
    source_revision: z.string().trim().min(1).max(200).optional(),
    repo_ref: z.string().trim().min(1).max(500).optional(),
    toolchain_digest: z.string().regex(SHA256_RE).optional(),
    tool_version: z.string().trim().min(1).max(120).optional(),
    labels: z.record(z.string().min(1).max(60), z.string().max(200)).optional(),
  })
  .strict();
export type PublishWorkspaceSnapshotPayload = z.infer<typeof PublishWorkspaceSnapshotPayload>;

/**
 * Control API `list_workspace_snapshots` 只读查询负载。
 * 作用域固定绑定当前 Job 所属 `(project_id, canvas_id)`，禁止传入 `canvas_id` 或 `project_id`。
 */
export const ListWorkspaceSnapshotsPayload = z
  .object({
    kind: WorkspaceSnapshotKindSchema.optional(),
    limit: z.number().int().min(1).max(50).optional(),
    offset: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();
export type ListWorkspaceSnapshotsPayload = z.infer<typeof ListWorkspaceSnapshotsPayload>;

/** 项目级工作区快照只读查询参数（#2016）。 */
export const ProjectWorkspaceSnapshotListQuerySchema = z
  .object({
    kind: WorkspaceSnapshotKindSchema.optional(),
    status: WorkspaceSnapshotStatusSchema.optional(),
    canvas_id: z.string().trim().min(1).max(128).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(10_000).default(0),
  })
  .strict();
export type ProjectWorkspaceSnapshotListQuery = z.infer<typeof ProjectWorkspaceSnapshotListQuerySchema>;

/** 项目级工作区快照列表条目（剥离存储内部路径 `blob_uri`）。 */
export const ProjectWorkspaceSnapshotItemSchema = z
  .object({
    id: z.string().uuid(),
    project_id: z.string().uuid(),
    canvas_id: z.string().min(1).max(128),
    canvas_title: z.string().nullable(),
    kind: WorkspaceSnapshotKindSchema,
    snapshot_version: z.number().int().min(1),
    content_sha256: z.string().regex(SHA256_RE),
    manifest_sha256: z.string().regex(SHA256_RE),
    archive_bytes: z.number().int().min(0),
    unpacked_bytes: z.number().int().min(0),
    file_count: z.number().int().min(0),
    mount_path: WorkspaceSnapshotMountPathSchema,
    source_meta_json: z.record(z.string(), z.unknown()),
    labels_json: z.record(z.string(), z.string()),
    origin: WorkspaceSnapshotOriginSchema,
    status: WorkspaceSnapshotStatusSchema,
    revoked_at: z.string().nullable(),
    revoked_reason: z.string().nullable(),
    archived_at: z.string().nullable(),
    created_by: z.string(),
    created_by_job_id: z.string().nullable(),
    created_at: z.string(),
    active_ref_count: z.number().int().min(0),
    total_ref_count: z.number().int().min(0),
    authoritative_truth: z.literal(false),
    is_finding: z.literal(false),
  })
  .strict();
export type ProjectWorkspaceSnapshotItem = z.infer<typeof ProjectWorkspaceSnapshotItemSchema>;

/** 项目级工作区快照分页响应（#2016）。 */
export const ProjectWorkspaceSnapshotListResponseSchema = z
  .object({
    project_id: z.string().uuid(),
    items: z.array(ProjectWorkspaceSnapshotItemSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
    has_more: z.boolean(),
  })
  .strict();
export type ProjectWorkspaceSnapshotListResponse = z.infer<typeof ProjectWorkspaceSnapshotListResponseSchema>;

/** 受控基准清单（仅记录隔离冷启动量测，不替代真实模型漏洞召回实测）。 */
export const WorkspaceSnapshotBenchmarkEntry = z
  .object({
    case_id: z.string().min(1).max(120),
    arm: z.enum(["baseline_fresh_workspace", "source_baseline_readonly_mount"]),
    repo_fixture_sha256: z.string().regex(SHA256_RE),
    file_count: z.number().int().min(0),
    unpacked_bytes: z.number().int().min(0),
    archive_bytes: z.number().int().min(0),
    timings_ms: z
      .object({
        snapshot_publish_ms: z.number().finite().nonnegative(),
        blob_materialize_ms: z.number().finite().nonnegative(),
        volume_prepare_ms: z.number().finite().nonnegative(),
        sandbox_provision_ms: z.number().finite().nonnegative(),
        worker_time_to_first_read_ms: z.number().finite().nonnegative(),
      })
      .strict(),
    verification_boundary: z.literal("synthetic_isolated"),
    recall_effect: z.literal("unknown"),
  })
  .strict();
export type WorkspaceSnapshotBenchmarkEntry = z.infer<typeof WorkspaceSnapshotBenchmarkEntry>;

export const WorkspaceSnapshotBenchmarkManifest = z
  .object({
    schema: z.literal(WORKSPACE_SNAPSHOT_BENCHMARK_SCHEMA),
    generated_at: z.string().datetime(),
    environment: z.enum(["synthetic_isolated", "local_docker"]),
    entries: z.array(WorkspaceSnapshotBenchmarkEntry).min(1).max(200),
  })
  .strict();
export type WorkspaceSnapshotBenchmarkManifest = z.infer<typeof WorkspaceSnapshotBenchmarkManifest>;
