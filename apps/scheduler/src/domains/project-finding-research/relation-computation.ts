import { createHash } from "node:crypto";
import type { TransactionSql } from "postgres";
import { sql } from "../../db.js";
import { maintenanceIdentityMatches } from "../../platform-maintenance.js";
import {
  compareAuthoritativeIdentity,
  STRONG_IDENTITY_FIELDS,
  STRONG_RELATION_QUALITY_GATE_STATUS,
  STRONG_RELATION_RULE_VERSION,
  type CurrentIdentitySnapshot,
} from "./identity.js";
import { loadCurrentIdentitySnapshot } from "./identity-mapping-store.js";
import { fail } from "./relation-errors.js";
import { requestStrongRelationRebuild } from "./relation-work.js";
import { selectStrongRelationCandidates } from "./strong-candidate-selector.js";

export const RELATION_COMPUTATION_MODULE_URL = import.meta.url;
type Db = typeof sql;

export const RELATION_BATCH_SIZE = 5;
export const RELATION_PROJECT_SCAN_SIZE = 25;
/** #1124：一轮发布后默认休眠 7 天，避免无来源变化时每 30 秒无限换代空转。 */
export const RELATION_IDLE_REFRESH_SECONDS = 604_800;
/** 运维批量清理过期 generation 的单批行数硬上限。 */
export const RELATION_PRUNE_BATCH_LIMIT = 500;
export { RELATION_PAIR_LIMIT } from "./strong-candidate-selector.js";

export interface FindingEnvelope {
  id: string;
  project_id: string;
  canvas_id: string;
  source_fingerprint: string;
}

export async function loadFindingEnvelope(
  db: Db,
  findingId: string,
  projectId?: string | null,
): Promise<FindingEnvelope | null> {
  const [row] = await db`
    SELECT f.id, f.project_id, j.canvas_id,
      'sha256:' || encode(sha256(convert_to(
        jsonb_build_array(f.source_digest, f.updated_at, f.title, f.location, f.summary,
          f.profile, f.category, f.artifact_id, f.evidence_refs_json)::text, 'UTF8')), 'hex') AS source_fingerprint
    FROM findings f
    JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
    JOIN canvases c ON c.id = j.canvas_id AND c.project_id = f.project_id
    WHERE f.id = ${findingId}::uuid
      AND (${projectId ?? null}::uuid IS NULL OR f.project_id = ${projectId ?? null}::uuid)`;
  return row ? {
    id: String(row.id),
    project_id: String(row.project_id),
    canvas_id: String(row.canvas_id),
    source_fingerprint: String(row.source_fingerprint),
  } : null;
}

export async function scanRelationProjects(tx: TransactionSql): Promise<number> {
  const [scan] = await tx`SELECT cursor_id FROM project_finding_relation_scan
    WHERE id = 'global' FOR UPDATE SKIP LOCKED`;
  if (!scan) return 0;
  const projects = await tx`SELECT id FROM projects
    WHERE ${scan.cursor_id ? tx`id > ${scan.cursor_id}::uuid` : tx`true`}
    ORDER BY id LIMIT ${RELATION_PROJECT_SCAN_SIZE}`;
  for (const project of projects) {
    await tx`INSERT INTO project_finding_relation_work(project_id, rule_version)
      VALUES (${project.id}::uuid, ${STRONG_RELATION_RULE_VERSION})
      ON CONFLICT(project_id) DO UPDATE SET generation=gen_random_uuid(),
        rule_version=EXCLUDED.rule_version, cursor_id=NULL, status='pending', attempts=0,
        error_code=NULL, next_run_at=now(), updated_at=now()
      WHERE project_finding_relation_work.rule_version IS DISTINCT FROM EXCLUDED.rule_version`;
    // #1124/#1122：仅在 findings 计数与当前活跃 generation 的 relation_sources 计数偏离时
    // 唤醒已发布项目，取代 succeeded 后每 30 秒无条件全量换代重算。
    await tx`UPDATE project_finding_relation_work w SET next_run_at = now(), updated_at = now()
      WHERE w.project_id = ${project.id}::uuid AND w.status = 'succeeded'
        AND (SELECT count(*) FROM findings f WHERE f.project_id = w.project_id)
          IS DISTINCT FROM (SELECT count(*) FROM project_finding_relation_sources s
            WHERE s.project_id = w.project_id AND s.generation = w.active_generation)`;
  }
  await tx`UPDATE project_finding_relation_scan SET cursor_id =
    ${projects.length < RELATION_PROJECT_SCAN_SIZE ? null : projects.at(-1)?.id}::uuid
    WHERE id = 'global'`;
  return projects.length;
}

async function saveTruncatedSource(
  tx: Db,
  projectId: string,
  generation: string,
  findingId: string,
  envelope: FindingEnvelope,
  snapshot: CurrentIdentitySnapshot,
): Promise<void> {
  await tx`INSERT INTO project_finding_relation_sources(
      project_id, generation, finding_id, source_fingerprint, identity_fingerprint,
      rule_version, examined, pair_truncated, read_status, read_reason
    ) VALUES (
      ${projectId}::uuid, ${generation}::uuid, ${findingId}::uuid,
      ${envelope.source_fingerprint}, ${snapshot.fingerprint},
      ${STRONG_RELATION_RULE_VERSION}, 0, true, 'truncated', 'IDENTITY_MAPPING_HISTORY_LIMIT'
    ) ON CONFLICT(project_id, generation, finding_id) DO UPDATE SET
      source_fingerprint=EXCLUDED.source_fingerprint, identity_fingerprint=EXCLUDED.identity_fingerprint,
      rule_version=EXCLUDED.rule_version, examined=EXCLUDED.examined,
      pair_truncated=EXCLUDED.pair_truncated, read_status=EXCLUDED.read_status,
      read_reason=EXCLUDED.read_reason, processed_at=now()`;
}

async function computeRelationSource(
  tx: Db,
  projectId: string,
  generation: string,
  findingId: string,
): Promise<void> {
  const envelope = await loadFindingEnvelope(tx, findingId, projectId);
  if (!envelope) return;
  const snapshot = await loadCurrentIdentitySnapshot(findingId, projectId, tx);
  await tx`DELETE FROM project_finding_relations
    WHERE project_id = ${projectId}::uuid AND generation = ${generation}::uuid
      AND left_id = ${findingId}::uuid`;
  await tx`DELETE FROM project_finding_relation_sources
    WHERE project_id = ${projectId}::uuid AND generation = ${generation}::uuid
      AND finding_id = ${findingId}::uuid`;
  if (snapshot.history_truncated) {
    await saveTruncatedSource(tx, projectId, generation, findingId, envelope, snapshot);
    return;
  }

  const selection = await selectStrongRelationCandidates(tx, {
    projectId, findingId, rootCause: snapshot.fields.root_cause,
  });
  const peers = new Map<string, FindingEnvelope>();
  const peerSnapshots = new Map<string, CurrentIdentitySnapshot>();
  for (const peerId of selection.peerIds) {
    const peerEnvelope = await loadFindingEnvelope(tx, peerId, projectId);
    if (!peerEnvelope) continue;
    const peerSnapshot = await loadCurrentIdentitySnapshot(peerId, projectId, tx);
    if (peerSnapshot.history_truncated) continue;
    const decision = compareAuthoritativeIdentity(snapshot, peerSnapshot);
    if (decision.kind !== "same_problem" && decision.kind !== "same_root_cause_different_instance") continue;
    peers.set(peerId, peerEnvelope);
    peerSnapshots.set(peerId, peerSnapshot);
    const [leftId, rightId] = [findingId, peerId].sort();
    const left = leftId === findingId ? envelope : peerEnvelope;
    const right = rightId === findingId ? envelope : peerEnvelope;
    const leftIdentity = leftId === findingId ? snapshot : peerSnapshot;
    const rightIdentity = rightId === findingId ? snapshot : peerSnapshot;
    await tx`INSERT INTO project_finding_relations(
      project_id, generation, left_id, right_id, left_source_fingerprint,
      right_source_fingerprint, left_identity_fingerprint, right_identity_fingerprint,
      relation_kind, matched_fields, different_fields, root_cause_continuation,
      rule_version, quality_gate_status, published
    ) VALUES (
      ${projectId}::uuid, ${generation}::uuid, ${leftId}::uuid, ${rightId}::uuid,
      ${left.source_fingerprint}, ${right.source_fingerprint},
      ${leftIdentity.fingerprint}, ${rightIdentity.fingerprint}, ${decision.kind},
      ${decision.matched_fields}, ${decision.different_fields}, ${decision.root_cause_continuation},
      ${STRONG_RELATION_RULE_VERSION}, ${STRONG_RELATION_QUALITY_GATE_STATUS}, false
    ) ON CONFLICT(project_id, generation, left_id, right_id) DO UPDATE SET
      left_source_fingerprint=EXCLUDED.left_source_fingerprint,
      right_source_fingerprint=EXCLUDED.right_source_fingerprint,
      left_identity_fingerprint=EXCLUDED.left_identity_fingerprint,
      right_identity_fingerprint=EXCLUDED.right_identity_fingerprint,
      relation_kind=EXCLUDED.relation_kind, matched_fields=EXCLUDED.matched_fields,
      different_fields=EXCLUDED.different_fields,
      root_cause_continuation=EXCLUDED.root_cause_continuation,
      rule_version=EXCLUDED.rule_version, quality_gate_status=EXCLUDED.quality_gate_status,
      published=EXCLUDED.published, processed_at=now()`;
  }

  const current = await loadFindingEnvelope(tx, findingId, projectId);
  if (!current || current.source_fingerprint !== envelope.source_fingerprint) fail("RELATION_SOURCE_CHANGED");
  for (const [peerId, before] of peers) {
    const after = await loadFindingEnvelope(tx, peerId, projectId);
    if (!after || after.source_fingerprint !== before.source_fingerprint) fail("RELATION_SOURCE_CHANGED");
  }
  await tx`INSERT INTO project_finding_relation_sources(
    project_id, generation, finding_id, source_fingerprint, identity_fingerprint,
    rule_version, examined, pair_truncated, read_status, read_reason
  ) VALUES (
    ${projectId}::uuid, ${generation}::uuid, ${findingId}::uuid,
    ${envelope.source_fingerprint}, ${snapshot.fingerprint},
    ${STRONG_RELATION_RULE_VERSION}, ${selection.peerIds.length},
    ${selection.truncated}, 'complete', NULL
  ) ON CONFLICT(project_id, generation, finding_id) DO UPDATE SET
    source_fingerprint=EXCLUDED.source_fingerprint, identity_fingerprint=EXCLUDED.identity_fingerprint,
    rule_version=EXCLUDED.rule_version, examined=EXCLUDED.examined,
    pair_truncated=EXCLUDED.pair_truncated, read_status=EXCLUDED.read_status,
    read_reason=EXCLUDED.read_reason, processed_at=now()`;
}

/** Durable, restartable derivation. It remains gated by the maintenance fence. */
export async function processStrongRelationBatch(db: Db = sql, enabled = () => true): Promise<number> {
  if (!enabled()) return 0;
  return db.begin("isolation level repeatable read", async (raw) => {
    const tx = raw as unknown as Db;
    await tx`SET LOCAL statement_timeout = '3000ms'`;
    const [maintenance] = await tx`SELECT phase, generation, runtime_role, target_version,
      CURRENT_USER AS current_role FROM platform_upgrade_state WHERE id = 'global' FOR SHARE`;
    if (!enabled() || !maintenance || maintenance.phase !== "active" || !maintenanceIdentityMatches(maintenance as never, {
      generation: process.env.DEEPSONAR_UPGRADE_GENERATION ?? "",
      version: process.env.DEEPSONAR_VERSION ?? "",
    })) return 0;
    await scanRelationProjects(raw);
    let [work] = await tx`SELECT * FROM project_finding_relation_work
      WHERE status <> 'failed' AND next_run_at <= now()
      ORDER BY next_run_at, project_id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!work) return 0;
    const project = String(work.project_id);
    if (work.rule_version !== STRONG_RELATION_RULE_VERSION || work.status === "succeeded") {
      await requestStrongRelationRebuild(project, tx);
      [work] = await tx`SELECT * FROM project_finding_relation_work WHERE project_id = ${project}::uuid`;
    }
    try {
      return await raw.savepoint(async (savepoint) => {
        const batch = savepoint as unknown as Db;
        const ids = await batch`SELECT id FROM findings WHERE project_id = ${project}::uuid
          ${work.cursor_id ? batch`AND id > ${work.cursor_id}::uuid` : batch``}
          ORDER BY id LIMIT ${RELATION_BATCH_SIZE}`;
        await batch`UPDATE project_finding_relation_work SET status = 'running', updated_at = now()
          WHERE project_id = ${project}::uuid`;
        for (const row of ids) await computeRelationSource(batch, project, String(work.generation), String(row.id));
        if (!enabled()) throw new Error("maintenance_stopped");
        const done = ids.length < RELATION_BATCH_SIZE;
        await batch`UPDATE project_finding_relation_work SET cursor_id =
          ${done ? null : ids.at(-1)?.id}::uuid, status = ${done ? "succeeded" : "running"},
          active_generation = CASE WHEN ${done} THEN generation ELSE active_generation END,
          attempts = 0, error_code = NULL, updated_at = now(),
          next_run_at = now() + ${done ? RELATION_IDLE_REFRESH_SECONDS : 0} * interval '1 second'
          WHERE project_id = ${project}::uuid AND generation = ${work.generation}::uuid`;
        return ids.length;
      });
    } catch (error) {
      if (!enabled()) return 0;
      const code = error instanceof Error && error.message === "RELATION_SOURCE_CHANGED"
        ? error.message : "STRONG_RELATION_COMPUTATION_FAILED";
      await tx`UPDATE project_finding_relation_work SET attempts = LEAST(attempts + 1, 3),
        status = CASE WHEN attempts + 1 >= 3 THEN 'failed' ELSE 'pending' END,
        error_code = ${code}, next_run_at = now() + interval '30 seconds', updated_at = now()
        WHERE project_id = ${project}::uuid AND generation = ${work.generation}::uuid`;
      return 0;
    }
  });
}

/**
 * 运维显式批量清理非活跃 generation 的强关系与来源记录：单批上限 500 行，
 * 绝不触碰当前构建中的 generation 与已发布的 active_generation。
 */
export async function pruneInactiveRelationBatch(
  projectId: string,
  tx: TransactionSql,
): Promise<number> {
  const [work] = await tx`SELECT generation, active_generation
    FROM project_finding_relation_work
    WHERE project_id = ${projectId}::uuid FOR UPDATE`;
  if (!work) return 0;
  const relations = await tx`DELETE FROM project_finding_relations
    WHERE (project_id, generation, left_id, right_id) IN (
      SELECT project_id, generation, left_id, right_id
      FROM project_finding_relations
      WHERE project_id = ${projectId}::uuid
        AND generation <> ${work.generation}::uuid
        AND generation IS DISTINCT FROM ${work.active_generation}::uuid
      ORDER BY generation, left_id, right_id
      LIMIT ${RELATION_PRUNE_BATCH_LIMIT}
    ) RETURNING left_id`;
  const remaining = RELATION_PRUNE_BATCH_LIMIT - relations.length;
  if (remaining <= 0) return relations.length;
  const sources = await tx`DELETE FROM project_finding_relation_sources
    WHERE (project_id, generation, finding_id) IN (
      SELECT project_id, generation, finding_id
      FROM project_finding_relation_sources
      WHERE project_id = ${projectId}::uuid
        AND generation <> ${work.generation}::uuid
        AND generation IS DISTINCT FROM ${work.active_generation}::uuid
      ORDER BY generation, finding_id
      LIMIT ${remaining}
    ) RETURNING finding_id`;
  return relations.length + sources.length;
}

const CLUSTER_UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CLUSTER_HEX_HASH_SEG_RE = /^[0-9a-f]{16,}$/iu;
const CLUSTER_NUMERIC_SEG_RE = /^\d+$/u;
const CLUSTER_CWE_RE = /^cwe[\s_:-]*0*(\d+)$/iu;

/**
 * 领域无关的端点/URI 聚类归一化键：移除查询与锚点，将 UUID、纯数字与长哈希段替换为稳定占位符。
 * 仅用于辅助去重/聚类特征，不替代平台权威身份（`STRONG_IDENTITY_FIELDS`）。
 */
export function normalizeEndpointClusterKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.normalize("NFKC").trim();
  if (!trimmed) return null;
  const withoutQuery = trimmed.split(/[?#]/u, 1)[0]?.trim() ?? "";
  if (!withoutQuery) return null;
  let prefix = "";
  let pathPart = withoutQuery;
  const absMatch = /^([a-z][a-z0-9+.-]*:\/\/[^/]+)(\/.*)?$/iu.exec(withoutQuery);
  if (absMatch) {
    prefix = absMatch[1]!.toLowerCase();
    pathPart = absMatch[2] ?? "/";
  }
  const normalizedSegments = pathPart
    .replace(/\\+/g, "/")
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== ".")
    .map((seg) => {
      if (CLUSTER_UUID_SEG_RE.test(seg)) return ":id";
      if (CLUSTER_NUMERIC_SEG_RE.test(seg)) return ":num";
      if (CLUSTER_HEX_HASH_SEG_RE.test(seg)) return ":hash";
      return seg.toLowerCase();
    });
  const normalizedPath = normalizedSegments.length > 0 ? `/${normalizedSegments.join("/")}` : "/";
  return `${prefix}${normalizedPath}`;
}

/**
 * 领域无关的组件/文件路径聚类归一化键：统一分隔符、去除前导 `./` 与尾部 `:line[:col]`。
 */
export function normalizeComponentPathClusterKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.normalize("NFKC").trim().replace(/\\+/g, "/");
  if (!cleaned) return null;
  cleaned = cleaned.replace(/:\d+(?::\d+)?$/u, "").replace(/^(?:\.\/)+/u, "").replace(/\/{2,}/g, "/");
  cleaned = cleaned.replace(/^\/+/u, "").replace(/\/+$/u, "");
  return cleaned ? cleaned.toLowerCase() : null;
}

/**
 * 领域无关的缺陷类别/CWE 聚类归一化键（例如 `CWE-089` / `cwe 89` -> `cwe-89`）。
 */
export function normalizeWeaknessClassKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.normalize("NFKC").trim();
  if (!trimmed) return null;
  const cweMatch = CLUSTER_CWE_RE.exec(trimmed);
  if (cweMatch) return `cwe-${cweMatch[1]}`;
  return trimmed.toLowerCase().replace(/\s+/g, "-");
}

export interface NormalizedFindingClusterSignature {
  endpoint_key: string | null;
  component_key: string | null;
  weakness_key: string | null;
  root_cause_key: string | null;
  signature: string | null;
}

/** 构建用于候选聚类的归一化特征签名；所有键均为空时返回 `signature: null`。 */
export function buildNormalizedFindingClusterSignature(input: {
  endpoint?: string | null;
  location?: string | null;
  weakness?: string | null;
  rootCause?: string | null;
}): NormalizedFindingClusterSignature {
  const endpoint_key = normalizeEndpointClusterKey(input.endpoint);
  const component_key = normalizeComponentPathClusterKey(input.location);
  const weakness_key = normalizeWeaknessClassKey(input.weakness);
  const root_cause_key =
    typeof input.rootCause === "string" && input.rootCause.normalize("NFKC").trim()
      ? input.rootCause.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ")
      : null;
  if (!endpoint_key && !component_key && !weakness_key && !root_cause_key) {
    return { endpoint_key, component_key, weakness_key, root_cause_key, signature: null };
  }
  const canonical = JSON.stringify([endpoint_key, component_key, weakness_key, root_cause_key]);
  const signature = `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
  return { endpoint_key, component_key, weakness_key, root_cause_key, signature };
}
