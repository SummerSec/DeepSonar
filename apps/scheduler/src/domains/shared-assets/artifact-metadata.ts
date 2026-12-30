import {
  SHARED_ASSET_DOMAIN_TAG_RE,
  MAX_SHARED_ASSET_DOMAIN_TAGS,
  sharedAssetArtifactRoles,
  sharedAssetLifecycles,
  type SharedAssetArtifactRole,
  type SharedAssetLifecycle,
} from "@deepsonar/shared-types";
import type { SharedAssetOrigin, SharedAssetScope } from "./application.js";

const LIFECYCLE_SET = new Set<string>(sharedAssetLifecycles);
const ROLE_SET = new Set<string>(sharedAssetArtifactRoles);

export function normalizeSharedAssetLifecycle(input: {
  lifecycle?: unknown;
  scope: SharedAssetScope;
  origin: SharedAssetOrigin;
  canvasId?: string | null;
}): { lifecycle: SharedAssetLifecycle; sourceCanvasId: string | null } {
  const rawCanvasId = typeof input.canvasId === "string" && input.canvasId.trim() ? input.canvasId.trim() : null;
  const rawLifecycle = input.lifecycle === undefined || input.lifecycle === null || input.lifecycle === ""
    ? undefined
    : String(input.lifecycle).trim();

  if (rawLifecycle !== undefined && !LIFECYCLE_SET.has(rawLifecycle)) {
    throw new Error("invalid_asset_lifecycle");
  }

  if (input.scope === "platform") {
    if (rawLifecycle === "canvas_artifact") throw new Error("asset_platform_lifecycle_forbidden");
    return { lifecycle: "project_reusable", sourceCanvasId: null };
  }

  if (input.scope === "finding") {
    if (rawLifecycle === "canvas_artifact") throw new Error("asset_finding_lifecycle_forbidden");
    return { lifecycle: "project_reusable", sourceCanvasId: rawCanvasId };
  }

  if (rawLifecycle !== undefined) {
    const lifecycle = rawLifecycle as SharedAssetLifecycle;
    if (lifecycle === "canvas_artifact" && !rawCanvasId) {
      throw new Error("asset_source_canvas_required");
    }
    return { lifecycle, sourceCanvasId: rawCanvasId };
  }

  // 人工/系统上传默认进入项目复用工件；Agent 发布默认归属当前画布交接产物，无画布上下文时回落项目复用。
  if (input.origin === "agent" && input.scope === "project" && rawCanvasId) {
    return { lifecycle: "canvas_artifact", sourceCanvasId: rawCanvasId };
  }
  return { lifecycle: "project_reusable", sourceCanvasId: rawCanvasId };
}

export function normalizeSharedAssetRole(input: unknown): SharedAssetArtifactRole {
  if (input === undefined || input === null || input === "") return "other";
  const value = String(input).trim().toLowerCase();
  if (!ROLE_SET.has(value)) throw new Error("invalid_asset_role");
  return value as SharedAssetArtifactRole;
}

function normalizeTagToken(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:/-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 48);
  if (!cleaned || !SHARED_ASSET_DOMAIN_TAG_RE.test(cleaned)) return null;
  return cleaned;
}

export function normalizeSharedAssetDomainTags(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error("invalid_asset_domain_tags");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== "string") throw new Error("invalid_asset_domain_tags");
    const trimmed = item.trim().toLowerCase();
    if (!SHARED_ASSET_DOMAIN_TAG_RE.test(trimmed)) throw new Error("invalid_asset_domain_tags");
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length > MAX_SHARED_ASSET_DOMAIN_TAGS) throw new Error("invalid_asset_domain_tags");
  }
  return out;
}

/**
 * 从发布作业所属画布 `target_json` 与冻结运行镜像自动继承开放领域/环境标签，
 * 并与调用方显式标签去重合并（最多 16 个）。
 */
export function deriveContextDomainTags(input: {
  explicitTags?: readonly string[];
  targetJson?: unknown;
  runtimeImageKey?: string | null;
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | null) => {
    if (!raw || seen.has(raw) || out.length >= MAX_SHARED_ASSET_DOMAIN_TAGS) return;
    seen.add(raw);
    out.push(raw);
  };

  for (const tag of input.explicitTags ?? []) {
    push(normalizeTagToken(tag));
  }

  if (input.targetJson && typeof input.targetJson === "object" && !Array.isArray(input.targetJson)) {
    const target = input.targetJson as Record<string, unknown>;
    const env = target.target_environment;
    if (typeof env === "string") {
      push(normalizeTagToken(`env:${env}`));
    } else if (env && typeof env === "object" && !Array.isArray(env)) {
      const record = env as Record<string, unknown>;
      const software = typeof record.software === "string" ? record.software.trim() : "";
      const version = typeof record.version === "string" ? record.version.trim() : "";
      if (software) push(normalizeTagToken(`env:${software}`));
      if (software && version) push(normalizeTagToken(`env:${software}-${version}`));
      else if (version) push(normalizeTagToken(`env:${version}`));
    }
    for (const key of ["domain_tags", "tags"] as const) {
      const list = target[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item === "string") push(normalizeTagToken(item));
      }
    }
  }

  if (typeof input.runtimeImageKey === "string" && input.runtimeImageKey.trim()) {
    push(normalizeTagToken(`image:${input.runtimeImageKey}`));
  }

  return out;
}

export function readStoredDomainTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().toLowerCase();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
