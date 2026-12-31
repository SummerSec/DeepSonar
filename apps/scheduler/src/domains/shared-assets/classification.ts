import { type ISql } from "postgres";
import {
  type AssetClassificationDetail,
  type AssetClassificationOverride,
  type AssetClassificationSource,
  type AssetObservations,
  type AssetSelections,
} from "@deepsonar/shared-types";
import { ASSET_RULE_REVISION, unknownAsset } from "./recognition.js";

// 只供具有目录读取权限的当前请求显示冲突。调用方不能凭这些提示自动改写新版本。
export class AssetConflict extends Error {
  constructor(code: string, readonly details: {
    asset_id?: string; current_version?: number; metadata_etag?: string;
    classification_revision?: number; duplicate_version?: number;
    conflict_key?: string; conflict_direction?: string;
  }) { super(code); }
}

export type ClassificationUpdate = {
  version_id: string;
  expected_classification_revision: number;
  classification_override: AssetClassificationOverride;
};

function normalizeOverride(raw: unknown): AssetClassificationOverride {
  if (raw === undefined || raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as { kinds?: unknown; platforms?: unknown };
  const out: NonNullable<AssetClassificationOverride> = {};
  if (Array.isArray(record.kinds)) out.kinds = [...new Set(record.kinds)] as NonNullable<AssetClassificationOverride>["kinds"];
  if (Array.isArray(record.platforms)) out.platforms = [...new Set(record.platforms)] as NonNullable<AssetClassificationOverride>["platforms"];
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * 单轨自动生效、人工优先（#2015）：
 * - 自动识别结果直接生效（source = 'auto'）；
 * - 人工显式覆盖的维度优先于自动值（source = 'manual'），未覆盖维度沿用自动识别结果。
 */
export function effectiveSelection(
  observed: AssetObservations,
  manualOverride: AssetClassificationOverride = null,
): AssetSelections & { source: AssetClassificationSource } {
  if (manualOverride === null) {
    return {
      kinds: [...observed.kinds].sort(),
      platforms: [...observed.platforms].sort(),
      source: "auto",
    };
  }
  return {
    kinds: [...(manualOverride.kinds ?? observed.kinds)].sort(),
    platforms: [...(manualOverride.platforms ?? observed.platforms)].sort(),
    source: "manual",
  };
}

export function normalizeObservations(raw: unknown): AssetObservations {
  const base = unknownAsset();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const record = raw as Partial<AssetObservations>;
  return {
    format: record.format ?? base.format,
    evidence: record.evidence ?? base.evidence,
    kinds: Array.isArray(record.kinds) ? record.kinds : [],
    platforms: Array.isArray(record.platforms) ? record.platforms : [],
    inferred_domain_tags: Array.isArray(record.inferred_domain_tags) ? record.inferred_domain_tags : [],
    inferred_role: record.inferred_role ?? null,
  };
}

export function classificationDetail(row: Record<string, unknown> | undefined): AssetClassificationDetail {
  const observations = normalizeObservations(row?.observations_json);
  const manualOverride = normalizeOverride(row?.manual_override_json);
  const rule = Number(row?.rule_revision ?? 0);
  const effective = effectiveSelection(observations, manualOverride);
  const source: AssetClassificationSource =
    row?.source === "manual" || manualOverride !== null ? "manual" : "auto";
  return {
    kinds: effective.kinds,
    platforms: effective.platforms,
    source,
    revision: Number(row?.revision ?? 0),
    rule_revision: rule,
    observations,
    manual_override: manualOverride,
  };
}

export async function readClassification(tx: ISql, versionId: string): Promise<AssetClassificationDetail> {
  const [row] = await tx`SELECT * FROM shared_asset_version_classifications WHERE version_id=${versionId}`;
  return classificationDetail(row);
}

// 写入路径持有逻辑资产行锁，按 revision 做乐观并发控制，防止晚到的自动写入覆盖人工值。
export async function saveClassification(
  tx: ISql,
  versionId: string,
  change: { observed: AssetObservations } | ClassificationUpdate,
  current: AssetClassificationDetail,
): Promise<AssetClassificationDetail> {
  let manualOverride: AssetClassificationOverride = current.manual_override;
  let observations = current.observations;
  let rule = current.rule_revision;

  if ("classification_override" in change) {
    if (change.version_id !== versionId || change.expected_classification_revision !== current.revision) {
      throw new AssetConflict("asset_classification_conflict", { classification_revision: current.revision });
    }
    manualOverride = change.classification_override;
  } else {
    observations = change.observed;
    rule = ASSET_RULE_REVISION;
  }

  const effective = effectiveSelection(observations, manualOverride);
  const [saved] = await tx`
    INSERT INTO shared_asset_version_classifications
      (version_id, rule_revision, revision, source, observations_json, manual_override_json, effective_json)
    VALUES (
      ${versionId}, ${rule}, ${current.revision + 1}, ${effective.source},
      ${tx.json(observations)}, ${manualOverride === null ? null : tx.json(manualOverride)},
      ${tx.json({ kinds: effective.kinds, platforms: effective.platforms })}
    )
    ON CONFLICT (version_id) DO UPDATE SET
      rule_revision = excluded.rule_revision,
      revision = excluded.revision,
      source = excluded.source,
      observations_json = excluded.observations_json,
      manual_override_json = excluded.manual_override_json,
      effective_json = excluded.effective_json,
      updated_at = now()
    WHERE shared_asset_version_classifications.revision = ${current.revision}
    RETURNING *`;
  if (!saved) {
    const latest = await readClassification(tx, versionId);
    throw new AssetConflict("asset_classification_conflict", { classification_revision: latest.revision });
  }
  return classificationDetail(saved);
}
