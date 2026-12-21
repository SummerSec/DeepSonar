import {
  MAX_SHARED_ASSET_INPUTS,
  SHARED_ASSET_SHA256_RE,
  type SharedAssetSupersededDetail,
} from "@deepsonar/shared-types";
import type { SharedAsset } from "./api";

export interface TaskSharedAssetInputDraft {
  readonly asset_id?: string;
  readonly key: string;
  readonly version: number;
  readonly version_id: string;
  readonly content_sha256: string;
  readonly scope_type?: "platform" | "project" | "finding";
  readonly bytes?: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function draftFromSharedAsset(asset: Pick<SharedAsset, "id" | "logical_key" | "version" | "version_id" | "content_sha256" | "scope_type" | "bytes">): TaskSharedAssetInputDraft {
  return {
    asset_id: asset.id,
    key: asset.logical_key,
    version: Number(asset.version),
    version_id: asset.version_id,
    content_sha256: asset.content_sha256.toLowerCase(),
    scope_type: asset.scope_type,
    bytes: Number(asset.bytes),
  };
}

/** 构造从项目数据页「用于任务」跳转到任务创建表单的深链。 */
export function buildUseAssetInTaskUrl(
  projectId: string,
  asset: Pick<SharedAsset, "id" | "logical_key" | "version" | "version_id" | "content_sha256">,
): string {
  const params = new URLSearchParams();
  params.set("asset_version", asset.version_id);
  params.set("asset_sha256", asset.content_sha256.toLowerCase());
  params.set("asset_key", asset.logical_key);
  params.set("asset_ver", String(asset.version));
  if (asset.id) params.set("asset_id", asset.id);
  return `/projects/${encodeURIComponent(projectId)}/tasks?${params.toString()}`;
}

function normalizeDraftItem(raw: unknown): TaskSharedAssetInputDraft | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const versionId = typeof record.version_id === "string" ? record.version_id.trim() : "";
  const sha = typeof record.content_sha256 === "string" ? record.content_sha256.trim().toLowerCase() : "";
  if (!UUID_RE.test(versionId) || !SHARED_ASSET_SHA256_RE.test(sha)) return null;
  const key = typeof record.key === "string" && record.key.trim() ? record.key.trim() : versionId.slice(0, 8);
  const versionNum = Number(record.version);
  const version = Number.isSafeInteger(versionNum) && versionNum >= 1 ? versionNum : 1;
  const scopeRaw = record.scope_type;
  const scope_type = scopeRaw === "platform" || scopeRaw === "project" || scopeRaw === "finding" ? scopeRaw : undefined;
  return {
    ...(typeof record.asset_id === "string" && record.asset_id.trim() ? { asset_id: record.asset_id.trim() } : {}),
    key,
    version,
    version_id: versionId,
    content_sha256: sha,
    ...(scope_type ? { scope_type } : {}),
    ...(typeof record.bytes === "number" && Number.isFinite(record.bytes) ? { bytes: record.bytes } : {}),
  };
}

export function deduplicateTaskSharedAssetInputs(
  items: readonly TaskSharedAssetInputDraft[],
): TaskSharedAssetInputDraft[] {
  const seen = new Set<string>();
  const out: TaskSharedAssetInputDraft[] = [];
  for (const item of items) {
    const id = item.version_id.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ ...item, content_sha256: item.content_sha256.toLowerCase() });
    if (out.length >= MAX_SHARED_ASSET_INPUTS) break;
  }
  return out;
}

/** 从路由 state 或 URL 查询参数解析预填的「用于任务」精确共享资产版本列表。 */
export function parseInitialTaskSharedAssetInputs(
  searchParams: URLSearchParams,
  locationState: unknown,
): TaskSharedAssetInputDraft[] {
  const collected: TaskSharedAssetInputDraft[] = [];
  if (locationState && typeof locationState === "object" && !Array.isArray(locationState)) {
    const stateItems = (locationState as { sharedAssetInputs?: unknown }).sharedAssetInputs;
    if (Array.isArray(stateItems)) {
      for (const raw of stateItems) {
        const parsed = normalizeDraftItem(raw);
        if (parsed) collected.push(parsed);
      }
    }
  }
  const urlVersion = searchParams.get("asset_version")?.trim() ?? "";
  const urlSha = searchParams.get("asset_sha256")?.trim().toLowerCase() ?? "";
  if (UUID_RE.test(urlVersion) && SHARED_ASSET_SHA256_RE.test(urlSha)) {
    const urlKey = searchParams.get("asset_key")?.trim() || urlVersion.slice(0, 8);
    const urlVerNum = Number(searchParams.get("asset_ver") ?? "1");
    const urlAssetId = searchParams.get("asset_id")?.trim() || undefined;
    collected.push({
      ...(urlAssetId ? { asset_id: urlAssetId } : {}),
      key: urlKey,
      version: Number.isSafeInteger(urlVerNum) && urlVerNum >= 1 ? urlVerNum : 1,
      version_id: urlVersion,
      content_sha256: urlSha,
    });
  }
  return deduplicateTaskSharedAssetInputs(collected);
}

/** 空列表返回 undefined，确保默认创建任务请求零额外字段。 */
export function toCreateTaskSharedAssetInputsPayload(
  drafts: readonly TaskSharedAssetInputDraft[],
): Array<{ version_id: string; content_sha256: string }> | undefined {
  const unique = deduplicateTaskSharedAssetInputs(drafts);
  if (unique.length === 0) return undefined;
  return unique.map(({ version_id, content_sha256 }) => ({ version_id, content_sha256 }));
}

/** 仅在用户显式点击「采用第 N 版」后替换升版冲突条目，绝不静默替换。 */
export function applySupersededVersionUpdate(
  drafts: readonly TaskSharedAssetInputDraft[],
  detail: SharedAssetSupersededDetail,
): TaskSharedAssetInputDraft[] {
  return deduplicateTaskSharedAssetInputs(
    drafts.map((item) =>
      item.version_id.toLowerCase() === detail.selected_version_id.toLowerCase()
        ? {
            ...item,
            asset_id: detail.asset_id,
            key: detail.key,
            version: detail.current_version,
            version_id: detail.current_version_id,
            content_sha256: detail.current_sha256.toLowerCase(),
          }
        : item,
    ),
  );
}

export function removeTaskSharedAssetInput(
  drafts: readonly TaskSharedAssetInputDraft[],
  versionId: string,
): TaskSharedAssetInputDraft[] {
  const target = versionId.toLowerCase();
  return drafts.filter((item) => item.version_id.toLowerCase() !== target);
}
