import type { AssetObservations } from "@deepsonar/shared-types";
import JSZip from "jszip";
import type { DefaultTreeAdapterTypes } from "parse5";
import { parentPort, workerData } from "node:worker_threads";

export const ruleModule = new URL(import.meta.url);
const MAX_ARCHIVE_ENTRIES = 256;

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
    if (logGroups(value.resourceLogs)) matches.push({ ...result, evidence: "otlp_logs", kinds: ["log"] });
  }
  if (matches.length > 1) return { ...result, evidence: "conflict" };
  return matches[0] ?? result;
}

async function inspectJson(text: string, bare: AssetObservations): Promise<AssetObservations> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return bare; }
  const json: AssetObservations = { ...bare, format: "json" };
  if (!object(value)) return json;
  // JSON.parse 会覆盖前面出现的同名字段。复用清单解析器检查原文，包括转义后同名的键。
  const { parseDocument } = await import("yaml");
  try {
    const doc = parseDocument(text, { schema: "json", uniqueKeys: true, merge: false, prettyErrors: false });
    if (doc.errors.some((err) => err.code === "DUPLICATE_KEY")) return { ...json, evidence: "conflict" };
    if (doc.errors.length || doc.warnings.length) return json;
  } catch { return json; }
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

async function delimitedTable(input: string) {
  const newline = input.indexOf("\n");
  if (newline < 1) return false;
  const header = input.slice(0, newline);
  const delimiter = header.includes("\t") ? "\t" : ",";
  if (!header.includes(delimiter)) return false;
  const { parse } = await import("csv-parse/sync");
  try {
    // 完整解析带引号和换行的单元格。表头不重复，至少两条等宽记录，并有一列都是数值。
    const [fields, ...rows] = parse(input, { delimiter });
    if (!fields || fields.length < 2 || rows.length < 2) return false;
    const names = fields.map(field => field.trim().toLowerCase());
    if (!names.every(name => /\p{L}/u.test(name) && !/[\r\n\t]/.test(name)) || new Set(names).size !== names.length) return false;
    return rows.every(row => row.every(nonempty)) &&
      fields.some((_, i) => rows.every(row => /^[+-]?\d+(?:\.\d+)?$/.test(row[i].trim())));
  } catch {
    return false;
  }
}

function timestampedLog(text: string) {
  const record = /^(\d{4}-\d{2}-\d{2})[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))?[ \t]+(?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL)[ \t]+\S/;
  return text.split(/\r?\n/).every(line => {
    const date = record.exec(line)?.[1];
    if (!date) return false;
    const day = new Date(date);
    return Number.isFinite(day.valueOf()) && day.toISOString().startsWith(date);
  });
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

async function inspectContents(bytes: Buffer, maxTextBytes: number): Promise<AssetObservations> {
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) return inspectArchive(bytes);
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
    return inspectJson(text, bare);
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
  if (/^#{1,3} +\S/m.test(text) && /\n[ \t\r]*\n\S/.test(text)) {
    return { ...bare, evidence: "markdown", kinds: ["document"] };
  }
  // 说明书和教程常在正文中引用函数。只用文件开头的声明给出建议，不用中间的一行判定整份文件。
  if (/^(?:export +)?(?:async +)?function +[\w$]+[ \t]*\([^\n)]*\)[ \t]*\{/.test(text) && /};?$/.test(text) ||
      /^(?:async )?def +[a-zA-Z_]\w*\([^\n)]*\):[ \t]*\r?\n[ \t]+\S/.test(text)) {
    return { ...bare, evidence: "source", kinds: ["source"] };
  }
  if (/^\d{4}-/.test(text) && timestampedLog(text)) return { ...bare, evidence: "timestamped_log", kinds: ["log"] };
  if (await delimitedTable(input)) return { ...bare, evidence: "delimited_table", kinds: ["dataset"] };
  return bare;
}

if (parentPort && workerData?.role === "shared-file-classification") {
  const port = parentPort;
  port.on("message", async (input: Uint8Array) => {
    const result = await inspectContents(Buffer.from(input.buffer, input.byteOffset, input.byteLength), workerData.maxTextBytes);
    port.postMessage(result);
  });
  port.postMessage({ type: "ready" });
}
