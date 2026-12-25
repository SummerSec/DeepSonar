import type { ReportCitations } from "@deepsonar/shared-types";
import { ControlInputError } from "./control-input.js";
import type { sql } from "./db.js";
import type { SharedAssetSelection } from "./domains/shared-assets/index.js";
import { SHARED_ASSET_DELIVER_EFFECT_KIND } from "./domains/shared-assets/on-demand-delivery.js";
import { readFrozenReportInput } from "./report-input.js";

type Row = Record<string, unknown>;
type Source = { version_id: string; content_sha256: string; mount_path: string };
export type ReportAssetCitation = {
  section: "technical_context" | "summary";
  version_id: string; content_sha256: string; version: number; scope_type: string; bytes: number; filename: string;
};

/** 先保留报告原有业务输入。单项报告只把预算内的完整来源列为可申报项。 */
export function freezeReportSources(input: object, assets: SharedAssetSelection[], maxChars?: number): string {
  const spacing = maxChars ? undefined : 2;
  const base = JSON.stringify(input, null, spacing);
  if (!assets.length) return base;
  const sources: Source[] = [];
  const snapshot = { ...input, shared_asset_sources: sources, shared_asset_sources_omitted: assets.length };
  let remaining = (maxChars ?? Infinity) - JSON.stringify(snapshot, null, spacing).length;
  if (remaining < 0) return base;
  for (const { version_id, sha256, mount_path } of assets) {
    const source = { version_id, content_sha256: sha256, mount_path };
    const size = JSON.stringify(source).length + (sources.length ? 1 : 0);
    if (size > remaining) continue;
    remaining -= size;
    sources.push(source);
    snapshot.shared_asset_sources_omitted--;
  }
  return JSON.stringify(snapshot, null, spacing);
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
  const [report] = payload.kind === "finding_report"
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
  const selected = (job.agent_snapshot_json as { shared_assets?: SharedAssetSelection[] }).shared_assets ?? [];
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
           (a.scope_type='project' OR (a.scope_type='finding' AND a.finding_id=${job.finding_id}))))`;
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
