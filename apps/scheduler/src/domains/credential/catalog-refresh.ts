import { recordSystemAudit } from "../../audit.js";
import { discoverModelCatalog } from "../../credential-test.js";
import { sql } from "../../db.js";
import { parseProjectAgentAllowlist, toHubProviderCatalogEntry } from "../project-agent-allowlist/policy.js";
import { catalogHealth } from "../provider-adapter/model-catalog-health.js";

type RefreshSource = Parameters<typeof discoverModelCatalog>[0] & {
  id: string;
  name: string;
  status: string;
  health_status: string;
  model_catalog_fetched_at: Date | null;
  config_json: unknown;
  revision: string;
};

const nextRefresh = new Map<string, number>();
const debounceMs = 60_000;

export function needsCatalogRefresh(source: {
  health_status: string | null;
  model_catalog_fetched_at: unknown;
  model_catalog_json?: unknown;
}): boolean {
  const hasModels = Array.isArray(source.model_catalog_json) && source.model_catalog_json.length > 0;
  return source.health_status === "ok" && (source.model_catalog_fetched_at != null || hasModels)
    && catalogHealth(source.health_status, source.model_catalog_fetched_at) === "stale";
}

// 独立查询，不持有 Hub 提案事务的连接或行锁等待上游。
export async function refreshModelCatalog(id: string, projectId: string, reason: "stale" | "model_not_found"): Promise<void> {
  if ((nextRefresh.get(id) ?? 0) > Date.now()) return;
  nextRefresh.set(id, Infinity);
  const target = { projectId, resourceType: "credential", resourceId: id };
  let errorCode = "MODEL_DISCOVERY_FAILED";
  try {
    const [source] = await sql<RefreshSource[]>`
      SELECT c.*, c.xmin::text AS revision, p.config_json FROM credentials c JOIN projects p ON p.id=${projectId}
      WHERE c.id=${id} AND c.kind='llm_provider' AND c.status='active'
        AND (c.project_id IS NULL OR c.project_id=p.id)`;
    if (!source || !toHubProviderCatalogEntry(source, parseProjectAgentAllowlist(source.config_json))) return;
    if (reason === "stale" && !needsCatalogRefresh(source)) return;
    const result = await discoverModelCatalog(source);
    if (result.available && result.fetched_at && result.model_descriptors.length) {
      // 就绪检查只读已提交的发现证据。目录和数量必须同时生效。
      const committed = await sql.begin(async tx => {
        const updated = await tx`UPDATE credentials SET model_catalog_json=${tx.json(result.model_descriptors)},
          model_catalog_fetched_at=${result.fetched_at} WHERE id=${id} AND xmin::text=${source.revision}`;
        if (!updated.count) return false;
        await recordSystemAudit({ ...target, action: "credential.models_discover", result: "ok",
          after: { reason, model_count: result.model_descriptors.length } }, tx);
        return true;
      });
      if (committed) return;
      errorCode = "CREDENTIAL_CHANGED";
    } else {
      errorCode = result.category ?? "MODEL_DISCOVERY_EMPTY";
    }
  } catch {
    // 自动发现失败不改变连接状态，不记录上游正文或凭据。
  } finally {
    const until = Date.now() + debounceMs;
    nextRefresh.set(id, until);
    setTimeout(() => {
      if (nextRefresh.get(id) === until) nextRefresh.delete(id);
    }, debounceMs).unref();
  }
  await recordSystemAudit({ ...target, action: "credential.models_refresh", result: "error", errorCode, after: { reason } });
}
