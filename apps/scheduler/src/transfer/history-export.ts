import { createReadStream } from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import type { sql } from "../db.js";
import { MAX_ENTRY, MAX_TOTAL, readBounded, sha256Hex, type PackFile } from "./pack.js";
import { AssetHistory, checkedOriginal, describeHistory, HISTORY_PATH, historyError, referenceKey, type HistoricalReference } from "./history.js";
import type { ModuleKey } from "./modules.js";

type Row = Record<string, unknown>;
type Binding = { id: string; sha: string; scope: string };

export async function exportInstanceId(db: typeof sql) {
  const [row] = await db`SELECT transfer_instance_id FROM global_settings WHERE id='global'`;
  return String(row.transfer_instance_id);
}

/** 交付数据包之前重查当前状态，不把导出时的授权带到下载时。 */
export async function checkOriginalAccess(db: typeof sql, projectId: string, bindings: Binding[]): Promise<void> {
  if (!bindings.length) return;
  const rows = await db`SELECT v.id,v.content_sha256,a.scope_type,p.platform_enabled
    FROM shared_asset_versions v JOIN shared_assets a ON a.id=v.asset_id
    LEFT JOIN shared_asset_project_policies p ON p.project_id=${projectId}
    WHERE v.id=ANY(${bindings.map(x => x.id)}::uuid[]) AND a.status IN ('active','archived')
      AND (a.project_id=${projectId} OR a.scope_type='platform')`;
  const versions = new Map(rows.map(row => [row.id, row]));
  if (bindings.some(b => {
    const row = versions.get(b.id);
    return !row || row.content_sha256 !== b.sha || ((row.scope_type === "platform" || b.scope === "platform") && !row.platform_enabled);
  })) historyError("部分原件当前不可导出，请选择仅保留引用。");
}

export async function collectHistory(
  db: typeof sql, projectId: string, instanceId: string, modules: ModuleKey[], include: boolean, files?: PackFile[],
) {
  const messages = await db`SELECT m.id,m.canvas_id,m.human_node_id,m.target_job_id,m.target_node_id,
      m.target_kind,m.body,COALESCE(m.import_origin->>'delivery_status',m.delivery_status) AS delivery_status,
      m.planned_at,m.delivered_at,m.acknowledged_at,m.ack_summary
    FROM human_messages m JOIN canvases c ON c.id=m.canvas_id WHERE c.project_id=${projectId} ORDER BY m.id`;
  const reports = await db`SELECT id,canvas_id,NULL::uuid AS finding_id,version,input_sha256,markdown_sha256,
      markdown_uri,sarif_sha256,sarif_uri,created_at,summary_json->'asset_citations_recorded' AS recorded
      FROM task_reports WHERE project_id=${projectId} AND status='succeeded'
    UNION ALL SELECT id,canvas_id,finding_id,version,input_sha256,markdown_sha256,markdown_uri,
      NULL,NULL,created_at,summary_json->'asset_citations_recorded'
      FROM finding_reports WHERE project_id=${projectId} AND status='succeeded' AND ${modules.includes("findings")}
    ORDER BY id`;
  const attachments = await db`SELECT h.*,v.version AS local_version FROM human_message_attachments h
    LEFT JOIN shared_asset_versions v ON h.version_id=v.id
    WHERE h.message_id=ANY(${messages.map(m => m.id)}::uuid[]) ORDER BY h.workspace_path`;
  const citations = await db`SELECT * FROM report_asset_citations
    WHERE task_report_id=ANY(${reports.map(r => r.id)}::uuid[]) OR finding_report_id=ANY(${reports.map(r => r.id)}::uuid[])
    ORDER BY position`;
  const originals = new Map<string, { local: string; ref: HistoricalReference }>();
  function reference(row: Row) {
    const ref = {
      source_instance_id: String(row.source_instance_id ?? instanceId),
      source_project_id: String(row.source_project_id ?? projectId),
      source_version_id: String(row.source_version_id ?? row.version_id),
      version: Number(row.version ?? row.source_version ?? row.local_version),
      scope_type: (row.scope_type ?? "project") as HistoricalReference["scope_type"],
      bytes: Number(row.bytes), content_sha256: String(row.content_sha256),
    };
    if (include) {
      if (!row.version_id) historyError("部分历史记录仅保留引用，无法承诺携带全部原件。请取消携带原件后重试。");
      const key = referenceKey(ref);
      const prior = originals.get(key);
      if (prior && prior.local !== row.version_id) historyError("一个来源版本映射到多个本地原件。");
      originals.set(key, { local: String(row.version_id), ref });
    }
    return { ...ref, filename: row.filename };
  }
  const byOwner = new Map<string, Row[]>();
  for (const row of [...attachments, ...citations]) {
    const key = row.message_id ? "m:"+row.message_id : "r:"+(row.task_report_id ?? row.finding_report_id);
    if (!byOwner.has(key)) byOwner.set(key, []);
    byOwner.get(key)!.push(row);
  }
  const data = AssetHistory.parse({
    instance_id: instanceId, project_id: projectId, mode: include ? "with_originals" : "references_only",
    messages: messages.map(m => ({
      ...m, planned_at: new Date(m.planned_at).toISOString(),
      delivered_at: m.delivered_at ? new Date(m.delivered_at).toISOString() : null,
      acknowledged_at: m.acknowledged_at ? new Date(m.acknowledged_at).toISOString() : null,
      attachments: (byOwner.get("m:"+m.id) ?? []).map(a => ({ ...reference(a), workspace_path: a.workspace_path })),
    })),
    reports: reports.map(({ recorded, markdown_uri: _md, sarif_uri: _sarif, ...report }) => {
      const refs = byOwner.get("r:"+report.id) ?? [];
      if (recorded !== true && refs.length) historyError("报告的引用标记与明细不一致。");
      return { ...report, created_at: new Date(report.created_at).toISOString(),
        citations: recorded === true ? refs.map(c => ({ ...reference(c), section: c.section })) : null };
    }),
    originals: [],
  });
  const bindings = Array.from(originals.values(), ({ local, ref }) => ({ id: local, sha: ref.content_sha256, scope: ref.scope_type }));
  await checkOriginalAccess(db, projectId, bindings);
  let total = files?.reduce((n, f) => n + Buffer.byteLength(f.content), 0) ?? 0;
  if (bindings.length) {
    const rows = await db`SELECT v.id,v.asset_id,v.version,v.bytes,v.content_type,b.blob_uri,b.bytes AS blob_bytes
      FROM shared_asset_versions v JOIN shared_asset_blobs b USING(content_sha256)
      WHERE v.id=ANY(${bindings.map(b => b.id)}::uuid[])`;
    const versions = new Map(rows.map(row => [row.id, row]));
    for (const [key, { local, ref }] of originals) {
      const v = versions.get(local);
      if (!v || v.version !== ref.version || Number(v.bytes) !== ref.bytes || Number(v.blob_bytes) !== ref.bytes) {
        historyError("引用版本与原件元数据不一致。");
      }
      total += ref.bytes;
      if (ref.bytes > MAX_ENTRY || total > MAX_TOTAL) historyError("原件超过数据包限制，请仅导出引用。");
      data.originals.push({ ...ref, asset_id: v.asset_id, content_type: v.content_type });
      if (!files) continue;
      const content = await checkedOriginal(ref, v.blob_uri, "pack");
      files.push({ path: `originals/${key}`, content });
    }
  }
  if (files) {
    for (const r of reports) {
      for (const [suffix, uri, digest] of [["md", r.markdown_uri, r.markdown_sha256], ["sarif.json", r.sarif_uri, r.sarif_sha256]] as const) {
        if (suffix === "sarif.json" && !uri && !digest) continue;
        const root = path.resolve(config.storage.blobDir);
        const source = path.resolve(root, String(uri));
        if (!source.startsWith(root + path.sep)) historyError("报告文件路径不符合存储约定。");
        const content = await readBounded(createReadStream(source), Math.min(MAX_ENTRY, MAX_TOTAL - total))
          .catch(() => historyError("报告原件超过数据包限制或暂时无法读取，未生成数据包。"));
        total += content.length;
        if (sha256Hex(content) !== digest) historyError("报告文件校验不一致，未生成数据包。");
        files.push({ path: `reports/${r.id}.${suffix}`, content });
      }
    }
    files.push({ path: HISTORY_PATH, content: JSON.stringify(data) });
  }
  return { summary: describeHistory(data), bindings };
}
