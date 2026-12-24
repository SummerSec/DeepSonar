import type { AssetObservations } from "@deepsonar/shared-types";
import JSZip from "jszip";
import type { DefaultTreeAdapterTypes } from "parse5";
import { parentPort, workerData } from "node:worker_threads";
import { constants as zlibConstants, createGunzip } from "node:zlib";

export const ruleModule = new URL(import.meta.url);
const MAX_ARCHIVE_ENTRIES = 256;
const MAX_GZIP_PROBE_INPUT_BYTES = 16 * 1024;
const TAR_HEADER_BYTES = 512;
const RESERVED_MANIFEST_KEYS = [
  "openapi", "swagger", "profile", "schema", "path", "resourceLogs",
  "expo", "$schema", "@context", "AWSTemplateFormatVersion", "apiVersion", "start_url", "display",
] as const;
const RESULT_COLLECTION_KEYS = [
  "results", "findings", "cases", "tests", "checks", "records", "items", "entries", "samples", "events",
] as const;
const RESULT_COUNTER_KEYS = ["total", "passed", "failed", "errors", "skipped", "count"] as const;

export function unknownAsset(): AssetObservations {
  return { format: "unknown", evidence: "unknown", domains: [], kinds: [], platforms: [] };
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// 只认清单明示的目标。不从默认值、关联应用、运行环境或文件名补全其他平台。
function expoTargets(value: unknown): AssetObservations | undefined {
  if (!object(value) || !nonempty(value.name) || !nonempty(value.slug) || !/^[\w-]+$/.test(value.slug)) return;
  const targets = value.platforms;
  if (!Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length ||
      !targets.every((item) => item === "web" || item === "android" || item === "ios")) return;
  const result: AssetObservations = { ...unknownAsset(), format: "json", evidence: "expo_config", kinds: ["config"] };
  if (targets.includes("web")) result.domains.push("web");
  if (targets.includes("android")) result.platforms.push("android");
  if (targets.includes("ios")) result.platforms.push("ios");
  if (result.platforms.length) result.domains.push("mobile");
  return result;
}

const desktopBundles = new Map<string, "windows" | "macos" | "linux">([
  ["msi", "windows"], ["nsis", "windows"], ["app", "macos"], ["dmg", "macos"],
  ["deb", "linux"], ["rpm", "linux"], ["appimage", "linux"], ["pacman", "linux"],
]);

function desktopTargets(value: Record<string, unknown>): AssetObservations | undefined {
  if (typeof value.$schema !== "string" || !/^https:\/\/schema\.tauri\.app\/config\/2(?:\.\d+\.\d+)?$/.test(value.$schema) ||
      !nonempty(value.identifier) || value.identifier === "com.tauri.dev" ||
      !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(value.identifier) ||
      !object(value.app) || !Array.isArray(value.app.windows) ||
      !value.app.windows.some((item) => object(item) && nonempty(item.title) && item.create !== false) ||
      !object(value.bundle) || value.bundle.active !== true) return;
  const targets = value.bundle.targets;
  if (!Array.isArray(targets) || !targets.length || !targets.every((item) => desktopBundles.has(item))) return;
  const platforms = [...new Set(targets.map((item) => desktopBundles.get(item)!))];
  return { format: "json", evidence: "tauri_config", kinds: ["config"], domains: ["desktop"], platforms };
}

// 只识别带完整内联记录的表格，绝不跟随数据地址。日志必须逐组、逐条满足同一结构。
function inlineTable(value: Record<string, unknown>) {
  if (value.profile !== "tabular-data-resource" || !nonempty(value.name) || "path" in value ||
      !object(value.schema) || !Array.isArray(value.schema.fields) || !value.schema.fields.length ||
      !Array.isArray(value.data) || !value.data.length) return false;
  const names = value.schema.fields.map((field) => object(field) ? field.name : undefined);
  if (!names.every(nonempty) || new Set(names).size !== names.length) return false;
  return value.data.every((row) => object(row) && Object.keys(row).length === names.length &&
    names.every((key) => Object.hasOwn(row, key)));
}

function logGroups(groups: unknown) {
  return Array.isArray(groups) && groups.length > 0 && groups.every((group) =>
    object(group) && Array.isArray(group.scopeLogs) && group.scopeLogs.length > 0 &&
    group.scopeLogs.every((scope) => object(scope) && Array.isArray(scope.logRecords) && scope.logRecords.length > 0 &&
      scope.logRecords.every((record) => object(record) &&
        typeof record.timeUnixNano === "string" && /^[1-9]\d{0,19}$/.test(record.timeUnixNano) &&
        BigInt(record.timeUnixNano) <= 0xffff_ffff_ffff_ffffn &&
        typeof record.severityNumber === "number" && Number.isInteger(record.severityNumber) &&
        record.severityNumber >= 1 && record.severityNumber <= 24 &&
        object(record.body) && nonempty(record.body.stringValue))));
}

function homogeneousRecordArray(value: unknown, minLength = 2): boolean {
  if (!Array.isArray(value) || value.length < minLength) return false;
  const first = value[0];
  if (!object(first) || "path" in first || "$ref" in first) return false;
  const keys = Object.keys(first);
  if (keys.length < 2 || !keys.every(nonempty)) return false;
  return value.every((row) => object(row) && !("path" in row) && !("$ref" in row) &&
    Object.keys(row).length === keys.length && keys.every((key) => Object.hasOwn(row, key)));
}

function sarifReport(value: Record<string, unknown>): boolean {
  return value.version === "2.1.0" && Array.isArray(value.runs) && value.runs.length > 0 &&
    value.runs.every((run) => object(run) && object(run.tool) && object(run.tool.driver) &&
      nonempty(run.tool.driver.name) && Array.isArray(run.results));
}

function structuredJsonDataset(value: Record<string, unknown>): boolean {
  if (RESERVED_MANIFEST_KEYS.some((key) => key in value)) return false;
  if (RESULT_COLLECTION_KEYS.some((key) => homogeneousRecordArray(value[key], 2))) return true;
  const counterContainer = object(value.summary) ? value.summary : value;
  const counters = RESULT_COUNTER_KEYS.filter((key) => {
    const num = counterContainer[key];
    return typeof num === "number" && Number.isInteger(num) && num >= 0;
  }).length;
  if (counters < 2) return false;
  return RESULT_COLLECTION_KEYS.some((key) => {
    const arr = value[key];
    return Array.isArray(arr) && arr.length >= 1 && arr.every((item) =>
      object(item) && !("path" in item) && !("$ref" in item) && Object.keys(item).length >= 2);
  });
}

function inspectMapping(value: unknown, format: "json" | "yaml"): AssetObservations {
  const result: AssetObservations = { ...unknownAsset(), format };
  if (!object(value)) return result;
  const matches: AssetObservations[] = [];
  if (((typeof value.openapi === "string" && /^3\.\d+\.\d+$/.test(value.openapi)) || value.swagger === "2.0") &&
      object(value.info) && nonempty(value.info.title) && nonempty(value.info.version) && object(value.paths)) {
    matches.push({ ...result, evidence: "openapi", kinds: ["api"] });
  }
  if (format === "json" && (nonempty(value.name) || nonempty(value.short_name)) && nonempty(value.start_url) &&
      /^(?:\/|\.\/|https?:\/\/)/.test(value.start_url) && typeof value.display === "string" &&
      ["fullscreen", "standalone", "minimal-ui", "browser"].includes(value.display)) {
    matches.push({ ...result, evidence: "web_manifest", kinds: ["config"], domains: ["web"] });
  }
  const ctx = value["@context"];
  const contexts = Array.isArray(ctx) ? ctx : [ctx];
  if (format === "json" && contexts.some((c) => c === "https://www.w3.org/2019/wot/td/v1" || c === "https://www.w3.org/2022/wot/td/v1.1") &&
      nonempty(value.title) && (object(value.properties) || object(value.actions) || object(value.events))) {
    matches.push({ ...result, evidence: "thing_description", kinds: ["config"], domains: ["iot"] });
  }
  if (value.AWSTemplateFormatVersion === "2010-09-09" && object(value.Resources) &&
      Object.values(value.Resources).some((r) => object(r) && nonempty(r.Type) && r.Type.startsWith("AWS::"))) {
    matches.push({ ...result, evidence: "cloud_template", kinds: ["config"], domains: ["cloud"] });
  }
  if (value.apiVersion === "v1" && value.kind === "Service" && object(value.metadata) && nonempty(value.metadata.name) &&
      object(value.spec) && Array.isArray(value.spec.ports) && value.spec.ports.some((p) => object(p) && typeof p.port === "number" &&
        Number.isInteger(p.port) && p.port >= 1 && p.port <= 65535)) {
    matches.push({ ...result, evidence: "service", kinds: ["config"], domains: ["server"] });
  }
  if (format === "json") {
    const expo = expoTargets(value.expo);
    const desktop = desktopTargets(value);
    if (expo) matches.push(expo);
    if (desktop) matches.push(desktop);
    if (inlineTable(value)) matches.push({ ...result, evidence: "tabular_data", kinds: ["dataset"] });
    if (sarifReport(value)) matches.push({ ...result, evidence: "sarif_report", kinds: ["dataset"] });
    if (logGroups(value.resourceLogs)) matches.push({ ...result, evidence: "otlp_logs", kinds: ["log"] });
  }
  if (matches.length > 1) return { ...result, evidence: "conflict" };
  if (matches.length === 1) return matches[0]!;
  if (format === "json" && structuredJsonDataset(value)) {
    return { ...result, evidence: "json_records", kinds: ["dataset"] };
  }
  return result;
}

async function inspectJson(text: string, bare: AssetObservations): Promise<AssetObservations> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return bare; }
  const json: AssetObservations = { ...bare, format: "json" };
  if (!object(value) && !Array.isArray(value)) return json;
  // JSON.parse 会覆盖前面出现的同名字段。复用清单解析器检查原文，包括转义后同名的键。
  const { parseDocument } = await import("yaml");
  try {
    const doc = parseDocument(text, { schema: "json", uniqueKeys: true, merge: false, prettyErrors: false });
    if (doc.errors.some((err) => err.code === "DUPLICATE_KEY")) return { ...json, evidence: "conflict" };
    if (doc.errors.length || doc.warnings.length) return json;
  } catch { return json; }
  if (Array.isArray(value)) {
    return homogeneousRecordArray(value, 2) ? { ...json, evidence: "json_records", kinds: ["dataset"] } : json;
  }
  return inspectMapping(value, "json");
}

// YAML 只接受单份可识别的清单。重复键、别名、未知标签与多文档均不参与判断。
async function inspectYaml(text: string): Promise<AssetObservations | undefined> {
  const { parseDocument } = await import("yaml");
  try {
    const doc = parseDocument(text, { schema: "core", uniqueKeys: true, merge: false, prettyErrors: false });
    if (doc.errors.length || doc.warnings.length) return;
    const mapping = doc.toJS({ maxAliasCount: 0 });
    if (object(mapping)) return inspectMapping(mapping, "yaml");
  } catch {
    // 整份文本可能是包含 YAML 示例的说明，交给后续文本规则判断。
    return;
  }
}

function isValidTarHeader(block: Buffer): boolean {
  if (block.length < TAR_HEADER_BYTES || block[0] === 0) return false;
  const magic = block.subarray(257, 263).toString("latin1");
  if (magic !== "ustar\0" && magic !== "ustar ") return false;
  const rawChecksum = block.subarray(148, 156).toString("latin1").replace(/\0.*$/, "").trim();
  if (!/^[0-7]{1,7}$/.test(rawChecksum)) return false;
  const expected = Number.parseInt(rawChecksum, 8);
  let sum = 0;
  for (let i = 0; i < TAR_HEADER_BYTES; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  }
  return sum === expected;
}

// 仅做有界头部解压探测（最多读入 16 KiB、最多输出 512 B 核验 tar 头），不展开条目或递归解压。
async function inspectGzip(bytes: Buffer): Promise<AssetObservations | undefined> {
  if (bytes.length < 10 || bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 0x08 || (bytes[3]! & 0xe0) !== 0) {
    return;
  }
  const probe = await new Promise<Buffer | undefined>((resolve) => {
    let settled = false;
    let total = 0;
    const chunks: Buffer[] = [];
    const finish = (value: Buffer | undefined) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const gunzip = createGunzip({ chunkSize: 1024, flush: zlibConstants.Z_SYNC_FLUSH });
    gunzip.on("data", (chunk: Buffer) => {
      if (settled) return;
      const take = chunk.subarray(0, Math.max(0, TAR_HEADER_BYTES - total));
      if (take.length) {
        chunks.push(Buffer.from(take));
        total += take.length;
      }
      if (total >= TAR_HEADER_BYTES) {
        finish(Buffer.concat(chunks));
        gunzip.destroy();
      }
    });
    gunzip.on("end", () => finish(Buffer.concat(chunks)));
    gunzip.on("error", () => finish(undefined));
    const slice = bytes.subarray(0, Math.min(bytes.length, MAX_GZIP_PROBE_INPUT_BYTES));
    const step = 2048;
    for (let offset = 0; offset < slice.length && !settled; offset += step) {
      gunzip.write(slice.subarray(offset, Math.min(slice.length, offset + step)));
    }
    if (!settled) gunzip.end();
  });
  if (!probe || probe.length === 0) return;
  return probe.length >= TAR_HEADER_BYTES && isValidTarHeader(probe)
    ? { ...unknownAsset(), format: "gzip", evidence: "tar_archive" }
    : { ...unknownAsset(), format: "gzip", evidence: "archive" };
}

function isValidZipLocalHeader(bytes: Buffer): boolean {
  if (bytes.length < 30 || bytes.readUInt32LE(0) !== 0x04034b50) return false;
  const version = bytes.readUInt16LE(4);
  const method = bytes.readUInt16LE(8);
  const nameLen = bytes.readUInt16LE(26);
  if (version === 0 || version > 63 || ![0, 8, 14, 93].includes(method)) return false;
  if (nameLen < 1 || nameLen > 4096 || 30 + nameLen > bytes.length) return false;
  return !bytes.subarray(30, 30 + nameLen).includes(0);
}

// 仅对完整、小型、非分卷的 ZIP 检查目录。不给解析器传入超限目录，不提取条目或递归检查。
async function inspectArchive(bytes: Buffer): Promise<AssetObservations> {
  const result: AssetObservations = { ...unknownAsset(), format: "zip", evidence: "archive" };
  const end = bytes.length - 22;
  if (end < 0 || bytes.readUInt32LE(end) !== 0x06054b50 || bytes.readUInt32LE(end + 4) !== 0 ||
      bytes.readUInt16LE(end + 20) !== 0 || bytes.readUInt32LE(end + 12) + bytes.readUInt32LE(end + 16) !== end) return result;
  const entries = bytes.readUInt16LE(end + 10);
  if (!entries || entries > MAX_ARCHIVE_ENTRIES || bytes.readUInt16LE(end + 8) !== entries) return result;
  // 对照实际目录签名数量，不能只信文件尾声明的条目数。
  let count = 0;
  for (let pos = bytes.indexOf("PK\x01\x02"); pos !== -1; pos = bytes.indexOf("PK\x01\x02", pos + 4)) {
    if (++count > entries) return result;
  }
  if (count !== entries) return result;
  try {
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: false });
    const files = Object.values(zip.files);
    if (files.length !== entries || files.some((f) => f.unsafeOriginalName && f.unsafeOriginalName !== f.name)) return result;
    const names = new Set(files.filter((f) => !f.dir).map((f) => f.name));
    const android = names.has("AndroidManifest.xml") && names.has("classes.dex") && names.has("resources.arsc");
    const ios = [...names].some((n) => {
      const app = /^Payload\/([^/]+)\.app\/Info\.plist$/.exec(n);
      return app && names.has(n.slice(0, -"Info.plist".length) + app[1]);
    });
    if (android && ios) return { ...result, evidence: "conflict" };
    if (!android && !ios) return result;
    return { ...result, kinds: ["package"], domains: ["mobile"], platforms: [android ? "android" : "ios"],
      evidence: android ? "android_package" : "ios_package" };
  } catch {
    return result;
  }
}

// 桌面入口只能取主组的字段，附加动作中的名称和启动项不属于主入口。
function desktopEntry(text: string) {
  const [header, ...lines] = text.split(/\r?\n/);
  if (header !== "[Desktop Entry]") return false;
  const main = new Map<string, string>();
  let inMain = true;
  for (const line of lines) {
    if (line === "[Desktop Entry]") return false;
    if (line.startsWith("[")) inMain = false;
    if (!inMain || !line.trim() || line.startsWith("#")) continue;
    const split = line.indexOf("=");
    const key = line.slice(0, split).trim();
    if (split <= 0 || !key || main.has(key)) return false;
    main.set(key, line.slice(split + 1).trim());
  }
  return main.get("Type") === "Application" && !!main.get("Name") && !!main.get("Exec");
}

async function delimitedTable(input: string, minRows = 2) {
  const newline = input.indexOf("\n");
  if (newline < 1) return false;
  const header = input.slice(0, newline);
  const delimiter = header.includes("\t") ? "\t" : ",";
  if (!header.includes(delimiter)) return false;
  const { parse } = await import("csv-parse/sync");
  try {
    // 完整解析带引号和换行的单元格。表头不重复，至少两条等宽记录，并有一列都是数值。
    const [fields, ...rows] = parse(input, { delimiter });
    if (!fields || fields.length < 2 || rows.length < minRows) return false;
    const names = fields.map(field => field.trim().toLowerCase());
    if (!names.every(name => /\p{L}/u.test(name) && !/[\r\n\t]/.test(name)) || new Set(names).size !== names.length) return false;
    return rows.every(row => row.every(nonempty)) &&
      fields.some((_, i) => rows.every(row => /^[+-]?\d+(?:\.\d+)?$/.test(row[i].trim())));
  } catch {
    return false;
  }
}

const ISO_DATE_TIME_PATTERN = "(\\d{4}-\\d{2}-\\d{2})[ T](?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:[.,]\\d{1,9})?)?(?:Z|[+-](?:(?:0\\d|1[0-3]):[0-5]\\d|14:00))?";
const ISO_TIMESTAMP_RE = new RegExp(`^${ISO_DATE_TIME_PATTERN}$`);
const TIMESTAMPED_LOG_RE = new RegExp(
  `^(?:${ISO_DATE_TIME_PATTERN}|\\[${ISO_DATE_TIME_PATTERN}\\])[ \\t]+(?:(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)|\\[(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\\]):?[ \\t]+\\S`,
);
const LOG_LEVEL_RE = /^(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)$/i;

function validCalendarDate(date: string): boolean {
  const day = new Date(date);
  return Number.isFinite(day.valueOf()) && day.toISOString().startsWith(date);
}

function timestampedLog(text: string, minLines = 1) {
  const lines = text.split(/\r?\n/);
  if (lines.length < minLines) return false;
  return lines.every(line => {
    const match = TIMESTAMPED_LOG_RE.exec(line);
    const date = match?.[1] ?? match?.[2];
    return Boolean(date && validCalendarDate(date));
  });
}

function isIsoTimestamp(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const match = ISO_TIMESTAMP_RE.exec(value.trim());
  return Boolean(match?.[1] && validCalendarDate(match[1]));
}

function isStructuredLogRecord(value: Record<string, unknown>): boolean {
  const ts = value.timestamp ?? value.time ?? value.ts ?? value["@timestamp"];
  const level = value.level ?? value.severity;
  const msg = value.message ?? value.msg ?? value.event ?? value.body;
  return isIsoTimestamp(ts) && typeof level === "string" && LOG_LEVEL_RE.test(level.trim()) && nonempty(msg);
}

async function inspectJsonLines(text: string, bare: AssetObservations, minLines = 2): Promise<AssetObservations | undefined> {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length < minLines) return;
  if (!lines.every(line => line.startsWith("{") && line.endsWith("}"))) return;
  const parsed: Record<string, unknown>[] = [];
  for (const line of lines) {
    let item: unknown;
    try { item = JSON.parse(line); } catch { return; }
    if (!object(item)) return;
    parsed.push(item);
  }
  const { parseDocument } = await import("yaml");
  try {
    const checked = lines.length > 500 ? lines.slice(0, 500) : lines;
    const doc = parseDocument(`[${checked.join(",")}]`, { schema: "json", uniqueKeys: true, merge: false, prettyErrors: false });
    if (doc.errors.some((err) => err.code === "DUPLICATE_KEY")) return { ...bare, evidence: "conflict" };
    if (doc.errors.length || doc.warnings.length) return;
  } catch {
    return;
  }
  if (parsed.every(isStructuredLogRecord)) {
    return { ...bare, evidence: "structured_log", kinds: ["log"] };
  }
  if (homogeneousRecordArray(parsed, minLines)) {
    return { ...bare, evidence: "json_lines", kinds: ["dataset"] };
  }
}

function stripLeadingSlashComments(text: string): string {
  let rest = text;
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith("//")) {
      const nl = rest.indexOf("\n");
      if (nl === -1) return "";
      rest = rest.slice(nl + 1);
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/", 2);
      if (end === -1) return "";
      rest = rest.slice(end + 2);
      continue;
    }
    return rest;
  }
}

function stripLeadingHashComments(text: string): string {
  let rest = text;
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith("#") && !rest.startsWith("#!")) {
      const nl = rest.indexOf("\n");
      if (nl === -1) return "";
      rest = rest.slice(nl + 1);
      continue;
    }
    return rest;
  }
}

// 过滤夹杂正文说明的文档片段：无缩进顶层行不得出现纯自然语言叙述句（如“下一节介绍数组。”）。
function hasTopLevelProseLine(text: string, commentStyle: "slash" | "hash"): boolean {
  const lines = text.split(/\r?\n/);
  let inBlockComment = false;
  let inTripleQuote: string | null = null;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("```")) return true;
    if (commentStyle === "slash") {
      if (inBlockComment) {
        if (trimmed.includes("*/")) inBlockComment = false;
        continue;
      }
      if (trimmed.startsWith("/*")) {
        if (!trimmed.includes("*/")) inBlockComment = true;
        continue;
      }
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
    } else {
      if (inTripleQuote) {
        if (trimmed.includes(inTripleQuote)) inTripleQuote = null;
        continue;
      }
      if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
        const quote = trimmed.slice(0, 3);
        if (trimmed.indexOf(quote, 3) === -1) inTripleQuote = quote;
        continue;
      }
      if (trimmed.startsWith("#")) continue;
    }
    // 缩进行属于代码块内部，仅对顶层无缩进行判定是否混入自然语言段落。
    if (/^[ \t]/.test(raw)) continue;
    if (/[。！？]$/.test(trimmed) && !/[=(){};:]/.test(trimmed)) return true;
    if (!/[=(){}[\];:<>,.+*/"'`@#\\|&-]|^(?:import|export|from|def|async|class|return|else|try|finally|pass|break|continue|package|mod|pub|use|fn|struct|enum|interface|type|const|let|var)\b/.test(trimmed)) {
      return true;
    }
  }
  return false;
}

function countNonCommentLines(text: string, commentStyle: "slash" | "hash"): number {
  let count = 0;
  let inBlockComment = false;
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (commentStyle === "slash") {
      if (inBlockComment) {
        if (trimmed.includes("*/")) inBlockComment = false;
        continue;
      }
      if (trimmed.startsWith("/*")) {
        if (!trimmed.includes("*/")) inBlockComment = true;
        continue;
      }
      if (trimmed.startsWith("//")) continue;
    } else if (trimmed.startsWith("#")) {
      continue;
    }
    count++;
  }
  return count;
}

function looksLikeShebangScript(text: string, minBodyLines = 1): boolean {
  const firstNl = text.indexOf("\n");
  if (firstNl === -1) return false;
  const firstLine = text.slice(0, firstNl).trim();
  if (!/^#![ \t]*\/(?:usr\/)?(?:local\/)?bin\/(?:env[ \t]+(?:-[a-zA-Z0-9]+[ \t]+)*)?(?:sh|bash|zsh|dash|ksh|node|deno|bun|python[0-9.]*|ruby|perl|php)\b/.test(firstLine)) {
    return false;
  }
  const rest = text.slice(firstNl + 1);
  return countNonCommentLines(rest, "hash") >= minBodyLines;
}

function looksLikeCSource(text: string, minLines = 2): boolean {
  const body = stripLeadingSlashComments(text);
  if (!/^(?:#include[ \t]+[<"][^>\n"]+[>"]|#pragma[ \t]+once\b|#ifndef[ \t]+[A-Z_]\w*)/.test(body)) return false;
  if (countNonCommentLines(body, "slash") < minLines) return false;
  if (!/(?:\b(?:int|void|char|uint\d+_t|size_t|static|struct|class|namespace|return|typedef)\b|#define[ \t]+[A-Z_]\w*)/.test(body)) {
    return false;
  }
  if (!/[;]|#define[ \t]+/.test(body)) return false;
  return !hasTopLevelProseLine(body, "slash");
}

function looksLikeSource(text: string, minLines = 1): boolean {
  // 1. JS / TS / MJS / CJS
  let jsBody = stripLeadingSlashComments(text);
  jsBody = jsBody.replace(/^["']use strict["'];?[ \t]*(?:\r?\n|$)/, "").trimStart();
  if (jsBody && !jsBody.startsWith("```")) {
    if (minLines === 1 &&
        /^(?:export +)?(?:async +)?function +[\w$]+[ \t]*\([^\n)]*\)[ \t]*\{/.test(jsBody) && /};?$/.test(jsBody)) {
      return !hasTopLevelProseLine(jsBody, "slash");
    }
    if (/^(?:import(?:[ \t]+type)?[ \t]+(?:[\w*{]|\r?\n)|import[ \t]+["']|export[ \t]+(?:default[ \t]+|declare[ \t]+|abstract[ \t]+)?(?:const|let|var|function|async[ \t]+function|class|interface|type|enum|\{|\*)|(?:const|let|var)[ \t]+[\w${[\s]+(?::[^=\n]+)?=|(?:async[ \t]+)?function[ \t]+[\w$]+[ \t]*\(|(?:abstract[ \t]+)?class[ \t]+[A-Za-z_$][\w$]*|interface[ \t]+[A-Za-z_$][\w$]*|type[ \t]+[A-Za-z_$][\w$]*[ \t]*=|module\.exports[ \t]*=|\([ \t]*(?:async[ \t]*)?(?:function\b|\([^)]*\)[ \t]*=>))/.test(jsBody)) {
      const codeLines = countNonCommentLines(jsBody, "slash");
      if (codeLines >= Math.max(2, minLines) && !hasTopLevelProseLine(jsBody, "slash")) {
        const signals = [
          /(?:^|\n)import\b|\brequire\s*\(/.test(jsBody),
          /(?:^|\n)export\b|module\.exports\b/.test(jsBody),
          /\bfunction\s+[\w$]*\s*\(|=>/.test(jsBody),
          /\b(?:const|let|var)\s+[\w${[]/.test(jsBody),
          /\b(?:class|interface|type)\s+[A-Za-z_$]/.test(jsBody),
          /\b(?:return|throw|await|new)\s+/.test(jsBody),
          /;\s*(?:\/\/.*)?$/m.test(jsBody),
          jsBody.includes("{") && jsBody.includes("}"),
        ].filter(Boolean).length;
        if (signals >= 2) return true;
      }
    }
  }

  // 2. Python
  const pyBody = stripLeadingHashComments(text);
  if (pyBody && !pyBody.startsWith("```")) {
    if (minLines === 1 && /^(?:async )?def +[a-zA-Z_]\w*\([^\n)]*\):[ \t]*\r?\n[ \t]+\S/.test(pyBody)) {
      return !hasTopLevelProseLine(pyBody, "hash");
    }
    if (/^(?:from[ \t]+[a-zA-Z_][\w.]*[ \t]+import[ \t]+|import[ \t]+[a-zA-Z_][\w.]*|(?:async[ \t]+)?def[ \t]+[a-zA-Z_]\w*[ \t]*\(|class[ \t]+[a-zA-Z_]\w*[\s(:]|@[a-zA-Z_][\w.]*|(?:"""[\s\S]*?"""|'''[\s\S]*?''')[ \t]*\r?\n[ \t]*(?:from|import|def|async|class)\b)/.test(pyBody)) {
      const codeLines = countNonCommentLines(pyBody, "hash");
      const hasPyStructure = /(?:^|\n)(?:async[ \t]+)?(?:def|class)[ \t]+[a-zA-Z_]\w*/.test(pyBody) ||
        /(?:^|\n)from[ \t]+[a-zA-Z_][\w.]*[ \t]+import[ \t]+/.test(pyBody) ||
        /(?:^|\n)if[ \t]+__name__[ \t]*==[ \t]*["']__main__["'][ \t]*:/.test(pyBody) ||
        (pyBody.match(/(?:^|\n)import[ \t]+[a-zA-Z_][\w.]*/g)?.length ?? 0) >= 2;
      if (codeLines >= Math.max(2, minLines) && hasPyStructure && !hasTopLevelProseLine(pyBody, "hash")) {
        return true;
      }
    }
  }

  // 3. Go / Rust
  const slashBody = stripLeadingSlashComments(text);
  if (slashBody && !slashBody.startsWith("```")) {
    if (/^package[ \t]+[a-z_]\w*[ \t]*\r?\n/.test(slashBody) &&
        /\bfunc[ \t]+(?:\([^)]*\)[ \t]*)?[A-Za-z_]\w*\(/.test(slashBody) &&
        countNonCommentLines(slashBody, "slash") >= Math.max(2, minLines) &&
        !hasTopLevelProseLine(slashBody, "slash")) {
      return true;
    }
    if (/^(?:use[ \t]+[a-zA-Z_][\w:{}*,\s]+;|(?:pub(?:\([^)]*\))?[ \t]+)?(?:async[ \t]+)?(?:fn[ \t]+[a-zA-Z_]\w*|struct[ \t]+[A-Za-z_]\w*|enum[ \t]+[A-Za-z_]\w*|mod[ \t]+[a-zA-Z_]\w*))/.test(slashBody) &&
        (slashBody.includes("{") || slashBody.includes(";")) &&
        countNonCommentLines(slashBody, "slash") >= Math.max(2, minLines) &&
        !hasTopLevelProseLine(slashBody, "slash")) {
      return true;
    }
  }

  return false;
}

function decodeUtf8Prefix(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return;
  let leadPos = bytes.length;
  let walked = 0;
  while (leadPos > 0 && walked < 3 && (bytes[leadPos - 1]! & 0xc0) === 0x80) {
    leadPos--;
    walked++;
  }
  let validEnd = bytes.length;
  if (leadPos > 0) {
    const lead = bytes[leadPos - 1]!;
    const expected = (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (expected > 1 && leadPos - 1 + expected > bytes.length) {
      validEnd = leadPos - 1;
    } else if (expected === 1 && walked > 0) {
      validEnd = leadPos;
    }
  } else if (walked > 0) {
    validEnd = 0;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, Math.max(0, validEnd)));
  } catch {
    return;
  }
}

// 不接受解析器自动补出的根、正文或结束标签。解析过程不执行脚本，也不加载引用。
async function htmlPage(text: string) {
  const { parse } = await import("parse5");
  let invalid = false;
  const document = parse(text, { sourceCodeLocationInfo: true, scriptingEnabled: false, onParseError: () => { invalid = true; } });
  if (invalid) return false;
  const child = (parent: DefaultTreeAdapterTypes.ParentNode, tag: string) => parent.childNodes.find(
    (node): node is DefaultTreeAdapterTypes.Element => "tagName" in node && node.tagName === tag,
  );
  const html = child(document, "html");
  if (html?.sourceCodeLocation?.endTag?.endOffset !== text.length) return false;
  const head = child(html, "head"), body = child(html, "body");
  const title = head && child(head, "title");
  if (!body?.sourceCodeLocation?.endTag || text.slice(body.sourceCodeLocation.endTag.endOffset, html.sourceCodeLocation.endTag.startOffset).trim()) {
    return false;
  }
  return !!title?.sourceCodeLocation?.endTag && title.childNodes.some(node => "value" in node && nonempty(node.value)) &&
    body.childNodes.some(node => "tagName" in node || ("value" in node && nonempty(node.value)));
}

async function androidManifest(text: string) {
  if (text.includes("<!DOCTYPE") || text.includes("<!ENTITY")) return false;
  const { SaxesParser } = await import("saxes");
  const xml = new SaxesParser({ xmlns: true });
  let depth = 0, manifest = false, apps = 0;
  xml.on("opentag", tag => {
    depth++;
    if (depth === 1) manifest = tag.name === "manifest" && !tag.uri && tag.ns.android === "http://schemas.android.com/apk/res/android";
    if (depth === 2 && tag.name === "application" && !tag.uri) apps++;
  });
  xml.on("closetag", () => { depth--; });
  try {
    xml.write(text).close();
    return manifest && apps === 1;
  } catch {
    return false;
  }
}

// 仅读取完整 XML 属性列表中的直属声明。标准文档头只作字符串比对，不加载 DTD。
async function applicationPlist(text: string): Promise<AssetObservations["evidence"]> {
  const { SaxesParser } = await import("saxes");
  const xml = new SaxesParser({ xmlns: true });
  const values = new Set(["dict", "array", "string", "integer", "real", "date", "data", "true", "false"]);
  const stack: { name: string; text: string; keys?: Set<string>; key?: string }[] = [];
  let valid = true, hasDictionary = false, application = false, incompatible = false, macPlatform = false;
  xml.on("xmldecl", ({ encoding }) => { valid &&= !encoding || /^utf-?8$/i.test(encoding); });
  xml.on("doctype", header => {
    valid &&= /^\s*plist\s+PUBLIC\s+"-\/\/Apple(?: Computer)?\/\/DTD PLIST 1\.0\/\/EN"\s+"http:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd"\s*$/.test(header);
  });
  xml.on("opentag", ({ name, uri, attributes }) => {
    const parent = stack.at(-1);
    if (uri || Object.keys(attributes).some(key => parent !== undefined || key !== "version" || attributes[key].value !== "1.0")) valid = false;
    if (!parent) valid &&= name === "plist";
    else if (parent.name === "plist") {
      valid &&= !hasDictionary && name === "dict";
      hasDictionary = true;
    } else if (parent.name === "dict" && parent.key === undefined) valid &&= name === "key";
    else valid &&= (parent.name === "dict" || parent.name === "array") && values.has(name);
    stack.push({ name, text: "", keys: name === "dict" ? new Set() : undefined });
  });
  const append = (part: string) => {
    const item = stack.at(-1);
    if (item) item.text += part;
  };
  xml.on("text", append);
  xml.on("cdata", append);
  xml.on("closetag", () => {
    const item = stack.pop()!;
    const parent = stack.at(-1);
    if (item.key !== undefined || (["plist", "dict", "array", "true", "false"].includes(item.name) && item.text.trim())) valid = false;
    // 根字典只接受直接配对的值。若声明支持的平台，数组里的每一项也必须一致。
    if (stack.length === 3 && stack[1].key === "CFBundleSupportedPlatforms") {
      macPlatform = item.name === "string" && item.text === "MacOSX";
      incompatible ||= !macPlatform;
    }
    if (!parent?.keys) return;
    if (item.name === "key") {
      if (!item.text || parent.keys.has(item.text)) valid = false;
      parent.keys.add(item.text);
      parent.key = item.text;
      return;
    }
    if (stack.length === 2) {
      if (parent.key === "NSPrincipalClass") application = item.name === "string" && item.text === "NSApplication";
      if (parent.key === "CFBundlePackageType") valid &&= item.name === "string" && item.text === "APPL";
      if (parent.key === "LSRequiresIPhoneOS") incompatible ||= item.name !== "false";
      if (parent.key === "CFBundleSupportedPlatforms") incompatible ||= item.name !== "array" || !macPlatform;
    }
    parent.key = undefined;
  });
  try { xml.write(text).close(); } catch { return "unknown"; }
  if (!valid || !application) return "unknown";
  return incompatible ? "conflict" : "macos_app_plist";
}

async function inspectTruncatedPrefix(bytes: Buffer): Promise<AssetObservations> {
  const limited: AssetObservations = { ...unknownAsset(), evidence: "limit" };
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) {
    return isValidZipLocalHeader(bytes) ? { ...unknownAsset(), format: "zip", evidence: "archive" } : limited;
  }
  const gzip = await inspectGzip(bytes);
  if (gzip) return gzip;
  if (bytes.length >= TAR_HEADER_BYTES && isValidTarHeader(bytes)) {
    return { ...unknownAsset(), format: "tar", evidence: "tar_archive" };
  }
  const decoded = decodeUtf8Prefix(bytes);
  if (!decoded) return limited;
  const lastNewline = decoded.lastIndexOf("\n");
  if (lastNewline <= 0) return limited;
  const completePrefix = decoded.slice(0, lastNewline);
  const text = completePrefix.trim();
  if (!text) return limited;
  const bare: AssetObservations = { ...unknownAsset(), format: "text" };
  if (text.startsWith("{")) {
    const jsonl = await inspectJsonLines(text, bare, 3);
    if (jsonl) return jsonl;
    return limited;
  }
  if (/^\[?\d{4}-/.test(text) && timestampedLog(text, 3)) {
    return { ...bare, evidence: "timestamped_log", kinds: ["log"] };
  }
  if (looksLikeShebangScript(text, 2) || looksLikeCSource(text, 3) || looksLikeSource(text, 3)) {
    return { ...bare, evidence: "source", kinds: ["source"] };
  }
  if (/^#{1,3} +\S/m.test(text) && /\n[ \t\r]*\n\S/.test(text)) {
    return { ...bare, evidence: "markdown", kinds: ["document"] };
  }
  if (await delimitedTable(completePrefix, 3)) {
    return { ...bare, evidence: "delimited_table", kinds: ["dataset"] };
  }
  return limited;
}

async function inspectContents(bytes: Buffer, maxTextBytes: number, truncated = false): Promise<AssetObservations> {
  if (truncated) return inspectTruncatedPrefix(bytes);
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) return inspectArchive(bytes);
  const gzip = await inspectGzip(bytes);
  if (gzip) return gzip;
  if (bytes.length >= TAR_HEADER_BYTES && isValidTarHeader(bytes)) {
    return { ...unknownAsset(), format: "tar", evidence: "tar_archive" };
  }
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-" && bytes.subarray(-1024).includes("%%EOF")) {
    return { ...unknownAsset(), format: "pdf", kinds: ["document"], evidence: "pdf" };
  }
  if (bytes.length > maxTextBytes) return { ...unknownAsset(), evidence: "limit" };
  const binary: AssetObservations = { ...unknownAsset(), format: "binary" };
  if (bytes.includes(0)) return binary;
  let input: string;
  try { input = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return binary; }
  const text = input.trim();
  const bare: AssetObservations = { ...unknownAsset(), format: "text" };
  if (text.startsWith("{") || text.startsWith("[")) {
    if (text.startsWith("[Desktop Entry]") && desktopEntry(text)) {
      return { ...bare, evidence: "desktop_entry", domains: ["desktop"], kinds: ["config"] };
    }
    const json = await inspectJson(text, bare);
    if (json.format === "json") return json;
    if (text.startsWith("{")) {
      const jsonl = await inspectJsonLines(text, bare);
      if (jsonl) return jsonl;
    }
    if (text.startsWith("[") && /^\[\d{4}-/.test(text) && timestampedLog(text)) {
      return { ...bare, evidence: "timestamped_log", kinds: ["log"] };
    }
    return bare;
  }
  if (/^(?:openapi|swagger|AWSTemplateFormatVersion|apiVersion):(?:\s|$)/m.test(text)) {
    const yaml = await inspectYaml(text);
    if (yaml) return yaml;
  }
  if (/^<!doctype\s+html\s*>/i.test(text)) {
    return await htmlPage(text) ? { ...bare, evidence: "html_page", domains: ["web"], kinds: ["source"] } : bare;
  }
  if (/^(?:<\?xml[^>]*>\s*)?<manifest\s/.test(text) && await androidManifest(text)) {
    return { ...bare, evidence: "android_manifest", kinds: ["config"], platforms: ["android"], domains: ["mobile"] };
  }
  if (text.startsWith("<") && /<plist(?:\s|>)/.test(text)) {
    const evidence = await applicationPlist(text);
    return evidence === "macos_app_plist"
      ? { ...bare, evidence, domains: ["desktop"], platforms: ["macos"], kinds: ["config"] }
      : { ...bare, evidence };
  }
  // 说明书和教程常在正文中引用函数。仅当整份文本满足源码头部声明且无顶层散文行时判定为 source，避免 `# 注释` 开头的 Python 被误判为 Markdown。
  if (looksLikeShebangScript(text) || looksLikeCSource(text) || looksLikeSource(text)) {
    return { ...bare, evidence: "source", kinds: ["source"] };
  }
  if (/^#{1,3} +\S/m.test(text) && /\n[ \t\r]*\n\S/.test(text)) {
    return { ...bare, evidence: "markdown", kinds: ["document"] };
  }
  if (/^\[?\d{4}-/.test(text) && timestampedLog(text)) return { ...bare, evidence: "timestamped_log", kinds: ["log"] };
  if (await delimitedTable(input)) return { ...bare, evidence: "delimited_table", kinds: ["dataset"] };
  return bare;
}

if (parentPort && workerData?.role === "shared-file-classification") {
  const port = parentPort;
  port.on("message", async (message: Uint8Array | { bytes: Uint8Array; truncated?: boolean }) => {
    const input = message instanceof Uint8Array ? message : message.bytes;
    const truncated = message instanceof Uint8Array ? false : Boolean(message.truncated);
    const result = await inspectContents(
      Buffer.from(input.buffer, input.byteOffset, input.byteLength),
      workerData.maxTextBytes,
      truncated,
    );
    port.postMessage(result);
  });
  port.postMessage({ type: "ready" });
}
