import { z } from "zod";
import { config } from "../config.js";
import { withVerifiedAssetRead } from "../domains/shared-assets/index.js";
import { moduleVersion, type ModuleKey } from "./modules.js";
import { readJsonl, sha256Hex, type OpenedPack } from "./pack.js";

export const HISTORY_PATH = "data/asset-history.json";
const uuid = z.string().uuid();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const timestamp = z.string().datetime({ offset: true });
const canvas = z.string().min(1);
const safeName = z.string().min(1).max(240).regex(/^[^/\\\x00-\x1f\x7f]+$/u);
const identity = z.object({
  source_instance_id: uuid, source_project_id: uuid, source_version_id: uuid,
  version: z.number().int().positive(), content_sha256: hash, bytes: z.number().int().nonnegative().safe(),
  scope_type: z.enum(["project","platform","finding"]),
});
const attachment = identity.extend({
  filename: safeName, scope_type: z.literal("project"),
  workspace_path: z.string().startsWith("/workspace/.deepsonar/inbox/").max(1024).refine(p => !p.split("/").includes("..")),
}).strict();
const citation = identity.extend({
  filename: safeName, section: z.enum(["technical_context","summary"]),
}).strict();
const original = identity.extend({ asset_id: uuid, content_type: z.string().min(1).max(160) }).strict();
const message = z.object({
  id: uuid, canvas_id: canvas, human_node_id: uuid, target_job_id: uuid, target_node_id: uuid.nullable(),
  target_kind: z.enum(["job","hub"]), body: z.string().min(1).max(8000),
  delivery_status: z.enum(["planned","injected","acknowledged","unknown","failed"]),
  planned_at: timestamp, delivered_at: timestamp.nullable(), acknowledged_at: timestamp.nullable(),
  ack_summary: z.string().max(500).nullable(), attachments: z.array(attachment),
}).strict();
const report = z.object({
  id: uuid, canvas_id: canvas, finding_id: uuid.nullable(), version: z.number().int().positive(),
  input_sha256: hash, markdown_sha256: hash, sarif_sha256: hash.nullable(), created_at: timestamp,
  citations: z.array(citation).nullable(),
}).strict();

export const AssetHistory = z.object({
  instance_id: uuid, project_id: uuid, mode: z.enum(["references_only","with_originals"]),
  messages: z.array(message), reports: z.array(report), originals: z.array(original),
}).strict();
export type AssetHistory = z.infer<typeof AssetHistory>;
export type HistoricalReference = z.infer<typeof identity>;

export function referenceKey(ref: HistoricalReference): string {
  return `${ref.source_instance_id}/${ref.source_project_id}/${ref.source_version_id}`;
}

export function describeHistory(data: AssetHistory) {
  return {
    mode: data.mode, messages: data.messages.length, reports: data.reports.length,
    unrecorded_reports: data.reports.filter(r => r.citations === null).length,
    references: data.messages.reduce((n, m) => n + m.attachments.length, 0)
      + data.reports.reduce((n, r) => n + (r.citations?.length ?? 0), 0),
    originals: data.originals.length, original_bytes: data.originals.reduce((n, o) => n + o.bytes, 0),
  };
}
export type HistorySummary = ReturnType<typeof describeHistory>;

export function historyError(message: string): never {
  throw Object.assign(new Error(message), { code: "ASSET_HISTORY_INVALID" });
}

/** 原件逐块比对。打包只保留已承诺的长度，入库复核不再复制正文。 */
export async function checkedOriginal(ref: HistoricalReference, uri: string, operation: "pack" | "verify") {
  let content: Buffer | undefined;
  await withVerifiedAssetRead({
    uri, size: ref.bytes, sha256: ref.content_sha256, operation, signal: new AbortController().signal,
  }, async result => {
    if ("error" in result) {
      if (result.error === "asset_integrity_mismatch") historyError("原件长度或校验值不一致，已停止处理。");
      historyError("原件暂时无法读取，请稍后重试。");
    }
    if ("prefix" in result) content = result.prefix;
  });
  if (!content) historyError("原件校验未完成，已停止处理。");
  return content;
}

function file(pack: OpenedPack, path: string, digest: string, label: string): Buffer {
  const bytes = pack.files.get(path);
  if (!bytes) historyError(`数据包缺少承诺的${label}。请重新导出。`);
  if (sha256Hex(bytes) !== digest) historyError(`${label}的内容校验不一致。请重新导出。`);
  return bytes;
}

function distinct(rows: string[], label: string) {
  if (new Set(rows).size !== rows.length) historyError(`${label}存在重复标识，无法确定版本映射。`);
}

/** 预览与应用都从同一个数据包重验。检查完全部承诺才允许创建项目或写入原件。 */
export function validateHistory(pack: OpenedPack, modules: ModuleKey[]): AssetHistory | undefined {
  const { manifest, files } = pack;
  if (!modules.every(m => manifest.modules.includes(m))) historyError("所选模块不在数据包中。");
  const hasTasks = manifest.modules.includes("tasks");
  const declaration = manifest.asset_history;
  const raw = files.get(HISTORY_PATH);
  if (!hasTasks) {
    if (declaration || raw || modules.includes("findings") || modules.includes("events")
      || [...files.keys()].some(name => /^(originals|reports)\//.test(name))) historyError("历史记录缺少所属任务模块。");
    return;
  }
  if (manifest.compatibility?.module_versions?.tasks !== moduleVersion("tasks") || !declaration || !raw) {
    historyError("任务数据包缺少消息、报告及共享资产范围声明。");
  }
  let body: unknown;
  try { body = JSON.parse(raw.toString("utf8")); }
  catch { historyError("历史记录与引用清单格式无效，无法导入。"); }
  const parsed = AssetHistory.safeParse(body);
  if (!parsed.success) historyError("历史记录、引用或原件元数据不完整。");
  const data = parsed.data;
  if (data.instance_id !== manifest.source.instance_id || data.project_id !== manifest.source.project_id) {
    historyError("来源实例或项目与清单不一致。");
  }
  const summary = describeHistory(data);
  for (const key of Object.keys(summary) as (keyof HistorySummary)[]) {
    if (summary[key] !== declaration[key]) historyError("业务记录、引用或原件数量与清单不一致。");
  }
  const owners = (name: string) => {
    const rows = readJsonl(files, `data/${name}.jsonl`);
    const ids = rows.map(r => String(r.source_id));
    distinct(ids, name);
    return new Map(rows.map(r => [String(r.source_id), r]));
  };
  const canvases = owners("canvases"), jobs = owners("jobs"), nodes = owners("nodes"), findings = owners("findings");
  distinct(data.messages.map(m => m.id), "消息");
  distinct(data.reports.map(r => r.id), "报告");
  distinct(data.reports.map(r => `${r.finding_id ? "finding" : "task"}/${r.finding_id ?? r.canvas_id}/${r.version}`), "报告版本");
  const refs = new Map<string, HistoricalReference>();
  function checkRefs(items: HistoricalReference[]) {
    distinct(items.map(referenceKey), "同一记录的引用");
    for (const item of items) {
      const key = referenceKey(item);
      const known = refs.get(key);
      if (known && !matches(known, item)) historyError("同一来源版本对应多组校验信息。");
      refs.set(key, item);
    }
  }
  for (const m of data.messages) {
    if (!canvases.has(m.canvas_id) || jobs.get(m.target_job_id)?.source_canvas_id !== m.canvas_id
      || nodes.get(m.human_node_id)?.source_canvas_id !== m.canvas_id || nodes.get(m.human_node_id)?.node_type !== "human"
      || (m.target_node_id && nodes.get(m.target_node_id)?.source_canvas_id !== m.canvas_id)
      || (m.delivery_status === "acknowledged") !== Boolean(m.acknowledged_at)) historyError("消息与所属任务或投递记录不一致。");
    checkRefs(m.attachments);
  }
  const paths = new Set<string>();
  for (const r of data.reports) {
    const finding = r.finding_id ? findings.get(r.finding_id) : null;
    if (!canvases.has(r.canvas_id) || (r.finding_id && (!manifest.modules.includes("findings")
      || jobs.get(String(finding?.source_job_id))?.source_canvas_id !== r.canvas_id || r.sarif_sha256))
      || (!r.finding_id && r.citations?.some(c => c.scope_type === "finding"))) historyError("报告版本与所属记录不一致。");
    checkRefs(r.citations ?? []);
    for (const [suffix, digest] of [["md", r.markdown_sha256], ["sarif.json", r.sarif_sha256]] as const) {
      if (!digest) continue;
      const path = `reports/${r.id}.${suffix}`;
      paths.add(path);
      file(pack, path, digest, "报告文件");
    }
  }
  distinct(data.originals.map(referenceKey), "原件");
  distinct(data.originals.map(f => `${f.source_instance_id}/${f.source_project_id}/${f.asset_id}/${f.version}`), "原件版本");
  if (data.originals.length !== (data.mode === "with_originals" ? refs.size : 0)) historyError("承诺的原件与引用清单不一致。");
  if (summary.original_bytes > config.sharedAssets.projectQuotaBytes) historyError("原件总量超过目标项目配额。");
  for (const item of data.originals) {
    const key = referenceKey(item), ref = refs.get(key);
    if (!ref || !matches(ref, item)) historyError("原件与来源版本不一致。");
    const path = `originals/${key}`;
    paths.add(path);
    if (item.bytes > config.sharedAssets.maxFileBytes || file(pack, path, item.content_sha256, "共享资产原件").length !== item.bytes) {
      historyError("共享资产原件长度不一致或超过上限。");
    }
  }
  for (const name of files.keys()) {
    if (/^(originals|reports)\//.test(name) && !paths.has(name)) historyError("存在清单之外的原件或报告。");
  }
  if (!modules.includes("tasks")) {
    if (modules.includes("findings") || modules.includes("events")) historyError("所选记录缺少任务模块。");
    return;
  }
  if (!modules.includes("findings")) {
    data.reports = data.reports.filter(r => !r.finding_id);
    const needed = new Set([...data.messages.flatMap(m => m.attachments), ...data.reports.flatMap(r => r.citations ?? [])].map(referenceKey));
    data.originals = data.originals.filter(o => needed.has(referenceKey(o)));
  }
  return data;
}

function matches(a: HistoricalReference, b: HistoricalReference): boolean {
  return a.content_sha256 === b.content_sha256 && a.version === b.version && a.bytes === b.bytes && a.scope_type === b.scope_type;
}
