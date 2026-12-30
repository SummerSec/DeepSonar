/**
 * 项目导出：收集模块 → .deepsonarpack
 */
import path from "node:path";
import { checkOriginalAccess, collectHistory, exportInstanceId } from "./history-export.js";
import type { HistorySummary } from "./history.js";
import { validateModuleSelectors } from "@deepsonar/shared-types";
import { sql } from "../db.js";
import {
  projectCredentialMetadata,
  projectCredentialProvider,
  projectCredentialProviderError,
  projectJobEventPayload,
  projectJobPayload,
} from "../credentials.js";
import {
  buildManifestSource,
  ensureTransferDirs,
  removeFileSafe,
  toJsonl,
  transferRoot,
  writeDeepsonarPack,
  type Manifest,
  type PackFile,
} from "./pack.js";
import {
  FORMAT,
  FORMAT_VERSION,
  activeJobsErrorMessage,
  assertExportActiveJobsOption,
  exportRequiresQuietProject,
  moduleVersion,
  resolveModules,
  type ModuleKey,
  type Preset,
} from "./modules.js";
import { ACTIVE_JOB_STATUSES, filterEnvVars, sanitizeAgentSnapshot, sanitizeFrozenSharedAssetCatalogItemsStrict } from "./sanitize.js";

export interface ExportOptions {
  preset: Preset;
  modules?: string[];
  include_blobs?: boolean;
  credentials?: { mode?: "excluded" | "metadata" };
  /** 允许在有活动 Job 时仍导出完整任务（归档模式） */
  allow_active_jobs?: boolean;
}

export interface ProjectManifestOptions {
  projectId: string;
  projectName: string;
  preset: Preset;
  modules: ModuleKey[];
  counts: Record<string, number | boolean>;
  credentialsMode: "excluded" | "metadata";
  instanceId: string;
  history?: HistorySummary;
  warnings?: string[];
}

export const EVENTS_EXPORT_LIMIT = 100_000;
export const EXPORT_SNAPSHOT_ISOLATION = "isolation level repeatable read read only";
export const EVENTS_TRUNCATED_WARNING = `events 达到导出上限 ${EVENTS_EXPORT_LIMIT}，结果已截断`;

export function applyEventsExportLimit<T>(
  rows: T[],
  limit = EVENTS_EXPORT_LIMIT,
): { rows: T[]; truncated: boolean; warning?: string } {
  if (rows.length > limit) {
    return { rows: rows.slice(0, limit), truncated: true, warning: EVENTS_TRUNCATED_WARNING };
  }
  return { rows, truncated: false };
}

export function projectRoleConfigCredentials(
  binds: ReadonlyArray<{ id?: unknown; purpose?: unknown; name?: unknown; kind?: unknown; provider?: unknown }>,
  credMode: "excluded" | "metadata",
): Array<Record<string, unknown>> {
  if (credMode === "excluded") return [];
  return binds.map((b) => ({
    source_credential_id: b.id,
    purpose: b.purpose,
    name: b.name,
    ...projectCredentialProvider(b.kind, b.provider),
  }));
}

/** Build the project export manifest with the current Scheduler schema baseline. */
export function buildProjectManifest(options: ProjectManifestOptions): Manifest {
  return {
    format: FORMAT,
    format_version: FORMAT_VERSION,
    created_at: new Date().toISOString(),
    source: buildManifestSource({
      app_version: "0.0.1",
      instance_id: options.instanceId,
      project_id: options.projectId,
      project_name: options.projectName,
    }),
    ...(options.history ? { asset_history: options.history } : {}),
    preset: options.preset,
    modules: options.modules,
    counts: options.counts,
    compatibility: {
      minimum_importer_version: "1.0",
      module_versions: Object.fromEntries(options.modules.map((m) => [m, moduleVersion(m)])),
    },
    secrets: { mode: options.credentialsMode === "excluded" ? "excluded" : "metadata", algorithm: null },
    signature: null,
    ...(options.warnings?.length ? { warnings: options.warnings } : {}),
  };
}

export async function runExport(exportId: string): Promise<void> {
  const [row] = await sql`SELECT * FROM data_exports WHERE id = ${exportId}`;
  if (!row || row.status === "cancelled") return;
  if ((row.scope as string) === "platform") return; // 由 platform.ts 处理

  const claim = await sql`
    UPDATE data_exports SET status = 'collecting', started_at = coalesce(started_at, now()),
      claimed_at = now(), heartbeat_at = now(), attempts = attempts + 1
    WHERE id = ${exportId} AND status='pending'
    RETURNING *`;
  if (!claim[0]) return;

  const projectId = claim[0].project_id as string;
  const options = (claim[0].options_json ?? {}) as ExportOptions;
  const preset = (claim[0].preset as Preset) || options.preset || "configuration";
  const { modules } = resolveModules(preset, (claim[0].modules_json as string[]) ?? options.modules);
  const allowActiveJobs = options.allow_active_jobs === true;

  try {
    assertExportActiveJobsOption(preset, modules, allowActiveJobs);

    const [packaging] = await sql`UPDATE data_exports SET status = 'packaging', heartbeat_at = now()
      WHERE id = ${exportId} AND status='collecting' RETURNING id`;
    if (!packaging) return;

    const files: PackFile[] = [];
    const counts: Record<string, number | boolean> = {};
    const warnings: string[] = [];
    const credMode = options.credentials?.mode ?? "metadata";
    let projectName = "";
    const instanceId = await exportInstanceId(sql);
    let history: Awaited<ReturnType<typeof collectHistory>> | undefined;

    await sql.begin(EXPORT_SNAPSHOT_ISOLATION, async (txRaw) => {
      const tx = txRaw as unknown as typeof sql;
      if (exportRequiresQuietProject(preset, modules, allowActiveJobs)) {
        const active = await tx`
          SELECT COUNT(*)::int AS n FROM jobs
          WHERE project_id = ${projectId} AND status = ANY(${ACTIVE_JOB_STATUSES as unknown as string[]})`;
        if ((active[0]?.n as number) > 0) {
          throw Object.assign(new Error(activeJobsErrorMessage((active[0] as { n: number }).n)), {
            code: "ACTIVE_JOBS",
          });
        }
      }

      const [project] = await tx`SELECT * FROM projects WHERE id = ${projectId}`;
      if (!project) throw Object.assign(new Error("project not found"), { code: "PROJECT_NOT_FOUND" });
      projectName = project.name as string;

      files.push({
        path: "data/project.json",
        content: JSON.stringify(
          {
            source_id: project.id,
            name: project.name,
            description: project.description,
            status: project.status,
            config_json: stripConfigSecrets(project.config_json),
          },
          null,
          2,
        ),
      });
      counts.project = 1;

      if (modules.includes("rules")) {
        const rules = ((project.config_json as Record<string, unknown>)?.rules ?? {}) as Record<string, unknown>;
        files.push({ path: "data/rules.json", content: JSON.stringify({ rules }, null, 2) });
        counts.rules = 1;
      }

      if (modules.includes("roles") || modules.includes("environment") || modules.includes("skills") || modules.includes("runtime_images")) {
        await collectRoles(tx, projectId, modules, files, counts, credMode);
      }

      if (modules.includes("tasks") || modules.includes("findings") || modules.includes("events")) {
        await collectTasks(tx, projectId, modules, files, counts, warnings);
        history = await collectHistory(tx, projectId, instanceId, modules, options.include_blobs === true, files);
      }

      if (modules.includes("audit_archive")) {
        const logs = await tx`
          SELECT at, actor_type, actor_id, action, resource_type, resource_id, result, error_code, after_json
          FROM audit_logs WHERE project_id = ${projectId} ORDER BY at LIMIT 5000`;
        files.push({ path: "evidence/audit-logs.jsonl", content: toJsonl(logs) });
        counts.audit_logs = logs.length;
      }
    });

    const manifest = buildProjectManifest({
      projectId,
      projectName,
      preset,
      modules,
      counts,
      credentialsMode: credMode,
      instanceId, history: history?.summary,
      warnings,
    });

    await ensureTransferDirs();
    const outPath = path.join(transferRoot(), "exports", `${exportId}.deepsonarpack`);
    if (history) await checkOriginalAccess(sql, projectId, history.bindings);
    const { sha256, size } = await writeDeepsonarPack(files, manifest, outPath);
    const expires = new Date(Date.now() + 7 * 24 * 3600 * 1000);

    const [published] = await sql`
      UPDATE data_exports SET
        status = 'succeeded',
        options_json = ${sql.json({ ...options, history: history?.summary, original_bindings: history?.bindings ?? [] } as never)},
        artifact_uri = ${outPath},
        artifact_sha256 = ${sha256},
        artifact_size = ${size},
        expires_at = ${expires},
        finished_at = now(),
        heartbeat_at = now(),
        error = null,
        error_code = null
      WHERE id = ${exportId} AND status='packaging' RETURNING id`;
    if (!published) await removeFileSafe(outPath);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const code = e && typeof e === "object" && "code" in e ? String((e as { code: string }).code) : "EXPORT_FAILED";
    await sql`
      UPDATE data_exports SET status = 'failed', error = ${msg}, error_code = ${code},
        finished_at = now(), heartbeat_at = now()
      WHERE id = ${exportId} AND status IN ('collecting','packaging')`;
  }
}

function stripConfigSecrets(configJson: unknown): Record<string, unknown> {
  if (!configJson || typeof configJson !== "object") return {};
  return { ...(configJson as Record<string, unknown>) };
}

async function collectRoles(
  db: typeof sql,
  projectId: string,
  modules: ModuleKey[],
  files: PackFile[],
  counts: Record<string, number | boolean>,
  credMode: "excluded" | "metadata",
) {
  const enabled = await db`
    SELECT config_json FROM projects WHERE id = ${projectId}`;
  const rolesCfg = (((enabled[0]?.config_json as Record<string, unknown>)?.roles ?? {}) ?? {}) as Record<
    string,
    unknown
  >;

  const roleRows = await db`
    SELECT r.id, r.name, r.title, r.description, r.builtin, r.kind, r.ui_color
    FROM agent_roles r
    WHERE r.kind = 'role' OR r.name IN (
      SELECT ar.name FROM agent_roles ar
      JOIN role_configs rc ON rc.role_id = ar.id AND rc.project_id = ${projectId}
    )`;
  files.push({ path: "data/roles.jsonl", content: toJsonl(roleRows) });
  counts.roles = roleRows.length;

  const configs = await db`
    SELECT rc.*, ar.name AS role_name
    FROM role_configs rc
    JOIN agent_roles ar ON ar.id = rc.role_id
    WHERE rc.project_id = ${projectId}`;

  const configOut = [];
  const envKeysAll = new Set<string>();
  const envSafeAll: Record<string, string> = {};
  const redactedAll = new Set<string>();
  const skillRefs: unknown[] = [];
  const imageRefs: unknown[] = [];
  const credMeta: unknown[] = [];
  const credSeen = new Set<string>();

  for (const rc of configs) {
    const moduleSelectors = rc.modules_json == null
      ? []
      : validateModuleSelectors(rc.modules_json, `RoleConfig ${String(rc.role_name)}.modules_json`);
    const { safe, redacted_keys } = filterEnvVars(rc.env_vars_json as Record<string, unknown>);
    for (const k of (rc.env_keys as string[]) ?? []) envKeysAll.add(k);
    Object.assign(envSafeAll, safe);
    redacted_keys.forEach((k) => redactedAll.add(k));

    if (modules.includes("skills") && Array.isArray(rc.modules_json)) {
      skillRefs.push({
        role_name: rc.role_name,
        modules: moduleSelectors,
        skill_revisions_note: "content resolved on target via skill-sources sync",
      });
    }
    // 项目 RoleConfig 的 runtime_image_key 是遗留字段，不进入项目镜像策略导出。

    const filesRows = await db`
      SELECT path, content, content_sha256 FROM role_config_files WHERE role_config_id = ${rc.id as string}`;
    // #690: RoleConfig no longer binds credentials; export empty bindings.
    const binds: Array<Record<string, unknown>> = [];

    for (const b of binds) {
      if (credMode === "excluded") continue;
      if (credSeen.has(b.id as string)) continue;
      credSeen.add(b.id as string);
      const providerProjection = projectCredentialProvider(b.kind, b.provider);
      credMeta.push({
        source_id: b.id,
        name: b.name,
        kind: b.kind,
        ...providerProjection,
        fingerprint: b.fingerprint,
        last4: b.last4,
        public_metadata: projectCredentialMetadata(String(b.kind), String(b.provider), b.public_metadata_json),
        secret_included: false,
      });
    }

    configOut.push({
      source_id: rc.id,
      role_name: rc.role_name,
      dsh_task_mode: rc.dsh_task_mode,
      context_window_tokens: rc.context_window_tokens == null ? null : Number(rc.context_window_tokens),
      env_keys: rc.env_keys,
      env_vars: safe,
      env_vars_redacted: redacted_keys,
      modules_json: moduleSelectors,
      skills_json: rc.skills_json,
      commands_json: rc.commands_json,
      mcps_json: rc.mcps_json,
      subagents_json: rc.subagents_json,
      platform_tools_json: rc.platform_tools_json,
      sandbox_limits_json: rc.sandbox_limits_json,
      runtime_knobs_json: rc.runtime_knobs_json,
      instructions_mode: rc.instructions_mode === "replace" ? "replace" : "append",
      // #697 P2: 项目导出补齐 instructions_markdown（此前静默丢失）
      instructions_markdown: typeof rc.instructions_markdown === "string" ? rc.instructions_markdown : null,
      acknowledged_builtin_sha256: typeof rc.acknowledged_builtin_sha256 === "string" ? rc.acknowledged_builtin_sha256 : null,
      acknowledged_builtin_markdown: typeof rc.acknowledged_builtin_markdown === "string" ? rc.acknowledged_builtin_markdown : null,
      // #697: RoleConfig passthrough 已收回；导出恒 false，避免目标环境误开
      allow_model_catalog_passthrough: false,
      // #691: 项目不再导出镜像策略；镜像可用性由平台目录 + visible_project_ids + 项目排除/启用决定。
      runtime_image_key: null,
      version: rc.version,
      files: filesRows,
      credentials: projectRoleConfigCredentials(
        binds as Array<{ id?: unknown; purpose?: unknown; name?: unknown; kind?: unknown; provider?: unknown }>,
        credMode,
      ),
    });
  }

  files.push({ path: "data/role-configs.jsonl", content: toJsonl(configOut) });
  counts.role_configs = configOut.length;

  files.push({
    path: "data/roles-enabled.json",
    content: JSON.stringify({ enabled: rolesCfg.enabled ?? null }, null, 2),
  });

  if (modules.includes("environment")) {
    files.push({
      path: "data/environment.json",
      content: JSON.stringify(
        {
          env_keys: [...envKeysAll],
          env_vars: envSafeAll,
          redacted_keys: [...redactedAll],
          note: "Secret 值未导出；redacted_keys / env_keys 需在目标环境配置或映射 Credential",
        },
        null,
        2,
      ),
    });
    counts.environment = 1;
  }

  if (modules.includes("skills")) {
    // 引用 skill_sources 元数据（不含 catalog 全文大字段可截断）
    const sources = await db`
      SELECT id, name, repo_url, branch, trust_status, enabled FROM skill_sources`;
    files.push({
      path: "data/skills.jsonl",
      content: toJsonl(
        sources.map((s) => ({
          ...s,
          trust_status_export: "quarantined",
          note: "导入后保持 quarantined，需目标环境重新审批",
          role_bindings: skillRefs.filter(Boolean),
        })),
      ),
    });
    counts.skills = sources.length;
  }

  if (modules.includes("runtime_images")) {
    files.push({ path: "data/runtime-images.jsonl", content: toJsonl(imageRefs) });
    counts.runtime_images = imageRefs.length;
  }

  if (modules.includes("credentials") && credMode !== "excluded") {
    files.push({ path: "data/credentials.jsonl", content: toJsonl(credMeta) });
    counts.credentials = credMeta.length;
  }
}

async function collectTasks(
  db: typeof sql,
  projectId: string,
  modules: ModuleKey[],
  files: PackFile[],
  counts: Record<string, number | boolean>,
  warnings: string[],
) {
  const canvases = await db`SELECT * FROM canvases WHERE project_id = ${projectId} ORDER BY created_at`;
  files.push({
    path: "data/canvases.jsonl",
    content: toJsonl(
      canvases.map((c) => ({
        source_id: c.id,
        title: c.title,
        target_json: c.target_json,
        trigger_source: c.trigger_source,
        trigger_event_id: null,
        trigger_payload_json: {},
        created_at: c.created_at,
      })),
    ),
  });
  counts.canvases = canvases.length;

  const jobs = await db`SELECT * FROM jobs WHERE project_id = ${projectId} ORDER BY created_at`;
  const catalogRefs = [...new Set(
    jobs
      .map((j) => (j.agent_snapshot_json as Record<string, unknown> | null)?.shared_assets_catalog_ref)
      .filter((ref): ref is string => typeof ref === "string" && ref.trim().length > 0)
      .map((ref) => ref.trim()),
  )];
  const catalogRows = catalogRefs.length
    ? await db<Array<{ selection_revision: string; item_count: number; items_json: unknown }>>`
        SELECT selection_revision, item_count, items_json
        FROM shared_asset_frozen_catalogs
        WHERE project_id = ${projectId}
          AND selection_revision = ANY(${catalogRefs}::text[])
        ORDER BY selection_revision`
    : [];
  const availableCatalogRefs = new Set<string>();
  const validCatalogRows: Array<{ selection_revision: string; item_count: number; items_json: Array<Record<string, unknown>> }> = [];
  let corruptCatalogCount = 0;
  for (const row of catalogRows) {
    const checked = sanitizeFrozenSharedAssetCatalogItemsStrict(row.items_json, row.item_count);
    if (!checked.valid) {
      corruptCatalogCount += 1;
      continue;
    }
    const rev = String(row.selection_revision);
    availableCatalogRefs.add(rev);
    validCatalogRows.push({
      selection_revision: rev,
      item_count: checked.items.length,
      items_json: checked.items,
    });
  }
  let unavailableCatalogJobs = 0;
  if (validCatalogRows.length) {
    files.push({
      path: "data/shared_asset_frozen_catalogs.jsonl",
      content: toJsonl(validCatalogRows),
    });
    counts.shared_asset_frozen_catalogs = validCatalogRows.length;
  }
  if (corruptCatalogCount > 0) {
    warnings.push(`${corruptCatalogCount} 条外置共享资产冻结目录校验失败，已跳过导出，引用作业已标记为 unavailable`);
  }
  files.push({
    path: "data/jobs.jsonl",
    content: toJsonl(
      jobs.map((j) => {
        const sanitizedSnapshot = sanitizeAgentSnapshot(j.agent_snapshot_json);
        const ref = typeof sanitizedSnapshot.shared_assets_catalog_ref === "string"
          ? sanitizedSnapshot.shared_assets_catalog_ref
          : null;
        if (ref && !availableCatalogRefs.has(ref)) {
          sanitizedSnapshot.shared_assets_catalog_resolution = "unavailable";
          unavailableCatalogJobs += 1;
        }
        return {
          source_id: j.id,
          source_canvas_id: j.canvas_id,
          source_parent_job_id: j.parent_job_id,
          source_finding_id: j.finding_id,
          type: j.type,
          status: j.status,
          priority: j.priority,
          payload_json: projectJobPayload(j.payload_json),
          agent_snapshot_json: sanitizedSnapshot,
          timeout_sec: j.timeout_sec,
          followup_depth: j.followup_depth,
          transcript_uri: j.transcript_uri,
          error: projectCredentialProviderError(j.error),
          started_at: j.started_at,
          finished_at: j.finished_at,
          created_at: j.created_at,
          // 运行态不导出
          sandbox_id: null,
          lease_expires_at: null,
          heartbeat_at: null,
          claimed_at: null,
        };
      }),
    ),
  });
  if (unavailableCatalogJobs > 0) {
    warnings.push(`${unavailableCatalogJobs} 个作业的外置共享资产冻结目录缺失，已标记为 unavailable，未改写历史数量`);
  }
  counts.jobs = jobs.length;

  if (canvases.length) {
    const canvasIds = canvases.map((c) => c.id as string);
    const nodes = await db`SELECT * FROM canvas_nodes WHERE canvas_id = ANY(${canvasIds}) ORDER BY created_at`;
    files.push({
      path: "data/nodes.jsonl",
      content: toJsonl(
        nodes.map((n) => ({
          source_id: n.id,
          source_canvas_id: n.canvas_id,
          source_job_id: n.job_id,
          node_type: n.node_type,
          title: n.title,
          body_json: n.body_json,
          x: n.x,
          y: n.y,
          w: n.w,
          h: n.h,
          status: n.status,
          verification_status: n.verification_status,
        })),
      ),
    });
    counts.nodes = nodes.length;

    const edges = await db`SELECT * FROM canvas_edges WHERE canvas_id = ANY(${canvasIds}) ORDER BY created_at`;
    files.push({
      path: "data/edges.jsonl",
      content: toJsonl(
        edges.map((e) => ({
          source_id: e.id,
          source_canvas_id: e.canvas_id,
          source_from_node_id: e.from_node_id,
          source_to_node_id: e.to_node_id,
          edge_type: e.edge_type,
        })),
      ),
    });
    counts.edges = edges.length;
  }

  if (modules.includes("findings")) {
    const findings = await db`SELECT * FROM findings WHERE project_id = ${projectId} ORDER BY created_at`;
    files.push({
      path: "data/findings.jsonl",
      content: toJsonl(
        findings.map((f) => ({
          source_id: f.id,
          source_job_id: f.job_id,
          source_node_id: f.node_id,
          fingerprint: f.fingerprint,
          source_digest: f.source_digest,
          title: f.title,
          severity: f.severity,
          location: f.location,
          summary: f.summary,
          verify_status: f.verify_status,
          raw_json: f.raw_json,
          created_at: f.created_at,
        })),
      ),
    });
    counts.findings = findings.length;
  }

  if (modules.includes("events") && jobs.length) {
    const jobIds = jobs.map((j) => j.id as string);
    // 限制事件量
    const events = await db`
      SELECT job_id, event_id, job_seq, attempt_id, type, payload_json, created_at
      FROM events WHERE job_id = ANY(${jobIds})
      ORDER BY id LIMIT ${EVENTS_EXPORT_LIMIT + 1}`;
    const limited = applyEventsExportLimit(events);
    files.push({
      path: "data/events.jsonl",
      content: toJsonl(
        limited.rows.map((e) => ({
          source_job_id: e.job_id,
          event_id: e.event_id,
          job_seq: e.job_seq,
          attempt_id: e.attempt_id ?? null,
          type: e.type,
          payload_json: projectJobEventPayload(e.payload_json),
          created_at: e.created_at,
        })),
      ),
    });
    counts.events = limited.rows.length;
    if (limited.truncated) {
      counts.events_truncated = true;
      if (limited.warning) warnings.push(limited.warning);
    }
  }
}
