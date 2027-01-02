import { validateRoleConfigValues } from "../../role-config-values.js";
import {
  AcknowledgeBuiltinBody,
  ResetInstructionsBody,
  RoleConfigPutBody,
} from "../../role-config-schema.js";
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AgentCliWriteSchema } from "@deepsonar/shared-types";
import { z } from "zod";
import { audit } from "../../audit.js";
import { config } from "../../config.js";
import { isUuid } from "../../project-scope.js";
import {
  DISPATCH_CLAIM_ADVISORY_KEY,
  rolesForProject,
} from "../../core.js";
import { sql } from "../../db.js";
import { sendValidationError } from "../../http-validation-error.js";
import { allocateRoleUiColor } from "../../role-colors.js";
import { parseContextWindowTokens } from "../../provider-settings.js";
import {
  parseSandboxLimitsOverride,
} from "../role-runtime-snapshot/sandbox-limits.js";
import { parseRuntimeKnobOverride } from "../../runtime-knobs.js";
import { getBuiltinRoleInstructions, normalizeInstructionText } from "./builtin-instructions.js";
import {
  composeLayerInstructions,
  hasCustomInstructions,
  parseInstructionsMode,
  resolveBuiltinBaselineStatus,
  resolveRoleEffectiveInstructions,
} from "./instructions-composition.js";
const RoleBody = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/, "小写字母开头的标识符"),
  title: z.string().default(""),
  description: z.string().default(""),
});
const RolePatchBody = RoleBody.partial().omit({ name: true });

/** `:roleId` is `agent_roles.id`, never the role name (`explore`). */
export const INVALID_ROLE_ID = {
  error: "roleId must be an agent role UUID, not the role name",
  error_code: "INVALID_ROLE_ID",
} as const;

/** PATCH `/role-configs/:id/...` uses `role_configs.id` from bindable `id`. */
export const INVALID_ROLE_CONFIG_ID = {
  error: "invalid RoleConfig id",
  error_code: "INVALID_ROLE_CONFIG_ID",
} as const;

const INVALID_PROJECT_ID = {
  error: "invalid project id",
  error_code: "INVALID_ID",
} as const;

function rejectUnlessUuid(
  reply: FastifyReply,
  value: string | undefined,
  body: { error: string; error_code: string },
): boolean {
  if (isUuid(value)) return false;
  reply.code(400).send(body);
  return true;
}

export function buildRoleConfigUpsertWarnings(input: {
  dropped_fields: Array<{ field: string; reason: string }>;
}): Array<{
  category: "model_correctable";
  code: string;
  field: string;
  message: string;
}> {
  return input.dropped_fields.map((entry) => {
    if (
      entry.field === "allow_model_catalog_passthrough"
      && entry.reason === "role_config_passthrough_retired_use_project_allowlist_or_env"
    ) {
      return {
        category: "model_correctable" as const,
        code: "ROLE_CONFIG_PASSTHROUGH_RETIRED",
        field: entry.field,
        message: "allow_model_catalog_passthrough 已退役，RoleConfig 不会写入该字段；请改用项目白名单或平台 env 配置。",
      };
    }
    return {
      category: "model_correctable" as const,
      code: "ROLE_CONFIG_FIELD_DROPPED",
      field: entry.field,
      message: `字段 ${entry.field} 未落库（原因：${entry.reason}）。`,
    };
  });
}

export function registerRoleConfigRoutes(app: FastifyInstance): void {
  // ---------- RoleConfig（§4.2：角色即配置；全局缺省 + 项目级覆盖） ----------

  async function validateRoleConfigBody(
    body: z.infer<typeof RoleConfigPutBody>,
    projectId: string | null,
    role: { name: string; kind: "role" | "hub" | "system" },
    db: typeof sql = sql,
  ): Promise<{ error: string | null; error_code?: string }> {
    const values = validateRoleConfigValues(body, projectId, role, config.runtime);
    if (values.error) return values;
    if (!projectId && body.runtime_image_key) {
      const [image] = await db`
        SELECT ri.id, ri.official, ri.project_opt_in,
               EXISTS (SELECT 1 FROM runtime_image_versions v WHERE v.runtime_image_id = ri.id AND v.trust_status = 'trusted') AS has_trusted,
               pri.enabled AS project_enabled
        FROM runtime_images ri
        LEFT JOIN project_runtime_images pri ON pri.runtime_image_id = ri.id AND pri.project_id = ${projectId}
        WHERE ri.image_key = ${body.runtime_image_key} AND ri.enabled = true`;
      if (!image) return { error: `runtime_image_key 不存在或已禁用: ${body.runtime_image_key}` };
      // 这里只校验全局 RoleConfig 的镜像绑定；项目 RoleConfig 已在上方拒绝该字段。
      const fakeOfficialCatalogImage = config.runtime.agentMode === "fake" && image.official;
      if (!image.has_trusted && !fakeOfficialCatalogImage) return { error: `runtime_image_key 没有可信版本: ${body.runtime_image_key}` };
      if (!image.official && (!projectId || image.project_enabled !== true)) {
        return { error: `第三方镜像必须先在目标项目显式启用: ${body.runtime_image_key}` };
      }
    }
    return { error: null };
  }

  async function upsertRoleConfigInTx(
    tx: typeof sql,
    roleId: string,
    projectId: string | null,
    body: z.infer<typeof RoleConfigPutBody>,
    role: { name: string; builtin: boolean },
  ): Promise<{
    configId: string;
    view: Record<string, unknown>;
    dropped_fields: Array<{ field: string; reason: string }>;
    before_allow_model_catalog_passthrough: boolean;
  } | { statusCode: 409; error: string; error_code: "ROLE_CONFIG_VERSION_CONFLICT" }> {
    const [existing] = projectId
      ? await tx`SELECT id, version, allow_model_catalog_passthrough, instructions_mode, instructions_markdown, acknowledged_builtin_sha256, acknowledged_builtin_markdown FROM role_configs WHERE role_id = ${roleId} AND project_id = ${projectId} FOR UPDATE`
      : await tx`SELECT id, version, allow_model_catalog_passthrough, instructions_mode, instructions_markdown, acknowledged_builtin_sha256, acknowledged_builtin_markdown FROM role_configs WHERE role_id = ${roleId} AND project_id IS NULL FOR UPDATE`;
    const conflict = {
      statusCode: 409,
      error: "角色配置已变更，请核对最新配置后再保存。",
      error_code: "ROLE_CONFIG_VERSION_CONFLICT",
    } as const;
    if ((body.expected_config_id !== undefined && (existing?.id ?? null) !== body.expected_config_id)
      || (body.expected_version !== undefined && existing?.version !== body.expected_version)) {
      return conflict;
    }
    const dropped_fields: Array<{ field: string; reason: string }> = [];
    const persistModel = projectId ? null : body.model ?? null;
    // #697: RoleConfig 不再写入/授权 allow_model_catalog_passthrough（仅平台 env + 管理员项目设置）
    if (body.allow_model_catalog_passthrough === true) {
      dropped_fields.push({
        field: "allow_model_catalog_passthrough",
        reason: "role_config_passthrough_retired_use_project_allowlist_or_env",
      });
    }
    const mode = parseInstructionsMode(body.instructions_mode);
    const normalizedInstructions = normalizeInstructionText(body.instructions_markdown);
    const persistInstructions = normalizedInstructions.length > 0 ? body.instructions_markdown ?? null : null;
    const builtin = getBuiltinRoleInstructions(role.name, role.builtin);
    const nextHasCustom = hasCustomInstructions(mode, persistInstructions);
    const prevHasCustom = existing
      ? hasCustomInstructions(
        parseInstructionsMode(existing.instructions_mode),
        existing.instructions_markdown as string | null | undefined,
      )
      : false;
    // 内置角色编辑已自定义行时保留原 acknowledged_builtin_*，避免静默吞掉待知悉的内置基线更新提醒；
    // 未自定义或首次从默认转为自定义时对齐当前基线；非内置角色恒为 NULL。
    let acknowledgedSha256: string | null = null;
    let acknowledgedMarkdown: string | null = null;
    if (builtin) {
      if (existing && prevHasCustom && nextHasCustom) {
        acknowledgedSha256 = (existing.acknowledged_builtin_sha256 as string | null | undefined) ?? null;
        acknowledgedMarkdown = (existing.acknowledged_builtin_markdown as string | null | undefined) ?? null;
      } else {
        acknowledgedSha256 = builtin.sha256;
        acknowledgedMarkdown = builtin.markdown;
      }
    }
    const row = {
      role_id: roleId,
      project_id: projectId,
      agent_cli: projectId ? null : body.agent_cli ?? null,
      dsh_task_mode: body.dsh_task_mode,
      model: persistModel,
      allow_model_catalog_passthrough: false,
      context_window_tokens: parseContextWindowTokens(body.context_window_tokens),
      env_vars_json: body.env_vars as never,
      env_keys: body.env_keys as never,
      modules_json: body.modules as never,
      skills_json: body.skills as never,
      commands_json: body.commands as never,
      mcps_json: body.mcps as never,
      subagents_json: body.subagents as never,
      platform_tools_json: body.platform_tools as never,
      sandbox_limits_json: parseSandboxLimitsOverride(body.sandbox_limits) as never,
      runtime_knobs_json: parseRuntimeKnobOverride(body.runtime_knobs) as never,
      instructions_mode: mode,
      instructions_markdown: persistInstructions,
      acknowledged_builtin_sha256: acknowledgedSha256,
      acknowledged_builtin_markdown: acknowledgedMarkdown,
      runtime_image_key: projectId ? null : body.runtime_image_key ?? null,
    };
    let configId: string;
    if (existing) {
      configId = existing.id as string;
      await tx`
        UPDATE role_configs SET ${tx(row as never)}, version = version + 1, updated_at = now()
        WHERE id = ${configId}`;
    } else {
      // 空行无法加行锁；唯一索引拦住未持调度咨询锁的并发创建。
      const [ins] = await tx`INSERT INTO role_configs ${tx(row as never)} ON CONFLICT DO NOTHING RETURNING id`;
      if (!ins) return conflict;
      configId = ins.id as string;
    }
    await tx`DELETE FROM role_config_files WHERE role_config_id = ${configId}`;
    for (const f of body.config_files) {
      await tx`
        INSERT INTO role_config_files ${tx({
          role_config_id: configId,
          path: f.path,
          content: f.content,
          content_sha256: createHash("sha256").update(f.content, "utf8").digest("hex"),
        })}
        ON CONFLICT (role_config_id, path) DO UPDATE SET
          content = EXCLUDED.content, content_sha256 = EXCLUDED.content_sha256, updated_at = now()`;
    }
    const view = await roleConfigView(configId, tx);
    if (!view) throw new Error("事务内无法读取刚写入的角色配置");
    return {
      configId,
      view,
      dropped_fields,
      before_allow_model_catalog_passthrough: existing?.allow_model_catalog_passthrough === true,
    };
  }

  /**
   * Validate and upsert atomically.  Credential PATCH takes this same
   * advisory lock before locking its credential row, so validation cannot be
   * invalidated by a concurrent provider/project/metadata mutation.
   */
  async function mutateRoleConfig(
    roleId: string,
    projectId: string | null,
    body: z.infer<typeof RoleConfigPutBody>,
    role: { name: string; kind: "role" | "hub" | "system"; builtin: boolean },
  ): Promise<
    | {
      configId: string;
      view: Record<string, unknown>;
      dropped_fields: Array<{ field: string; reason: string }>;
      before_allow_model_catalog_passthrough: boolean;
    }
    | { statusCode: number; error: string; error_code?: string }
  > {
    return sql.begin(async (txRaw) => {
      const tx = txRaw as unknown as typeof sql;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
      if (projectId && role.kind === "role") {
        const enabled = await rolesForProject(tx, projectId);
        if (!enabled.some((r) => r.name === role.name)) {
          return { statusCode: 409, error: `角色 ${role.name} 未在本项目启用` };
        }
      }
      const validation = await validateRoleConfigBody(body, projectId, role, tx);
      if (validation.error) {
        return {
          statusCode: 400,
          error: validation.error,
          ...(validation.error_code ? { error_code: validation.error_code } : {}),
        };
      }
      return await upsertRoleConfigInTx(tx, roleId, projectId, body, {
        name: role.name,
        builtin: role.builtin,
      });
    });
  }

  // 写操作必须使用同一事务投影本次结果，避免等待审计期间读到另一位编辑者的版本。
  async function roleConfigView(
    configId: string,
    db: typeof sql = sql,
  ): Promise<Record<string, unknown> | null> {
    const [cfg] = await db`
      SELECT rc.*, r.name AS _role_name, r.builtin AS _role_builtin
      FROM role_configs rc
      JOIN agent_roles r ON r.id = rc.role_id
      WHERE rc.id = ${configId}`;
    if (!cfg) return null;
    const files = await db`
      SELECT path, content, content_sha256 FROM role_config_files
      WHERE role_config_id = ${configId} ORDER BY path`;
    const roleName = String(cfg._role_name);
    const isBuiltin = Boolean(cfg._role_builtin);
    const mode = parseInstructionsMode(cfg.instructions_mode);
    const instructionsMarkdown = (cfg.instructions_markdown as string | null | undefined) ?? null;
    const acknowledgedSha256 = isBuiltin
      ? (cfg.acknowledged_builtin_sha256 as string | null | undefined) ?? null
      : null;
    const acknowledgedMarkdown = isBuiltin
      ? (cfg.acknowledged_builtin_markdown as string | null | undefined) ?? null
      : null;
    const builtin = getBuiltinRoleInstructions(roleName, isBuiltin);
    const baselineStatus = resolveBuiltinBaselineStatus({
      isBuiltin,
      roleName,
      instructionsMode: mode,
      instructionsMarkdown,
      acknowledgedBuiltinSha256: acknowledgedSha256,
    });
    const hasBuiltinUpdate = baselineStatus === "updated";
    let effectiveInstructions: string | null;
    if (cfg.project_id) {
      const [globalCfg] = await db`
        SELECT instructions_mode, instructions_markdown
        FROM role_configs
        WHERE role_id = ${cfg.role_id} AND project_id IS NULL`;
      effectiveInstructions = resolveRoleEffectiveInstructions({
        roleName,
        isBuiltin,
        globalConfig: globalCfg
          ? {
            instructions_mode: globalCfg.instructions_mode as string | null,
            instructions_markdown: globalCfg.instructions_markdown as string | null,
          }
          : null,
        projectConfig: {
          instructions_mode: mode,
          instructions_markdown: instructionsMarkdown,
        },
      }).effective;
    } else {
      effectiveInstructions = composeLayerInstructions(builtin?.markdown ?? null, {
        instructions_mode: mode,
        instructions_markdown: instructionsMarkdown,
      });
    }
    const view = { ...cfg } as Record<string, unknown>;
    delete view._role_name;
    delete view._role_builtin;
    if (cfg.project_id) { delete view.agent_cli; delete view.model; }
    return {
      ...view,
      // #697: RoleConfig 列保留但 API 恒回报 false（解析侧已忽略）
      allow_model_catalog_passthrough: false,
      context_window_tokens: cfg.context_window_tokens == null ? null : Number(cfg.context_window_tokens),
      runtime_image_key: cfg.project_id ? null : cfg.runtime_image_key ?? null,
      instructions_mode: mode,
      instructions_markdown: instructionsMarkdown,
      builtin_instructions_markdown: builtin?.markdown ?? null,
      builtin_instructions_sha256: builtin?.sha256 ?? null,
      acknowledged_builtin_sha256: acknowledgedSha256,
      acknowledged_builtin_markdown: acknowledgedMarkdown,
      builtin_baseline_status: baselineStatus,
      has_builtin_update: hasBuiltinUpdate,
      effective_instructions_markdown: effectiveInstructions,
      config_files: files,
    };
  }


  async function auditRoleConfigPassthroughEnable(
    req: FastifyRequest,
    input: {
      configId: string;
      projectId?: string | null;
      roleName: unknown;
      scope: "global" | "project";
      before: boolean;
      after: boolean;
    },
  ): Promise<void> {
    if (!input.after || input.before) return;
    await audit(req, {
      action: "role_config.model_catalog_passthrough_enabled",
      resourceType: "role_config",
      resourceId: input.configId,
      projectId: input.projectId ?? undefined,
      before: { allow_model_catalog_passthrough: false },
      after: {
        allow_model_catalog_passthrough: true,
        role: input.roleName,
        scope: input.scope,
      },
    });
  }

  app.get("/role-configs/global", async () => {
    const rows = await sql`
      SELECT rc.id, r.name AS role_name, r.title AS role_title, r.kind AS role_kind
      FROM role_configs rc JOIN agent_roles r ON r.id = rc.role_id
      WHERE rc.project_id IS NULL ORDER BY r.name`;
    const out: Record<string, unknown>[] = [];
    for (const row of rows) {
      const view = await roleConfigView(row.id as string);
      if (!view) continue;
      out.push({
        ...view,
        role_name: row.role_name,
        role_title: row.role_title,
        role_kind: row.role_kind,
      });
    }
    return out;
  });

  /** Unified binding picker for the Provider account flow. It intentionally
   * returns only RoleConfig identity/health metadata, never secret material. */
  /** Lightweight CLI update (does not rewrite config files). */
  app.patch("/role-configs/:id/agent-cli", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (rejectUnlessUuid(reply, id, INVALID_ROLE_CONFIG_ID)) return;
    const body = z.object({
      agent_cli: AgentCliWriteSchema.nullable(),
    }).parse(req.body);
    const actorProjectId = req.actor?.projectId ?? null;
    const [row] = await sql`
      SELECT rc.id, rc.project_id, rc.agent_cli, rc.role_id,
             r.name AS role_name, r.kind AS role_kind
      FROM role_configs rc
      JOIN agent_roles r ON r.id = rc.role_id
      WHERE rc.id = ${id}`;
    if (!row) return reply.code(404).send({ error: "RoleConfig not found" });
    if (actorProjectId) {
      if (!row.project_id || String(row.project_id) !== actorProjectId) {
        return reply.code(403).send({
          error: "project-scoped actors may only change RoleConfigs in their own project",
          error_code: "PROJECT_SCOPE_FORBIDDEN",
        });
      }
    }
    if (row.project_id) return reply.code(400).send({
      error: "项目 RoleConfig 不接受 agent_cli；请设置项目 Agent CLI 偏好",
      error_code: "PROJECT_ROLE_IDENTITY_FORBIDDEN",
    });
    const patch = await sql.begin(async (txRaw) => {
      const tx = txRaw as unknown as typeof sql;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
      const [next] = await tx`
        UPDATE role_configs
        SET agent_cli = ${body.agent_cli}, version = version + 1, updated_at = now()
        WHERE id = ${id}
        RETURNING id, agent_cli, version, project_id, role_id`;
      return { row: next };
    });
    await audit(req, {
      action: "role_config.agent_cli",
      resourceType: "role_config",
      resourceId: id,
      after: {
        agent_cli: body.agent_cli,
        role: row.role_name,
        project_id: row.project_id,
      },
    });
    return {
      id: patch.row.id,
      agent_cli: patch.row.agent_cli,
      version: patch.row.version,
      role_id: patch.row.role_id,
      project_id: patch.row.project_id,
    };
  });

  /** Lightweight runtime image update for Provider bind UI (null = system base). */
  app.patch("/role-configs/:id/runtime-image", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (rejectUnlessUuid(reply, id, INVALID_ROLE_CONFIG_ID)) return;
    const body = z.object({
      runtime_image_key: z.string().min(1).max(200).nullable(),
    }).parse(req.body);
    const actorProjectId = req.actor?.projectId ?? null;
    const [row] = await sql`
      SELECT rc.id, rc.project_id, rc.runtime_image_key, rc.role_id,
             r.name AS role_name, r.kind AS role_kind
      FROM role_configs rc
      JOIN agent_roles r ON r.id = rc.role_id
      WHERE rc.id = ${id}`;
    if (!row) return reply.code(404).send({ error: "RoleConfig not found" });
    if (actorProjectId) {
      if (!row.project_id || String(row.project_id) !== actorProjectId) {
        return reply.code(403).send({
          error: "project-scoped actors may only change RoleConfigs in their own project",
          error_code: "PROJECT_SCOPE_FORBIDDEN",
        });
      }
    }
    const projectId = row.project_id ? String(row.project_id) : null;
    if (projectId) {
      return reply.code(400).send({ error: "项目 RoleConfig 不接受 runtime_image_key；运行镜像由平台目录与 Job 快照决定" });
    }
    if (!projectId && body.runtime_image_key) {
      const [image] = await sql`
        SELECT ri.id, ri.official, ri.project_opt_in,
               EXISTS (SELECT 1 FROM runtime_image_versions v WHERE v.runtime_image_id = ri.id AND v.trust_status = 'trusted') AS has_trusted,
               pri.enabled AS project_enabled
        FROM runtime_images ri
        LEFT JOIN project_runtime_images pri ON pri.runtime_image_id = ri.id AND pri.project_id = ${projectId}
        WHERE ri.image_key = ${body.runtime_image_key} AND ri.enabled = true`;
      if (!image) {
        return reply.code(400).send({ error: `runtime_image_key 不存在或已禁用: ${body.runtime_image_key}` });
      }
      // 该 PATCH 只允许修改全局 RoleConfig；项目 RoleConfig 已在上方拒绝镜像字段。
      const fakeOfficialCatalogImage = config.runtime.agentMode === "fake" && image.official;
      if (!image.has_trusted && !fakeOfficialCatalogImage) {
        return reply.code(400).send({ error: `runtime_image_key 没有可信版本: ${body.runtime_image_key}` });
      }
      if (!image.official && (!projectId || image.project_enabled !== true)) {
        return reply.code(400).send({
          error: `第三方镜像必须先在目标项目显式启用: ${body.runtime_image_key}`,
        });
      }
    }
    const [updated] = await sql`
      UPDATE role_configs
      SET runtime_image_key = ${body.runtime_image_key}, version = version + 1, updated_at = now()
      WHERE id = ${id}
      RETURNING id, runtime_image_key, version, project_id, role_id`;
    await audit(req, {
      action: "role_config.runtime_image",
      resourceType: "role_config",
      resourceId: id,
      after: {
        runtime_image_key: body.runtime_image_key,
        role: row.role_name,
        project_id: row.project_id,
      },
    });
    return {
      id: updated.id,
      runtime_image_key: updated.runtime_image_key ?? null,
      version: updated.version,
      role_id: updated.role_id,
      project_id: updated.project_id,
    };
  });

  app.get("/role-configs/bindable", async (req) => {
    const projectScope = req.actor?.projectId ?? null;
    const rows = await sql`
      SELECT rc.id, rc.role_id, r.name AS role_name, r.title AS role_title,
             r.kind AS role_kind, r.builtin AS role_builtin, r.ui_color AS role_ui_color,
             rc.project_id, p.name AS project_name, p.config_json AS project_config_json,
             rc.agent_cli, rc.dsh_task_mode, rc.model,
             rc.context_window_tokens, rc.version,
             CASE WHEN rc.project_id IS NULL THEN rc.runtime_image_key ELSE NULL END AS runtime_image_key
      FROM role_configs rc
      JOIN agent_roles r ON r.id = rc.role_id
      LEFT JOIN projects p ON p.id = rc.project_id
      WHERE (${projectScope}::uuid IS NULL OR rc.project_id IS NULL OR rc.project_id = ${projectScope})
      ORDER BY
        CASE r.kind WHEN 'system' THEN 0 WHEN 'hub' THEN 1 ELSE 2 END,
        rc.project_id NULLS FIRST,
        p.name NULLS FIRST,
        r.name`;
    return rows.map((row) => {
      const { project_config_json: _projectConfigJson, ...bindable } = row;
      if (row.project_id) { delete bindable.agent_cli; delete bindable.model; }
      return {
      ...bindable,
      context_window_tokens: row.context_window_tokens == null ? null : Number(row.context_window_tokens),
      runtime_image_key: row.runtime_image_key ?? null,
      role_kind: row.role_kind ?? "role",
      role_builtin: Boolean(row.role_builtin),
      role_ui_color: typeof row.role_ui_color === "string" ? row.role_ui_color : null,
      scope: row.project_id ? "project" : "global",
      image_strategy: null,
      can_bind: false,
      credential_id: null,
      credential_name: null,
      credential_provider: null,
      credential_provider_valid: null,
      credential_status: null,
    };
    });
  });

  app.put("/role-configs/global/:roleId", async (req, reply) => {
    const { roleId } = req.params as { roleId: string };
    if (rejectUnlessUuid(reply, roleId, INVALID_ROLE_ID)) return;
    if (req.actor?.projectId) {
      return reply.code(403).send({
        error: "project-scoped actors may modify only their own project RoleConfigs",
        error_code: "PROJECT_SCOPE_FORBIDDEN",
      });
    }
    const body = RoleConfigPutBody.parse(req.body);
    const [role] = await sql`SELECT id, name, kind, builtin FROM agent_roles WHERE id = ${roleId}`;
    if (!role) return reply.code(404).send({ error: "role not found" });
    const mutation = await mutateRoleConfig(roleId, null, body, {
      name: role.name as string,
      kind: role.kind as "role" | "hub" | "system",
      builtin: Boolean(role.builtin),
    });
    if ("error" in mutation) {
      return reply.code(mutation.statusCode).send({
        error: mutation.error,
        ...(mutation.error_code ? { error_code: mutation.error_code } : {}),
      });
    }
    const configId = mutation.configId;
    await audit(req, {
      action: "role_config.upsert",
      resourceType: "role_config",
      resourceId: configId,
      after: {
        role: role.name,
        scope: "global",
                files: body.config_files.length,
          dropped_fields: mutation.dropped_fields,
      },
    });
    // #697: RoleConfig 不再能开启 passthrough；保留审计 helper 字符串供测试/检索，after 恒为 false。
    await auditRoleConfigPassthroughEnable(req, {
      configId,
      roleName: role.name,
      scope: "global",
      before: mutation.before_allow_model_catalog_passthrough,
      after: false,
    });
    const { view } = mutation;
    const upsert_warnings = buildRoleConfigUpsertWarnings({
      dropped_fields: mutation.dropped_fields,
    });
    return {
      ...view,
      dropped_fields: mutation.dropped_fields,
      ...(upsert_warnings.length > 0 ? { upsert_warnings } : {}),
    };
  });

  app.get("/projects/:id/role-configs", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (rejectUnlessUuid(reply, id, INVALID_PROJECT_ID)) return;
    const actorProjectId = req.actor?.projectId ?? null;
    if (actorProjectId && actorProjectId !== id) {
      return reply.code(403).send({
        error: "project-scoped actors may read only their own project RoleConfigs",
        error_code: "PROJECT_SCOPE_FORBIDDEN",
      });
    }
    const [p] = await sql`SELECT id FROM projects WHERE id = ${id}`;
    if (!p) return reply.code(404).send({ error: "project not found" });
    const rows = await sql`
      SELECT r.id AS role_id, r.name, r.title, r.kind, r.builtin,
             pc.id AS project_config_id, pc.version AS project_config_version,
             gc.id AS global_config_id, gc.version AS global_config_version,
             CASE WHEN pc.id IS NOT NULL THEN 'project'
                  WHEN gc.id IS NOT NULL THEN 'global'
                  ELSE 'none' END AS config_source
      FROM agent_roles r
      LEFT JOIN role_configs pc ON pc.role_id = r.id AND pc.project_id = ${id}
      LEFT JOIN role_configs gc ON gc.role_id = r.id AND gc.project_id IS NULL
      ORDER BY r.kind, r.builtin DESC, r.name`;
    return Promise.all(rows.map(async (row) => ({
      ...row,
      project_config: row.project_config_id
        ? await roleConfigView(row.project_config_id as string)
        : null,
    })));
  });

  app.put("/projects/:id/role-configs/:roleId", async (req, reply) => {
    const { id, roleId } = req.params as { id: string; roleId: string };
    if (rejectUnlessUuid(reply, id, INVALID_PROJECT_ID)) return;
    if (rejectUnlessUuid(reply, roleId, INVALID_ROLE_ID)) return;
    const actorProjectId = req.actor?.projectId ?? null;
    if (actorProjectId && actorProjectId !== id) {
      return reply.code(403).send({
        error: "project-scoped actors may modify only their own project RoleConfigs",
        error_code: "PROJECT_SCOPE_FORBIDDEN",
      });
    }
    const body = RoleConfigPutBody.omit({ agent_cli: true, model: true }).parse(req.body);
    const [p] = await sql`SELECT id FROM projects WHERE id = ${id}`;
    if (!p) return reply.code(404).send({ error: "project not found" });
    const [role] = await sql`SELECT id, name, kind, builtin FROM agent_roles WHERE id = ${roleId}`;
    if (!role) return reply.code(404).send({ error: "role not found" });
    const mutation = await mutateRoleConfig(roleId, id, body, {
      name: role.name as string,
      kind: role.kind as "role" | "hub" | "system",
      builtin: Boolean(role.builtin),
    });
    if ("error" in mutation) {
      return reply.code(mutation.statusCode).send({
        error: mutation.error,
        ...(mutation.error_code ? { error_code: mutation.error_code } : {}),
      });
    }
    const configId = mutation.configId;
    await audit(req, {
      action: "role_config.upsert",
      resourceType: "role_config",
      resourceId: configId,
      projectId: id,
      after: {
        role: role.name,
        scope: "project",
                files: body.config_files.length,
          dropped_fields: mutation.dropped_fields,
      },
    });
    await auditRoleConfigPassthroughEnable(req, {
      configId,
      projectId: id,
      roleName: role.name,
      scope: "project",
      before: mutation.before_allow_model_catalog_passthrough,
      after: false,
    });
    const { view } = mutation;
    const upsert_warnings = buildRoleConfigUpsertWarnings({
      dropped_fields: mutation.dropped_fields,
    });
    return {
      ...view,
      dropped_fields: mutation.dropped_fields,
      ...(upsert_warnings.length > 0 ? { upsert_warnings } : {}),
    };
  });

  app.post("/role-configs/:id/acknowledge-builtin", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (rejectUnlessUuid(reply, id, INVALID_ROLE_CONFIG_ID)) return;
    const input = req.body ?? {};
    if (typeof input === "object" && !Array.isArray(input) && !Object.hasOwn(input, "expected_builtin_sha256")) {
      return reply.code(400).send({
        error: "请先读取最新角色配置，再传入 expected_builtin_sha256 确认基线。",
        error_code: "EXPECTED_BUILTIN_SHA256_REQUIRED",
      });
    }
    const parsed = AcknowledgeBuiltinBody.safeParse(input);
    if (!parsed.success) return sendValidationError(reply, parsed.error);
    const body = parsed.data;
    const actorProjectId = req.actor?.projectId ?? null;
    const [row] = await sql`
      SELECT rc.id, rc.project_id, rc.role_id, r.name AS role_name, r.builtin AS role_builtin
      FROM role_configs rc
      JOIN agent_roles r ON r.id = rc.role_id
      WHERE rc.id = ${id}`;
    if (!row) return reply.code(404).send({ error: "RoleConfig not found" });
    if (actorProjectId && (!row.project_id || String(row.project_id) !== actorProjectId)) {
      return reply.code(403).send({
        error: "project-scoped actors may only acknowledge RoleConfigs in their own project",
        error_code: "PROJECT_SCOPE_FORBIDDEN",
      });
    }
    const builtin = getBuiltinRoleInstructions(String(row.role_name), Boolean(row.role_builtin));
    if (!builtin) {
      return reply.code(400).send({
        error: "非内置角色没有平台内置提示词基线",
        error_code: "BUILTIN_BASELINE_NOT_FOUND",
      });
    }
    const result = await sql.begin(async (txRaw) => {
      const tx = txRaw as unknown as typeof sql;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
      if (body.expected_builtin_sha256 !== builtin.sha256) {
        return {
          statusCode: 409 as const,
          payload: {
            error: "当前内置提示词基线已与所见摘要不一致，请刷新核对最新基线后再确认知悉。",
            error_code: "BUILTIN_BASELINE_CHANGED",
            expected_builtin_sha256: body.expected_builtin_sha256,
            current_builtin_sha256: builtin.sha256,
          },
        };
      }
      if (body.expected_version !== undefined) {
        const updated = await tx`
          UPDATE role_configs
          SET acknowledged_builtin_sha256 = ${builtin.sha256},
              acknowledged_builtin_markdown = ${builtin.markdown},
              version = version + 1,
              updated_at = now()
          WHERE id = ${id} AND version = ${body.expected_version}
          RETURNING id`;
        if (updated.length === 0) {
          const [current] = await tx`SELECT version FROM role_configs WHERE id = ${id}`;
          return {
            statusCode: 409 as const,
            payload: {
              error: "RoleConfig 已被其他操作更新，请刷新核对最新内容后再确认知悉。",
              error_code: "ROLE_CONFIG_VERSION_CONFLICT",
              expected_version: body.expected_version,
              current_version: current ? Number(current.version) : null,
            },
          };
        }
      } else {
        await tx`
          UPDATE role_configs
          SET acknowledged_builtin_sha256 = ${builtin.sha256},
              acknowledged_builtin_markdown = ${builtin.markdown},
              version = version + 1,
              updated_at = now()
          WHERE id = ${id}`;
      }
      const view = await roleConfigView(id, tx);
      if (!view) return { statusCode: 404 as const, payload: { error: "角色配置不存在" } };
      return { statusCode: 200 as const, payload: view };
    });
    if (result.statusCode !== 200) return reply.code(result.statusCode).send(result.payload);
    await audit(req, {
      action: "role_config.acknowledge_builtin",
      resourceType: "role_config",
      resourceId: id,
      projectId: row.project_id ? String(row.project_id) : undefined,
      after: {
        role: row.role_name,
        acknowledged_builtin_sha256: builtin.sha256,
      },
    });
    return result.payload;
  });

  app.post("/role-configs/:id/reset-instructions", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (rejectUnlessUuid(reply, id, INVALID_ROLE_CONFIG_ID)) return;
    const input = req.body ?? {};
    if (typeof input === "object" && !Array.isArray(input) && !Object.hasOwn(input, "expected_version")) {
      return reply.code(400).send({
        error: "请先读取最新角色配置，再传入 expected_version 重置提示词。",
        error_code: "EXPECTED_VERSION_REQUIRED",
      });
    }
    const parsed = ResetInstructionsBody.safeParse(input);
    if (!parsed.success) return sendValidationError(reply, parsed.error);
    const body = parsed.data;
    const actorProjectId = req.actor?.projectId ?? null;
    const [row] = await sql`
      SELECT rc.id, rc.project_id, rc.role_id, r.name AS role_name, r.builtin AS role_builtin
      FROM role_configs rc
      JOIN agent_roles r ON r.id = rc.role_id
      WHERE rc.id = ${id}`;
    if (!row) return reply.code(404).send({ error: "RoleConfig not found" });
    if (actorProjectId && (!row.project_id || String(row.project_id) !== actorProjectId)) {
      return reply.code(403).send({
        error: "project-scoped actors may only reset RoleConfigs in their own project",
        error_code: "PROJECT_SCOPE_FORBIDDEN",
      });
    }
    const builtin = getBuiltinRoleInstructions(String(row.role_name), Boolean(row.role_builtin));
    if (!builtin) {
      return reply.code(400).send({
        error: "非内置角色没有平台内置提示词基线",
        error_code: "BUILTIN_BASELINE_NOT_FOUND",
      });
    }
    const result = await sql.begin(async (txRaw) => {
      const tx = txRaw as unknown as typeof sql;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${DISPATCH_CLAIM_ADVISORY_KEY}))`;
      const updated = await tx`
        UPDATE role_configs
        SET instructions_mode = 'append',
            instructions_markdown = NULL,
            acknowledged_builtin_sha256 = ${builtin.sha256},
            acknowledged_builtin_markdown = ${builtin.markdown},
            version = version + 1,
            updated_at = now()
        WHERE id = ${id} AND version = ${body.expected_version}
        RETURNING id`;
      if (updated.length === 0) {
        const [current] = await tx`SELECT version FROM role_configs WHERE id = ${id}`;
        return {
          statusCode: 409 as const,
          payload: {
            error: "检测到版本变化，已取消重置以保护最新保存的自定义内容。请刷新页面核对后重试。",
            error_code: "ROLE_CONFIG_VERSION_CONFLICT",
            expected_version: body.expected_version,
            current_version: current ? Number(current.version) : null,
          },
        };
      }
      return { statusCode: 200 as const, payload: await roleConfigView(id, tx) };
    });
    if (result.statusCode !== 200) return reply.code(result.statusCode).send(result.payload);
    await audit(req, {
      action: "role_config.reset_instructions",
      resourceType: "role_config",
      resourceId: id,
      projectId: row.project_id ? String(row.project_id) : undefined,
      after: {
        role: row.role_name,
        instructions_mode: "append",
        acknowledged_builtin_sha256: builtin.sha256,
      },
    });
    return result.payload;
  });

  app.delete("/projects/:id/role-configs/:roleId", async (req, reply) => {
    const { id, roleId } = req.params as { id: string; roleId: string };
    if (rejectUnlessUuid(reply, id, INVALID_PROJECT_ID)) return;
    if (rejectUnlessUuid(reply, roleId, INVALID_ROLE_ID)) return;
    const actorProjectId = req.actor?.projectId ?? null;
    if (actorProjectId && actorProjectId !== id) {
      return reply.code(403).send({
        error: "project-scoped actors may modify only their own project RoleConfigs",
        error_code: "PROJECT_SCOPE_FORBIDDEN",
      });
    }
    const [row] = await sql`
      DELETE FROM role_configs WHERE role_id = ${roleId} AND project_id = ${id} RETURNING id`;
    if (!row) return reply.code(404).send({ error: "该项目没有此角色的覆盖配置" });
    await audit(req, {
      action: "role_config.delete",
      resourceType: "role_config",
      resourceId: row.id as string,
      projectId: id,
    });
    return { ok: true };
  });

  // ---------- 角色注册表：hub 可下发的 agent 类型，全局注册 + 项目级启用 ----------
  app.get("/agent-roles", async () =>
    sql`SELECT id, name, title, description, builtin, kind, ui_color, created_at, updated_at
        FROM agent_roles ORDER BY kind DESC, builtin DESC, name`,
  );

  app.post("/agent-roles", async (req, reply) => {
    if (req.actor?.projectId) {
      return reply.code(403).send({
        error: "project-scoped actors may not modify the global role registry",
        error_code: "PROJECT_SCOPE_FORBIDDEN",
      });
    }
    const body = RoleBody.parse(req.body);
    try {
      const row = await sql.begin(async (txRaw) => {
        const tx = txRaw as unknown as typeof sql;
        // Serialize the used-color read with the INSERT.  Deleting a role
        // naturally releases its color because no tombstone is retained.
        const uiColor = await allocateRoleUiColor(tx);
        const [created] = await tx`
          INSERT INTO agent_roles ${tx({ ...body, builtin: false, kind: "role", ui_color: uiColor })}
          RETURNING id, name, title, description, builtin, kind, ui_color`;
        return created;
      });
      if (!row) throw new Error("角色创建失败：未返回新角色");
      await audit(req, {
        action: "role.create",
        resourceType: "agent_role",
        resourceId: row.id as string,
        after: { name: row.name, title: row.title, ui_color: row.ui_color },
      });
      return row;
    } catch (e: unknown) {
      if (e instanceof Error && "code" in e && (e as { code: string }).code === "23505") {
        return reply.code(409).send({ error: `角色 ${body.name} 已存在` });
      }
      throw e;
    }
  });

  app.patch("/agent-roles/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (rejectUnlessUuid(reply, id, INVALID_ROLE_ID)) return;
    if (req.actor?.projectId) {
      return reply.code(403).send({
        error: "project-scoped actors may not modify the global role registry",
        error_code: "PROJECT_SCOPE_FORBIDDEN",
      });
    }
    const body = RolePatchBody.parse(req.body);
    const [row] = await sql`
      UPDATE agent_roles SET ${sql(body)}, updated_at = now()
      WHERE id = ${id}
      RETURNING id, name, title, description, builtin, kind, ui_color`;
    if (!row) return reply.code(404).send({ error: "role not found" });
    await audit(req, {
      action: "role.update",
      resourceType: "agent_role",
      resourceId: id,
      after: {
        name: row.name,
        changed: Object.keys(body),
      },
    });
    return row;
  });

  app.delete("/agent-roles/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (rejectUnlessUuid(reply, id, INVALID_ROLE_ID)) return;
    if (req.actor?.projectId) {
      return reply.code(403).send({
        error: "project-scoped actors may not modify the global role registry",
        error_code: "PROJECT_SCOPE_FORBIDDEN",
      });
    }
    const [role] = await sql`SELECT id, name, kind FROM agent_roles WHERE id = ${id}`;
    if (!role) return reply.code(404).send({ error: "role not found" });
    if (role.kind !== "role") {
      return reply.code(409).send({ error: "系统角色与 Hub 中枢不可删除，只能修改职责和运行配置" });
    }
    const [row] = await sql`
      DELETE FROM agent_roles WHERE id = ${id} AND kind = 'role' RETURNING id, name`;
    if (!row) return reply.code(409).send({ error: "角色状态已变化，请刷新后重试" });
    await audit(req, {
      action: "role.delete",
      resourceType: "agent_role",
      resourceId: id,
      before: { name: row.name, kind: role.kind },
    });
    return { ok: true };
  });

  // Project view exposes every platform role plus roles owned by this project.
  // Role enablement is a Hub dispatch decision, so legacy config_json.roles.enabled
  // is intentionally not an authorization filter.
  app.get("/projects/:id/roles", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (rejectUnlessUuid(reply, id, INVALID_PROJECT_ID)) return;
    const [p] = await sql`SELECT id FROM projects WHERE id = ${id}`;
    if (!p) return reply.code(404).send({ error: "project not found" });
    const all = await sql`
      SELECT id, name, title, description, builtin, kind, ui_color, project_id FROM agent_roles
      WHERE kind = 'role' AND (project_id IS NULL OR project_id = ${id})
      ORDER BY project_id NULLS FIRST, builtin DESC, name`;
    return (all as unknown as { name: string; builtin: boolean; ui_color: string | null; project_id: string | null }[]).map((r) => ({
      ...r,
      enabled: true,
      default_enabled: true,
    }));
  });
}
