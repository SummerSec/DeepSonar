/**
 * 项目导入：预览 + create_new / merge_configuration
 */
import { unlink } from "node:fs/promises";
import { describeHistory, historyError, validateHistory, type AssetHistory, type HistorySummary } from "./history.js";
import { importHistory } from "./history-import.js";
import { createHash, randomUUID } from "node:crypto";
import { FactVerificationStatus, validateModuleSelectors } from "@deepsonar/shared-types";
import {
  projectCredentialMetadata,
  projectCredentialProvider,
  validateCredentialRoleConfigBinding,
} from "../credentials.js";
import { DISPATCH_CLAIM_ADVISORY_KEY, scrubLeftoverRulesJson, stripFindingProtocolFromRules } from "../core.js";
import { sql } from "../db.js";
import { isErrnoCode, warnSwallowedError } from "../safe-error-log.js";
import { freezeAgentSnapshotNetworkPolicy } from "../domains/role-runtime-snapshot/index.js";
import {
  scrubStoredProjectImagePolicy,
} from "../domains/role-runtime-snapshot/application.js";
import { validateImportedAcknowledgedBuiltin } from "../domains/role-config/instructions-composition.js";
import {
  clampSandboxLimitsOverrideToPlatform,
  parseSandboxLimitsOverride,
} from "../domains/role-runtime-snapshot/sandbox-limits.js";
import { rewriteFindingProtocolMode } from "../finding-protocol.js";
import { config } from "../config.js";
import {
  parseRuntimeKnobOverride,
  tightenRuntimeKnobValue,
} from "../runtime-knobs.js";
import {
  loadPackFile,
  openDeepsonarPack,
  readJson,
  readJsonl,
  type Manifest,
  type OpenedPack,
} from "./pack.js";
import { CONFIG_MODULES, MODULE_DEPS, isConfigOnly, type ModuleKey } from "./modules.js";
import { archiveJobStatus, assertProjectRoleIdentityAbsent, parseTransferredDshTaskMode, sanitizeFrozenSharedAssetCatalogItemsStrict } from "./sanitize.js";

function sanitizeImportedProjectConfig(cfg: Record<string, unknown>): Record<string, unknown> {
  const next = { ...cfg };
  const protocol = rewriteFindingProtocolMode(next.finding_protocol);
  if (protocol.changed) next.finding_protocol = protocol.next;
  if (next.rules && typeof next.rules === "object" && !Array.isArray(next.rules)) {
    next.rules = stripFindingProtocolFromRules(scrubLeftoverRulesJson(next.rules).rules);
  }
  scrubStoredProjectImagePolicy(next);
  return next;
}

function sanitizeImportedTarget(target: unknown): Record<string, unknown> {
  const next = { ...((target && typeof target === "object" && !Array.isArray(target) ? target : {}) as Record<string, unknown>) };
  const protocol = rewriteFindingProtocolMode(next.effective_finding_protocol);
  if (protocol.changed) next.effective_finding_protocol = protocol.next;
  return next;
}

function analyzeFrozenCatalogPackRows(rows: Record<string, unknown>[]) {
  const validByRev = new Map<string, { items: Array<Record<string, unknown>>; contentHash: string }>();
  const seenCountByRev = new Map<string, number>();
  const rejectedRevs = new Set<string>();
  const conflictingRevs = new Set<string>();
  let missingRevCount = 0;
  for (const row of rows) {
    const rev = typeof row.selection_revision === "string" ? row.selection_revision.trim() : "";
    if (!rev) {
      missingRevCount += 1;
      continue;
    }
    const nextCount = (seenCountByRev.get(rev) ?? 0) + 1;
    seenCountByRev.set(rev, nextCount);
    if (rejectedRevs.has(rev)) {
      if (nextCount >= 2) conflictingRevs.add(rev);
      continue;
    }
    const checked = sanitizeFrozenSharedAssetCatalogItemsStrict(row.items_json, row.item_count);
    if (!checked.valid) {
      if (validByRev.has(rev)) validByRev.delete(rev);
      if (nextCount >= 2) conflictingRevs.add(rev);
      rejectedRevs.add(rev);
      continue;
    }
    const contentHash = createHash("sha256").update(JSON.stringify(checked.items)).digest("hex");
    const existing = validByRev.get(rev);
    if (existing) {
      if (existing.contentHash !== contentHash) {
        validByRev.delete(rev);
        rejectedRevs.add(rev);
        conflictingRevs.add(rev);
      }
      continue;
    }
    validByRev.set(rev, { items: checked.items, contentHash });
  }
  return { validByRev, rejectedRevs, conflictingRevs, missingRevCount };
}

export function missingFindingJobWarning(sourceId: unknown, sourceJobId: unknown): string {
  return `Finding ${String(sourceId ?? "∅")} 缺少对应 Job（source_job_id=${String(sourceJobId ?? "∅")}），已跳过`;
}

export function warningsForOrphanedFindings(
  findings: Array<{ source_id?: unknown; source_job_id?: unknown }>,
  jobs: Array<{ source_id?: unknown }>,
): string[] {
  const jobIds = new Set(jobs.map((job) => String(job.source_id ?? "")));
  jobIds.delete("");
  const warnings: string[] = [];
  for (const finding of findings) {
    const jobKey = String(finding.source_job_id ?? "");
    if (!jobKey || !jobIds.has(jobKey)) {
      warnings.push(missingFindingJobWarning(finding.source_id, finding.source_job_id));
    }
  }
  return warnings;
}

export interface PreviewResult {
  compatible: boolean;
  source: Manifest["source"];
  selected_modules: ModuleKey[];
  auto_added_dependencies: string[];
  counts: Record<string, number | boolean>;
  conflicts: { module: string; key: string; message: string }[];
  warnings: string[];
  credential_mappings_required: { source_id: string; name: string; provider: string; provider_valid?: boolean }[];
  environment_keys_required: string[];
  nonportable_paths: string[];
  disabled_integrations: string[];
  estimated_database_bytes: number;
  estimated_blob_bytes: number;
  asset_history?: HistorySummary;
}

export async function buildPreview(importId: string): Promise<PreviewResult> {
  const [row] = await sql`SELECT * FROM data_imports WHERE id = ${importId}`;
  if (!row) throw Object.assign(new Error("import not found"), { code: "NOT_FOUND" });

  const [claimed] = await sql`UPDATE data_imports SET status = 'validating', started_at = coalesce(started_at, now())
    WHERE id = ${importId} AND status IN ('uploaded','preview_ready','failed') RETURNING id`;
  if (!claimed) throw Object.assign(new Error("此数据包已处理或正在处理中，请查看导入记录。"), { code: "BAD_STATUS" });

  const buf = await loadPackFile(row.source_artifact_uri as string);
  const pack = await openDeepsonarPack(buf);
  const modules = (row.selected_modules_json as ModuleKey[])?.length
    ? (row.selected_modules_json as ModuleKey[])
    : pack.manifest.modules;

  if (pack.packageSha256 !== row.source_sha256) historyError("上传后的数据包发生变化，请重新上传。");
  const history = validateHistory(pack, modules);
  const warnings: string[] = [];
  const conflicts: PreviewResult["conflicts"] = [];
  const creds = readJsonl(pack.files, "data/credentials.jsonl");
  const env = readJson<{ env_keys?: string[]; redacted_keys?: string[] }>(pack.files, "data/environment.json");
  const project = readJson<{ name?: string }>(pack.files, "data/project.json");

  if (project?.name) {
    const [dup] = await sql`SELECT id FROM projects WHERE name = ${project.name} LIMIT 1`;
    if (dup) {
      conflicts.push({
        module: "project",
        key: project.name,
        message: "已有同名项目，创建时会自动添加名称后缀。",
      });
    }
  }

  for (const m of modules) {
    if (!Object.hasOwn(MODULE_DEPS, m)) {
      warnings.push(`模块 ${m} 当前版本支持有限，可能被跳过`);
    }
  }

  warnings.push("外部集成与凭据需在目标环境重新绑定。");
  if (modules.includes("tasks")) {
    warnings.push("运行中的作业将按已取消状态归档，不会自动继续执行。");
    const frozenCatalogRows = readJsonl(pack.files, "data/shared_asset_frozen_catalogs.jsonl");
    const { validByRev, rejectedRevs, conflictingRevs, missingRevCount } = analyzeFrozenCatalogPackRows(frozenCatalogRows);
    for (const rev of conflictingRevs) {
      conflicts.push({
        module: "tasks",
        key: `shared_asset_frozen_catalog:${rev}`,
        message: `导入包内冻结目录 revision（${rev}）存在冲突或损坏记录，导入时将拒收该目录并将相关历史作业标记为 unavailable。`,
      });
    }
    const invalidCatalogCount = rejectedRevs.size + missingRevCount;
    if (invalidCatalogCount > 0) {
      warnings.push(
        `导入包中有 ${invalidCatalogCount} 个外置冻结目录校验失败，相关历史作业将标记为 unavailable。`,
      );
    }
    let unavailableCatalogJobs = 0;
    for (const jobRow of readJsonl(pack.files, "data/jobs.jsonl")) {
      const snap = jobRow.agent_snapshot_json;
      if (!snap || typeof snap !== "object" || Array.isArray(snap)) continue;
      const ref = typeof (snap as Record<string, unknown>).shared_assets_catalog_ref === "string"
        ? ((snap as Record<string, unknown>).shared_assets_catalog_ref as string).trim()
        : "";
      if (ref && !validByRev.has(ref)) unavailableCatalogJobs += 1;
    }
    if (unavailableCatalogJobs > 0) {
      warnings.push(`导入包中有 ${unavailableCatalogJobs} 个历史作业引用的外置冻结目录缺失或被拒收，导入后将标记为 unavailable。`);
    }
  }
  if (modules.includes("findings")) {
    warnings.push(
      ...warningsForOrphanedFindings(
        readJsonl(pack.files, "data/findings.jsonl"),
        readJsonl(pack.files, "data/jobs.jsonl"),
      ),
    );
  }
  if (pack.manifest.warnings?.length) {
    warnings.push(...pack.manifest.warnings);
  }

  // Credential metadata in an old package is untrusted input.  It is not
  // imported as a secret, but still sanitize it before any preview/manifest
  // projection and make lossy cleanup visible to the operator.
  let sanitizedCredentialMetadata = 0;
  for (const credential of creds) {
    const safe = projectCredentialMetadata(String(credential.kind ?? ""), String(credential.provider ?? ""), credential.public_metadata);
    if (JSON.stringify(safe) !== JSON.stringify(credential.public_metadata ?? {})) sanitizedCredentialMetadata += 1;
  }
  if (sanitizedCredentialMetadata > 0) {
    warnings.push(`已清理 ${sanitizedCredentialMetadata} 条 Credential 的不安全 legacy metadata；不会原样写入目标库`);
  }

  const preview: PreviewResult = {
    compatible: true,
    source: pack.manifest.source,
    selected_modules: modules,
    auto_added_dependencies: [],
    counts: pack.manifest.counts ?? {},
    conflicts,
    warnings,
    credential_mappings_required: creds.map((c) => {
      const provider = typeof c.provider === "string" ? c.provider : "";
      return {
        source_id: String(c.source_id),
        name: String(c.name ?? ""),
        ...(provider === ""
          ? { provider, provider_valid: false }
          : projectCredentialProvider(c.kind, provider)),
      };
    }),
    environment_keys_required: [
      ...new Set([...(env?.env_keys ?? []), ...(env?.redacted_keys ?? [])]),
    ],
    nonportable_paths: [],
    disabled_integrations: [],
    estimated_database_bytes: buf.length,
    estimated_blob_bytes: history ? describeHistory(history).original_bytes : 0,
    ...(history ? { asset_history: describeHistory(history) } : {}),
  };

  const [ready] = await sql`
    UPDATE data_imports SET
      status = 'preview_ready',
      source_manifest_json = ${sql.json(pack.manifest as never)},
      preview_json = ${sql.json(preview as never)},
      selected_modules_json = ${sql.json(modules as never)},
      heartbeat_at = now()
    WHERE id = ${importId} AND status='validating' RETURNING id`;
  if (!ready) throw Object.assign(new Error("导入状态已变化，请查看导入记录。"), { code: "BAD_STATUS" });
  return preview;
}

export interface ApplyBody {
  mode: "create_new" | "merge_configuration";
  project_name?: string;
  target_project_id?: string;
  modules?: ModuleKey[];
  conflict_policy?: "rename" | "keep_target" | "use_source";
  credential_mappings?: Record<string, string>;
}

export async function applyImport(importId: string, body: ApplyBody, canWriteAssets: boolean): Promise<{
  project_id: string;
  id_map: Record<string, unknown>;
  warnings: string[];
}> {
  const [row] = await sql`SELECT * FROM data_imports WHERE id = ${importId}`;
  if (!row) throw Object.assign(new Error("import not found"), { code: "NOT_FOUND" });
  if (row.status === "succeeded") {
    if (Object.keys(row.id_map_json?.versions ?? {}).length && !canWriteAssets) {
      throw Object.assign(new Error("查阅带原件的导入回执需要资产写入权限。"), { code: "ASSET_WRITE_REQUIRED" });
    }
    return {
      project_id: row.target_project_id as string,
      id_map: (row.id_map_json as Record<string, unknown>) ?? {},
      warnings: ((row.preview_json as PreviewResult | null)?.warnings ?? []),
    };
  }
  if (!["preview_ready", "uploaded", "failed"].includes(row.status as string)) {
    throw Object.assign(new Error(`import status ${row.status} cannot apply`), { code: "BAD_STATUS" });
  }

  // 先按本次实际选择核验同一份数据包。权限不足不消耗申请，也不改变导入状态。
  const pack = await openDeepsonarPack(await loadPackFile(row.source_artifact_uri as string));
  if (pack.packageSha256 !== row.source_sha256) historyError("上传后的数据包发生变化，请重新上传。");
  const modules = body.modules?.length ? body.modules
    : ((row.selected_modules_json as ModuleKey[])?.length ? row.selected_modules_json as ModuleKey[] : pack.manifest.modules);
  const history = validateHistory(pack, modules);
  if (history?.originals.length && !canWriteAssets) {
    throw Object.assign(new Error("导入共享资产原件需要资产写入权限。"), { code: "ASSET_WRITE_REQUIRED" });
  }
  const claim = await sql`
    UPDATE data_imports SET status = 'applying', started_at = coalesce(started_at, now()),
      claimed_at = now(), heartbeat_at = now(), attempts = attempts + 1,
      mode = ${body.mode}
    WHERE id = ${importId} AND status IN ('preview_ready','uploaded','failed')
    RETURNING *`;
  if (!claim[0]) throw Object.assign(new Error("failed to claim import"), { code: "CLAIM_FAILED" });

  try {
    if (body.mode === "merge_configuration") {
      if (!body.target_project_id) {
        throw Object.assign(new Error("merge_configuration requires target_project_id"), { code: "NO_TARGET" });
      }
      if (!isConfigOnly(modules)) {
        throw Object.assign(new Error("merge_configuration 仅允许配置类模块"), { code: "MODULES_NOT_CONFIG" });
      }
      const merged = await mergeConfiguration(body.target_project_id, pack, modules, body);
      await sql`
        UPDATE data_imports SET status = 'succeeded', target_project_id = ${body.target_project_id},
          id_map_json = ${sql.json(merged.id_map as never)}, finished_at = now(), error = null
        WHERE id = ${importId}`;
      return { project_id: body.target_project_id, id_map: merged.id_map, warnings: merged.warnings };
    }

    return await createNewProject(pack, modules, body, history, importId, row.preview_json as PreviewResult | null);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const code = e && typeof e === "object" && "code" in e ? String((e as { code: string }).code) : "APPLY_FAILED";
    await sql`
      UPDATE data_imports SET status = 'failed', error = ${msg}, error_code = ${code}, finished_at = now()
      WHERE id = ${importId} AND status='applying'`;
    throw e;
  }
}

async function createNewProject(
  pack: OpenedPack,
  modules: ModuleKey[],
  body: ApplyBody,
  history: AssetHistory | undefined,
  importId: string,
  preview: PreviewResult | null,
): Promise<{ project_id: string; id_map: Record<string, unknown>; warnings: string[] }> {
  const srcProject = readJson<{
    name?: string;
    description?: string;
    config_json?: Record<string, unknown>;
  }>(pack.files, "data/project.json");
  if (!srcProject) throw Object.assign(new Error("data/project.json missing"), { code: "NO_PROJECT" });

  let name = body.project_name?.trim() || srcProject.name || "Imported Project";
  const [dup] = await sql`SELECT id FROM projects WHERE name = ${name} LIMIT 1`;
  if (dup) name = `${name}-import-${randomUUID().slice(0, 8)}`;

  const rulesFile = readJson<{ rules?: Record<string, unknown> }>(pack.files, "data/rules.json");
  const enabledFile = readJson<{ enabled?: string[] | null }>(pack.files, "data/roles-enabled.json");
  const config_json: Record<string, unknown> = sanitizeImportedProjectConfig({
    ...(srcProject.config_json ?? {}),
  });
  if (modules.includes("rules") && rulesFile?.rules) {
    config_json.rules = rulesFile.rules;
  }
  if (modules.includes("roles") && enabledFile) {
    config_json.roles = { enabled: enabledFile.enabled ?? null };
  }

  const id_map: {
    projects: Record<string, string>;
    canvases: Record<string, string>;
    jobs: Record<string, string>;
    nodes: Record<string, string>;
    findings: Record<string, string>;
    role_configs: Record<string, string>;
    credentials: Record<string, string>;
  } = {
    projects: {},
    canvases: {},
    jobs: {},
    nodes: {},
    findings: {},
    role_configs: {},
    credentials: { ...(body.credential_mappings ?? {}) },
  };

  const createdFiles: string[] = [];
  return await sql.begin(async (tx) => {
    const [project] = await tx`
      INSERT INTO projects ${tx({
        name,
        description: (srcProject.description ?? "") + "\n\n[imported from deepsonarpack]",
        config_json: config_json as never,
      })}
      RETURNING id`;
    const projectId = project.id as string;
    id_map.projects[pack.manifest.source.project_id] = projectId;

    const warnings: string[] = [];
    if (modules.includes("roles") || modules.includes("environment")) {
      await importRoleConfigs(tx as Tx, projectId, pack, id_map, false, warnings);
    }

    if (modules.includes("tasks") || modules.includes("findings") || modules.includes("events")) {
      await importTasks(tx as Tx, projectId, pack, modules, id_map, warnings);
    }

    if (history) Object.assign(id_map, await importHistory(tx as unknown as typeof sql, projectId, pack, history, id_map, createdFiles));
    // 项目、来源映射与成功回执同时提交，避免重试创建第二份项目。
    const previewWarnings = [...new Set([...(preview?.warnings ?? []), ...warnings])];
    const [applied] = await tx`UPDATE data_imports SET status='succeeded', target_project_id=${projectId},
        id_map_json=${tx.json(id_map as never)},
        preview_json=${tx.json({ ...(preview ?? {}), warnings: previewWarnings } as never)},
        finished_at=now(),error=null,error_code=null WHERE id=${importId} AND status='applying' RETURNING id`;
    if (!applied) historyError("导入状态已改变，未应用项目。");
    return { project_id: projectId, id_map, warnings };
  }).catch(async error => {
    // 连接中断时先核对提交结果，不能清理已经交付的报告。
    const [receipt] = await sql`SELECT status,target_project_id,id_map_json FROM data_imports WHERE id=${importId}`;
    if (receipt?.status === "succeeded") {
      return { project_id: String(receipt.target_project_id), id_map: receipt.id_map_json as Record<string, unknown>, warnings: [] };
    }
    await Promise.all(createdFiles.map(file => unlink(file).catch((err) => { if (!isErrnoCode(err, "ENOENT")) warnSwallowedError("transfer-import", "rollback_unlink_file", err); })));
    throw error;
  });
}

async function mergeConfiguration(
  targetProjectId: string,
  pack: OpenedPack,
  modules: ModuleKey[],
  body: ApplyBody,
): Promise<{ id_map: Record<string, unknown>; warnings: string[] }> {
  const [p] = await sql`SELECT * FROM projects WHERE id = ${targetProjectId}`;
  if (!p) throw Object.assign(new Error("target project not found"), { code: "NO_TARGET" });

  const policy = body.conflict_policy ?? "use_source";
  const id_map: Record<string, unknown> = { credentials: body.credential_mappings ?? {} };
  const warnings: string[] = [];

  return await sql.begin(async (tx) => {
    const [current] = await tx`SELECT config_json FROM projects WHERE id = ${targetProjectId} FOR NO KEY UPDATE`;
    if (!current) throw Object.assign(new Error("target project not found"), { code: "NO_TARGET" });
    const cfg = { ...((current.config_json ?? {}) as Record<string, unknown>) };

    if (modules.includes("rules")) {
      const rulesFile = readJson<{ rules?: Record<string, unknown> }>(pack.files, "data/rules.json");
      if (rulesFile?.rules) {
        if (policy === "use_source") cfg.rules = scrubLeftoverRulesJson({ ...((cfg.rules as object) ?? {}), ...rulesFile.rules }).rules;
        else if (policy === "keep_target") {
          if (cfg.rules) cfg.rules = scrubLeftoverRulesJson(cfg.rules).rules;
        } else cfg.rules = scrubLeftoverRulesJson({ ...rulesFile.rules, ...((cfg.rules as object) ?? {}) }).rules;
      }
    }

    if (modules.includes("roles")) {
      const enabledFile = readJson<{ enabled?: string[] | null }>(pack.files, "data/roles-enabled.json");
      if (enabledFile && policy !== "keep_target") {
        cfg.roles = { enabled: enabledFile.enabled ?? null };
      }
      await importRoleConfigs(
        tx as Tx,
        targetProjectId,
        pack,
        {
          role_configs: {},
          credentials: (id_map.credentials as Record<string, string>) ?? {},
        },
        policy === "keep_target",
        warnings,
      );
    }

    const sanitized = sanitizeImportedProjectConfig(cfg);
    await tx`UPDATE projects SET config_json = ${tx.json(sanitized as never)}, updated_at = now() WHERE id = ${targetProjectId}`;
    return { id_map, warnings };
  });
}

// postgres.js 事务连接与 Sql 类型不完全一致，导入路径统一用宽松 helper
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any;

async function importRoleConfigs(
  tx: Tx,
  projectId: string,
  pack: OpenedPack,
  id_map: {
    role_configs: Record<string, string>;
    credentials: Record<string, string>;
  },
  skipExisting = false,
  warnings: string[] = [],
) {
  // Keep imported RoleConfig bindings in the same critical section as the
  // Credential provider/project/metadata mutation path.  Credential PATCH
  // takes this lock before its row lock, so imported bindings cannot race its
  // consumer validation.
  await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
  const configs = readJsonl(pack.files, "data/role-configs.jsonl");
  for (const rc of configs) {
    assertProjectRoleIdentityAbsent(rc);
    const roleName = String(rc.role_name);
    const [role] = await tx`SELECT id FROM agent_roles WHERE name = ${roleName}`;
    if (!role) continue; // 自定义角色未创建时跳过（builtin 名应存在）

    const dshTaskMode = parseTransferredDshTaskMode(rc.dsh_task_mode, `RoleConfig ${roleName}`);
    const rawContextWindowTokens = rc.context_window_tokens ?? null;
    if (rawContextWindowTokens !== null && (
      typeof rawContextWindowTokens !== "number"
      || !Number.isSafeInteger(rawContextWindowTokens)
      || rawContextWindowTokens < 1_024
      || rawContextWindowTokens > 10_000_000
    )) {
      throw new Error(`RoleConfig ${roleName} 的 context_window_tokens 非法`);
    }
    const contextWindowTokens = rawContextWindowTokens as number | null;

    if (skipExisting) {
      const [ex] = await tx`
        SELECT id FROM role_configs WHERE project_id = ${projectId} AND role_id = ${role.id as string}`;
      if (ex) continue;
    }

    const moduleSelectors = rc.modules_json == null
      ? []
      : validateModuleSelectors(rc.modules_json, `RoleConfig ${roleName}.modules_json`);
    const sandboxLimitsRaw = parseSandboxLimitsOverride(rc.sandbox_limits_json);
    const sandboxClamp = clampSandboxLimitsOverrideToPlatform(
      sandboxLimitsRaw,
      config.runtime.sandboxMaxLimits,
    );
    if (sandboxClamp.changed) {
      warnings.push(
        `RoleConfig ${roleName}.sandbox_limits 超过目标平台硬上限，已 clamp 到平台硬上限（#697/#1534）`,
      );
    }
    const sandboxLimits = sandboxClamp.clamped;

    // #697: runtime_knobs 相对平台 env 只收紧；0=无限不能抬高有限平台预算
    const runtimeKnobsRaw = parseRuntimeKnobOverride(rc.runtime_knobs_json);
    const platformKnobCeiling = {
      stallSec: config.timeouts.stallSec,
      jobTokenMaxRequests: config.gateway.maxRequests,
      timeoutSec: config.timeouts.auditSec,
    };
    const tightenedStall = runtimeKnobsRaw.stallSec === undefined
      ? undefined
      : tightenRuntimeKnobValue(runtimeKnobsRaw.stallSec, platformKnobCeiling.stallSec, { zeroIsUnlimited: true });
    const tightenedRequests = runtimeKnobsRaw.jobTokenMaxRequests === undefined
      ? undefined
      : tightenRuntimeKnobValue(
        runtimeKnobsRaw.jobTokenMaxRequests,
        platformKnobCeiling.jobTokenMaxRequests,
        { zeroIsUnlimited: true },
      );
    const tightenedTimeout = runtimeKnobsRaw.timeoutSec === undefined
      ? undefined
      : tightenRuntimeKnobValue(runtimeKnobsRaw.timeoutSec, platformKnobCeiling.timeoutSec, { zeroIsUnlimited: false });
    const runtimeKnobs = {
      ...(tightenedStall === undefined ? {} : { stallSec: tightenedStall }),
      ...(tightenedRequests === undefined ? {} : { jobTokenMaxRequests: tightenedRequests }),
      ...(tightenedTimeout === undefined ? {} : { timeoutSec: tightenedTimeout }),
    };
    if (
      (runtimeKnobsRaw.stallSec !== undefined && tightenedStall !== runtimeKnobsRaw.stallSec)
      || (runtimeKnobsRaw.jobTokenMaxRequests !== undefined
        && tightenedRequests !== runtimeKnobsRaw.jobTokenMaxRequests)
      || (runtimeKnobsRaw.timeoutSec !== undefined && tightenedTimeout !== runtimeKnobsRaw.timeoutSec)
    ) {
      warnings.push(`RoleConfig ${roleName}.runtime_knobs 超过目标平台默认，已收紧（#697）`);
    }
    if (rc.allow_model_catalog_passthrough === true) {
      warnings.push(
        `RoleConfig ${roleName}.allow_model_catalog_passthrough 已丢弃（#697：改走平台 env / 管理员项目设置）`,
      );
    }

    const instructionsMode = rc.instructions_mode === "replace" ? "replace" : "append";
    const instructionsMarkdown = typeof rc.instructions_markdown === "string" ? rc.instructions_markdown : null;
    if (instructionsMode === "replace" && (!instructionsMarkdown || instructionsMarkdown.trim().length === 0)) {
      throw new Error(`RoleConfig ${roleName} 使用 replace 模式时 instructions_markdown 不能为空`);
    }
    const acknowledgedBuiltin = validateImportedAcknowledgedBuiltin(
      roleName,
      rc.acknowledged_builtin_sha256,
      rc.acknowledged_builtin_markdown,
    );

    // upsert 项目覆盖
    await tx`DELETE FROM role_configs WHERE project_id = ${projectId} AND role_id = ${role.id as string}`;
    const [created] = await tx`
      INSERT INTO role_configs ${tx({
        role_id: role.id as string,
        project_id: projectId,
        agent_cli: null,
        dsh_task_mode: dshTaskMode,
        model: null,
        allow_model_catalog_passthrough: false,
        context_window_tokens: contextWindowTokens,
        env_keys: (rc.env_keys as string[]) ?? [],
        env_vars_json: ((rc.env_vars as object) ?? {}) as never,
        modules_json: moduleSelectors as never,
        skills_json: ((rc.skills_json as unknown) ?? []) as never,
        commands_json: ((rc.commands_json as unknown) ?? []) as never,
        mcps_json: ((rc.mcps_json as unknown) ?? []) as never,
        subagents_json: ((rc.subagents_json as unknown) ?? []) as never,
        platform_tools_json: ((rc.platform_tools_json as unknown) ?? {}) as never,
        sandbox_limits_json: sandboxLimits as never,
        runtime_knobs_json: runtimeKnobs as never,
        instructions_mode: instructionsMode,
        instructions_markdown: instructionsMarkdown,
        acknowledged_builtin_sha256: acknowledgedBuiltin.sha256,
        acknowledged_builtin_markdown: acknowledgedBuiltin.markdown,
        runtime_image_key: null,
        version: 1,
      })}
      RETURNING id`;

    if (rc.source_id) id_map.role_configs[String(rc.source_id)] = created.id as string;

    const files = (rc.files as { path: string; content: string; content_sha256: string }[]) ?? [];
    for (const f of files) {
      await tx`
        INSERT INTO role_config_files ${tx({
          role_config_id: created.id as string,
          path: f.path,
          content: f.content,
          content_sha256: f.content_sha256,
        })}
        ON CONFLICT (role_config_id, path) DO UPDATE SET
          content = EXCLUDED.content,
          content_sha256 = EXCLUDED.content_sha256,
          updated_at = now()`;
    }

    // #690: ignore legacy RoleConfig.credentials bindings from packs.
  }
}

async function importTasks(
  tx: Tx,
  projectId: string,
  pack: OpenedPack,
  modules: ModuleKey[],
  id_map: {
    canvases: Record<string, string>;
    jobs: Record<string, string>;
    nodes: Record<string, string>;
    findings: Record<string, string>;
  },
  warnings: string[],
) {
  const canvases = readJsonl(pack.files, "data/canvases.jsonl");
  for (const c of canvases) {
    const newId = randomUUID();
    id_map.canvases[String(c.source_id)] = newId;
    await tx`
      INSERT INTO canvases ${tx({
        id: newId,
        project_id: projectId,
        title: (c.title as string) ?? "imported task",
        target_json: sanitizeImportedTarget(c.target_json) as never,
        trigger_source: "import",
        trigger_event_id: null,
        trigger_payload_json: { import_origin: c.source_id } as never,
      })}`;
  }

  // 导入外置共享资产冻结目录（仅作为历史范围证据，绝不写入目标活跃 shared_assets）。
  // 与 buildPreview 共用 analyzeFrozenCatalogPackRows：内容缺损、数量不符或同 revision 冲突时整组拒收，引用作业标为 unavailable。
  const frozenCatalogRows = readJsonl(pack.files, "data/shared_asset_frozen_catalogs.jsonl");
  const { validByRev, rejectedRevs, missingRevCount } = analyzeFrozenCatalogPackRows(frozenCatalogRows);
  const importedCatalogRefs = new Set<string>();
  for (const [rev, entry] of validByRev) {
    await tx`
      INSERT INTO shared_asset_frozen_catalogs (project_id, selection_revision, item_count, items_json)
      VALUES (${projectId}, ${rev}, ${entry.items.length}, ${tx.json(entry.items as never)})
      ON CONFLICT (project_id, selection_revision) DO NOTHING`;
    importedCatalogRefs.add(rev);
  }
  const rejectedCatalogCount = rejectedRevs.size + missingRevCount;
  if (rejectedCatalogCount > 0) {
    warnings.push(`${rejectedCatalogCount} 份外置共享资产冻结目录校验失败，已忽略`);
  }

  // jobs 阶段 1：无 parent/finding
  const jobs = readJsonl(pack.files, "data/jobs.jsonl");
  let unavailableCatalogJobs = 0;
  for (const j of jobs) {
    const newId = randomUUID();
    id_map.jobs[String(j.source_id)] = newId;
    const canvasId = j.source_canvas_id ? id_map.canvases[String(j.source_canvas_id)] ?? null : null;
    const arch = archiveJobStatus(String(j.status ?? "cancelled"));
    const payload = {
      ...((j.payload_json as object) ?? {}),
      import_origin: {
        source_job_id: j.source_id,
        original_status: arch.original_status,
      },
    };
    // Imported historical snapshots are not a Scheduler-owned creation declaration.
    const { job_replay_policy: _importedReplayPolicy, ...importedSnapshot } =
      ((j.agent_snapshot_json as Record<string, unknown>) ?? { name: j.type, agent_cli: "pi" });
    const importedCatalogRef = typeof importedSnapshot.shared_assets_catalog_ref === "string"
      ? importedSnapshot.shared_assets_catalog_ref.trim()
      : null;
    if (importedCatalogRef && !importedCatalogRefs.has(importedCatalogRef)) {
      importedSnapshot.shared_assets_catalog_resolution = "unavailable";
      unavailableCatalogJobs += 1;
    }
    // agent_snapshot_json 必填
    const snap = await freezeAgentSnapshotNetworkPolicy(
      tx as unknown as typeof sql,
      canvasId,
      importedSnapshot,
    );
    await tx`
      INSERT INTO jobs ${tx({
        id: newId,
        project_id: projectId,
        canvas_id: canvasId,
        parent_job_id: null,
        finding_id: null,
        type: (j.type as string) ?? "audit",
        status: arch.status,
        priority: (j.priority as number) ?? 0,
        payload_json: payload as never,
        agent_snapshot_json: snap as never,
        // 导入历史不调度
        sandbox_id: null,
        lease_expires_at: null,
        heartbeat_at: null,
        claimed_at: null,
        timeout_sec: (j.timeout_sec as number) ?? 7200,
        followup_depth: (j.followup_depth as number) ?? 0,
        transcript_uri: null,
        error: j.error ?? null,
        started_at: null,
        finished_at: j.finished_at ?? new Date().toISOString(),
      })}`;
  }

  // nodes
  const nodes = readJsonl(pack.files, "data/nodes.jsonl");
  for (const n of nodes) {
    const newId = randomUUID();
    id_map.nodes[String(n.source_id)] = newId;
    const canvasId = id_map.canvases[String(n.source_canvas_id)];
    if (!canvasId) continue;
    const jobId = n.source_job_id ? id_map.jobs[String(n.source_job_id)] ?? null : null;
    const verificationStatus = n.node_type === "fact"
      ? FactVerificationStatus.safeParse(n.verification_status)
      : null;
    if (n.node_type === "fact" && !verificationStatus?.success) {
      throw Object.assign(new Error("Fact verification_status 不符合 tasks v3 契约"), {
        code: "BAD_FACT_VERIFICATION_STATUS",
      });
    }
    if (n.node_type !== "fact" && n.verification_status != null) {
      throw Object.assign(new Error("非 Fact 节点的 verification_status 必须为 null"), {
        code: "BAD_FACT_VERIFICATION_STATUS",
      });
    }
    await tx`
      INSERT INTO canvas_nodes ${tx({
        id: newId,
        canvas_id: canvasId,
        job_id: jobId,
        node_type: n.node_type as string,
        title: (n.title as string) ?? "",
        body_json: ((n.body_json as object) ?? {}) as never,
        x: (n.x as number) ?? 0,
        y: (n.y as number) ?? 0,
        w: (n.w as number) ?? 240,
        h: (n.h as number) ?? 120,
        status: (n.status as string) ?? null,
        verification_status: verificationStatus?.success ? verificationStatus.data : null,
      })}`;
  }

  // findings
  if (modules.includes("findings")) {
    const findings = readJsonl(pack.files, "data/findings.jsonl");
    for (const f of findings) {
      const jobId = id_map.jobs[String(f.source_job_id)];
      if (!jobId) {
        warnings.push(missingFindingJobWarning(f.source_id, f.source_job_id));
        continue;
      }
      const newId = randomUUID();
      id_map.findings[String(f.source_id)] = newId;
      const nodeId = f.source_node_id ? id_map.nodes[String(f.source_node_id)] ?? null : null;
      try {
        await tx`
          INSERT INTO findings ${tx({
            id: newId,
            project_id: projectId,
            job_id: jobId,
            node_id: nodeId,
            fingerprint: f.fingerprint as string,
            source_digest: (f.source_digest as string) ?? null,
            title: f.title as string,
            severity: f.severity as string,
            location: (f.location as string) ?? null,
            summary: (f.summary as string) ?? null,
            verify_status: (f.verify_status as string) ?? "pending",
            raw_json: ((f.raw_json as object) ?? {}) as never,
          })}`;
      } catch {
        throw new Error("invalid imported Finding source identity; import was rolled back");
      }
    }
  }

  // jobs 阶段 2：parent / finding
  for (const j of jobs) {
    const newId = id_map.jobs[String(j.source_id)];
    if (!newId) continue;
    const parent = j.source_parent_job_id ? id_map.jobs[String(j.source_parent_job_id)] ?? null : null;
    const finding = j.source_finding_id ? id_map.findings[String(j.source_finding_id)] ?? null : null;
    if (parent || finding) {
      await tx`
        UPDATE jobs SET parent_job_id = ${parent}, finding_id = ${finding} WHERE id = ${newId}`;
    }
  }

  // edges
  const edges = readJsonl(pack.files, "data/edges.jsonl");
  for (const e of edges) {
    const canvasId = id_map.canvases[String(e.source_canvas_id)];
    const from = id_map.nodes[String(e.source_from_node_id)];
    const to = id_map.nodes[String(e.source_to_node_id)];
    if (!canvasId || !from || !to) continue;
    await tx`
      INSERT INTO canvas_edges ${tx({
        canvas_id: canvasId,
        from_node_id: from,
        to_node_id: to,
        edge_type: (e.edge_type as string) ?? "child",
      })}`;
  }

  // events（可选，量大）
  if (modules.includes("events")) {
    const events = readJsonl(pack.files, "data/events.jsonl");
    for (const ev of events) {
      const jobId = id_map.jobs[String(ev.source_job_id)];
      if (!jobId) continue;
      try {
        await tx`
          INSERT INTO events ${tx({
            job_id: jobId,
            event_id: String(ev.event_id),
            job_seq: Number(ev.job_seq),
            type: String(ev.type),
            payload_json: ((ev.payload_json as object) ?? {}) as never,
          })}
          ON CONFLICT DO NOTHING`;
      } catch (err) {
        warnSwallowedError("transfer-import", "insert_imported_event", err, { jobId });
      }
    }
  }
  if (unavailableCatalogJobs > 0) {
    warnings.push(`${unavailableCatalogJobs} 个导入作业的外置共享资产冻结目录不可用，已标记为 unavailable`);
  }
}
