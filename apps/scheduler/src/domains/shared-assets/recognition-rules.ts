import type { AssetObservations } from "@deepsonar/shared-types";
import JSZip from "jszip";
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

async function inspectContents(bytes: Buffer, maxTextBytes: number): Promise<AssetObservations> {
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) return inspectArchive(bytes);
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-" && bytes.subarray(-1024).includes("%%EOF")) {
    return { ...unknownAsset(), format: "pdf", kinds: ["document"], evidence: "pdf" };
  }
  if (bytes.length > maxTextBytes) return { ...unknownAsset(), evidence: "limit" };
  const binary: AssetObservations = { ...unknownAsset(), format: "binary" };
  if (bytes.includes(0)) return binary;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim(); }
  catch { return binary; }
  const bare: AssetObservations = { ...unknownAsset(), format: "text" };
  if (text.startsWith("{") || text.startsWith("[")) {
    if (text.startsWith("[Desktop Entry]") && /^Type=Application\r?$/m.test(text) && /^Name=.+$/m.test(text) &&
        /^Exec=.+$/m.test(text)) return { ...bare, evidence: "desktop_entry", domains: ["desktop"], kinds: ["config"] };
    return inspectJson(text, bare);
  }
  if (/^(?:openapi|swagger|AWSTemplateFormatVersion|apiVersion):(?:\s|$)/m.test(text)) {
    const yaml = await inspectYaml(text);
    if (yaml) return yaml;
  }
  if (text.startsWith("<") && !text.includes("<!") && /^(?:<\?xml[^>]*>\s*)?<manifest\s/.test(text) &&
      text.includes('xmlns:android="http://schemas.android.com/apk/res/android"') &&
      /<application[\s/>]/.test(text) && text.endsWith("</manifest>")) {
    return { ...bare, evidence: "android_manifest", kinds: ["config"], platforms: ["android"], domains: ["mobile"] };
  }
  if (/^#{1,3} +\S/m.test(text) && /\n[ \t\r]*\n\S/.test(text)) {
    return { ...bare, evidence: "markdown", kinds: ["document"] };
  }
  // 说明书和教程常在正文中引用函数。只用文件开头的声明给出建议，不用中间的一行判定整份文件。
  if (/^(?:export +)?(?:async +)?function +[\w$]+[ \t]*\([^\n)]*\)[ \t]*\{/.test(text) && /};?$/.test(text) ||
      /^(?:async )?def +[a-zA-Z_]\w*\([^\n)]*\):[ \t]*\r?\n[ \t]+\S/.test(text)) {
    return { ...bare, evidence: "source", kinds: ["source"] };
  }
  return bare;
}

if (parentPort && workerData?.role === "shared-file-classification") {
  const port = parentPort;
  port.on("message", async (input: Uint8Array) => {
    const result = await inspectContents(Buffer.from(input.buffer, input.byteOffset, input.byteLength), workerData.maxTextBytes);
    port.postMessage(result);
  });
}
