import { type ISql } from "postgres";
import {
  assetFacets, type AssetClassificationChanges, type AssetClassificationDetail,
  type AssetCorrections, type AssetObservations, type AssetSelections,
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
  classification_changes: AssetClassificationChanges;
};

// 当前规则均未通过独立质量验收。自动值只进入建议，人工添加值才进入精确结果。
export function effectiveSelection(
  observed: AssetObservations, corrections: AssetCorrections, rule = ASSET_RULE_REVISION,
): AssetSelections & {
  suggestions: AssetSelections;
} {
  const suggest = <T extends string>(values: T[], delta?: { add: T[]; remove: T[] }) =>
    rule < ASSET_RULE_REVISION ? [] : values.filter((v) => !delta?.remove.includes(v) && !delta?.add.includes(v));
  return {
    domains: [...(corrections.domains?.add ?? [])].sort(),
    kinds: [...(corrections.kinds?.add ?? [])].sort(),
    platforms: [...(corrections.platforms?.add ?? [])].sort(),
    suggestions: {
      domains: suggest(observed.domains, corrections.domains),
      kinds: suggest(observed.kinds, corrections.kinds),
      platforms: suggest(observed.platforms, corrections.platforms),
    },
  };
}

export function classificationDetail(row: Record<string, unknown> | undefined): AssetClassificationDetail {
  const observations = (row?.observations_json ?? unknownAsset()) as AssetObservations;
  const corrections = (row?.corrections_json ?? {}) as AssetCorrections;
  const rule = Number(row?.rule_revision ?? 0);
  return {
    ...effectiveSelection(observations, corrections, rule),
    revision: Number(row?.revision ?? 0), pending: rule < ASSET_RULE_REVISION,
    corrected: Object.keys(corrections).length > 0, rule_revision: rule, observations, corrections,
  };
}

export async function readClassification(tx: ISql, versionId: string) {
  const [row] = await tx`SELECT * FROM shared_asset_version_classifications WHERE version_id=${versionId}`;
  return classificationDetail(row);
}

// 三条写入路径都持有逻辑资产行锁。按修订再做条件写，防止晚到的旧计算覆盖人工更正。
export async function saveClassification(
  tx: ISql, versionId: string, change: { observed: AssetObservations | undefined } | ClassificationUpdate,
  current: AssetClassificationDetail,
) {
  const corrections = { ...current.corrections };
  if ("classification_changes" in change) {
    if (change.version_id !== versionId || change.expected_classification_revision !== current.revision) {
      throw new AssetConflict("asset_classification_conflict", { classification_revision: current.revision });
    }
    for (const facet of assetFacets) {
      const value = change.classification_changes[facet];
      if (value === undefined) continue;
      if (!value || (!value.add.length && !value.remove.length)) delete corrections[facet];
      else Object.assign(corrections, { [facet]: value });
    }
  } else if (!current.pending) return current;
  // 新版暂时无法识别时也写入待补算记录，保留规则修订 0，后续更正有明确的并发基线。
  const observed = "observed" in change ? change.observed : undefined;
  const observations = observed ?? current.observations;
  const rule = observed ? ASSET_RULE_REVISION : current.rule_revision;
  const effective = effectiveSelection(observations, corrections, rule);
  const [saved] = await tx`
    INSERT INTO shared_asset_version_classifications
      (version_id,rule_revision,revision,observations_json,corrections_json,effective_json)
    VALUES (${versionId},${rule},${current.revision + 1},${tx.json(observations)},${tx.json(corrections)},${tx.json(effective)})
    ON CONFLICT (version_id) DO UPDATE SET rule_revision=excluded.rule_revision, revision=excluded.revision,
      observations_json=excluded.observations_json, corrections_json=excluded.corrections_json,
      effective_json=excluded.effective_json, updated_at=now()
    WHERE shared_asset_version_classifications.revision=${current.revision}
    RETURNING *`;
  if (!saved) {
    const latest = await readClassification(tx, versionId);
    throw new AssetConflict("asset_classification_conflict", { classification_revision: latest.revision });
  }
  return classificationDetail(saved);
}
