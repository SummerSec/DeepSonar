import type { FastifyInstance, FastifyReply } from "fastify";
import { isRetiredRuntimeImageKey, RETIRED_RUNTIME_IMAGE_KEYS, RuntimeImageRetiredError } from "@deepsonar/shared-types";
import { z } from "zod";
import { audit } from "../../audit.js";
import { config, managesHostDockerRuntime } from "../../config.js";
import { isProjectScopedActor, PROJECT_SCOPE_FORBIDDEN } from "../../project-scope.js";
import { projectCredentialMetadata } from "../../credentials.js";
import { sql } from "../../db.js";
import { createSqlJobLifecycleApplication } from "../job-lifecycle/index.js";
import { runner } from "../../runtime.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { invalidateWarmPoolImageRef } from "../worker-nodes/index.js";
import { activateRuntimeImageConfiguration } from "../../runtime-image-config-activation.js";
import {
  applyUploadedRuntimeCatalog,
  hostRuntimePlatform,
  immutableDigest,
  isOfficialRuntimeImageKey,
  isRuntimeImageBelowPlatformMin,
  platformMinRuntimeImage,
  inspectLocalRuntimeImage,
  probeLocalRuntimeImageTools,
  localImageDigest,
  requestRuntimeImagePreparation,
  resolveConfiguredRuntimeImagesForChannel,
  resolveRuntimeImageForProjectBinding,
  listOfficialRuntimeImageStatus,
  runtimeImagePullStatus,
  PLATFORM_BASE_RUNTIME_IMAGE_KEY,
  runtimeImageRegistryWithOverrides,
  readRuntimeRegistryChannel,
  registryChannelPreparationBusyResult,
  RuntimeImageChannelUnavailableError,
  RuntimeImagePreparationBusyError,
  runtimeImageHttpError,
  sanitizeRuntimeImageError,
  startRuntimeImagePull,
  syncOfficialRuntimeCatalog,
  toRuntimeImagePullStatusView,
  updateRuntimeRegistryChannel,
  RUNTIME_IMAGE_REGISTRY_CHANNELS,
  type RuntimeImageRegistryChannel,
} from "../../runtime-images.js";
import { runRuntimeImageContractSelftest } from "../../runtime-image-contract-selftest.js";
import { reconcileRuntimeImagesOnNodes } from "../../runtime-image-reconcile.js";
import { advancePlanTaskAfterTerminalJob, lockCanvasForConvergence } from "../../core.js";

// 公开扫描记录不包含准入进程的租约令牌和内部时钟。
const scanColumns = sql`id, runtime_image_version_id, status, worker_id, attempts, result_json, error, created_at, started_at, finished_at`;

const RuntimeImageImportBody = z.object({
  image_key: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2_000).default(""),
  publisher: z.string().trim().min(1).max(120),
  source_url: z.string().url().optional(),
  image_ref: z.string().trim().min(3).max(500),
  version: z.string().trim().min(1).max(100).optional(),
  registry_credential_id: z.string().uuid().optional(),
  /** #691: third-party projects that may enable this image. */
  visible_project_ids: z.array(z.string().uuid()).max(200).optional(),
});
const RuntimeImageVisibilityBody = z.object({
  visible_project_ids: z.array(z.string().uuid()).max(200),
}).strict();
const RuntimeImageStatusBody = z.object({
  status: z.enum(["trusted", "rejected", "disabled", "revoked"]),
  reason: z.string().trim().min(1).max(2_000).optional(),
});
export const RuntimeImageRegistryChannelBody = z.object({
  channel: z.enum(RUNTIME_IMAGE_REGISTRY_CHANNELS),
}).strict();
const OfficialRuntimeImageDigestBody = z.object({
  image_ref: z.string().trim().min(3).max(500),
  version: z.string().trim().min(1).max(100).optional(),
  source: z.enum(["registry", "local-build"]).default("registry"),
});
const LocalRuntimeImageInspectBody = z.object({
  image_ref: z.string().trim().min(1).max(500),
});
const LocalRuntimeImageAdoptBody = LocalRuntimeImageInspectBody.extend({
  expected_image_id: z.string().trim().regex(/^sha256:[0-9a-f]{64}$/i),
  version: z.string().trim().min(1).max(100).optional(),
});

class RevokedRuntimeImageVersionError extends Error {
  constructor(public readonly versionId: string) {
    super("runtime image version is revoked and cannot be adopted");
    this.name = "RevokedRuntimeImageVersionError";
  }
}

class RegistryCredentialUnavailableError extends Error {
  constructor() {
    super("registry Credential 不存在或不可用");
  }
}

const ManualRuntimeImageDigestBody = RuntimeImageImportBody.omit({ registry_credential_id: true }).extend({
  image_ref: z.string().trim().min(3).max(500),
});
const ProjectRuntimeImageBody = z.object({
  enabled: z.boolean().default(true),
  // #691: rejected at handler with stable error codes (kept optional so clients get clear errors).
  version_id: z.string().uuid().nullish(),
  pin_policy: z.enum(["follow", "hold"]).optional(),
});

function denyProjectScopedCatalog(
  req: { actor?: { projectId?: string | null } },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  error = "project-scoped actors may not change the global runtime image catalog",
): unknown | null {
  if (!isProjectScopedActor(req.actor?.projectId)) return null;
  return reply.code(403).send({ error, error_code: PROJECT_SCOPE_FORBIDDEN });
}

function denyRetiredRuntimeImage(reply: FastifyReply, imageKey: unknown): unknown | null {
  if (!isRetiredRuntimeImageKey(imageKey)) return null;
  const error = new RuntimeImageRetiredError(String(imageKey));
  return reply.code(error.statusCode).send({ error: error.message, error_code: error.code, image_key: error.imageKey });
}

export function registerRuntimeImageRoutes(app: FastifyInstance): void {
  // ---------- 可信运行时镜像目录 / 市场（P1-P3） ----------
  // Platform-only mutations: catalog sync/apply/pull, import, digest, rescan,
  // trust status, adopt-local. Project actors may only bind images on
  // PUT /projects/:id/runtime-images/:imageId and read filtered usage.

  app.get("/runtime-images", async (req, reply) => {
    const query = req.query as { project_id?: string; search?: string };
    if (req.actor?.projectId && query.project_id && query.project_id !== req.actor.projectId) {
      return reply.code(403).send({ error: `token 仅限项目 ${req.actor.projectId}` });
    }
    const projectId = query.project_id ?? null;
    const search = query.search?.trim() ? `%${query.search.trim()}%` : null;
    const hostPlatform = hostRuntimePlatform();
    const selectedChannel = await readRuntimeRegistryChannel(sql);
    const minRuntimeImage = platformMinRuntimeImage();
    const rows = await sql`
      SELECT ri.id, ri.image_key, ri.name, ri.description, ri.publisher, ri.source_url,
             ri.source_kind, ri.official, ri.project_opt_in, ri.enabled, ri.visible_project_ids,
             ri.created_at, ri.updated_at,
             pri.enabled AS project_enabled,
             NULL::uuid AS selected_version_id,
             'follow'::text AS pin_policy,
             NULL::text AS selected_version,
             NULL::text AS selected_trust_status,
             false AS pin_stale,
             latest.id AS latest_version_id, latest.version AS latest_version,
             CASE WHEN ri.official THEN latest.channel_digest ELSE latest.digest END AS digest,
             CASE WHEN ri.official THEN latest.channel_resolved_ref ELSE latest.resolved_ref END AS resolved_ref,
             CASE WHEN ri.official THEN latest.registry_channel ELSE NULL END AS registry_channel,
             latest.platforms_json, latest.tools_json,
             latest.tools_manifest_sha256, latest.trust_status, latest.scan_summary_json,
             latest.size_bytes, latest.scanned_at, latest.approved_at, latest.promoted_at
      FROM runtime_images ri
      LEFT JOIN project_runtime_images pri
        ON pri.runtime_image_id = ri.id AND pri.project_id = ${projectId}
      LEFT JOIN LATERAL (
        SELECT v.*, selected_ref.digest AS channel_digest,
               selected_ref.resolved_ref AS channel_resolved_ref,
               selected_ref.channel AS registry_channel
        FROM runtime_image_versions v
        LEFT JOIN runtime_image_version_refs selected_ref
          ON selected_ref.version_id = v.id AND selected_ref.channel = ${selectedChannel}
        WHERE v.runtime_image_id = ri.id
          AND (NOT ri.official OR selected_ref.id IS NOT NULL)
        ORDER BY CASE v.trust_status WHEN 'trusted' THEN 0 WHEN 'disabled' THEN 1 ELSE 2 END,
                 CASE
                   WHEN v.platforms_json @> ${sql.json([hostPlatform])} THEN 0
                   WHEN v.platforms_json IS NULL OR jsonb_array_length(v.platforms_json) = 0 THEN 1
                   ELSE 2
                 END,
                 v.promoted_at DESC NULLS LAST, v.approved_at DESC NULLS LAST, v.created_at DESC
        LIMIT 1
      ) latest ON true
      WHERE ri.image_key <> ALL(${[...RETIRED_RUNTIME_IMAGE_KEYS]}::text[])
        AND (${search}::text IS NULL OR ri.name ILIKE ${search} OR ri.image_key ILIKE ${search}
             OR ri.publisher ILIKE ${search})
      ORDER BY ri.official DESC, ri.name`;
    return rows.map((row) => ({
      ...row,
      below_platform_min: isRuntimeImageBelowPlatformMin({
        official: row.official === true,
        version: row.latest_version as string | null,
        imageKey: String(row.image_key),
        min: minRuntimeImage,
      }),
    }));
  });

  app.get("/runtime-images/registry", async () => {
    const [registry, selectedChannel] = await Promise.all([
      runtimeImageRegistryWithOverrides(),
      readRuntimeRegistryChannel(sql),
    ]);
    const image_status = await listOfficialRuntimeImageStatus(registry, selectedChannel);
    return { ...registry, selected_channel: selectedChannel, image_status };
  });

  /**
   * Read-only dual-hash contract selftest (#636): compare catalog tools_manifest_sha256
   * against local image file-bytes + embedded manifest.sha256. Images not present
   * locally are reported as skipped_not_local without failing the whole endpoint.
   */
  app.get("/runtime-images/contract-selftest", async () => {
    return runRuntimeImageContractSelftest();
  });

  app.patch("/runtime-images/registry/channel", async (req, reply) => {
    const denied = denyProjectScopedCatalog(
      req,
      reply,
      "project-scoped actors may not modify the global runtime registry channel",
    );
    if (denied) return denied;
    const parsed = RuntimeImageRegistryChannelBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid runtime registry channel",
        error_code: "RUNTIME_REGISTRY_CHANNEL_INVALID",
        details: parsed.error.issues,
      });
    }
    try {
      const proposedChannel = parsed.data.channel as RuntimeImageRegistryChannel;
      const currentChannel = await readRuntimeRegistryChannel(sql);
      if (proposedChannel === currentChannel) {
        return reply.code(200).send({ selected_channel: currentChannel, previous_channel: currentChannel });
      }
      const snapshots = await resolveConfiguredRuntimeImagesForChannel(sql, proposedChannel);
      const activation = await activateRuntimeImageConfiguration({
        refs: snapshots.map((snapshot) => ({ image_key: snapshot.image_key, image_ref: snapshot.image_ref })),
        purpose: `registry_channel:${proposedChannel}`,
        persist: () => sql.begin(async (txRaw) => {
          const tx = txRaw as unknown as typeof sql;
          return updateRuntimeRegistryChannel(tx, proposedChannel);
        }),
      });
      if (activation.status === "preparing") {
        return reply.code(202).send({
          status: "preparing",
          saved: false,
          selected_channel: currentChannel,
          proposed_channel: proposedChannel,
          task: activation.task,
        });
      }
      const result = activation.value;
      await audit(req, {
        action: "runtime_image.registry_channel_update",
        resourceType: "global_settings",
        resourceId: "global",
        before: { selected_channel: result.previous_channel },
        after: { selected_channel: result.channel },
      });
      return reply.code(200).send({
        selected_channel: result.channel,
        previous_channel: result.previous_channel,
      });
    } catch (error) {
      const mapped = runtimeImageHttpError(error);
      if (mapped) return reply.code(mapped.statusCode).send(mapped.body);
      if (error instanceof RuntimeImagePreparationBusyError) {
        const task = runtimeImagePullStatus();
        if (task) {
          return reply.code(202).send(registryChannelPreparationBusyResult(
            await readRuntimeRegistryChannel(sql),
            parsed.data.channel as RuntimeImageRegistryChannel,
            task,
          ));
        }
      }
      return reply.code(500).send({
        error: sanitizeRuntimeImageError(error) || "runtime registry channel update failed",
        error_code: "RUNTIME_REGISTRY_CHANNEL_UPDATE_FAILED",
      });
    }
  });

  app.post("/runtime-images/registry/sync", async (req, reply) => {
    const denied = denyProjectScopedCatalog(req, reply);
    if (denied) return denied;
    try {
      const result = await syncOfficialRuntimeCatalog();
      await audit(req, {
        action: "runtime_image.registry_sync",
        resourceType: "runtime_image_catalog",
        after: {
          product_count: result.product_count,
          version_count: result.version_count,
          synced_at: result.synced_at,
          pin_roll_count: result.pin_rolls.length,
        },
      });
      return reply.code(200).send(result);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "读取或同步运行时镜像注册表失败" });
    }
  });

  /** 运维手动上传 runtime-image-registry.json，校验后写入市场（不依赖 GitHub 可达性） */
  app.post("/runtime-images/registry/apply", async (req, reply) => {
    const denied = denyProjectScopedCatalog(req, reply);
    if (denied) return denied;
    try {
      const body = req.body;
      // 允许直接贴清单对象，或包一层 { registry: ... }
      const raw = body && typeof body === "object" && body !== null && "registry" in (body as object)
        && (body as { registry?: unknown }).registry !== undefined
        ? (body as { registry: unknown }).registry
        : body;
      const result = await applyUploadedRuntimeCatalog(raw);
      await audit(req, {
        action: "runtime_image.registry_apply",
        resourceType: "runtime_image_catalog",
        after: {
          product_count: result.product_count,
          version_count: result.version_count,
          synced_at: result.synced_at,
          source: "upload",
          pin_roll_count: result.pin_rolls.length,
        },
      });
      return reply.code(200).send(result);
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : "上传的运行时镜像注册表无效",
      });
    }
  });

  const RegistryPullBody = z.object({
    image_keys: z.array(z.string().regex(/^[a-z][a-z0-9-]{1,62}$/)).max(64).optional(),
    items: z.array(z.object({
      image_key: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/),
      image_ref: z.string().trim().min(3).max(500),
    })).max(64).optional(),
  }).strict();

  app.post("/runtime-images/registry/pull", async (req, reply) => {
    const denied = denyProjectScopedCatalog(req, reply);
    if (denied) return denied;
    try {
      const body = req.body === undefined || req.body === null || req.body === ""
        ? {}
        : RegistryPullBody.parse(req.body);
      const task = await startRuntimeImagePull({
        image_keys: body.image_keys,
        items: body.items,
      });
      await audit(req, {
        action: "runtime_image.registry_pull",
        resourceType: "runtime_image_pull",
        resourceId: task.task_id,
        after: {
          task_id: task.task_id,
          purpose: task.purpose,
          total: task.total,
          image_keys: body.image_keys ?? null,
          targeted_items: body.items?.map((item) => ({
            image_key: item.image_key,
            digest: immutableDigest(item.image_ref),
          })) ?? null,
        },
      });
      return reply.code(202).send({ task: toRuntimeImagePullStatusView(task) });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ error: error.issues[0]?.message ?? "无效的拉取请求" });
      }
      if (error instanceof RuntimeImageRetiredError) return denyRetiredRuntimeImage(reply, error.imageKey);
      const message = sanitizeRuntimeImageError(error) || "启动镜像拉取失败";
      if (error instanceof RuntimeImageChannelUnavailableError) {
        return reply.code(error.statusCode).send({
          error: message,
          error_code: error.code,
          channel: error.channel,
          ...(error.imageKey ? { image_key: error.imageKey } : {}),
          task: toRuntimeImagePullStatusView(runtimeImagePullStatus()),
        });
      }
      return reply.code(message.includes("已有运行中") || message.includes("没有可拉取") || message.includes("image_keys") || message.includes("定向拉取") ? 409 : 503).send({
        error: message,
        task: toRuntimeImagePullStatusView(runtimeImagePullStatus()),
      });
    }
  });

  app.get("/runtime-images/registry/pull-status", async (_req, reply) => {
    return reply.send(toRuntimeImagePullStatusView(runtimeImagePullStatus()));
  });

  const RegistryReconcileBody = z.object({
    repair: z.boolean().optional(),
  }).strict();

  /** Read-only by default; repair=true starts a governed targeted pull for missing digests. */
  app.post("/runtime-images/registry/reconcile", async (req, reply) => {
    const denied = denyProjectScopedCatalog(req, reply);
    if (denied) return denied;
    try {
      const body = req.body === undefined || req.body === null || req.body === ""
        ? {}
        : RegistryReconcileBody.parse(req.body);
      const result = await reconcileRuntimeImagesOnNodes({ repair: body.repair === true });
      await audit(req, {
        action: body.repair ? "runtime_image.registry_reconcile_repair" : "runtime_image.registry_reconcile",
        resourceType: "runtime_image_reconcile",
        resourceId: result.repair_task?.task_id ?? "reconcile",
        after: {
          need_count: result.needs.length,
          node_count: result.nodes.length,
          missing_local: result.nodes.find((node) => node.node_kind === "local")?.missing.length ?? 0,
          repair: body.repair === true,
          repair_task_id: result.repair_task?.task_id ?? null,
        },
      });
      return reply.code(body.repair && result.repair_task ? 202 : 200).send(result);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ error: error.issues[0]?.message ?? "无效的对账请求" });
      }
      return reply.code(503).send({
        error: sanitizeRuntimeImageError(error) || "runtime image reconcile failed",
      });
    }
  });

  const inspectLocalRuntimeImageForProduct = async (productId: string, imageRef: string) => {
    const [image] = await sql`SELECT id, image_key, official, enabled FROM runtime_images WHERE id = ${productId}`;
    if (!image) return { image: null, inspection: null } as const;
    if (isRetiredRuntimeImageKey(image.image_key)) return { image, inspection: null } as const;
    const refs = await sql`
      SELECT image_ref, resolved_ref FROM runtime_image_versions
      WHERE runtime_image_id = ${productId}`;
    const knownRefs = refs.flatMap((row) => [row.image_ref, row.resolved_ref])
      .filter((value): value is string => typeof value === "string");
    return {
      image,
      inspection: await inspectLocalRuntimeImage(imageRef, image.image_key as string, knownRefs),
    } as const;
  };
  const localInspectionResponse = (inspection: Awaited<ReturnType<typeof inspectLocalRuntimeImage>>) => ({
    ...inspection,
    architecture: inspection.arch,
    contract_valid: inspection.contract_matches,
    product_match: inspection.matches_product,
    adoptable: inspection.can_adopt,
    tool_manifest_valid: inspection.tool_manifest_matches,
    manual_index_valid: inspection.manual_index_matches,
    labels: {
      ...(inspection.labels.contract ? { "io.deepsonar.contract": inspection.labels.contract } : {}),
      ...(inspection.labels.image_key ? { "io.deepsonar.image-key": inspection.labels.image_key } : {}),
      ...(inspection.labels.toolset ? { "io.deepsonar.toolset": inspection.labels.toolset } : {}),
      ...(inspection.labels.tool_manifest && inspection.labels.tool_manifest_label
        ? { [inspection.labels.tool_manifest_label]: inspection.labels.tool_manifest } : {}),
      ...(inspection.labels.manual_index ? { "io.deepsonar.manuals": inspection.labels.manual_index } : {}),
    },
  });

  /**
   * Read-only local image check. A mutable tag is accepted as an inspect input,
   * but it is never trusted or persisted by this endpoint.
   */
  app.post("/runtime-images/:id([0-9a-fA-F-]{36})/detect-local", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = LocalRuntimeImageInspectBody.parse(req.body);
    const result = await inspectLocalRuntimeImageForProduct(id, body.image_ref);
    if (!result.image) return reply.code(404).send({ error: "runtime image not found" });
    const retired = denyRetiredRuntimeImage(reply, result.image.image_key);
    if (retired) return retired;
    return reply.send({
      product_id: id,
      product_key: result.image.image_key,
      ...localInspectionResponse(result.inspection!),
    });
  });

  /**
   * Explicit administrator adoption of a locally inspected image. The image is
   * inspected again here (TOCTOU guard), and expected_image_id must match the
   * fresh Docker ID before a trusted local-only version is written.
   */
  app.post("/runtime-images/:id([0-9a-fA-F-]{36})/adopt-local", async (req, reply) => {
    const denied = denyProjectScopedCatalog(req, reply);
    if (denied) return denied;
    const { id } = req.params as { id: string };
    const body = LocalRuntimeImageAdoptBody.parse(req.body);
    if (config.runtime.openSandbox.kubernetes) {
      return reply.code(400).send({ error: "adopt-local 需要调度器宿主 Docker，不能在 Kubernetes 运行时使用" });
    }
    const result = await inspectLocalRuntimeImageForProduct(id, body.image_ref);
    if (!result.image) return reply.code(404).send({ error: "runtime image not found" });
    const retired = denyRetiredRuntimeImage(reply, result.image.image_key);
    if (retired) return retired;
    if (!result.image.official) {
      return reply.code(400).send({
        error: "本地直接采用仅适用于官方产品；第三方镜像仍须经过导入、准入扫描与管理员批准",
      });
    }
    const inspection = result.inspection!;
    if (!inspection.exists && inspection.reasons.includes("docker_inspect_failed")) {
      return reply.code(503).send({ error: inspection.error || "无法验证本地 Docker 镜像", inspection: localInspectionResponse(inspection) });
    }
    if (inspection.image_id?.toLowerCase() !== body.expected_image_id.toLowerCase()) {
      return reply.code(409).send({
        error: "本地镜像 image ID 已变化，请重新检测后再采用",
        expected_image_id: body.expected_image_id,
        actual_image_id: inspection.image_id,
        inspection: localInspectionResponse(inspection),
      });
    }
    if (!inspection.can_adopt || !inspection.immutable_ref) {
      return reply.code(409).send({ error: "本地镜像未通过运行时契约门禁", inspection: localInspectionResponse(inspection) });
    }
    const digest = immutableDigest(inspection.immutable_ref) ?? localImageDigest(inspection.immutable_ref);
    if (!digest) return reply.code(409).send({ error: "本地镜像没有可用的不可变引用", inspection: localInspectionResponse(inspection) });
    const toolsProbe = await probeLocalRuntimeImageTools(inspection.immutable_ref);
    if (toolsProbe.error) {
      console.warn("[runtime-images] adopt-local tool-manifest probe degraded");
    }
    const now = new Date();
    const actor = req.actor?.name ?? "internal";
    let version: Record<string, unknown>;
    try {
      version = await sql.begin(async (tx) => {
        // Lock an existing digest before deciding whether it may be adopted.
        // If a concurrent transaction inserts the digest after this check, the
        // guarded ON CONFLICT below waits for it and applies the same rule.
        const [existing] = await tx`
          SELECT id, trust_status FROM runtime_image_versions
          WHERE runtime_image_id = ${id} AND digest = ${digest}
          FOR UPDATE`;
        if (existing?.trust_status === "revoked") {
          throw new RevokedRuntimeImageVersionError(existing.id as string);
        }

        const [saved] = await tx`
          INSERT INTO runtime_image_versions ${tx({
            runtime_image_id: id,
            version: body.version ?? `local-${digest.slice(7, 19)}`,
            image_ref: inspection.immutable_ref,
            resolved_ref: inspection.immutable_ref,
            digest,
            contract_version: "deepsonar.runtime.contract/v1",
            platforms_json: (inspection.os && inspection.arch ? [`${inspection.os}/${inspection.arch}`] : []) as never,
            tools_json: toolsProbe.tools as never,
            tools_manifest_sha256: toolsProbe.tools_manifest_sha256,
            scan_summary_json: {
              source: "local-adopt",
              risk: "local-only",
              contract: inspection.labels.contract,
              image_key: result.image.image_key,
              tool_manifest_label: inspection.labels.tool_manifest_label,
              registered_by: actor,
            } as never,
            trust_status: "trusted",
            imported_by: actor,
            approved_by: actor,
            scanned_at: now,
            approved_at: now,
            promoted_at: now,
          } as never)}
          ON CONFLICT (runtime_image_id, digest) WHERE digest IS NOT NULL DO UPDATE SET
            image_ref = EXCLUDED.image_ref,
            resolved_ref = EXCLUDED.resolved_ref,
            trust_status = 'trusted',
            contract_version = EXCLUDED.contract_version,
            platforms_json = EXCLUDED.platforms_json,
            tools_json = CASE WHEN jsonb_array_length(EXCLUDED.tools_json) > 0
              THEN EXCLUDED.tools_json ELSE runtime_image_versions.tools_json END,
            tools_manifest_sha256 = COALESCE(EXCLUDED.tools_manifest_sha256, runtime_image_versions.tools_manifest_sha256),
            scan_summary_json = EXCLUDED.scan_summary_json,
            imported_by = EXCLUDED.imported_by,
            approved_by = EXCLUDED.approved_by,
            approved_at = EXCLUDED.approved_at,
            promoted_at = EXCLUDED.promoted_at,
            status_reason = NULL,
            updated_at = now()
          WHERE runtime_image_versions.trust_status <> 'revoked'
          RETURNING *`;
        if (saved) return saved as Record<string, unknown>;

        // A concurrent insert may have won the unique-index race with a
        // revoked row. Re-read it under the transaction lock so the caller
        // gets a deterministic 409 instead of silently reviving the version.
        const [current] = await tx`
          SELECT id, trust_status FROM runtime_image_versions
          WHERE runtime_image_id = ${id} AND digest = ${digest}
          FOR UPDATE`;
        if (current?.trust_status === "revoked") {
          throw new RevokedRuntimeImageVersionError(current.id as string);
        }
        throw new Error("runtime image adoption conflict; please retry");
      });
    } catch (error) {
      if (error instanceof RevokedRuntimeImageVersionError) {
        return reply.code(409).send({
          error: "runtime image version is revoked and cannot be adopted",
          runtime_image_version_id: error.versionId,
        });
      }
      throw error;
    }
    await audit(req, {
      action: "runtime_image.adopt_local",
      resourceType: "runtime_image_version",
      resourceId: version.id as string,
      after: {
        image_key: result.image.image_key,
        immutable_ref: inspection.immutable_ref,
        digest,
        trust_status: "trusted",
        local_only: true,
      },
    });
    return reply.code(201).send({
      adopted: true,
      local_only: true,
      product_id: id,
      product_key: result.image.image_key,
      immutable_ref: inspection.immutable_ref,
      image: result.image,
      version,
      inspection: localInspectionResponse(inspection),
    });
  });

  /**
   * 注意：`:id` 必须带 uuid 约束，否则会吞掉同层静态路由 `/runtime-images/registry`
   * （Fastify find-my-way 在本版本未把静态路由优先于参数路由）。
   * registry / manual-digest / import / official-digest 等静态段必须不受 :id 干扰。
   */
  app.get("/runtime-images/:id([0-9a-fA-F-]{36})", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [image] = await sql`SELECT * FROM runtime_images WHERE id = ${id}`;
    if (!image) return reply.code(404).send({ error: "runtime image not found" });
    const retired = denyRetiredRuntimeImage(reply, image.image_key);
    if (retired) return retired;
    const versions = await sql`
      SELECT v.*,
             COALESCE((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.created_at DESC)
                       FROM (SELECT ${scanColumns} FROM runtime_image_scans WHERE runtime_image_version_id = v.id) s), '[]'::jsonb) AS scans
      FROM runtime_image_versions v WHERE v.runtime_image_id = ${id}
      ORDER BY v.promoted_at DESC NULLS LAST, v.created_at DESC`;
    return { image, versions };
  });

  /**
   * 官方镜像登记可信 digest。
   * 官方条目不能走第三方 import；本地/运维常缺 DEEPSONAR_OFFICIAL_*_IMAGE，
   * 此接口与启动 bootstrap 相同：只接受 @sha256 不可变引用，直接 trusted。
   */
  app.post("/runtime-images/:id/official-digest", async (req, reply) => {
    const denied = denyProjectScopedCatalog(req, reply);
    if (denied) return denied;
    const { id } = req.params as { id: string };
    const body = OfficialRuntimeImageDigestBody.parse(req.body);
    const [image] = await sql`SELECT * FROM runtime_images WHERE id = ${id}`;
    if (!image) return reply.code(404).send({ error: "runtime image not found" });
    const retired = denyRetiredRuntimeImage(reply, image.image_key);
    if (retired) return retired;
    if (!image.official) {
      return reply.code(400).send({ error: "仅官方镜像可通过此接口登记 digest；第三方请走导入 + 准入扫描 + 批准" });
    }
    const local = body.source === "local-build";
    let digest = local ? localImageDigest(body.image_ref) : immutableDigest(body.image_ref);
    let localImmutableRef = body.image_ref;
    let localInspection: Awaited<ReturnType<typeof inspectLocalRuntimeImage>> | null = null;
    if (!digest) return reply.code(400).send({
      error: local ? "local-build 必须使用完整本地 image ID：sha256:64hex" : "必须使用不可变引用 name@sha256:…；可移动 tag 不会被信任",
    });
    if (local && config.runtime.openSandbox.kubernetes) {
      return reply.code(400).send({ error: "local-build 需要调度器宿主 Docker，不能在 Kubernetes 运行时使用" });
    }
    if (!local && !config.images.isRegistryAllowed(body.image_ref)) {
      return reply.code(400).send({ error: `registry 不在允许列表: ${body.image_ref.split("/")[0]}` });
    }
    if (local) {
      const localResult = await inspectLocalRuntimeImageForProduct(id, body.image_ref);
      localInspection = localResult.inspection;
      if (!localInspection?.exists) {
        return reply.code(503).send({ error: localInspection?.error || "无法验证本地 Docker 镜像；请确认 Docker 可用且该 image ID 已存在", inspection: localInspection ? localInspectionResponse(localInspection) : null });
      }
      if (localInspection.image_id?.toLowerCase() !== body.image_ref.toLowerCase()) {
        return reply.code(400).send({ error: "Docker 镜像存在，但 image ID 校验不匹配", inspection: localInspectionResponse(localInspection) });
      }
      if (!localInspection.can_adopt || !localInspection.immutable_ref) {
        return reply.code(400).send({ error: "本地镜像未通过运行时契约门禁", inspection: localInspectionResponse(localInspection) });
      }
      localImmutableRef = localInspection.immutable_ref;
      digest = immutableDigest(localImmutableRef) ?? localImageDigest(localImmutableRef);
      if (!digest) return reply.code(400).send({ error: "本地镜像没有可用的不可变引用", inspection: localInspectionResponse(localInspection) });
    }
    const versionName = body.version ?? `${local ? "local" : "configured"}-${digest.slice(7, 19)}`;
    const platforms = local
      ? (localInspection?.os && localInspection.arch ? [`${localInspection.os}/${localInspection.arch}`]
        : process.arch === "x64" ? ["linux/amd64"] : process.arch === "arm64" ? ["linux/arm64"] : [])
      : ["linux/amd64", "linux/arm64"];
    const localToolsProbe = local && localImmutableRef
      ? await probeLocalRuntimeImageTools(localImmutableRef)
      : { tools: [], tools_manifest_sha256: null, error: null };
    if (localToolsProbe.error) {
      console.warn("[runtime-images] official-digest local tool-manifest probe degraded");
    }
    const now = new Date();
    const [version] = await sql`
      INSERT INTO runtime_image_versions ${sql({
        runtime_image_id: image.id,
        version: versionName,
        image_ref: local ? localImmutableRef : body.image_ref,
        resolved_ref: local ? localImmutableRef : digest,
        digest,
        contract_version: "deepsonar.runtime.contract/v1",
        platforms_json: platforms as never,
        tools_json: localToolsProbe.tools as never,
        tools_manifest_sha256: localToolsProbe.tools_manifest_sha256,
        scan_summary_json: {
          source: local ? "operator-registered-official-local" : "operator-registered-official",
          risk: local ? "local-only" : undefined,
          contract: local ? localInspection?.labels.contract : "declared",
          image_key: local ? localInspection?.labels.image_key ?? localInspection?.labels.toolset : undefined,
          tool_manifest_label: local ? localInspection?.labels.tool_manifest_label : undefined,
          registered_by: req.actor?.name ?? "internal",
        } as never,
        trust_status: "trusted",
        approved_by: req.actor?.name ?? "internal",
        scanned_at: now,
        approved_at: now,
        promoted_at: now,
      } as never)}
      ON CONFLICT (runtime_image_id, digest) WHERE digest IS NOT NULL DO UPDATE SET
        image_ref = EXCLUDED.image_ref,
        resolved_ref = EXCLUDED.resolved_ref,
        tools_json = CASE WHEN jsonb_array_length(EXCLUDED.tools_json) > 0
          THEN EXCLUDED.tools_json ELSE runtime_image_versions.tools_json END,
        tools_manifest_sha256 = COALESCE(EXCLUDED.tools_manifest_sha256, runtime_image_versions.tools_manifest_sha256),
        trust_status = 'trusted',
        approved_by = EXCLUDED.approved_by,
        approved_at = EXCLUDED.approved_at,
        promoted_at = EXCLUDED.promoted_at,
        status_reason = NULL,
        updated_at = now()
      RETURNING *`;
    await audit(req, {
      action: "runtime_image.official_digest",
      resourceType: "runtime_image_version",
      resourceId: version.id as string,
      after: {
        image_key: image.image_key,
        image_ref: body.image_ref,
        digest,
        trust_status: "trusted",
      },
    });
    return reply.code(201).send({ image, version });
  });

  app.post("/runtime-images/manual-digest", async (req, reply) => {
    const denied = denyProjectScopedCatalog(req, reply);
    if (denied) return denied;
    const body = ManualRuntimeImageDigestBody.parse(req.body);
    const retired = denyRetiredRuntimeImage(reply, body.image_key);
    if (retired) return retired;
    const digest = immutableDigest(body.image_ref);
    if (!digest) return reply.code(400).send({ error: "必须使用不可变引用 name@sha256:64hex" });
    if (!config.images.isRegistryAllowed(body.image_ref)) {
      return reply.code(400).send({ error: `registry 不在允许列表: ${body.image_ref.split("/")[0]}` });
    }
    if (isOfficialRuntimeImageKey(body.image_key)) {
      return reply.code(400).send({ error: "official runtime images must come from the server-owned catalog and admission flow" });
    }
    let image: Record<string, unknown>;
    let version: Record<string, unknown>;
    try {
      ({ image, version } = await sql.begin(async (tx) => {
        const [existing] = await tx`SELECT official FROM runtime_images WHERE image_key = ${body.image_key}`;
        if (existing?.official) throw new Error("官方产品不能通过手动登记绕过官方约束");
        const visible = body.visible_project_ids ?? [];
        const [savedImage] = await tx`
          INSERT INTO runtime_images ${tx({ image_key: body.image_key, name: body.name, description: body.description,
            publisher: body.publisher, source_url: body.source_url ?? null, source_kind: "third_party", official: false,
            project_opt_in: true, visible_project_ids: visible } as never)}
          ON CONFLICT (image_key) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
            publisher = EXCLUDED.publisher, source_url = EXCLUDED.source_url, project_opt_in = true, enabled = true,
            visible_project_ids = CASE
              WHEN ${visible.length > 0} THEN EXCLUDED.visible_project_ids
              ELSE runtime_images.visible_project_ids
            END,
            updated_at = now()
          RETURNING *`;
        const now = new Date();
        const [savedVersion] = await tx`
          INSERT INTO runtime_image_versions ${tx({ runtime_image_id: savedImage.id, version: body.version ?? `manual-${digest.slice(7, 19)}`,
            image_ref: body.image_ref, resolved_ref: body.image_ref, digest, contract_version: "deepsonar.runtime.contract/v1",
            platforms_json: ["linux/amd64", "linux/arm64"] as never,
            scan_summary_json: { source: "manual-operator", risk: "bypasses-admission-scan" } as never,
            trust_status: "trusted", imported_by: req.actor?.name ?? "operator", approved_by: req.actor?.name ?? "operator",
            approved_at: now, promoted_at: now } as never)}
          ON CONFLICT (runtime_image_id, digest) WHERE digest IS NOT NULL DO UPDATE SET image_ref = EXCLUDED.image_ref,
            resolved_ref = EXCLUDED.resolved_ref, trust_status = 'trusted', imported_by = EXCLUDED.imported_by,
            approved_by = EXCLUDED.approved_by, approved_at = EXCLUDED.approved_at, promoted_at = EXCLUDED.promoted_at,
            status_reason = NULL, updated_at = now()
          RETURNING *`;
        return { image: savedImage as Record<string, unknown>, version: savedVersion as Record<string, unknown> };
      }));
    } catch (error) {
      if (error instanceof Error && error.message === "官方产品不能通过手动登记绕过官方约束") {
        return reply.code(400).send({ error: error.message });
      }
      if ((error as { code?: string }).code === "23505") {
        return reply.code(409).send({ error: "同一镜像产品的版本名称已存在且对应不同 digest，请更换 version 名称" });
      }
      throw error;
    }
    await audit(req, { action: "runtime_image.manual_digest", resourceType: "runtime_image_version", resourceId: version.id as string,
      after: { image_key: image.image_key, image_ref: body.image_ref, digest, trust_status: "trusted", source: "manual-operator" } });
    return reply.code(201).send({ image, version });
  });

  app.post("/runtime-images/import", async (req, reply) => {
    const denied = denyProjectScopedCatalog(req, reply);
    if (denied) return denied;
    const body = RuntimeImageImportBody.parse(req.body);
    const retired = denyRetiredRuntimeImage(reply, body.image_key);
    if (retired) return retired;
    if (isOfficialRuntimeImageKey(body.image_key)) {
      return reply.code(400).send({ error: "official runtime images must come from the server-owned catalog and admission flow" });
    }
    if (!config.images.isRegistryAllowed(body.image_ref)) {
      return reply.code(400).send({ error: `registry 不在允许列表: ${body.image_ref.split("/")[0]}` });
    }
    const digest = immutableDigest(body.image_ref);
    const versionName = body.version ?? (digest ? digest.slice(7, 19) : body.image_ref.split(":").at(-1) ?? "imported");
    try {
      const result = await sql.begin(async (tx) => {
        // Match credential DELETE's credential -> scan order. Hold the row lock
        // through scan creation; never acquire the dispatch lock after this lock.
        if (body.registry_credential_id) {
          const [credential] = await tx`
            SELECT id FROM credentials WHERE id = ${body.registry_credential_id}
              AND kind = 'oci_registry' AND status = 'active' FOR UPDATE`;
          if (!credential) throw new RegistryCredentialUnavailableError();
        }
        const [existing] = await tx`SELECT id, official FROM runtime_images WHERE image_key = ${body.image_key}`;
        if (existing?.official) throw new Error("不能通过第三方导入 API 覆盖官方镜像");
        const visibleUpdate = body.visible_project_ids;
        const [image] = existing
          ? (visibleUpdate
              ? await tx`
                  UPDATE runtime_images SET name = ${body.name}, description = ${body.description},
                    publisher = ${body.publisher}, source_url = ${body.source_url ?? null},
                    visible_project_ids = ${visibleUpdate}::uuid[],
                    updated_at = now()
                  WHERE id = ${existing.id as string} RETURNING *`
              : await tx`
                  UPDATE runtime_images SET name = ${body.name}, description = ${body.description},
                    publisher = ${body.publisher}, source_url = ${body.source_url ?? null},
                    updated_at = now()
                  WHERE id = ${existing.id as string} RETURNING *`)
          : await tx`
              INSERT INTO runtime_images ${tx({
                image_key: body.image_key,
                name: body.name,
                description: body.description,
                publisher: body.publisher,
                source_url: body.source_url ?? null,
                source_kind: "third_party",
                official: false,
                enabled: true,
                visible_project_ids: body.visible_project_ids ?? [],
              })} RETURNING *`;
        const [version] = await tx`
          INSERT INTO runtime_image_versions ${tx({
            runtime_image_id: image.id,
            version: versionName,
            image_ref: body.image_ref,
            resolved_ref: digest ? body.image_ref : null,
            digest,
            trust_status: "quarantined",
            imported_by: req.actor?.name ?? "internal",
          } as never)} RETURNING *`;
        const [scan] = await tx`
          INSERT INTO runtime_image_scans ${tx({
            runtime_image_version_id: version.id,
            result_json: body.registry_credential_id
              ? { registry_credential_id: body.registry_credential_id } as never
              : {} as never,
          } as never)} RETURNING ${scanColumns}`;
        return { image, version, scan };
      });
      await audit(req, {
        action: "runtime_image.import",
        resourceType: "runtime_image_version",
        resourceId: result.version.id as string,
        after: { image_key: body.image_key, image_ref: body.image_ref, trust_status: "quarantined" },
      });
      return reply.code(202).send(result);
    } catch (error) {
      if (error instanceof RegistryCredentialUnavailableError) {
        return reply.code(400).send({ error: error.message });
      }
      if (error instanceof Error && "code" in error && (error as { code: string }).code === "23505") {
        return reply.code(409).send({ error: "该镜像版本或 digest 已导入" });
      }
      throw error;
    }
  });

  app.post("/runtime-image-versions/:id/rescan", async (req, reply) => {
    const denied = denyProjectScopedCatalog(req, reply);
    if (denied) return denied;
    const { id } = req.params as { id: string };
    const [product] = await sql`
      SELECT ri.image_key FROM runtime_image_versions v
      JOIN runtime_images ri ON ri.id = v.runtime_image_id WHERE v.id = ${id}`;
    const retired = denyRetiredRuntimeImage(reply, product?.image_key);
    if (retired) return retired;
    const [version] = await sql`
      UPDATE runtime_image_versions SET
        trust_status = CASE WHEN trust_status = 'trusted' THEN 'trusted' ELSE 'quarantined' END,
        status_reason = NULL, updated_at = now()
      WHERE id = ${id} AND trust_status <> 'revoked' RETURNING id`;
    if (!version) return reply.code(404).send({ error: "version not found or revoked" });
    const [scan] = await sql`
      INSERT INTO runtime_image_scans (runtime_image_version_id) VALUES (${id}) RETURNING ${scanColumns}`;
    await audit(req, { action: "runtime_image.rescan", resourceType: "runtime_image_version", resourceId: id });
    return reply.code(202).send(scan);
  });

  app.post("/runtime-image-versions/:id/status", async (req, reply) => {
    const denied = denyProjectScopedCatalog(req, reply);
    if (denied) return denied;
    const { id } = req.params as { id: string };
    const body = RuntimeImageStatusBody.parse(req.body);
    if ((body.status === "rejected" || body.status === "revoked") && !body.reason) {
      return reply.code(400).send({ error: `${body.status} 必须填写 reason` });
    }
    const [before] = await sql`
      SELECT v.*, ri.image_key FROM runtime_image_versions v
      JOIN runtime_images ri ON ri.id = v.runtime_image_id WHERE v.id = ${id}`;
    if (!before) return reply.code(404).send({ error: "version not found" });
    const retired = denyRetiredRuntimeImage(reply, before.image_key);
    if (retired) return retired;
    if (body.status === "trusted") {
      const [scan] = await sql`
        SELECT id, status FROM runtime_image_scans WHERE runtime_image_version_id = ${id}
        ORDER BY created_at DESC LIMIT 1`;
      if (!scan || scan.status !== "succeeded" || !before.resolved_ref || !before.digest) {
        return reply.code(409).send({ error: "版本最新一次准入扫描未通过或未固定 digest" });
      }
    }
    const now = new Date();
    const [version] = await sql`
      UPDATE runtime_image_versions SET
        trust_status = ${body.status}, status_reason = ${body.reason ?? null}, updated_at = now(),
        approved_by = ${body.status === "trusted" ? req.actor?.name ?? "internal" : before.approved_by},
        approved_at = ${body.status === "trusted" ? now : before.approved_at},
        promoted_at = ${body.status === "trusted" ? now : before.promoted_at},
        revoked_at = ${body.status === "revoked" ? now : before.revoked_at}
      WHERE id = ${id} RETURNING *`;

    if (body.status !== "trusted") {
      const targetRef = typeof before.resolved_ref === "string" && before.resolved_ref.trim()
        ? before.resolved_ref.trim()
        : typeof before.digest === "string" && before.digest.trim()
          ? before.digest.trim()
          : "";
      if (targetRef) {
        await invalidateWarmPoolImageRef(targetRef).catch((error) => {
          console.warn(
            `[runtime-image] 失效预热池旧镜像失败 ref=${targetRef}:`,
            error instanceof Error ? error.message : error,
          );
        });
      }
    }
    if (body.status === "revoked") {
      const affected = await createSqlJobLifecycleApplication().cancelJobsForRuntimeImageVersion(
        id,
        `runtime image revoked: ${body.reason}`,
      );
      for (const job of affected) {
        await sql.begin(async (txRaw) => {
          const tx = txRaw as unknown as typeof sql;
          const [meta] = await tx`SELECT canvas_id FROM jobs WHERE id=${job.id as string}`;
          await lockCanvasForConvergence(tx, (meta?.canvas_id as string | null) ?? null);
          await tx`
            UPDATE canvas_nodes SET status = 'cancelled', updated_at = now()
            WHERE job_id = ${job.id as string} AND node_type = ANY(${["job", "intent", "report"]})`;
          await advancePlanTaskAfterTerminalJob(tx, job.id as string);
        });
        if (job.sandbox_id) await runner.destroy({ sandboxId: job.sandbox_id as string }).catch((err) => warnSwallowedError("runtime-image", "revoke_destroy_sandbox", err, { jobId: String(job.id) }));
      }
    }
    await audit(req, {
      action: `runtime_image.${body.status}`,
      resourceType: "runtime_image_version",
      resourceId: id,
      before: { trust_status: before.trust_status },
      after: { trust_status: body.status, reason: body.reason ?? null },
    });
    return version;
  });

  app.get("/runtime-image-versions/:id/usage", async (req, reply) => {
    const { id } = req.params as { id: string };
    const [version] = await sql`SELECT id FROM runtime_image_versions WHERE id = ${id}`;
    if (!version) return reply.code(404).send({ error: "version not found" });
    const actorProjectId = req.actor?.projectId ?? null;
    const jobs = await sql`
      SELECT j.id, j.project_id, p.name AS project_name, j.canvas_id, c.title AS canvas_title,
             j.type, j.status, j.created_at, j.finished_at,
             (SELECT count(*)::int FROM findings f WHERE f.job_id = j.id) AS finding_count
      FROM jobs j
      JOIN projects p ON p.id = j.project_id
      LEFT JOIN canvases c ON c.id = j.canvas_id
      WHERE j.runtime_image_version_id IS NOT NULL
        AND j.runtime_image_version_id = ${id}
        AND (${actorProjectId}::uuid IS NULL OR j.project_id = ${actorProjectId})
      ORDER BY j.created_at DESC LIMIT 1000`;
    const projects = await sql`
      SELECT DISTINCT p.id, p.name
      FROM jobs j JOIN projects p ON p.id = j.project_id
      WHERE j.runtime_image_version_id IS NOT NULL
        AND j.runtime_image_version_id = ${id}
        AND (${actorProjectId}::uuid IS NULL OR j.project_id = ${actorProjectId})
      ORDER BY p.name`;
    const findings = await sql`
      SELECT f.id, f.project_id, j.canvas_id, f.job_id, f.title, f.severity, f.verify_status, f.created_at
      FROM findings f JOIN jobs j ON j.id = f.job_id
      WHERE j.runtime_image_version_id IS NOT NULL
        AND j.runtime_image_version_id = ${id}
        AND (${actorProjectId}::uuid IS NULL OR f.project_id = ${actorProjectId})
      ORDER BY f.created_at DESC LIMIT 1000`;
    return { version_id: id, projects, jobs, findings };
  });

  app.put("/projects/:id/runtime-images/:imageId", async (req, reply) => {
    const { id, imageId } = req.params as { id: string; imageId: string };
    const body = ProjectRuntimeImageBody.parse(req.body);
    if (body.version_id !== undefined && body.version_id !== null) {
      return reply.code(400).send({
        error: "项目不能钉版本；Job 快照在创建时冻结平台 channel 最新 trusted digest（#691）",
        error_code: "RUNTIME_IMAGE_PROJECT_PIN_FORBIDDEN",
      });
    }
    if (body.pin_policy !== undefined) {
      return reply.code(400).send({
        error: "项目不能设置 pin_policy；版本编排只由平台 channel 决定（#691）",
        error_code: "RUNTIME_IMAGE_PROJECT_PIN_FORBIDDEN",
      });
    }
    const [image] = await sql`
      SELECT id, image_key, enabled, official, visible_project_ids
      FROM runtime_images WHERE id = ${imageId}`;
    const retired = isRetiredRuntimeImageKey(image?.image_key);
    if (retired && body.enabled) return denyRetiredRuntimeImage(reply, image?.image_key);
    if (!image || (!image.enabled && !retired)) return reply.code(404).send({ error: "runtime image not found or disabled" });
    const imageKey = String(image.image_key);
    if (imageKey === PLATFORM_BASE_RUNTIME_IMAGE_KEY && body.enabled === false) {
      return reply.code(400).send({
        error: "deepsonar-base 永不可在项目侧停用（#691）",
        error_code: "RUNTIME_IMAGE_BASE_DISABLE_FORBIDDEN",
      });
    }
    const visibleIds = Array.isArray(image.visible_project_ids)
      ? (image.visible_project_ids as unknown[]).map(String)
      : [];
    if (image.official !== true && !retired) {
      if (!visibleIds.includes(String(id))) {
        return reply.code(403).send({
          error: "第三方镜像未绑定到本项目可见范围，不能启用或排除",
          error_code: "RUNTIME_IMAGE_PROJECT_NOT_VISIBLE",
        });
      }
    }
    try {
      if (body.enabled) {
        if (config.runtime.agentMode === "fake") {
          const [version] = await sql`
            SELECT id FROM runtime_image_versions
            WHERE runtime_image_id = ${imageId} AND trust_status = 'trusted'
            ORDER BY promoted_at DESC NULLS LAST, created_at DESC LIMIT 1`;
          if (!version) return reply.code(409).send({ error: "镜像没有可启用的可信版本" });
        } else {
          const snapshot = await resolveRuntimeImageForProjectBinding(sql, imageId, null);
          if (managesHostDockerRuntime()) {
            const preparation = await requestRuntimeImagePreparation(
              [{ image_key: snapshot.image_key, image_ref: snapshot.image_ref }],
              `project_binding:${id}:${imageId}`,
            );
            if (!preparation.ready) {
              return reply.code(202).send({ status: "preparing", saved: false, task: preparation.task });
            }
          }
        }
      }
    } catch (error) {
      const mapped = runtimeImageHttpError(error);
      if (mapped) return reply.code(mapped.statusCode).send(mapped.body);
      return reply.code(error instanceof RuntimeImagePreparationBusyError ? 409 : 503).send({
        error: sanitizeRuntimeImageError(error) || "runtime image preparation failed",
        code: error instanceof RuntimeImagePreparationBusyError ? error.code : "runtime_image_prepare_failed",
      });
    }
    const [row] = await sql`
      INSERT INTO project_runtime_images ${sql({
        project_id: id,
        runtime_image_id: imageId,
        enabled: body.enabled,
      } as never)}
      ON CONFLICT (project_id, runtime_image_id) DO UPDATE SET
        enabled = EXCLUDED.enabled,
        updated_at = now()
      RETURNING *`;
    await audit(req, {
      action: "runtime_image.project_binding",
      resourceType: "runtime_image",
      resourceId: imageId,
      projectId: id,
      after: { enabled: body.enabled },
    });
    return row;
  });

  /** #691: platform admin sets third-party visible project set (multi-select, mutable). */
  app.patch("/runtime-images/:id([0-9a-fA-F-]{36})/visibility", async (req, reply) => {
    const denied = denyProjectScopedCatalog(req, reply);
    if (denied) return denied;
    const { id } = req.params as { id: string };
    const body = RuntimeImageVisibilityBody.parse(req.body);
    const [image] = await sql`SELECT id, image_key, official, visible_project_ids FROM runtime_images WHERE id = ${id}`;
    if (!image) return reply.code(404).send({ error: "runtime image not found" });
    const retired = denyRetiredRuntimeImage(reply, image.image_key);
    if (retired) return retired;
    if (image.official === true) {
      return reply.code(400).send({
        error: "官方镜像对所有项目默认可见，无需设置 visible_project_ids",
        error_code: "RUNTIME_IMAGE_VISIBILITY_OFFICIAL",
      });
    }
    const before = Array.isArray(image.visible_project_ids)
      ? (image.visible_project_ids as unknown[]).map(String)
      : [];
    const next = [...new Set(body.visible_project_ids.map(String))].sort();
    if (next.length > 0) {
      const found = await sql`SELECT id FROM projects WHERE id = ANY(${next}::uuid[])`;
      if (found.length !== next.length) {
        return reply.code(400).send({
          error: "visible_project_ids 含有不存在的项目",
          error_code: "RUNTIME_IMAGE_VISIBILITY_INVALID_PROJECT",
        });
      }
    }
    const [saved] = await sql`
      UPDATE runtime_images
      SET visible_project_ids = ${next}::uuid[], updated_at = now()
      WHERE id = ${id}
      RETURNING *`;
    await audit(req, {
      action: "runtime_image.visibility_update",
      resourceType: "runtime_image",
      resourceId: id,
      before: { visible_project_ids: before },
      after: { visible_project_ids: next },
    });
    return saved;
  });
}
