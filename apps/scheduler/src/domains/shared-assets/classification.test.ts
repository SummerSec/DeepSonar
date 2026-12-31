import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import JSZip from "jszip";
import {
  AssetClassificationOverride,
  assetCategoryNames,
  assetEvidenceCodes,
  assetFormats,
  assetPlatforms,
} from "@deepsonar/shared-types";
import { classificationDetail, effectiveSelection } from "./classification.js";
import {
  ASSET_HEAD_SAMPLE_MAX_FILE_BYTES,
  ASSET_INSPECTION_MAX_BYTES,
  ASSET_RULE_REVISION,
  inspectAsset as inspect,
  unknownAsset,
} from "./recognition.js";
import { buildOpenApiDocument } from "../../openapi.js";

async function inspectAsset(bytes: Buffer) {
  const observed = await inspect(bytes);
  assert.ok(observed, "正常负载下应在预算内完成识别");
  return observed;
}

const json = (value: object) => inspectAsset(Buffer.from(JSON.stringify(value)));
const api = { openapi: "3.1.0", info: { title: "订单", version: "1" }, paths: {} };
const otlp = {
  resourceLogs: [{
    scopeLogs: [{
      logRecords: [{ timeUnixNano: "1735689600000000000", severityNumber: 9, body: { stringValue: "ok" } }],
    }],
  }],
};

test("精简强特征规则自动生效，矛盾或残缺文件保守返回未知（#2015）", async () => {
  assert.equal(ASSET_RULE_REVISION, 12);
  assert.deepEqual(await json(api), {
    ...unknownAsset(),
    format: "json",
    evidence: "openapi",
    kinds: ["api"],
    inferred_domain_tags: ["api"],
    inferred_role: "spec",
  });
  const mixed = await json({ ...api, ...otlp });
  assert.deepEqual(mixed, { ...unknownAsset(), format: "json", evidence: "conflict" });
  assert.deepEqual(effectiveSelection(mixed, { kinds: ["api"] }), {
    kinds: ["api"],
    platforms: [],
    source: "manual",
  });
  assert.equal((await json({ openapi: "3.0.0", paths: {} })).evidence, "unknown");
  const source = await inspectAsset(Buffer.from("export function sum(a, b) { return a+b; }"));
  assert.deepEqual(source.kinds, ["source"]);
  assert.equal((await inspectAsset(Buffer.from("# 说明\n\n正文"))).evidence, "markdown");
  assert.equal((await inspectAsset(Buffer.from("%PDF-1.7\n%%EOF"))).format, "pdf");
  assert.equal((await inspectAsset(Buffer.from([0xff, 0, 14]))).format, "binary");
  assert.equal((await inspectAsset(Buffer.alloc(ASSET_INSPECTION_MAX_BYTES + 1))).evidence, "limit");
});

test("ELF 二进制与 SquashFS 固件魔数识别直接生效并推导角色与标签（#2015）", async () => {
  const elf = await inspectAsset(Buffer.from("\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00"));
  assert.deepEqual(elf, {
    format: "binary",
    evidence: "elf_binary",
    kinds: ["package"],
    platforms: ["linux"],
    inferred_domain_tags: ["binary", "linux"],
    inferred_role: "target",
  });
  assert.deepEqual(effectiveSelection(elf, null), {
    kinds: ["package"],
    platforms: ["linux"],
    source: "auto",
  });

  const squash = await inspectAsset(Buffer.from("hsqs\x00\x00\x00\x00"));
  assert.deepEqual(squash, {
    format: "binary",
    evidence: "squashfs_firmware",
    kinds: ["firmware"],
    platforms: ["linux"],
    inferred_domain_tags: ["iot", "firmware"],
    inferred_role: "target",
  });
});

test("内联表格和结构化日志只给出资料类型，不能把链接、残缺行或普通记录当成原始数据", async () => {
  const table = {
    name: "gallery",
    profile: "tabular-data-resource",
    schema: { fields: [{ name: "id" }, { name: "title" }] },
    data: [{ id: 1, title: "春" }, { id: 2, title: "夏" }],
  };
  assert.deepEqual(await json(table), { ...unknownAsset(), format: "json", evidence: "tabular_data", kinds: ["dataset"] });
  for (const edit of [
    { data: [] },
    { data: [...table.data, { id: 3, other: "秋" }] },
    { path: "other.json" },
    { schema: { fields: [{ name: "id" }, { name: "id" }] } },
    { profile: undefined },
  ]) {
    assert.equal((await json({ ...table, ...edit })).evidence, "unknown");
  }
  const record = { timeUnixNano: "1735689600000000000", severityNumber: 9, body: { stringValue: "已保存" } };
  const logs = (...logRecords: object[]) => ({ resourceLogs: [{ scopeLogs: [{ logRecords }] }] });
  assert.deepEqual(await json(logs(record)), { ...unknownAsset(), format: "json", evidence: "otlp_logs", kinds: ["log"] });
  for (const bad of [
    record,
    logs(),
    logs(record, {}),
    logs({ ...record, severityNumber: 25 }),
    logs({ ...record, timeUnixNano: "18446744073709551616" }),
    logs({ ...record, body: {} }),
  ]) {
    assert.equal((await json(bad)).evidence, "unknown");
  }
  assert.equal((await json({ ...table, ...logs(record) })).evidence, "conflict");
});

const textSample = (text: string) => inspectAsset(Buffer.from(text));

test("分隔表格核对表头、引用单元格、列宽和数据，只建议资料类型", async () => {
  for (const data of [
    "编号,书架\n01,甲\n02,乙",
    '\uFEFF名称,得分\r\n"春,夏",8.5\r\n"秋""冬",-1\r\n',
    '图名\t册数\n"海\n岛"\t12\n森林\t6',
  ]) assert.deepEqual(await textSample(data), { ...unknownAsset(), format: "text", evidence: "delimited_table", kinds: ["dataset"] });
  for (const data of [
    "项目,数目\n苹果,1", "编号,编号\n1,2\n2,3", "编号, 编号 \n1,2\n2,3",
    "标题,价格\n甲,1\n乙,2,3", '名称,价格\n"甲,1\n乙,2', "1,2\n3,4\n5,6",
    "清晨,天气晴朗\n午后,有时下雨\n晚上,月上柳梢", "物品,数量\n水,1\n米,",
    "\t名称\t金额\n甲\t1\n乙\t2", "名称\t数量\n甲\t1\n乙\t2\t", "名称,数量\n甲,1\n乙\t2",
    "名称,数量\n甲,1\n乙,2\n备注",
  ]) assert.equal((await textSample(data)).evidence, "unknown", data);
});

test("文本日志逐行核对日期、时间、级别与正文", async () => {
  const line = "2024-02-29T07:13:06.087Z INFO library.return=ok";
  for (const body of [line, "2025-03-11 12:00 WARN 书架已满", line + "\r\n2025-02-25T11:18:19+08:00 ERROR 出借中"]) {
    assert.deepEqual(await textSample(body), { ...unknownAsset(), format: "text", evidence: "timestamped_log", kinds: ["log"] });
  }
  for (const data of [
    line.replace("2024", "2023"), line.replace("07:", "24:"), line.replace("Z", "+29:00"),
    line.replace("INFO", "摘要"), "2024-02-29T07:13:06Z INFO", "其中一条\n" + line, line + "\n其他说明",
  ]) assert.equal((await textSample(data)).evidence, "unknown", data);
});

test("完整网页识别为 source 并推导 web 开放标签", async () => {
  const html = "<!doctype html><html><head><title>读书会</title></head><body><p>活动日历</p></body></html>";
  assert.deepEqual(await textSample(html), {
    ...unknownAsset(),
    format: "text",
    evidence: "html_page",
    kinds: ["source"],
    inferred_domain_tags: ["web"],
  });
  for (const page of [
    html.replace("<!doctype html>", ""), html.replace("读书会", " "),
    html.replace("</body>", ""), html.replace("<p>活动日历</p>", ""), html + "附录", "摘录\n" + html,
    html.replace("</html>", "附录</html>"), "<!doctype html><html><title>读书会</title><p>活动日历</p></html>",
  ]) assert.equal((await textSample(page)).evidence, "unknown", page);
});

test("JSON 重复字段保留格式并拒绝判断", async () => {
  for (const doc of [
    '{"openapi":"3.1.0","info":{"title":"甲","\\u0074itle":"乙","version":"1"},"paths":{}}',
    '{"a":1,"a":2}',
  ]) assert.deepEqual(await inspectAsset(Buffer.from(doc)), { ...unknownAsset(), format: "json", evidence: "conflict" });
});

test("识别有独立截止时间，停止这一份后仍可处理下一份，互不串用结果", async t => {
  const bytes = Buffer.from(JSON.stringify(api));
  const timer = new AbortController();
  const clock = t.mock.method(AbortSignal, "timeout", () => timer.signal);
  const started = inspect(bytes);
  await Promise.resolve();
  timer.abort();
  clock.mock.restore();
  assert.deepEqual(await started, { ...unknownAsset(), evidence: "limit" });
  assert.deepEqual((await json(api)).kinds, ["api"]);
  const stop = new AbortController();
  const cancelled = inspect(bytes, stop.signal);
  await Promise.resolve();
  stop.abort();
  assert.equal(await cancelled, undefined);
  assert.deepEqual((await json(api)).kinds, ["api"]);
});

test("解析线程收到文件后直接退出时保留待补算，后续文件交给新线程", async t => {
  const stop = t.mock.method(Worker.prototype, "postMessage", function (this: Worker) {
    void this.terminate();
  }, { times: 1 });
  assert.equal(await inspect(Buffer.from(JSON.stringify(api))), undefined);
  stop.mock.restore();
  assert.deepEqual((await json(api)).kinds, ["api"]);
});

test("解析线程冷启动超时归为平台暂不可用，不误记为原件永久超限", async t => {
  const kill = t.mock.method(Worker.prototype, "postMessage", function (this: Worker) {
    void this.terminate();
  }, { times: 1 });
  assert.equal(await inspect(Buffer.from(JSON.stringify(api))), undefined);
  kill.mock.restore();

  const bootTimer = new AbortController();
  const realTimeout = AbortSignal.timeout;
  const clock = t.mock.method(AbortSignal, "timeout", (ms: number) => (ms === 5000 ? bootTimer.signal : realTimeout(ms)));
  const cold = inspect(Buffer.from(JSON.stringify(api)));
  await Promise.resolve();
  bootTimer.abort();
  clock.mock.restore();
  assert.equal(await cold, undefined, "线程未就绪前超时不得返回 limit");
  assert.deepEqual((await json(api)).kinds, ["api"]);
});

test("构建产物 dist 下的真实解析线程能发送就绪信号，并验证冷启动恢复与超限回归", async (t) => {
  const distDir = new URL("../../../dist/domains/shared-assets/", import.meta.url);
  const distRecognition = new URL("recognition.js", distDir);
  const distRules = new URL("recognition-rules.js", distDir);
  if (!existsSync(distRecognition) || !existsSync(distRules)) {
    if (process.env.CI) assert.fail("CI 环境必须先构建 @deepsonar/scheduler 产物 dist/domains/shared-assets/recognition*.js");
    t.skip("本地尚未构建 @deepsonar/scheduler dist 产物，跳过编译产物解析线程实测");
    return;
  }
  const env: NodeJS.ProcessEnv = { ...process.env, DIST_RULES_URL: distRules.href, DIST_RECOGNITION_URL: distRecognition.href };
  delete env.NODE_OPTIONS;
  const script = `
    import assert from "node:assert/strict";
    import { once } from "node:events";
    import { Worker } from "node:worker_threads";

    const worker = new Worker(new URL(process.env.DIST_RULES_URL), {
      execArgv: [], env: {},
      resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 },
      workerData: { role: "shared-file-classification", maxTextBytes: 128 * 1024 },
    });
    const [ready] = await once(worker, "message", { signal: AbortSignal.timeout(5000) });
    assert.deepEqual(ready, { type: "ready" });
    await worker.terminate();

    const { inspectAsset, unknownAsset } = await import(process.env.DIST_RECOGNITION_URL);
    const apiSample = Buffer.from(JSON.stringify({ openapi: "3.1.0", info: { title: "订单", version: "1" }, paths: {} }));
    const realTimeout = AbortSignal.timeout;

    const bootAbort = new AbortController();
    AbortSignal.timeout = (ms) => (ms === 5000 ? bootAbort.signal : realTimeout(ms));
    const cold = inspectAsset(apiSample);
    await Promise.resolve();
    bootAbort.abort();
    AbortSignal.timeout = realTimeout;
    assert.equal(await cold, undefined);
    const recovered = await inspectAsset(apiSample);
    assert.equal(recovered?.evidence, "openapi");
    assert.deepEqual(recovered?.kinds, ["api"]);

    const parseAbort = new AbortController();
    AbortSignal.timeout = (ms) => (ms === 3000 ? parseAbort.signal : realTimeout(ms));
    const slow = inspectAsset(apiSample);
    await Promise.resolve();
    parseAbort.abort();
    AbortSignal.timeout = realTimeout;
    assert.deepEqual(await slow, { ...unknownAsset(), evidence: "limit" });
    const next = await inspectAsset(apiSample);
    assert.equal(next?.evidence, "openapi");
  `;
  await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", script], { env, timeout: 20_000 });
});

test("并发识别繁忙时返回待补算，空闲后按原内容识别", async () => {
  const batch = Array.from({ length: 16 }, () => inspect(Buffer.from(JSON.stringify(api))));
  const results = await Promise.all(batch);
  assert.ok(results.includes(undefined));
  assert.ok(results.some(Boolean));
  assert.equal((await json(api)).evidence, "openapi");
});

test("同一接口定义的 JSON、YAML 版本给出相同结果，严格拒绝歧义", async () => {
  const apiYaml = "openapi: 3.1.0\ninfo:\n  title: 阅读进度\n  version: '1'\npaths: {}\n";
  assert.deepEqual(await textSample(apiYaml), {
    ...unknownAsset(),
    format: "yaml",
    evidence: "openapi",
    kinds: ["api"],
    inferred_domain_tags: ["api"],
    inferred_role: "spec",
  });
  for (const text of [apiYaml + "paths: {}\n", apiYaml + "items: *missing",
    apiYaml + "a: &title 进度\nb: *title", apiYaml + "extra: !custom value", "openapi: 3.1.0\npaths: {}",
    "说明\n```yaml\n" + apiYaml + "```"]) {
    const result = await textSample(text);
    assert.deepEqual([result.kinds, result.platforms], [[], []]);
  }
});

test("ZIP 包识别 APK / IPA / HAP，混合包、加密或损坏包不猜平台（#2015）", async () => {
  async function archive(names: string[]) {
    const zip = new JSZip();
    for (const name of names) zip.file(name, "样例");
    return zip.generateAsync({ type: "nodebuffer" });
  }
  const android = ["AndroidManifest.xml", "classes.dex", "resources.arsc"];
  const ios = ["Payload/Orders.app/Info.plist", "Payload/Orders.app/Orders"];
  const harmony = ["pack.info", "module.json"];
  assert.deepEqual((await inspectAsset(await archive(android))).platforms, ["android"]);
  assert.deepEqual((await inspectAsset(await archive(ios))).platforms, ["ios"]);
  assert.deepEqual((await inspectAsset(await archive(harmony))).platforms, ["harmony"]);
  assert.deepEqual(await inspectAsset(await archive([...android, ...ios])),
    { ...unknownAsset(), format: "zip", evidence: "conflict" });
  assert.equal((await inspectAsset(await archive(["说明.txt"]))).evidence, "archive");
  const encrypted = Buffer.from(await archive(android));
  encrypted[encrypted.indexOf("PK\x01\x02") + 8] |= 1;
  for (const sample of [
    encrypted,
    (await archive(android)).subarray(0, -1),
    await archive(["classes.dex"]),
    await archive(["AndroidManifest.xml", "classes.dex"]),
    await archive(["Payload/Path.app/Info.plist", "Payload/Path.app/icon.png"]),
    await archive([...android, ...Array.from({ length: 260 }, (_, i) => String(i))]),
  ]) {
    const result = await inspectAsset(sample);
    assert.deepEqual([result.platforms, result.kinds], [[], []]);
  }
});

test("单轨人工覆盖优先于自动值，传 null 清除覆盖并恢复自动结果（#2015）", () => {
  const observed = { ...unknownAsset(), kinds: ["api" as const], platforms: ["android" as const] };
  assert.deepEqual(effectiveSelection(observed, null), {
    kinds: ["api"],
    platforms: ["android"],
    source: "auto",
  });
  assert.deepEqual(effectiveSelection(observed, { platforms: ["harmony"] }), {
    kinds: ["api"],
    platforms: ["harmony"],
    source: "manual",
  });
  assert.deepEqual(classificationDetail(undefined).revision, 0);
  assert.equal(classificationDetail(undefined).source, "auto");
  assert.equal(AssetClassificationOverride.safeParse(null).success, true);
  assert.equal(AssetClassificationOverride.safeParse({ platforms: ["harmony"] }).success, true);
  assert.equal(AssetClassificationOverride.safeParse({ kinds: ["api", "api"] }).success, false);
  assert.equal(AssetClassificationOverride.safeParse({ format: null }).success, false);
  assert.ok(assetPlatforms.includes("harmony"));
  assert.equal(assetCategoryNames.harmony, "HarmonyOS");
});

test("三类目录声明单轨筛选与排序，已退役 reclassify 端点不出现在 OpenAPI（#2015）", () => {
  const { paths } = buildOpenApiDocument() as { paths: Record<string, any> };
  for (const path of ["/projects/{id}/shared-assets", "/findings/{id}/shared-assets", "/platform/shared-assets"]) {
    const names = paths[path].get.parameters.map((p: { name: string }) => p.name);
    for (const key of ["kinds", "platforms", "sort", "origin", "lifecycle", "artifact_role", "domain_tag", "label"]) {
      assert.ok(names.includes(key), `${path} 缺少参数 ${key}`);
    }
    for (const retired of ["domains", "unclassified", "match"]) {
      assert.equal(names.includes(retired), false, `${path} 不得保留已退役参数 ${retired}`);
    }
    const platformsParam = paths[path].get.parameters.find((p: { name: string }) => p.name === "platforms");
    assert.deepEqual(platformsParam?.schema?.items?.enum, [...assetPlatforms]);
    const listing = paths[path].get.responses["200"].content["application/json"].schema;
    assert.ok(listing.required.includes("counts"));
    assert.ok(listing.required.includes("result_revision"));
    assert.deepEqual(listing.properties.counts?.required, ["total", "kinds", "platforms", "roles", "domain_tags"]);
    const required = paths[path].post.parameters.filter((p: { in: string; required: boolean }) => p.in === "header" && p.required);
    assert.deepEqual(required.map((p: { name: string }) => p.name), ["X-Asset-Key"]);
  }
  const detailSchema = paths["/shared-assets/{id}"].get.responses["200"].content["application/json"].schema;
  assert.deepEqual(detailSchema.properties.classification?.properties.platforms.items.enum, [...assetPlatforms]);
  const observed = detailSchema.properties.classification.properties.observations;
  assert.ok(observed.required.includes("evidence"));
  assert.deepEqual(observed.properties.evidence.enum, assetEvidenceCodes);
  assert.deepEqual(observed.properties.format.enum, assetFormats);
  const correction = paths["/shared-assets/{id}/classification"].patch.requestBody.content;
  assert.deepEqual(correction["application/json"].schema.required,
    ["version_id", "expected_classification_revision", "classification_override"]);
  assert.equal(paths["/projects/{id}/shared-assets/reclassify"], undefined);
  assert.equal(paths["/platform/shared-assets/reclassify"], undefined, "单轨自动识别已退役全局 reclassify 端点");
});

function buildUstarArchive(filename: string, body: string): Buffer {
  const header = Buffer.alloc(512, 0);
  const content = Buffer.from(body, "utf8");
  header.write(filename, 0, Math.min(filename.length, 100), "utf8");
  header.write("0000644\0", 100, 8, "latin1");
  header.write("0000000\0", 108, 8, "latin1");
  header.write("0000000\0", 116, 8, "latin1");
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "latin1");
  header.write("14700000000\0", 136, 12, "latin1");
  header.fill(0x20, 148, 156);
  header[156] = "0".charCodeAt(0);
  header.write("ustar\0", 257, 6, "latin1");
  header.write("00", 263, 2, "latin1");
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i]!;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  const padLen = (512 - (content.length % 512)) % 512;
  return Buffer.concat([header, content, Buffer.alloc(padLen, 0), Buffer.alloc(1024, 0)]);
}

test("#1806 审计证据源码（多语句 JS/TS/Python/Shell/C/Go/Rust）直接识别为 source", async () => {
  const samples = [
    "// harness\n'use strict';\nimport fs from 'node:fs';\nconst buf = fs.readFileSync('in.bin');\nfunction trigger(x) { return x.length; }\nconsole.log(trigger(buf));\n",
    "#!/usr/bin/env python3\n# repro script\n\nimport struct\ndef build(n):\n    return struct.pack('<I', n)\n\nif __name__ == '__main__':\n    print(build(1))\n",
    "#!/usr/bin/env bash\n# run harness\n\nset -euo pipefail\necho ok\n",
    "/* poc */\n#include <stdio.h>\nint main(void) {\n  return 0;\n}\n",
    "package main\nimport \"fmt\"\nfunc main() { fmt.Println(\"ok\") }\n",
    "use std::fs;\nfn main() { let _ = fs::read(\"a\"); }\n",
  ];
  for (const sample of samples) {
    const observed = await textSample(sample);
    assert.deepEqual(observed, { ...unknownAsset(), format: "text", evidence: "source", kinds: ["source"] }, sample);
    assert.deepEqual(effectiveSelection(observed, null).kinds, ["source"]);
  }
});

test("#1806 GZIP 与 POSIX TAR 归档只核验有界头部", async () => {
  const tar = buildUstarArchive("evidence/poc.js", "console.log(1);\n");
  assert.deepEqual(await inspectAsset(tar), { ...unknownAsset(), format: "tar", evidence: "tar_archive" });
  const tgz = gzipSync(tar);
  assert.deepEqual(await inspectAsset(tgz), { ...unknownAsset(), format: "gzip", evidence: "tar_archive" });
  const plainGz = gzipSync(Buffer.from("plain compressed output\n", "utf8"));
  assert.deepEqual(await inspectAsset(plainGz), { ...unknownAsset(), format: "gzip", evidence: "archive" });
  const fakeGz = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x03, 0xff, 0xff]);
  assert.deepEqual(await inspectAsset(fakeGz), { ...unknownAsset(), format: "binary", evidence: "unknown" });
});

test("#1806 结构化 JSON 结果、SARIF、JSONL 与扩展时间戳日志按内容结构识别", async () => {
  const arr = [{ case: "c1", status: "pass", ms: 12 }, { case: "c2", status: "fail", ms: 34 }];
  assert.deepEqual(await inspectAsset(Buffer.from(JSON.stringify(arr))), {
    ...unknownAsset(), format: "json", evidence: "json_records", kinds: ["dataset"],
  });
  const sarif = { version: "2.1.0", runs: [{ tool: { driver: { name: "CodeQL" } }, results: [] }] };
  assert.deepEqual(await json(sarif), {
    ...unknownAsset(), format: "json", evidence: "sarif_report", kinds: ["dataset"], inferred_role: "evidence",
  });
  const jsonl = '{"id":1,"case":"a"}\n{"id":2,"case":"b"}\n';
  assert.deepEqual(await textSample(jsonl), {
    ...unknownAsset(), format: "text", evidence: "json_lines", kinds: ["dataset"],
  });
  const structuredLog = '{"timestamp":"2026-12-24T10:00:00Z","level":"INFO","message":"start"}\n{"timestamp":"2026-12-24T10:00:01Z","level":"ERROR","message":"crash"}\n';
  assert.deepEqual(await textSample(structuredLog), {
    ...unknownAsset(), format: "text", evidence: "structured_log", kinds: ["log"],
  });
});

test("#1806 大文件有界头部采样与 UTF-8 截断边界回归", async () => {
  const largeLog = Buffer.from("2026-12-24T10:00:00Z INFO 中文审计日志条目 payload=ok\n".repeat(6000));
  assert.ok(largeLog.length > ASSET_INSPECTION_MAX_BYTES);
  assert.deepEqual(await inspectAsset(largeLog), { ...unknownAsset(), format: "text", evidence: "timestamped_log", kinds: ["log"] });
  const capped = await inspect(largeLog.subarray(0, ASSET_INSPECTION_MAX_BYTES), undefined, ASSET_HEAD_SAMPLE_MAX_FILE_BYTES + 1);
  assert.deepEqual(capped, { ...unknownAsset(), evidence: "limit" });

  const jsHeader = "const a = 1;\nconst b = 2;\nexport function run() { return a + b; }\n// ";
  const tail = Buffer.from("😀", "utf8").subarray(0, 3);
  const padBytes = ASSET_INSPECTION_MAX_BYTES - Buffer.byteLength(jsHeader, "utf8") - tail.length;
  const prefix = Buffer.concat([Buffer.from(jsHeader, "utf8"), Buffer.alloc(padBytes, 0x78), tail]);
  assert.deepEqual(await inspect(prefix, undefined, ASSET_INSPECTION_MAX_BYTES + 1024),
    { ...unknownAsset(), format: "text", evidence: "source", kinds: ["source"] });
});
