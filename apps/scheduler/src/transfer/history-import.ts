import { randomUUID } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";
import { assertSharedAssetBlobUri, getSharedAssetBlobStore, sharedAssetBlobUri } from "../blob-store/index.js";
import type { sql } from "../db.js";
import { lockSharedAssetBlob } from "../domains/shared-assets/blob-gc.js";
import { validateAssetContentType } from "../domains/shared-assets/index.js";
import { checkedOriginal, historyError, referenceKey, type AssetHistory, type HistoricalReference } from "./history.js";
import { type OpenedPack } from "./pack.js";

type Ids = Record<string, string>;
type Owners = { canvases: Ids; jobs: Ids; nodes: Ids; findings: Ids };

/** 每个来源版本都创建独立的本地版本。共享内容只复用已核验字节，不复用访问权限。 */
async function importOriginals(tx: typeof sql, project: string, files: Map<string, Buffer>, data: AssetHistory) {
  const versions = new Map<string, string>();
  const groups = new Map<string, string>();
  if (!data.originals.length) return versions;
  const store = getSharedAssetBlobStore();
  for (const hash of [...new Set(data.originals.map(ref => ref.content_sha256))].sort()) {
    await lockSharedAssetBlob(tx, hash);
  }
  for (const ref of data.originals) {
    const key = referenceKey(ref);
    const content = files.get(`originals/${key}`)!;
    const [registered] = await tx`SELECT blob_uri FROM shared_asset_blobs WHERE content_sha256=${ref.content_sha256}`;
    const uri = registered ? assertSharedAssetBlobUri(registered.blob_uri, ref.content_sha256) : sharedAssetBlobUri(ref.content_sha256);
    const mime = validateAssetContentType(ref.content_type, ref.source_version_id);
    if (!await store.exists(uri)) await store.put(uri, content, { contentType: mime });
    await checkedOriginal(ref, uri, "verify");
    await tx`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
      VALUES (${ref.content_sha256},${ref.bytes},${mime},${uri}) ON CONFLICT (content_sha256) DO NOTHING`;
    const [blob] = await tx`SELECT bytes,blob_uri FROM shared_asset_blobs WHERE content_sha256=${ref.content_sha256}`;
    if (Number(blob.bytes) !== ref.bytes) historyError("目标存储元数据与原件不一致。");
    if (blob.blob_uri !== uri) await checkedOriginal(ref, assertSharedAssetBlobUri(blob.blob_uri, ref.content_sha256), "verify");
    const group = `${ref.source_instance_id}/${ref.source_project_id}/${ref.asset_id}`;
    let asset = groups.get(group);
    if (!asset) {
      asset = randomUUID();
      groups.set(group, asset);
      await tx`INSERT INTO shared_assets(id,scope_type,project_id,logical_key,origin,status,archived_at,current_version)
        VALUES (${asset},'project',${project},${"history/"+asset},'system','archived',now(),${ref.version})`;
    } else {
      await tx`UPDATE shared_assets SET current_version=GREATEST(current_version,${ref.version}) WHERE id=${asset}`;
    }
    const id = randomUUID();
    await tx`INSERT INTO shared_asset_versions(id,asset_id,version,content_sha256,bytes,content_type,origin)
      VALUES (${id},${asset},${ref.version},${ref.content_sha256},${ref.bytes},${mime},'system')`;
    versions.set(key, id);
  }
  return versions;
}

export async function importHistory(
  tx: typeof sql, project: string, pack: OpenedPack, data: AssetHistory, ids: Owners, createdFiles: string[],
) {
  const versions = await importOriginals(tx, project, pack.files, data);
  function mapRef(r: HistoricalReference) {
    const local = versions.get(referenceKey(r));
    if (!local && data.mode === "with_originals") historyError("没有找到承诺的原件映射。");
    return { version_id: local ?? null, source_instance_id: r.source_instance_id, source_project_id: r.source_project_id,
      source_version_id: r.source_version_id, content_sha256: r.content_sha256, bytes: r.bytes };
  }
  const messages: Ids = {}, reports: Ids = {};
  for (const m of data.messages) {
    const id = randomUUID();
    messages[m.id] = id;
    // 导入只保留历史。来源尚未投递的记录不能进入目标的投递队列。
    const origin = { instance_id: data.instance_id, project_id: data.project_id, message_id: m.id, delivery_status: m.delivery_status };
    await tx`INSERT INTO human_messages ${tx({
      id, canvas_id: ids.canvases[m.canvas_id], human_node_id: ids.nodes[m.human_node_id],
      target_kind: m.target_kind, target_job_id: ids.jobs[m.target_job_id],
      target_node_id: m.target_node_id ? ids.nodes[m.target_node_id] : null, body: m.body,
      import_origin: tx.json(origin), delivery_status: m.delivery_status === "planned" ? "unknown" : m.delivery_status,
      planned_at: new Date(m.planned_at), delivered_at: m.delivered_at ? new Date(m.delivered_at) : null,
      acknowledged_at: m.acknowledged_at ? new Date(m.acknowledged_at) : null, ack_summary: m.ack_summary,
      created_at: new Date(m.planned_at),
    })}`;
    if (m.attachments.length) {
      await tx`INSERT INTO human_message_attachments ${tx(m.attachments.map(ref => ({
        ...mapRef(ref), message_id: id, source_version: ref.version, filename: ref.filename, workspace_path: ref.workspace_path,
      })))}`;
    }
  }
  for (const r of data.reports) {
    const id = randomUUID(), canvas = ids.canvases[r.canvas_id];
    const finding = r.finding_id ? ids.findings[r.finding_id] : null;
    if (!canvas || (r.finding_id && !finding)) historyError("无法将原报告映射到导入的任务或单项记录。");
    reports[r.id] = id;
    const dir = path.posix.join(finding ? "finding-reports" : "reports", finding ?? canvas, "v"+r.version);
    async function copy(suffix: string) {
      const uri = path.posix.join(dir, "report."+suffix);
      const target = path.join(config.storage.blobDir, uri);
      try {
        await mkdir(path.dirname(target), { recursive: true });
        const file = await open(target, "wx", 0o600);
        // 独占创建成功才归本次导入所有。写入中途失败时也必须回收。
        createdFiles.push(target);
        try {
          await file.writeFile(pack.files.get(`reports/${r.id}.${suffix}`)!);
        } finally {
          await file.close();
        }
        return uri;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "REPORT_WRITE_FAILED";
        const message = code === "ENOSPC" ? "存储空间不足，无法写入报告。请释放空间后重试。"
          : code === "EEXIST" ? "报告文件已存在，已停止导入，原文件未被覆盖。"
          : "报告写入失败，请检查目标存储后重试。";
        throw Object.assign(new Error(message), { code });
      }
    }
    const summary = { asset_citations_recorded: r.citations !== null, import_origin: {
      instance_id: data.instance_id, project_id: data.project_id, report_id: r.id,
    }};
    const row = { id, project_id: project, canvas_id: canvas, version: r.version, status: "succeeded",
      input_uri: "archive:sha256:"+r.input_sha256, input_sha256: r.input_sha256, summary_json: tx.json(summary),
      markdown_uri: await copy("md"), markdown_sha256: r.markdown_sha256, created_at: new Date(r.created_at) };
    if (finding) {
      await tx`INSERT INTO finding_reports ${tx({ ...row, finding_id: finding })}`;
    } else {
      await tx`INSERT INTO task_reports ${tx({ ...row, sarif_uri: r.sarif_sha256 ? await copy("sarif.json") : null,
        sarif_sha256: r.sarif_sha256 })}`;
    }
    if (r.citations?.length) {
      await tx`INSERT INTO report_asset_citations ${tx(r.citations.map((ref, position) => ({
        ...mapRef(ref), task_report_id: finding ? null : id, finding_report_id: finding ? id : null,
        section: ref.section, position, version: ref.version, filename: ref.filename, scope_type: ref.scope_type,
      })))}`;
    }
  }
  return { messages, reports, versions: Object.fromEntries(versions) };
}
