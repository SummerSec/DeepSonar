import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { toolsManifestSha256SyncChange } from "./runtime-image-manifest-hash.js";
import {
  extractSingleRegularFileFromTar,
  probeLocalRuntimeImageTools,
  type LocalToolManifestDockerRunner,
} from "./runtime-image-local-inspection.js";

interface TarFixtureEntry {
  name: string;
  typeFlag?: string;
  content?: Buffer;
  declaredSize?: number;
  linkname?: string;
}

function writeTarString(target: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, "utf8");
  bytes.copy(target, offset, 0, Math.min(bytes.length, length));
}

function writeTarOctal(target: Buffer, offset: number, length: number, value: number): void {
  const octal = value.toString(8).padStart(length - 1, "0");
  writeTarString(target, offset, length - 1, octal);
  target[offset + length - 1] = 0;
}

function buildTarHeader(entry: TarFixtureEntry): Buffer {
  const header = Buffer.alloc(512, 0);
  const content = entry.content ?? Buffer.alloc(0);
  const size = entry.declaredSize ?? content.length;
  writeTarString(header, 0, 100, entry.name);
  writeTarOctal(header, 100, 8, 0o644);
  writeTarOctal(header, 108, 8, 0);
  writeTarOctal(header, 116, 8, 0);
  writeTarOctal(header, 124, 12, size);
  writeTarOctal(header, 136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  header[156] = (entry.typeFlag ?? "0").charCodeAt(0);
  if (entry.linkname) writeTarString(header, 157, 100, entry.linkname);
  writeTarString(header, 257, 6, "ustar");
  writeTarString(header, 263, 2, "00");

  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  const checksum = sum.toString(8).padStart(6, "0");
  writeTarString(header, 148, 6, checksum);
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function buildTarArchive(entries: readonly TarFixtureEntry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    chunks.push(buildTarHeader(entry));
    const content = entry.content ?? Buffer.alloc(0);
    if (content.length > 0) {
      chunks.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function buildPaxRecord(key: string, value: string): Buffer {
  const suffix = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(suffix, "utf8") + 1;
  while (Buffer.byteLength(`${len}${suffix}`, "utf8") !== len) {
    len = Buffer.byteLength(`${len}${suffix}`, "utf8");
  }
  return Buffer.from(`${len}${suffix}`, "utf8");
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

test("本地采纳不执行镜像内进程，官方同步仅在清单正文变化时报告覆盖", async () => {
  const calls: string[] = [];
  const manifestWithoutSha = {
    contract: "deepsonar.runtime.contract/v1",
    image_key: "deepsonar-mobile",
    tools: ["jadx", "apktool", "adb"],
  };
  const embeddedBodySha = sha256Hex(JSON.stringify(manifestWithoutSha));
  const manifestBytes = Buffer.from(
    `${JSON.stringify({ ...manifestWithoutSha, sha256: embeddedBodySha }, null, 2)}\n`,
    "utf8",
  );
  const fileSha = sha256Hex(manifestBytes);
  assert.notEqual(fileSha, embeddedBodySha, "官方格式文件字节摘要与主体自检摘要不同，确保校验区分二者");

  // 模拟 Docker/Go archive/tar 常见的 PAX 'x' 扩展头 + 常规文件
  const paxPayload = Buffer.concat([
    buildPaxRecord("mtime", "1766611200.123456789"),
    buildPaxRecord("path", "./tool-manifest.json"),
  ]);
  const tarArchive = buildTarArchive([
    { name: "PaxHeaders.0/tool-manifest.json", typeFlag: "x", content: paxPayload },
    { name: "tool-manifest.json", typeFlag: "0", content: manifestBytes },
  ]);

  const runner: LocalToolManifestDockerRunner = {
    async createContainer(imageRef) {
      calls.push(`create:${imageRef}`);
      return "abcdef1234567890abcdef1234567890";
    },
    async copyToolManifestTar(containerId, maxBytes) {
      calls.push(`cp:${containerId}:${maxBytes}`);
      return tarArchive;
    },
    async removeContainer(containerId) {
      calls.push(`rm:${containerId}`);
    },
  };

  const result = await probeLocalRuntimeImageTools("ghcr.io/example/mobile@sha256:" + "1".repeat(64), runner);
  assert.equal(result.error, null);
  assert.deepEqual(result.tools.map((t) => t.name), ["jadx", "apktool", "adb"]);
  assert.equal(result.tools_manifest_sha256, embeddedBodySha, "本地采纳与官方目录必须使用相同的正文摘要");
  assert.equal(toolsManifestSha256SyncChange(result.tools_manifest_sha256, embeddedBodySha), "noop");
  const changedBodySha = sha256Hex(JSON.stringify({ ...manifestWithoutSha, tools: ["git"] }));
  assert.equal(toolsManifestSha256SyncChange(result.tools_manifest_sha256, changedBodySha), "overwrite");
  assert.deepEqual(calls, [
    "create:ghcr.io/example/mobile@sha256:" + "1".repeat(64),
    "cp:abcdef1234567890abcdef1234567890:589824",
    "rm:abcdef1234567890abcdef1234567890",
  ]);

  // 无内置 sha256 字段的最小合法清单同样以实际读取字节 fileSha 为权威口径
  const plainBytes = Buffer.from(JSON.stringify({ tools: [{ name: "git", version: "2.39" }] }), "utf8");
  const plainTar = buildTarArchive([{ name: "tool-manifest.json", typeFlag: "0", content: plainBytes }]);
  const plainResult = await probeLocalRuntimeImageTools("sha256:" + "2".repeat(64), {
    async createContainer() { return "11223344556677889900aabbccddeeff"; },
    async copyToolManifestTar() { return plainTar; },
    async removeContainer() {},
  });
  assert.equal(plainResult.error, null);
  assert.equal(plainResult.tools_manifest_sha256, sha256Hex(plainBytes));
  assert.deepEqual(plainResult.tools, [{ name: "git", version: "2.39" }]);

  // 源码不变量：禁止回退为执行镜像内二进制的 docker run
  const sourcePath = fileURLToPath(new URL("./runtime-image-local-inspection.ts", import.meta.url));
  const sourceText = readFileSync(sourcePath, "utf8");
  assert.equal(sourceText.includes('"run"'), false, "local inspection 不得执行 docker run");
  assert.equal(sourceText.includes("--entrypoint\", \"cat\""), false);
});

test("extractSingleRegularFileFromTar 与 probeLocalRuntimeImageTools 严格拒绝符号链接、目录、路径越界、多文件与超大文件且必清理容器", async () => {
  const symlinkTar = buildTarArchive([
    { name: "tool-manifest.json", typeFlag: "2", linkname: "/etc/passwd" },
  ]);
  const hardlinkTar = buildTarArchive([
    { name: "tool-manifest.json", typeFlag: "1", linkname: "/etc/shadow" },
  ]);
  const dirTar = buildTarArchive([
    { name: "tool-manifest.json/", typeFlag: "5" },
  ]);
  const traversalTar = buildTarArchive([
    { name: "../etc/passwd", typeFlag: "0", content: Buffer.from("{}", "utf8") },
  ]);
  const multiFileTar = buildTarArchive([
    { name: "tool-manifest.json", typeFlag: "0", content: Buffer.from('{"tools":["git"]}', "utf8") },
    { name: "extra.json", typeFlag: "0", content: Buffer.from("{}", "utf8") },
  ]);
  const duplicateFileTar = buildTarArchive([
    { name: "tool-manifest.json", typeFlag: "0", content: Buffer.from('{"tools":["git"]}', "utf8") },
    { name: "./tool-manifest.json", typeFlag: "0", content: Buffer.from('{"tools":["jq"]}', "utf8") },
  ]);
  const oversizedHeaderTar = buildTarArchive([
    { name: "tool-manifest.json", typeFlag: "0", declaredSize: 600 * 1024, content: Buffer.from("{}", "utf8") },
  ]);
  const oversizedPaxTar = buildTarArchive([
    { name: "PaxHeaders.0/tool-manifest.json", typeFlag: "x", content: buildPaxRecord("size", String(900 * 1024)) },
    { name: "tool-manifest.json", typeFlag: "0", content: Buffer.from("{}", "utf8") },
  ]);

  const badCases: Array<[string, Buffer, RegExp]> = [
    ["symlink", symlinkTar, /symlink or hardlink/],
    ["hardlink", hardlinkTar, /symlink or hardlink/],
    ["directory", dirTar, /regular file/],
    ["traversal", traversalTar, /unexpected tar entry path/],
    ["multi-file", multiFileTar, /unexpected tar entry path/],
    ["duplicate-file", duplicateFileTar, /multiple files/],
    ["oversized-header", oversizedHeaderTar, /exceeds size limit/],
    ["oversized-pax", oversizedPaxTar, /exceeds size limit/],
  ];

  for (const [label, tarBytes, pattern] of badCases) {
    assert.throws(() => extractSingleRegularFileFromTar(tarBytes), pattern, `${label} must fail closed`);
    let removedId = "";
    const result = await probeLocalRuntimeImageTools("sha256:" + "3".repeat(64), {
      async createContainer() { return `deadbeef${label.replace(/[^a-z0-9]/g, "")}1234`; },
      async copyToolManifestTar() { return tarBytes; },
      async removeContainer(id) { removedId = id; },
    });
    assert.deepEqual(result.tools, [], `${label} 拒绝后不得返回工具`);
    assert.equal(result.tools_manifest_sha256, null, `${label} 拒绝后不得返回摘要`);
    assert.match(result.error ?? "", pattern, `${label} 必须返回明确错误`);
    assert.ok(removedId.startsWith("deadbeef"), `${label} 拒绝路径必须执行 docker rm -f 清理容器`);
  }

  // docker cp 抛出流超限/传输异常时 finally 仍必须清理容器
  const cleanedOnError: string[] = [];
  const cpErrResult = await probeLocalRuntimeImageTools("sha256:" + "4".repeat(64), {
    async createContainer() { return "cafebabe001122334455"; },
    async copyToolManifestTar() { throw new Error("tool-manifest tar stream exceeds size limit"); },
    async removeContainer(id) { cleanedOnError.push(id); },
  });
  assert.deepEqual(cpErrResult.tools, []);
  assert.equal(cpErrResult.tools_manifest_sha256, null);
  assert.match(cpErrResult.error ?? "", /exceeds size limit/);
  assert.deepEqual(cleanedOnError, ["cafebabe001122334455"]);
});

test("自声明 sha256 与实际清单内容不一致或格式非法时 fail closed 拒绝，且清理异常不掩盖结果不泄密", async () => {
  // 1. 伪造自声明 sha256
  const spoofedBytes = Buffer.from(
    JSON.stringify({ tools: ["git", "jq"], sha256: "a".repeat(64) }),
    "utf8",
  );
  const spoofedTar = buildTarArchive([{ name: "tool-manifest.json", typeFlag: "0", content: spoofedBytes }]);
  const removedIds: string[] = [];
  const spoofed = await probeLocalRuntimeImageTools("sha256:" + "5".repeat(64), {
    async createContainer() { return "feedface001122334455"; },
    async copyToolManifestTar() { return spoofedTar; },
    async removeContainer(id) { removedIds.push(id); },
  });
  assert.deepEqual(spoofed.tools, []);
  assert.equal(spoofed.tools_manifest_sha256, null);
  assert.match(spoofed.error ?? "", /embedded sha256 mismatch/);
  assert.deepEqual(removedIds, ["feedface001122334455"]);

  // 2. 先合法计算再篡改 tools 字段
  const original = { contract: "deepsonar.runtime.contract/v1", tools: ["git"] };
  const originalSha = sha256Hex(JSON.stringify(original));
  const tamperedBytes = Buffer.from(
    JSON.stringify({ ...original, tools: ["git", "malicious-tool"], sha256: originalSha }, null, 2),
    "utf8",
  );
  const tamperedTar = buildTarArchive([{ name: "tool-manifest.json", typeFlag: "0", content: tamperedBytes }]);
  const tampered = await probeLocalRuntimeImageTools("sha256:" + "6".repeat(64), {
    async createContainer() { return "feedface998877665544"; },
    async copyToolManifestTar() { return tamperedTar; },
    async removeContainer() {},
  });
  assert.deepEqual(tampered.tools, []);
  assert.equal(tampered.tools_manifest_sha256, null);
  assert.match(tampered.error ?? "", /embedded sha256 mismatch/);

  // 3. 非法格式 sha256 字段
  const malformedBytes = Buffer.from(JSON.stringify({ tools: ["git"], sha256: "not-hex" }), "utf8");
  const malformedTar = buildTarArchive([{ name: "tool-manifest.json", typeFlag: "0", content: malformedBytes }]);
  const malformed = await probeLocalRuntimeImageTools("sha256:" + "7".repeat(64), {
    async createContainer() { return "feedface123412341234"; },
    async copyToolManifestTar() { return malformedTar; },
    async removeContainer() {},
  });
  assert.deepEqual(malformed.tools, []);
  assert.equal(malformed.tools_manifest_sha256, null);
  assert.match(malformed.error ?? "", /invalid embedded tool-manifest sha256/);

  // 4. finally 清理失败时仅输出固定诊断类别，不掩盖主探测结果，不泄露原始 stderr
  const warnLogs: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnLogs.push(args); };
  try {
    const validBytes = Buffer.from(JSON.stringify({ tools: ["rg"] }), "utf8");
    const validTar = buildTarArchive([{ name: "tool-manifest.json", typeFlag: "0", content: validBytes }]);
    const res = await probeLocalRuntimeImageTools("sha256:" + "8".repeat(64), {
      async createContainer() { return "0123456789abcdef0123"; },
      async copyToolManifestTar() { return validTar; },
      async removeContainer() { throw new Error("SENSITIVE_DOCKER_DAEMON_SOCKET_LEAK"); },
    });
    assert.equal(res.error, null);
    assert.equal(res.tools_manifest_sha256, sha256Hex(validBytes));
  } finally {
    console.warn = origWarn;
  }
  const serialized = JSON.stringify(warnLogs);
  assert.match(serialized, /docker_rm_failed/);
  assert.equal(serialized.includes("SENSITIVE_DOCKER_DAEMON_SOCKET_LEAK"), false);
});
