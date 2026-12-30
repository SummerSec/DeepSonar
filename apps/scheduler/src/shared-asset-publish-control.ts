import { PublishSharedAssetPayload } from "@deepsonar/shared-types";
import { config } from "./config.js";
import { ControlInputError, controlInputCodeForOperation } from "./control-input.js";
import { sql } from "./db.js";
import {
  createSharedAsset,
  deriveContextDomainTags,
  normalizeAssetKey,
} from "./domains/shared-assets/index.js";
import { controlInputDigest } from "./domains/event-ingestion/control-receipt.js";
import { PlatformRuntimeHandlerError } from "./domains/platform-api/registry.js";

type PublishedIdentity = {
  asset: { id: string };
  version: { id: string; content_sha256: string };
  lifecycle?: string;
  artifact_role?: string;
  domain_tags?: string[];
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function reject(code: string, message: string) {
  return new PlatformRuntimeHandlerError("OPERATION_REJECTED", message,
    { statusCode: 409, errorCode: code, retryable: false });
}

function unknownPublication() {
  return new PlatformRuntimeHandlerError("OPERATION_REJECTED", "共享资产发布结果未知，禁止自动重放。", {
    statusCode: 409, errorCode: "SHARED_ASSET_PUBLISH_UNKNOWN", retryable: false,
    category: "unknown_external_effect",
    next_action: "停止发布；核对原请求与已持久化资产版本，不能换 key 自动重放。",
  });
}

/**
 * One publisher per live executor/Attempt. HTTP's cache drops opaque failures;
 * retain the original promise here, including unknown outcomes, so a transport
 * retry cannot re-read changed source bytes and create another version.
 * Different keys queue by canonical asset identity; unknown seals that asset.
 * This is NOT a durable receipt or a restart/recovery execution path.
 */
export function createSharedAssetPublisher(scope: {
  jobId: string; attemptId: string; projectId: string; sandboxId: string | null; findingId: string | null;
  canvasId?: string | null;
  targetJson?: unknown;
  runtimeImageKey?: string | null;
  assertCanPublish: (jobId: string, sandboxId: string | null) => Promise<void>;
  sourceReadError: (error: unknown) => ControlInputError;
  classifyError: (error: unknown) => ControlInputError | null;
}) {
  const invocations = new Map<string, { digest: string; result: Promise<PublishedIdentity> }>();
  const assets = new Map<string, { tail: Promise<void>; unknown: boolean }>();
  const assertCurrent = async () => {
    await scope.assertCanPublish(scope.jobId, scope.sandboxId);
    const [attempt] = await sql`
      SELECT a.id FROM job_attempts a JOIN jobs j ON j.id=a.job_id
      WHERE a.id=${scope.attemptId} AND a.job_id=${scope.jobId} AND j.sandbox_id=${scope.sandboxId}
        AND a.status='active' AND a.cancel_requested=false
        AND j.status='running' AND j.lease_expires_at > now()`;
    if (!attempt) throw reject("SHARED_ASSET_PUBLISH_ATTEMPT_CHANGED", "当前发布执行已失效，停止提交。");
  };
  return async (input: unknown, key: string | null | undefined,
    read: (path: string, maxBytes: number) => Promise<Buffer>): Promise<PublishedIdentity> => {
    const proposal = PublishSharedAssetPayload.parse(input);
    if (!key || !UUID.test(key)) throw reject("IDEMPOTENCY_KEY_REQUIRED", "发布必须携带 UUID Idempotency-Key。");
    if (proposal.scope === "finding" && !scope.findingId) {
      throw new ControlInputError(controlInputCodeForOperation("publish_shared_asset"),
        "本 Job 未绑定 Finding，不能发布 Finding 资产", "scope");
    }
    await assertCurrent(); // Cached responses do not grant stale executors authority.
    const digest = controlInputDigest(proposal);
    const previous = invocations.get(key);
    if (previous) {
      if (previous.digest !== digest) throw reject("IDEMPOTENCY_KEY_CONFLICT", "同一 key 已用于不同的发布参数。");
      return previous.result;
    }
    let assetKey: string;
    try { assetKey = normalizeAssetKey(proposal.key); }
    catch (error) { throw scope.classifyError(error) ?? error; }
    const assetIdentity = canonicalAssetIdentity(proposal.scope, scope.projectId, scope.findingId, assetKey);
    let asset = assets.get(assetIdentity);
    if (!asset) { asset = { tail: Promise.resolve(), unknown: false }; assets.set(assetIdentity, asset); }
    const state = asset;
    const result = state.tail.then(async (): Promise<PublishedIdentity> => {
      // Check inside the queue: an earlier in-flight publication may have
      // become unknown after this request arrived with a different key.
      if (state.unknown) throw unknownPublication();
      let bytes: Buffer;
      try { bytes = await read(proposal.source_path, config.sharedAssets.maxFileBytes); }
      catch (error) { throw scope.sourceReadError(error); }
      await assertCurrent();
      const sandboxId = scope.sandboxId;
      if (!sandboxId) throw reject("SHARED_ASSET_PUBLISH_ATTEMPT_CHANGED", "当前发布执行已失效，停止提交。");
      try {
        const mergedLabels = proposal.summary
          ? { ...(proposal.labels ?? {}), summary: proposal.summary }
          : proposal.labels;
        const contextDomainTags = deriveContextDomainTags({
          targetJson: scope.targetJson,
          runtimeImageKey: scope.runtimeImageKey,
        });
        const created = await createSharedAsset({
          scope: proposal.scope, projectId: scope.projectId,
          findingId: proposal.scope === "finding" ? scope.findingId : null,
          key: assetKey, contentType: proposal.content_type, bytes, origin: "agent",
          actor: `job:${scope.jobId}`, jobId: scope.jobId, labels: mergedLabels,
          lifecycle: proposal.lifecycle,
          sourceCanvasId: scope.canvasId ?? null,
          artifactRole: proposal.role,
          domainTags: proposal.tags,
          contextDomainTags,
          attemptId: scope.attemptId, sandboxId,
        });
        // Whitelist actual persistence fields. Neither numeric current_version
        // nor the operation event UUID can stand in for a version row's UUID.
        const { id, version_id, content_sha256 } = created;
        if (typeof id !== "string" || !UUID.test(id) || typeof version_id !== "string" || !UUID.test(version_id)
          || typeof content_sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(content_sha256)) throw unknownPublication();
        return {
          asset: { id },
          version: { id: version_id, content_sha256 },
          ...(typeof created.lifecycle === "string" ? { lifecycle: created.lifecycle } : {}),
          ...(typeof created.artifact_role === "string" ? { artifact_role: created.artifact_role } : {}),
          ...(Array.isArray(created.domain_tags_json) ? { domain_tags: created.domain_tags_json as string[] } : {}),
        };
      } catch (error) {
        if (error instanceof PlatformRuntimeHandlerError) {
          if (error.rejection?.category === "unknown_external_effect") state.unknown = true;
          throw error;
        }
        if (error instanceof ControlInputError) throw error;
        if (error instanceof Error && ["shared_asset_publish_job_not_running", "shared_asset_publish_attempt_changed"].includes(error.message))
          throw reject("SHARED_ASSET_PUBLISH_ATTEMPT_CHANGED", "当前发布执行已失效，停止提交。");
        const known = scope.classifyError(error);
        if (known) throw known;
        // A thrown persistence call does not establish rollback/no effect.
        state.unknown = true;
        throw unknownPublication();
      }
    });
    // Reserve before yielding; concurrent invocations share the entire operation.
    invocations.set(key, { digest, result });
    state.tail = result.then(() => {}, () => {});
    return result;
  };
}

function canonicalAssetIdentity(kind: "project" | "finding", projectId: string, findingId: string | null, key: string): string {
  return JSON.stringify([kind, projectId.toLowerCase(), kind === "finding" ? findingId?.toLowerCase() : null, key]);
}

const SHARED_ASSET_RETRYABLE_ERROR_CODES = new Set([
  "asset_file_too_large",
  "asset_quota_exceeded",
  "asset_scope_forbidden",
  "asset_project_required",
  "asset_finding_required",
  "asset_finding_not_in_project",
  "asset_content_type_not_allowed",
  "invalid_asset_key",
  "invalid_asset_content_type",
  "invalid_asset_lifecycle",
  "invalid_asset_role",
  "invalid_asset_domain_tags",
  "asset_platform_lifecycle_forbidden",
  "asset_finding_lifecycle_forbidden",
  "asset_source_canvas_required",
  "asset_source_canvas_not_in_project",
  "asset_canvas_artifact_conflict",
  "asset_lifecycle_downgrade_forbidden",
  "immutable_asset_key_exists",
  "asset_content_version_exists",
  "shared_asset_path_conflict",
]);
const SHARED_ASSET_UNIQUE_CONSTRAINTS = new Set([
  "shared_asset_versions_asset_id_content_sha256_key",
  "shared_asset_versions_asset_id_version_key",
  "shared_assets_active_platform_key_uniq",
  "shared_assets_active_project_key_uniq",
  "shared_assets_active_finding_key_uniq",
]);

function invalidPublishPayload(message: string, path?: string): ControlInputError {
  return new ControlInputError(controlInputCodeForOperation("publish_shared_asset"), message, path);
}

/** source_path 读取失败统一返回固定文案，避免把沙箱路径或底层错误回显给 Agent。 */
export function sharedAssetSourceReadControlError(_error: unknown): ControlInputError {
  return invalidPublishPayload(
    "无法读取 source_path。请确认文件位于 /workspace 下、是普通工作文件且未超过配额，修正后重试。",
    "source_path",
  );
}

const SHARED_ASSET_RETRYABLE_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  invalid_asset_lifecycle: "lifecycle 取值无效。请使用 canvas_artifact 或 project_reusable，并更换新的 UUID Idempotency-Key 后重试。",
  invalid_asset_role: "role 取值无效。请使用系统支持的工件角色枚举值，并更换新的 UUID Idempotency-Key 后重试。",
  invalid_asset_domain_tags: "tags 参数无效。请提交合法的短标签字符串数组并控制在允许数量内，然后更换新的 UUID Idempotency-Key 重试。",
  asset_platform_lifecycle_forbidden: "平台级资产禁止设置为 canvas_artifact。请改用 project 作用域或将 lifecycle 设为 project_reusable，然后更换新的 UUID Idempotency-Key 重试。",
  asset_finding_lifecycle_forbidden: "Finding 级资产禁止设置为 canvas_artifact。请改用 project 作用域或将 lifecycle 设为 project_reusable，然后更换新的 UUID Idempotency-Key 重试。",
  asset_source_canvas_required: "发布 canvas_artifact 必须绑定有效的来源画布。请确认当前任务处于画布上下文或改用 project_reusable，然后更换新的 UUID Idempotency-Key 重试。",
  asset_source_canvas_not_in_project: "source_canvas_id 不属于当前项目。请移除跨项目画布引用或确认来源画布归属后，更换新的 UUID Idempotency-Key 重试。",
  asset_canvas_artifact_conflict: "该 key 已被其他画布的专属工件占用，不能覆写或隐式提升。请更换不同的 key 后，使用新的 UUID Idempotency-Key 重新发布。",
  asset_lifecycle_downgrade_forbidden: "已提升为 project_reusable 的共享资产禁止降级回 canvas_artifact。请保留 project_reusable 或另用新 key 发布临时工件，然后更换新的 UUID Idempotency-Key 重试。",
};

/** 将已知共享资产输入冲突转换为可重试控制错误，未知故障保持 fail closed。 */
export function sharedAssetPublishControlError(error: unknown): ControlInputError | null {
  const record = error && typeof error === "object" ? (error as { code?: unknown; constraint?: unknown }) : undefined;
  if (record?.code === "23505" && typeof record.constraint === "string" && SHARED_ASSET_UNIQUE_CONSTRAINTS.has(record.constraint)) {
    return invalidPublishPayload(
      "共享资产 key 或内容版本已存在，请修改 key 或提交不同内容后重试。",
      "key",
    );
  }
  const detail = error instanceof Error ? error.message : String(error);
  const errorCode = detail.split(":", 1)[0];
  if (!SHARED_ASSET_RETRYABLE_ERROR_CODES.has(errorCode)) return null;
  const path = detail.includes("source_canvas") ? "source_canvas_id"
    : detail.includes("lifecycle") ? "lifecycle"
      : detail.includes("domain_tags") ? "tags"
        : detail.includes("invalid_asset_role") ? "role"
          : detail.includes("content_type") ? "content_type"
            : detail.includes("canvas_artifact_conflict") || detail.includes("key") || detail.includes("exists") || detail.includes("path_conflict") ? "key"
              : detail.includes("source") ? "source_path" : undefined;
  const message = SHARED_ASSET_RETRYABLE_ERROR_MESSAGES[errorCode] ?? detail;
  return invalidPublishPayload(message, path);
}
