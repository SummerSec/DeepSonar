import { createHash } from "node:crypto";
import { sql } from "../../db.js";
import { recordSystemAudit } from "../../audit.js";
import { encodeSkillSourceManifest, persistSkillSourceManifest, readSkillSourceManifest } from "../../job-skill-catalog.js";
import { assertSkillSourceSyncActive, sameSkillSourceIdentity, SkillSourceCandidateError, type SkillSourceState } from "../../skill-source-catalog-lifecycle.js";
import { contentHashOf, type SkillSourceSyncResult } from "../../skill-sources.js";
import { isOfficialSkillSource, OFFICIAL_SKILL_SOURCE_ID, type OfficialCatalog } from "./official-catalog.js";
import { fetchOfficialCatalog, OfficialCatalogError, readBundledOfficialCatalog } from "./official-catalog-release.js";

function canPublish(source: SkillSourceState): boolean {
  return isOfficialSkillSource(source) && source.enabled && source.trust_status === "trusted";
}

async function publish(input: {
  captured: SkillSourceState; catalog: OfficialCatalog; release?: string; commit?: string;
  actor: string; signal?: AbortSignal; assertLock?: () => Promise<void>;
}, db: typeof sql): Promise<SkillSourceSyncResult> {
  const { captured, catalog, signal } = input;
  const modules = catalog.modules.map(({ id, kind, plugin, name, description, files }) => ({ id, kind, plugin, name, description,
    files: Object.fromEntries(Object.entries(files).sort(([left], [right]) => left.localeCompare(right))) }));
  const manifest = { sourceId: captured.id, commitSha: null, catalog: modules };
  // 官方发布可能在不同平台 tag 重复附带同一版本，版本身份不随平台 commit 改变。
  const hash = createHash("sha256").update(encodeSkillSourceManifest(manifest)).digest("hex");
  const contentHash = contentHashOf(modules);
  const capturedVersion = Number(captured.official_catalog_version);
  // 同版异内容冲突路径不提前写 CAS blob，避免留下与 live 目录无关的孤立 manifest。
  const shouldPersistManifest =
    capturedVersion < catalog.version
    || (capturedVersion === catalog.version && captured.catalog_snapshot_hash === hash);
  return await db.begin(async tx => {
    if (shouldPersistManifest) {
      assertSkillSourceSyncActive(signal);
      await persistSkillSourceManifest(tx, manifest);
      await readSkillSourceManifest({ hash, sourceId: captured.id, commitSha: null, moduleCount: modules.length, contentHash });
    }
    const [current] = await tx`SELECT * FROM skill_sources WHERE id=${captured.id} FOR UPDATE` as SkillSourceState[];
    if (!current || !sameSkillSourceIdentity(current, captured)) throw new SkillSourceCandidateError("SKILL_SOURCE_CANDIDATE_CONFLICT");
    if (!canPublish(current)) throw new SkillSourceCandidateError("SKILL_SOURCE_DISABLED");
    const liveVersion = Number(current.official_catalog_version);
    if (liveVersion === catalog.version && current.catalog_snapshot_hash !== hash) throw new OfficialCatalogError("official_version_conflict");
    const changed = catalog.version > liveVersion;
    if (changed && !shouldPersistManifest) throw new SkillSourceCandidateError("SKILL_SOURCE_CANDIDATE_CONFLICT");
    const syncedAt = new Date().toISOString();
    if (changed) {
      await tx`UPDATE skill_sources SET official_catalog_version=${catalog.version}, catalog_json=${tx.json(modules)},
        catalog_snapshot_hash=${hash}, last_commit_sha=NULL, last_content_hash=${contentHash}, synced_at=${syncedAt},
        synced_by=${input.actor}, last_checked_at=${syncedAt}, last_sync_error=NULL, candidate_hash=NULL, candidate_json=NULL
        WHERE id=${current.id}`;
      await recordSystemAudit({ action: "skill_source.official_published", resourceType: "skill_source", resourceId: current.id,
        actorId: input.actor, after: { version: catalog.version, previous_version: current.official_catalog_version,
          release: input.release ?? null, release_commit: input.commit ?? null, catalog_digest: catalog.content_hash,
          manifest_hash: hash, previous_manifest_hash: current.catalog_snapshot_hash, module_count: modules.length } },
        // SAFETY: 审计只使用事务的查询与插入接口。
        tx as unknown as typeof sql);
    } else if (input.release) {
      await tx`UPDATE skill_sources SET last_checked_at=${syncedAt}, last_sync_error=NULL,
        synced_at=CASE WHEN official_catalog_version=${catalog.version} THEN ${syncedAt}::timestamptz ELSE synced_at END
        WHERE id=${current.id}`;
    }
    await input.assertLock?.();
    assertSkillSourceSyncActive(signal);
    return { modules: changed ? modules.length : current.catalog_json.length, changed, skipped: !changed, candidate_hash: null,
      previous_commit_sha: current.last_commit_sha, last_commit_sha: changed ? null : current.last_commit_sha,
      previous_content_hash: current.last_content_hash, last_content_hash: changed ? contentHash : current.last_content_hash,
      synced_at: syncedAt, selector_cleanup: { role_configs_updated: 0, migrated: [], removed: [] } };
  });
}

export async function bootstrapOfficialSkillCatalog(db: typeof sql = sql): Promise<void> {
  const [source] = await db`SELECT * FROM skill_sources WHERE id=${OFFICIAL_SKILL_SOURCE_ID}` as SkillSourceState[];
  if (!source || !canPublish(source)) return;
  try {
    const catalog = await readBundledOfficialCatalog();
    if (Number(source.official_catalog_version) > catalog.version) return;
    await publish({ captured: source, catalog, actor: "bundled-official-catalog" }, db);
  } catch (error) {
    if (error instanceof SkillSourceCandidateError && ["SKILL_SOURCE_CANDIDATE_CONFLICT", "SKILL_SOURCE_DISABLED"].includes(error.error_code)) return;
    if (!source.catalog_snapshot_hash || !(error instanceof OfficialCatalogError)) throw error;
    await recordOfficialCheckFailure(source, error, db);
  }
}

async function recordOfficialCheckFailure(source: SkillSourceState, error: OfficialCatalogError, db: typeof sql): Promise<void> {
  await db`UPDATE skill_sources SET last_checked_at=now(), last_sync_error=${error.code}
    WHERE id=${source.id} AND source_instance_id=${source.source_instance_id} AND repo_url=${source.repo_url} AND branch=${source.branch}
      AND revocation_epoch=${String(source.revocation_epoch)} AND catalog_snapshot_hash IS NOT DISTINCT FROM ${source.catalog_snapshot_hash}
      AND enabled=true AND trust_status='trusted'`;
}

export async function syncOfficialSkillCatalog(source: SkillSourceState, actor: string, signal: AbortSignal | undefined,
  assertLock: () => Promise<void>, db: typeof sql, get?: typeof fetch, now?: () => number): Promise<SkillSourceSyncResult> {
  if (!canPublish(source)) throw new SkillSourceCandidateError("SKILL_SOURCE_DISABLED");
  const bounded = signal ?? AbortSignal.timeout(20_000);
  try {
    const release = await fetchOfficialCatalog(bounded, get, now).catch(error => {
      if (error instanceof OfficialCatalogError) throw error;
      throw new OfficialCatalogError(bounded.aborted ? "official_check_timeout" : "official_download_failed");
    });
    return await publish({ captured: source, ...release, actor, signal: bounded, assertLock }, db);
  } catch (error) {
    const failure = error instanceof SkillSourceCandidateError && error.error_code === "SKILL_SOURCE_SYNC_CANCELLED"
      ? new OfficialCatalogError("official_check_timeout") : error;
    if (!(failure instanceof OfficialCatalogError)) throw failure;
    await recordOfficialCheckFailure(source, failure, db);
    throw failure;
  }
}
