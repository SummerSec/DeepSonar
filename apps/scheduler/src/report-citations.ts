import type { ReportCitations } from "@deepsonar/shared-types";
import { ControlInputError } from "./control-input.js";
import type { sql } from "./db.js";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";
import {
  buildCompactSnapshotSharedAssets,
  computeFrozenCatalogRevision,
  hydrateSnapshotSharedAssets,
  upsertSharedAssetFrozenCatalog,
} from "./domains/shared-assets/frozen-catalog-store.js";
import type { SharedAssetSelection } from "./domains/shared-assets/index.js";
import { SHARED_ASSET_DELIVER_EFFECT_KIND } from "./domains/shared-assets/on-demand-delivery.js";
import { readFrozenReportInput } from "./report-input.js";

type Row = Record<string, unknown>;
type Source = { version_id: string; content_sha256: string; mount_path: string };
export type ReportAssetCitation = {
  section: "technical_context" | "summary";
  version_id: string; content_sha256: string; version: number; scope_type: string; bytes: number; filename: string;
};

export interface FreezeReportSourcesOptions {
  maxChars?: number;
  maxFiles?: number;
  maxBytes?: number;
  maxFileBytes?: number;
  requiredVersionIds?: ReadonlySet<string>;
  publishedVersionIds?: ReadonlySet<string>;
}

/**
 * #1854：渲染必需共享资产缺失时的强制披露提示，插入报告可信区顶部。
 */
export function renderRequiredSharedAssetsIncompleteBanner(input: {
  shared_asset_sources_required_omitted?: number;
  shared_asset_evidence_incomplete?: boolean;
}): string {
  const rawOmitted = input.shared_asset_sources_required_omitted;
  const omittedCount =
    typeof rawOmitted === "number" && Number.isFinite(rawOmitted) && rawOmitted > 0
      ? Math.trunc(rawOmitted)
      : 0;
  if (omittedCount === 0 && input.shared_asset_evidence_incomplete !== true) return "";
  const countText = omittedCount > 0 ? `${omittedCount} 份` : "至少 1 份";
  return [
    "## 证据完整性声明",
    "",
    `> **必需材料缺失**：本报告生成时有 ${countText}必需共享资产未纳入冻结来源（\`shared_asset_evidence_incomplete=true\`）。当前报告依据不完整，仅供受限参考，请核对原始冻结材料后再作正式处置。`,
  ].join("\n");
}

/**
 * 先保留报告原有业务输入，再按 ADR-0033 §6.1 分层装入冻结共享资产来源：
 * - Tier 1（必需来源：`scope === "finding"` 或明确 `requiredVersionIds`）优先装入，
 *   不受交付文件数/字节上限静默裁剪（超限时留待准备阶段 fail closed）。
 * - Tier 2（画布发布来源）优先于 Tier 3（其余补充关联来源），
 *   两者均严格受字符预算、文件数、单文件字节与累计字节上限约束。
 */
export function freezeReportSources(
  input: object,
  assets: SharedAssetSelection[],
  options: FreezeReportSourcesOptions = {},
): string {
  const { maxChars } = options;
  const spacing = maxChars ? undefined : 2;
  const base = JSON.stringify(input, null, spacing);
  if (!assets.length) return base;

  const requiredAssets: SharedAssetSelection[] = [];
  const publishedAssets: SharedAssetSelection[] = [];
  const supplementalAssets: SharedAssetSelection[] = [];
  for (const asset of assets) {
    if (asset.scope === "finding" || options.requiredVersionIds?.has(asset.version_id)) {
      requiredAssets.push(asset);
    } else if (options.publishedVersionIds?.has(asset.version_id)) {
      publishedAssets.push(asset);
    } else {
      supplementalAssets.push(asset);
    }
  }

  const maxFiles = options.maxFiles ?? Infinity;
  const maxBytes = options.maxBytes ?? Infinity;
  const maxFileBytes = options.maxFileBytes ?? Infinity;

  const sources: Source[] = [];
  const snapshot: Record<string, unknown> = {
    ...input,
    shared_asset_sources: sources,
    shared_asset_sources_omitted: assets.length,
  };
  const limit = maxChars ?? Infinity;
  let remainingChars = limit - JSON.stringify(snapshot, null, spacing).length;

  let usedFiles = 0;
  let usedBytes = 0;
  let requiredOmitted = 0;

  if (requiredAssets.length > 0) {
    if (remainingChars < 0) {
      requiredOmitted = requiredAssets.length;
    } else {
      for (const asset of requiredAssets) {
        const source: Source = {
          version_id: asset.version_id,
          content_sha256: asset.sha256,
          mount_path: asset.mount_path,
        };
        const size = JSON.stringify(source).length + (sources.length ? 1 : 0);
        if (size > remainingChars) {
          requiredOmitted += 1;
          continue;
        }
        remainingChars -= size;
        usedFiles += 1;
        usedBytes += asset.bytes;
        sources.push(source);
        snapshot.shared_asset_sources_omitted = Number(snapshot.shared_asset_sources_omitted) - 1;
      }
    }

    if (requiredOmitted > 0) {
      const rawLimitations = (input as { limitations?: unknown }).limitations;
      const baseLimitations = Array.isArray(rawLimitations) ? [...rawLimitations] : null;
      const applyRequiredIncomplete = () => {
        snapshot.shared_asset_sources_required_omitted = requiredOmitted;
        snapshot.shared_asset_evidence_incomplete = true;
        if (baseLimitations) {
          snapshot.limitations = [...baseLimitations, `required_shared_assets_omitted:${requiredOmitted}`];
        }
      };
      applyRequiredIncomplete();
      while (
        maxChars !== undefined &&
        JSON.stringify(snapshot, null, spacing).length > maxChars &&
        sources.length > 0
      ) {
        sources.pop();
        snapshot.shared_asset_sources_omitted = Number(snapshot.shared_asset_sources_omitted) + 1;
        requiredOmitted += 1;
        applyRequiredIncomplete();
      }
      if (maxChars !== undefined && JSON.stringify(snapshot, null, spacing).length > maxChars) {
        throw new Error(
          "report_required_shared_assets_budget_exceeded: 字符预算不足以保留必需共享资产及其缺失标记",
        );
      }
      return JSON.stringify(snapshot, null, spacing);
    }
    remainingChars = limit - JSON.stringify(snapshot, null, spacing).length;
  } else if (remainingChars < 0) {
    return base;
  }

  const appendOptionalSource = (asset: SharedAssetSelection): void => {
    if (usedFiles + 1 > maxFiles) return;
    if (asset.bytes > maxFileBytes) return;
    if (usedBytes + asset.bytes > maxBytes) return;
    const source: Source = {
      version_id: asset.version_id,
      content_sha256: asset.sha256,
      mount_path: asset.mount_path,
    };
    const size = JSON.stringify(source).length + (sources.length ? 1 : 0);
    if (size > remainingChars) return;
    remainingChars -= size;
    usedFiles += 1;
    usedBytes += asset.bytes;
    sources.push(source);
    snapshot.shared_asset_sources_omitted = Number(snapshot.shared_asset_sources_omitted) - 1;
  };

  for (const asset of publishedAssets) appendOptionalSource(asset);
  for (const asset of supplementalAssets) appendOptionalSource(asset);

  return JSON.stringify(snapshot, null, spacing);
}

/**
 * 将报告快照的初始交付标记与最终冻结的 `report_input_json.shared_asset_sources` 对齐，
 * 被预算裁剪的补充候选改为 `candidate`，不再冒充初始交付必需原件。
 */
export function alignReportCandidatesInitialDelivery<
  T extends {
    readonly version_id: string;
    initial_delivery?: boolean;
    delivery_mode?: "delivered" | "candidate";
    selection_basis?: readonly string[];
    selection_reason?: string;
  },
>(
  candidates: readonly T[],
  reportInputJson: string,
): { alignedCandidates: T[]; alignedVersionIds: string[] } {
  const includedIds = new Set<string>();
  try {
    const parsed = JSON.parse(reportInputJson) as { shared_asset_sources?: Array<{ version_id?: unknown }> };
    if (Array.isArray(parsed.shared_asset_sources)) {
      for (const item of parsed.shared_asset_sources) {
        if (typeof item?.version_id === "string" && item.version_id.trim()) {
          includedIds.add(item.version_id.trim());
        }
      }
    }
  } catch {
    return {
      alignedCandidates: [...candidates],
      alignedVersionIds: candidates.filter((a) => a.initial_delivery === true).map((a) => a.version_id),
    };
  }

  const alignedVersionIds: string[] = [];
  const alignedCandidates = candidates.map((asset) => {
    const included = includedIds.has(asset.version_id);
    if (included) {
      alignedVersionIds.push(asset.version_id);
      return {
        ...asset,
        initial_delivery: true,
        delivery_mode: "delivered" as const,
      };
    }
    const nextBasis = Array.isArray(asset.selection_basis)
      ? asset.selection_basis.filter((basis) => basis !== "report_bound_source")
      : undefined;
    const normalizedBasis = nextBasis ? (nextBasis.length > 0 ? nextBasis : ["scope_candidate"]) : undefined;
    const nextReason = asset.selection_reason === "report_bound_source"
      ? "scope_candidate"
      : asset.selection_reason;
    return {
      ...asset,
      initial_delivery: false,
      delivery_mode: "candidate" as const,
      ...(normalizedBasis !== undefined ? { selection_basis: normalizedBasis } : {}),
      ...(nextReason !== undefined ? { selection_reason: nextReason } : {}),
    };
  });
  return { alignedCandidates, alignedVersionIds };
}

export function alignReportSnapshotInitialDelivery(
  snapshot: AgentRuntimeSnapshot,
  reportInputJson: string,
): AgentRuntimeSnapshot {
  const candidates = Array.isArray(snapshot.shared_assets) ? snapshot.shared_assets : [];
  if (candidates.length === 0) return snapshot;

  const { alignedCandidates, alignedVersionIds } = alignReportCandidatesInitialDelivery(candidates, reportInputJson);
  return {
    ...snapshot,
    shared_assets: alignedCandidates,
    ...(snapshot.shared_assets_catalog_summary
      ? {
          shared_assets_catalog_summary: {
            ...snapshot.shared_assets_catalog_summary,
            initial_delivery_count: alignedVersionIds.length,
          },
        }
      : {}),
    ...(snapshot.shared_assets_policy
      ? {
          shared_assets_policy: {
            ...snapshot.shared_assets_policy,
            initial_delivery_version_ids: alignedVersionIds,
          },
        }
      : {}),
  };
}

export type ResolvedFrozenCatalog = { revision: string; assets: readonly SharedAssetSelection[] };

export async function persistResolvedFrozenCatalog(
  db: typeof sql,
  projectId: string,
  catalog: ResolvedFrozenCatalog | null | undefined,
): Promise<void> {
  if (catalog && catalog.revision && catalog.assets.length > 0) {
    await upsertSharedAssetFrozenCatalog(db, projectId, catalog.revision, catalog.assets);
  }
}

export async function alignFrozenReportCatalogSnapshot<T extends AgentRuntimeSnapshot>(
  db: typeof sql,
  projectId: string,
  runtimeSnapshot: T,
  candidateAssets: readonly SharedAssetSelection[],
  reportInputJson: string,
  options?: {
    persistFrozenCatalog?: boolean;
    onFrozenCatalogResolved?: (catalog: ResolvedFrozenCatalog) => void;
  },
): Promise<T> {
  if (candidateAssets.length === 0) return runtimeSnapshot;
  const { alignedCandidates, alignedVersionIds } = alignReportCandidatesInitialDelivery(candidateAssets, reportInputJson);
  const unchanged = alignedCandidates.every((aligned, idx) => {
    const orig = candidateAssets[idx];
    return Boolean(orig)
      && Boolean(aligned.initial_delivery) === Boolean(orig.initial_delivery)
      && (aligned.delivery_mode ?? "candidate") === (orig.delivery_mode ?? "candidate")
      && (aligned.selection_reason ?? "") === (orig.selection_reason ?? "")
      && JSON.stringify(aligned.selection_basis ?? []) === JSON.stringify(orig.selection_basis ?? []);
  });
  if (unchanged) {
    const currentRevision = runtimeSnapshot.shared_assets_catalog_ref ?? runtimeSnapshot.shared_assets_revision ?? "";
    if (currentRevision) {
      options?.onFrozenCatalogResolved?.({ revision: currentRevision, assets: candidateAssets });
    }
    return runtimeSnapshot;
  }
  const baseRevision = runtimeSnapshot.shared_assets_revision ?? "";
  const effectiveRevision = baseRevision
    ? computeFrozenCatalogRevision(baseRevision, alignedCandidates)
    : baseRevision;
  if (effectiveRevision) {
    if (options?.persistFrozenCatalog !== false) {
      await upsertSharedAssetFrozenCatalog(db, projectId, effectiveRevision, alignedCandidates);
    }
    options?.onFrozenCatalogResolved?.({ revision: effectiveRevision, assets: alignedCandidates });
  }
  const { compactAssets, catalogRef, catalogSummary } = buildCompactSnapshotSharedAssets(alignedCandidates, effectiveRevision);
  return {
    ...runtimeSnapshot,
    shared_assets: compactAssets,
    shared_assets_revision: effectiveRevision || null,
    shared_assets_catalog_ref: catalogRef,
    shared_assets_catalog_summary: catalogSummary,
    ...(runtimeSnapshot.shared_assets_policy
      ? {
          shared_assets_policy: {
            ...runtimeSnapshot.shared_assets_policy,
            initial_delivery_version_ids: alignedVersionIds,
          },
        }
      : {}),
  };
}

function invalid(message: string): never {
  throw new ControlInputError("invalid_done", message, "report_citations");
}

/** 接纳回执前和结算事务中都校验。授权来源只取本次作业、本版报告与本 Attempt 已确认交付的交集。 */
export async function resolveReportCitations(
  db: typeof sql, jobId: string, proposal: ReportCitations, attemptId?: string | null,
): Promise<ReportAssetCitation[]> {
  const [job] = await db`SELECT id, type, canvas_id, project_id, finding_id, payload_json, agent_snapshot_json
    FROM jobs WHERE id=${jobId}`;
  if (!job || job.type !== "report") invalid("仅报告作业可提交 report_citations，请移除此字段。");
  const payload = job.payload_json as Row;
  if (proposal.report_version !== payload.report_version) invalid("报告版本不符，请使用本次报告作业的 report_version。");
  const ids = proposal.assets.map(item => item.version_id);
  if (new Set(ids).size !== ids.length) invalid("同一版本只能引用一次，请删除重复的 version_id。");
  const isFindingReport = payload.kind === "finding_report";
  const [report] = isFindingReport
    ? await db`SELECT input_uri,input_sha256,version FROM finding_reports
        WHERE report_job_id=${jobId} AND project_id=${job.project_id} AND canvas_id=${job.canvas_id}
          AND finding_id=${job.finding_id} AND id=${payload.finding_report_id as string} AND version=${proposal.report_version}
          AND status IN ('pending','generating')`
    : await db`SELECT input_uri,input_sha256,version FROM task_reports
        WHERE report_job_id=${jobId} AND project_id=${job.project_id} AND canvas_id=${job.canvas_id}
          AND version=${proposal.report_version} AND status IN ('pending','generating')`;
  if (!report) throw new Error("报告作业与冻结版本不一致，无法确认引用。");
  const frozen = JSON.parse(readFrozenReportInput(job, {
    input_uri: report.input_uri, input_sha256: report.input_sha256, version: report.version,
  }).toString("utf8")) as { shared_asset_sources?: Source[] };
  const sources = new Map(frozen.shared_asset_sources?.map(s => [s.version_id, s]));
  for (const [i, item] of proposal.assets.entries()) {
    if (sources.get(item.version_id)?.content_sha256 !== item.content_sha256) {
      invalid(`assets[${i}] 不在本版冻结来源中或校验值不符。请按 shared_asset_sources 成对填写 version_id 和 content_sha256，无引用时省略 report_citations。`);
    }
  }
  const selected = await hydrateSnapshotSharedAssets(
    db,
    String(job.project_id),
    job.agent_snapshot_json as { shared_assets?: SharedAssetSelection[]; shared_assets_catalog_ref?: string | null },
  ) as SharedAssetSelection[];
  const resolvedAttemptId = attemptId
    ?? (await db`SELECT id FROM job_attempts WHERE job_id=${jobId} ORDER BY CASE WHEN status='active' THEN 0 ELSE 1 END, attempt_no DESC LIMIT 1`)[0]?.id as string | undefined;
  if (!resolvedAttemptId) invalid("当前报告作业缺少活动或历史 Attempt 交付证据，禁止提交 report_citations。");
  const deliveredRows = ids.length
    ? await db`
        SELECT resource_identity_json->>'version_id' AS version_id,
               resource_identity_json->>'content_sha256' AS content_sha256,
               COALESCE(settlement_json->>'read_path', resource_identity_json->>'mount_path') AS read_path
          FROM job_attempt_effects
         WHERE job_id = ${jobId}
           AND attempt_id = ${resolvedAttemptId}
           AND effect_kind = ${SHARED_ASSET_DELIVER_EFFECT_KIND}
           AND status = 'settled'
           AND settlement_json->>'outcome' = 'delivered'
           AND settlement_json->'external_effect' IS DISTINCT FROM 'false'::jsonb
           AND resource_identity_json->>'version_id' = ANY(${ids}::text[])`
    : [];
  const deliveredByVersion = new Map(
    deliveredRows.map((row) => [
      String(row.version_id),
      { content_sha256: String(row.content_sha256 ?? ""), read_path: String(row.read_path ?? "") },
    ]),
  );
  for (const [i, item] of proposal.assets.entries()) {
    const delivered = deliveredByVersion.get(item.version_id);
    if (!delivered || delivered.content_sha256 !== item.content_sha256) {
      invalid(`assets[${i}] 尚未在本次执行尝试中确认交付，仅允许引用已确认交付的共享资产来源。请移除未交付候选后重试。`);
    }
  }
  const rows = await db`SELECT v.id, v.asset_id, v.version, v.content_sha256, v.bytes, j.mount_path, a.scope_type
    FROM job_shared_asset_versions j JOIN shared_asset_versions v ON v.id=j.version_id AND v.content_sha256=j.content_sha256
    JOIN shared_assets a ON a.id=v.asset_id WHERE j.job_id=${jobId} AND j.version_id=ANY(${ids}::uuid[])
      AND (a.scope_type='platform' OR (a.project_id=${job.project_id} AND
           (a.scope_type='project' OR (a.scope_type='finding' AND ${isFindingReport
             ? db`a.finding_id=${job.finding_id}`
             : db`EXISTS (
               SELECT 1
               FROM findings f
               JOIN jobs fj ON fj.id = f.job_id
               WHERE f.id = a.finding_id
                 AND f.project_id = ${job.project_id}
                 AND fj.canvas_id = ${job.canvas_id}
             )`}))))`;
  return proposal.assets.map(item => {
    const row = rows.find(v => v.id === item.version_id);
    const snapshot = selected.find(v => v.version_id === item.version_id);
    const delivered = deliveredByVersion.get(item.version_id);
    if (!row || !snapshot || !delivered || snapshot.asset_id !== row.asset_id || snapshot.sha256 !== item.content_sha256
      || snapshot.mount_path !== row.mount_path || row.mount_path !== sources.get(item.version_id)?.mount_path
      || delivered.read_path !== row.mount_path
      || row.content_sha256 !== item.content_sha256 || row.version !== snapshot.version || Number(row.bytes) !== snapshot.bytes) {
      throw new Error("报告冻结来源与作业清单不一致，禁止替换为其他版本。");
    }
    return { ...item, scope_type: String(row.scope_type), version: snapshot.version, bytes: snapshot.bytes,
      filename: snapshot.key.split("/").at(-1)! };
  });
}

/** 平台结论模板只渲染技术资料，数值或覆盖回退模板不使用草稿内容。 */
export function deliveredCitations(refs: ReportAssetCitation[] = [], usedDefault: string | null) {
  if (usedDefault === "task_outcome") return refs.filter(ref => ref.section === "technical_context");
  return usedDefault ? [] : refs.filter(ref => ref.section === "summary");
}

/** 可信引用区位于外部正文之前，避免被未闭合的 Markdown 吞掉。 */
export function reportCitationSection(refs: ReportAssetCitation[]): string {
  if (!refs.length) return "";
  const lines = refs.map(ref => {
    const name = ref.filename.replace(/[\x00-\x1f\x7f]/gu, " ").replaceAll("`", "ˋ");
    return "- `" + name + "`" + `（第 ${ref.version} 版） · ${ref.version_id} · SHA-256 ${ref.content_sha256}`;
  });
  return ["## 引用的共享资产", "", ...lines].join("\n");
}

export async function storeReportCitations(
  tx: typeof sql, kind: "task" | "finding", reportId: string, refs: ReportAssetCitation[],
) {
  if (!refs.length) return;
  await tx`INSERT INTO report_asset_citations ${tx(refs.map((ref, position) => ({
    ...ref, position, task_report_id: kind === "task" ? reportId : null, finding_report_id: kind === "finding" ? reportId : null,
  })))}`;
  const versionIds = [...new Set(refs.map((ref) => ref.version_id))];
  const versions = await tx`
    SELECT v.id AS version_id, v.asset_id, a.project_id
      FROM shared_asset_versions v
      JOIN shared_assets a ON a.id = v.asset_id
     WHERE v.id = ANY(${versionIds}::uuid[])`;
  const byVersion = new Map(versions.map((row) => [String(row.version_id), { assetId: String(row.asset_id), projectId: (row.project_id as string | null) ?? null }]));
  for (const ref of refs) {
    const meta = byVersion.get(ref.version_id);
    if (!meta) continue;
    await tx`
      INSERT INTO shared_asset_usages (asset_id, version_id, project_id, kind, result, actor_id, detail_json)
      VALUES (
        ${meta.assetId},
        ${ref.version_id},
        ${meta.projectId},
        'cited',
        'ok',
        'scheduler',
        ${tx.json({ report_kind: kind, report_id: reportId, section: ref.section } as never)}
      )`;
  }
}
