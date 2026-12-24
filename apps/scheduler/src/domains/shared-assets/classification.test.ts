import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import JSZip from "jszip";
import { AssetClassificationChanges, assetCategoryNames, assetEvidenceCodes, assetFormats, assetPlatforms } from "@deepsonar/shared-types";
import { classificationDetail, effectiveSelection } from "./classification.js";
import { ASSET_HEAD_SAMPLE_MAX_FILE_BYTES, ASSET_INSPECTION_MAX_BYTES, ASSET_RULE_REVISION, inspectAsset as inspect, unknownAsset } from "./recognition.js";
import { buildOpenApiDocument } from "../../openapi.js";

async function inspectAsset(bytes: Buffer) {
  const observed = await inspect(bytes);
  assert.ok(observed, "正常负载下应在预算内完成识别");
  return observed;
}

const json = (value: object) => inspectAsset(Buffer.from(JSON.stringify(value)));
const web = { name: "订单", start_url: "/orders", display: "browser" };
const api = { openapi: "3.1.0", info: { title: "订单", version: "1" }, paths: {} };

test("只根据文件结构建议分类，接口不推断产品领域，矛盾或残缺的清单不猜测", async () => {
  assert.deepEqual(await json(api), { ...unknownAsset(), format: "json", evidence: "openapi", kinds: ["api"] });
  const mixed = await json({ ...api, ...web });
  assert.deepEqual(mixed, { ...unknownAsset(), format: "json", evidence: "conflict" });
  assert.deepEqual(effectiveSelection(mixed, { domains: { add: ["web", "mobile"], remove: [] } }), {
    domains: ["mobile", "web"], kinds: [], platforms: [], suggestions: { domains: [], kinds: [], platforms: [] },
  });
  assert.equal((await json({ openapi: "3.0.0", paths: {} })).evidence, "unknown");
  assert.deepEqual((await json(web)).domains, ["web"]);
  assert.deepEqual((await json({ "@context": "https://www.w3.org/2019/wot/td/v1", title: "灯", properties: {} })).domains, ["iot"]);
  assert.deepEqual((await json({ AWSTemplateFormatVersion: "2010-09-09", Resources: { A: { Type: "AWS::S3::Bucket" } } })).domains, ["cloud"]);
  assert.deepEqual((await json({ apiVersion: "v1", kind: "Service", metadata: { name: "orders" }, spec: { ports: [{ port: 80 }] } })).domains, ["server"]);
  const desktop = await inspectAsset(Buffer.from("[Desktop Entry]\nName=订单\nType=Application\nExec=orders\n"));
  assert.deepEqual(desktop.domains, ["desktop"]);
  assert.deepEqual(desktop.platforms, []);
  const manifest = await inspectAsset(Buffer.from('<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application/></manifest>'));
  assert.deepEqual(manifest.platforms, ["android"]);
  const source = await inspectAsset(Buffer.from("export function sum(a, b) { return a+b; }"));
  assert.deepEqual(source.kinds, ["source"]);
  assert.deepEqual(source.domains, []);
  assert.equal((await inspectAsset(Buffer.from("# 说明\n\n正文"))).evidence, "markdown");
  assert.equal((await inspectAsset(Buffer.from("%PDF-1.7\n%%EOF"))).format, "pdf");
  assert.equal((await inspectAsset(Buffer.from([0xff, 0, 14]))).format, "binary");
  assert.equal((await inspectAsset(Buffer.alloc(ASSET_INSPECTION_MAX_BYTES + 1))).evidence, "limit");
  assert.equal((await inspectAsset(Buffer.from("AndroidManifest.xml\napplication/json"))).evidence, "unknown");
});

test("同一份 Expo 配置可明确列出网页端和移动端，不靠默认平台或应用名猜测", async () => {
  const expo = { name: "展览", slug: "gallery", platforms: ["ios", "web", "android"] };
  const observed = await json({ expo });
  assert.deepEqual(observed, { format: "json", evidence: "expo_config", domains: ["web", "mobile"],
    platforms: ["android", "ios"], kinds: ["config"] });
  assert.deepEqual(effectiveSelection(observed, { domains: { add: ["mobile"], remove: ["web"] } }), {
    domains: ["mobile"], kinds: [], platforms: [], suggestions: { domains: [], kinds: ["config"], platforms: ["android", "ios"] },
  });
  assert.deepEqual((await json({ expo: { ...expo, platforms: ["web"] } })).domains, ["web"]);
  assert.deepEqual((await json({ expo: { ...expo, platforms: ["ios"] } })).domains, ["mobile"]);
  for (const platforms of [undefined, [], ["web", "other"], ["android", "android"], "android"]) {
    assert.equal((await json({ expo: { ...expo, platforms } })).evidence, "unknown");
  }
  assert.equal((await json({ expo, ...api })).evidence, "conflict");
  assert.equal((await json({ ...expo })).evidence, "unknown");
});

test("桌面应用窗口和明确的打包目标同时成立才提示系统，按平台去重", async () => {
  const config = { $schema: "https://schema.tauri.app/config/2", identifier: "org.example.gallery",
    app: { windows: [{ title: "画册" }] }, bundle: { active: true, targets: ["nsis", "msi", "app", "dmg", "deb", "rpm"] } };
  assert.deepEqual(await json(config), { format: "json", evidence: "tauri_config",
    domains: ["desktop"], platforms: ["windows", "macos", "linux"], kinds: ["config"] });
  for (const [target, os] of [["msi", "windows"], ["nsis", "windows"], ["dmg", "macos"], ["app", "macos"],
    ["appimage", "linux"], ["deb", "linux"], ["rpm", "linux"], ["pacman", "linux"]]) {
    const observed = await json({ ...config, bundle: { active: true, targets: [target] } });
    assert.deepEqual(observed.platforms, [os], target);
  }
  for (const edit of [{ app: { windows: [] } }, { $schema: undefined }, { identifier: "" },
    { identifier: "org.example.some_app" }, { identifier: "com.tauri.dev" },
    { bundle: { ...config.bundle, active: false } }, { bundle: { active: true, targets: "all" } },
    { bundle: { active: true, targets: ["linux", "msi"] } }]) {
    assert.equal((await json({ ...config, ...edit })).evidence, "unknown");
  }
});

test("内联表格和结构化日志只给出资料类型，不能把链接、残缺行或普通记录当成原始数据", async () => {
  const table = { name: "gallery", profile: "tabular-data-resource", schema: { fields: [{ name: "id" }, { name: "title" }] },
    data: [{ id: 1, title: "春" }, { id: 2, title: "夏" }] };
  assert.deepEqual(await json(table), { ...unknownAsset(), format: "json", evidence: "tabular_data", kinds: ["dataset"] });
  for (const edit of [{ data: [] }, { data: [...table.data, { id: 3, other: "秋" }] },
    { path: "other.json" }, { schema: { fields: [{ name: "id" }, { name: "id" }] } }, { profile: undefined }]) {
    assert.equal((await json({ ...table, ...edit })).evidence, "unknown");
  }
  const record = { timeUnixNano: "1735689600000000000", severityNumber: 9, body: { stringValue: "已保存" } };
  const logs = (...logRecords: object[]) => ({ resourceLogs: [{ scopeLogs: [{ logRecords }] }] });
  assert.deepEqual(await json(logs(record)), { ...unknownAsset(), format: "json", evidence: "otlp_logs", kinds: ["log"] });
  for (const bad of [record, logs(), logs(record, {}), logs({ ...record, severityNumber: 25 }),
    logs({ ...record, timeUnixNano: "18446744073709551616" }), logs({ ...record, body: {} })]) {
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

test("文本日志逐行核对日期、时间、级别与正文，不由事件推断所属领域或系统", async () => {
  const line = "2024-02-29T07:13:06.087Z INFO library.return=ok";
  for (const body of [line, "2025-03-11 12:00 WARN 书架已满", line + "\r\n2025-02-25T11:18:19+08:00 ERROR 出借中"]) {
    assert.deepEqual(await textSample(body), { ...unknownAsset(), format: "text", evidence: "timestamped_log", kinds: ["log"] });
  }
  for (const data of [line.replace("2024", "2023"), line.replace("07:", "24:"), line.replace("Z", "+29:00"),
    line.replace("INFO", "摘要"), "2024-02-29T07:13:06Z INFO", "其中一条\n" + line, line + "\n其他说明",
  ]) assert.equal((await textSample(data)).evidence, "unknown", data);
});

test("完整网页与说明中的标签片段分开，不按网页里的内容推断其他领域", async () => {
  const html = "<!doctype html><html><head><title>读书会</title></head><body><p>活动日历</p></body></html>";
  assert.deepEqual(await textSample(html), { ...unknownAsset(), format: "text", evidence: "html_page", domains: ["web"], kinds: ["source"] });
  for (const page of [html.replace("<!doctype html>", ""), html.replace("读书会", " "),
    html.replace("</body>", ""), html.replace("<p>活动日历</p>", ""), html + "附录", "摘录\n" + html,
    html.replace("</html>", "附录</html>"), "<!doctype html><html><title>读书会</title><p>活动日历</p></html>",
  ]) assert.equal((await textSample(page)).evidence, "unknown", page);
});

test("桌面入口必须在同一组内完整声明，不能从其他段落借字段", async () => {
  const base = "[Desktop Entry]\nName=图书借阅\nType=Application\n";
  const action = "[Desktop Action Print]\nName=打印\nExec=print";
  assert.deepEqual((await textSample(base + "Exec=library\n" + action)).domains, ["desktop"]);
  for (const sample of [base + action, base + "Exec=  ", base + "Exec=library\nName=又名",
    base + "Exec=library\n[Desktop Entry]\nType=Link", base.replace("Entry]", "Entry]附录") + "Exec=library",
  ]) assert.deepEqual((await textSample(sample)).domains, [], sample);
});

test("应用声明须绑定 XML 根和直属元素，残缺、重名、错层和外部声明不产生建议", async () => {
  const root = '<manifest xmlns:android="http://schemas.android.com/apk/res/android">';
  const manifest = (body: string) => root + body + "</manifest>";
  assert.deepEqual((await textSample(manifest('<application android:label="阅览室"/>'))).platforms, ["android"]);
  assert.deepEqual((await textSample(manifest('<!-- 版本说明 --><application/>'))).platforms, ["android"]);
  for (const input of [manifest("<application>"), manifest("<application/><application/>"),
    manifest("<extra><application/></extra>"), manifest("<!-- <application/> -->"), manifest("<application/>") + manifest("<application/>"),
    "<!DOCTYPE manifest>" + manifest("<application/>"), manifest('<application xmlns="urn:example"/>'),
  ]) assert.equal((await textSample(input)).evidence, "unknown", input);
});

test("macOS 应用建议只取属性列表根字典的主类，不读取文件名或外部资源", async () => {
  const main = "<key>NSPrincipalClass</key><string>NSApplication</string>";
  const plist = (items: string) => '<plist version="1.0"><dict>' + items + "</dict></plist>";
  const declaration = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n';
  const other = "<key>语言</key><array><string>中文</string></array><key>显示</key><true/>";
  const app = "<key>CFBundlePackageType</key><string>APPL</string>";
  const selected = { domains: ["desktop"], kinds: ["config"], platforms: ["macos"] };
  for (const sample of [
    "<plist><dict>" + main + "</dict></plist>", declaration + plist(other + main + app),
    plist(main + "<key>字体</key><dict><key>大小</key><integer>14</integer></dict>"),
    plist(app + "<!-- 说明 -->" + main.replace("Application", "Applicati&#111;n")),
    plist("<key>CFBundleSupportedPlatforms</key><array><string>MacOSX</string></array>" + main),
  ]) {
    const observed = await textSample(sample);
    assert.deepEqual(observed, { ...selected, format: "text", evidence: "macos_app_plist" });
    assert.deepEqual(effectiveSelection(observed, {}), { domains: [], kinds: [], platforms: [], suggestions: selected });
  }
  for (const sample of [
    plist(main.replace("NSApplication", "UIApplication")), plist(main.replace("Class", "ClassName")),
    plist("<key>示例</key><dict>" + main + "</dict>"), plist("<!-- " + main + " -->"),
    plist(main + main), plist(main + app.replace("APPL", "FMWK")), plist(main + "<key>缺值</key>"),
    plist(main + "<string>多余</string>"), plist(main + "<key>示例</key><dict><key>缺值</key></dict>"),
    plist(main).replace("<dict>", '<dict xmlns="urn:sample">'), plist(main).replace("</dict>", ""),
    plist(main).replace("</plist>", "<dict/></plist>"), plist(main) + "附录", "<sample>" + plist(main) + "</sample>",
    "<!DOCTYPE plist>" + plist(main), declaration.replace("PropertyList-1.0.dtd", "other.dtd") + plist(main),
    declaration.replace("UTF-8", "UTF-16") + plist(main), plist(main).replace("1.0", "2.0"),
    "<!DOCTYPE plist [<!ENTITY title '便签'>]>" + plist(main),
  ]) assert.equal((await textSample(sample)).evidence, "unknown", sample);
  for (const hint of ["<key>LSRequiresIPhoneOS</key><true/>",
    "<key>CFBundleSupportedPlatforms</key><array><string>iPhoneOS</string></array>",
  ]) assert.deepEqual(await textSample(plist(main + hint)), { ...unknownAsset(), format: "text", evidence: "conflict" });
});

test("JSON 重复字段保留格式并拒绝判断，不能按字段顺序或转义后拼写取舍", async () => {
  for (const doc of [
    '{"name":"引用","display":"standalone","start_url":"/a","start_url":"/b"}',
    '{"openapi":"3.1.0","info":{"title":"甲","\\u0074itle":"乙","version":"1"},"paths":{}}',
    '{"expo":{"name":"花房","slug":"plant","platforms":["web"],"platforms":["ios"]}}',
  ]) assert.deepEqual(await inspectAsset(Buffer.from(doc)), { ...unknownAsset(), format: "json", evidence: "conflict" });
  assert.equal((await json({ ...web, hint: '"display": "browser"' })).evidence, "web_manifest");
});

test("识别有独立截止时间，停止这一份后仍可处理下一份，互不串用结果", async t => {
  const bytes = Buffer.from(JSON.stringify(web));
  const timer = new AbortController();
  const clock = t.mock.method(AbortSignal, "timeout", () => timer.signal);
  const started = inspect(bytes);
  // 让工作线程收到输入，再模拟本次时限耗尽，不依赖机器负载或真实等待。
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
  assert.deepEqual((await json(web)).domains, ["web"]);
  assert.deepEqual(bytes, Buffer.from(JSON.stringify(web)));
});

test("解析线程收到文件后直接退出时保留待补算，后续文件交给新线程", async t => {
  const stop = t.mock.method(Worker.prototype, "postMessage", function (this: Worker) {
    void this.terminate();
  }, { times: 1 });
  assert.equal(await inspect(Buffer.from(JSON.stringify(api))), undefined);
  stop.mock.restore();
  assert.deepEqual((await json(web)).domains, ["web"]);
});

test("解析线程冷启动超时归为平台暂不可用并保留待补算，不误记为原件永久超限", async t => {
  const kill = t.mock.method(Worker.prototype, "postMessage", function (this: Worker) {
    void this.terminate();
  }, { times: 1 });
  assert.equal(await inspect(Buffer.from(JSON.stringify(web))), undefined);
  kill.mock.restore();

  const bootTimer = new AbortController();
  const realTimeout = AbortSignal.timeout;
  const clock = t.mock.method(AbortSignal, "timeout", (ms: number) => (ms === 5000 ? bootTimer.signal : realTimeout(ms)));
  const cold = inspect(Buffer.from(JSON.stringify(api)));
  await Promise.resolve();
  bootTimer.abort();
  clock.mock.restore();
  assert.equal(await cold, undefined, "线程未就绪前超时不得返回 limit");
  assert.deepEqual((await json(api)).kinds, ["api"], "恢复后正常小文件应可重新识别");
});

test("构建产物 dist 下的真实解析线程能发送就绪信号，并分别通过冷启动恢复与文件解析超限回归", async (t) => {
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
    const webSample = Buffer.from(JSON.stringify({ name: "订单", start_url: "/orders", display: "browser" }));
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
    const slow = inspectAsset(webSample);
    await Promise.resolve();
    parseAbort.abort();
    AbortSignal.timeout = realTimeout;
    assert.deepEqual(await slow, { ...unknownAsset(), evidence: "limit" });
    const next = await inspectAsset(webSample);
    assert.equal(next?.evidence, "web_manifest");
    assert.deepEqual(next?.domains, ["web"]);
  `;
  await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", script], { env, timeout: 20_000 });
});

test("并发识别不无限缓存文件，繁忙时返回待补算，空闲后按原内容识别", async () => {
  const batch = Array.from({ length: 16 }, (_, i) => inspect(Buffer.from(JSON.stringify(i % 2 ? api : web))));
  const results = await Promise.all(batch);
  assert.ok(results.includes(undefined));
  assert.ok(results.some(Boolean));
  results.forEach((item, i) => {
    if (item) assert.equal(item.evidence, i % 2 ? "openapi" : "web_manifest");
  });
  assert.equal((await json(api)).evidence, "openapi");
});

test("同一接口定义和服务清单的 JSON、YAML 版本给出相同建议，严格拒绝歧义", async () => {
  const yaml = (value: string) => inspectAsset(Buffer.from(value));
  const apiYaml = "openapi: 3.1.0\ninfo:\n  title: 阅读进度\n  version: '1'\npaths: {}\n";
  assert.deepEqual(await yaml(apiYaml), { ...unknownAsset(), format: "yaml", evidence: "openapi", kinds: ["api"] });
  const service = "kind: Service\napiVersion: v1\nmetadata: {name: books}\nspec:\n  ports:\n    - port: 8080\n";
  assert.deepEqual(await yaml(service),
    { ...unknownAsset(), format: "yaml", evidence: "service", domains: ["server"], kinds: ["config"] });
  assert.deepEqual(await yaml(apiYaml + service), { ...unknownAsset(), format: "yaml", evidence: "conflict" });
  assert.deepEqual((await yaml("AWSTemplateFormatVersion: '2010-09-09'\nResources: {Book: {Type: 'AWS::S3::Bucket'}}")).domains,
    ["cloud"]);
  for (const text of [apiYaml + "paths: {}\n", apiYaml + "---\n" + service, apiYaml + "items: *missing",
    apiYaml + "a: &title 进度\nb: *title", apiYaml + "extra: !custom value", "openapi: 3.1.0\npaths: {}",
    "说明\n```yaml\n" + apiYaml + "```", "name: 网页\nstart_url: /\ndisplay: browser", service.replace("8080", "-1")]) {
    const result = await yaml(text);
    assert.deepEqual([result.domains, result.kinds, result.platforms], [[], [], []]);
  }
});

test("说明中的 YAML 示例不改变文档类别，完整清单仍可识别", async () => {
  const example = "apiVersion: v1\nkind: Service\nmetadata: {name: books}\nspec: {ports: [{port: 8080}]}";
  for (const text of [
    "# 说明\n\n示例如下\n\n```yaml\n" + example + "\n```",
    "# 说明\n\n接口节选\nopenapi: 3.1.0\n详见下一节",
  ]) {
    assert.deepEqual(await inspectAsset(Buffer.from(text)),
      { ...unknownAsset(), format: "text", evidence: "markdown", kinds: ["document"] });
  }
  assert.equal((await inspectAsset(Buffer.from("# 清单注释\n\n" + example))).evidence, "service");
});

test("普通说明中的代码示例不能决定整份资料类型，文件开头的独立函数仍给建议", async () => {
  for (const text of [
    "使用说明\nexport function count(xs) { return xs.length }\n以上是计数示例。",
    "单位换算示例\r\ndef as_hours(n):\r\n    return n / 60",
    "```js\nasync function show() { return '示例' }\n```",
    "function size(xs) { return xs.length }\n下一节介绍数组。",
  ]) {
    assert.deepEqual(await inspectAsset(Buffer.from(text)), { ...unknownAsset(), format: "text" });
  }
  for (const text of [
    "\n  export async function count(xs) {\n  return xs.length;\n}\n",
    "function size(xs) { return xs.length };",
    "\uFEFFasync def hours(n):\r\n    return n / 60\r\n",
  ]) {
    const result = await inspectAsset(Buffer.from(text));
    assert.deepEqual(result.kinds, ["source"]);
    assert.deepEqual(result.domains, []);
  }
});

test("仅检查有界目录，混合包、加密、损坏、超限或单个条目均不能决定安装平台", async () => {
  async function archive(names: string[]) {
    const zip = new JSZip();
    for (const name of names) zip.file(name, "样例");
    return zip.generateAsync({ type: "nodebuffer" });
  }
  const android = ["AndroidManifest.xml", "classes.dex", "resources.arsc"];
  const ios = ["Payload/Orders.app/Info.plist", "Payload/Orders.app/Orders"];
  const bytes = await archive(android);
  assert.deepEqual((await inspectAsset(bytes)).platforms, ["android"]);
  assert.deepEqual((await inspectAsset(await archive(ios))).platforms, ["ios"]);
  assert.deepEqual(await inspectAsset(await archive([...android, ...ios])),
    { ...unknownAsset(), format: "zip", evidence: "conflict" });
  assert.equal((await inspectAsset(await archive(["说明.txt"]))).evidence, "archive");
  const encrypted = Buffer.from(bytes);
  encrypted[encrypted.indexOf("PK\x01\x02") + 8] |= 1;
  for (const sample of [encrypted, bytes.subarray(0, -1), await archive(["classes.dex"]),
    await archive([...android, ...Array.from({ length: 260 }, (_, i) => String(i))])]) {
    const result = await inspectAsset(sample);
    assert.deepEqual([result.domains, result.platforms, result.kinds], [[], [], []]);
  }
});

test("逐维度更正保留自动依据，删除排除值后使用当前自动结果", () => {
  const observed = { ...unknownAsset(), domains: ["web" as const], kinds: ["config" as const] };
  const change = { domains: { add: ["iot" as const], remove: ["web" as const] } };
  assert.deepEqual(effectiveSelection(observed, change), {
    domains: ["iot"], kinds: [], platforms: [], suggestions: { domains: [], kinds: ["config"], platforms: [] },
  });
  assert.deepEqual(effectiveSelection(observed, {}).domains, []);
  assert.deepEqual(effectiveSelection(observed, {}).suggestions.domains, ["web"]);
  assert.deepEqual(classificationDetail(undefined).revision, 0);
  for (const invalid of [{}, { domains: { add: ["web", "web"], remove: [] } },
    { domains: { add: ["web"], remove: ["web"] } }, { format: null }, { kinds: { add: ["web"], remove: [] } }]) {
    assert.equal(AssetClassificationChanges.safeParse(invalid).success, false);
  }
  assert.equal(AssetClassificationChanges.safeParse({ ...change, platforms: null }).success, true);
  assert.ok(assetPlatforms.includes("harmony"));
  assert.equal(assetCategoryNames.harmony, "HarmonyOS");
  const harmony = { platforms: { add: ["harmony" as const], remove: [] } };
  assert.equal(AssetClassificationChanges.safeParse(harmony).success, true);
  assert.deepEqual(effectiveSelection(observed, harmony).platforms, ["harmony"]);
});

test("三类目录声明相同的多值筛选，编辑请求明确区分文件和两类 JSON", () => {
  const { paths } = buildOpenApiDocument() as { paths: Record<string, {
    get: {
      parameters: { name: string; schema?: { items?: { enum?: string[] } } }[];
      responses: Record<string, { content: Record<string, {
        schema: {
          required: string[];
          properties: {
            counts?: { required: string[] };
            result_revision?: { type: string; pattern: string };
            classification?: { properties: { platforms: { items: { enum: string[] } } } };
          };
        };
      }> }>;
    };
    post: { parameters: { name: string; required: boolean; in: string }[]; requestBody: { content: Record<string, unknown> } };
    delete: { parameters: { name: string; required: boolean; in: string; schema: { format: string } }[];
      responses: Record<string, { content: Record<string, { schema: { required: string[] } }> }> };
    patch: { requestBody: { content: Record<string, { schema: { required: string[]; properties?: Record<string, unknown> } }> } };
  }> };
  for (const path of ["/projects/{id}/shared-assets", "/findings/{id}/shared-assets", "/platform/shared-assets"]) {
    const names = paths[path].get.parameters.map((p) => p.name);
    for (const key of ["domains", "kinds", "platforms", "unclassified", "match"]) assert.ok(names.includes(key));
    const platformsParam = paths[path].get.parameters.find((p) => p.name === "platforms");
    assert.deepEqual(platformsParam?.schema?.items?.enum, [...assetPlatforms]);
    assert.ok(platformsParam?.schema?.items?.enum?.includes("harmony"));
    const listing = paths[path].get.responses["200"].content["application/json"].schema;
    assert.ok(listing.required.includes("counts"));
    assert.ok(listing.required.includes("result_revision"));
    assert.equal(listing.properties.result_revision?.type, "string");
    assert.equal(listing.properties.result_revision?.pattern, "^[0-9a-f]{64}$");
    assert.deepEqual(listing.properties.counts?.required, ["exact", "suggested", "pending", "domains", "kinds", "platforms"]);
    const required = paths[path].post.parameters.filter((p) => p.in === "header" && p.required);
    assert.deepEqual(required.map((p) => p.name), ["X-Asset-Key"]);
  }
  const detailSchema = paths["/shared-assets/{id}"].get.responses["200"].content["application/json"].schema;
  assert.deepEqual(detailSchema.properties.classification?.properties.platforms.items.enum, [...assetPlatforms]);
  const detail = detailSchema.properties as unknown as {
    classification: { properties: { observations: { required: string[]; properties: Record<string, { enum: string[] }> } } };
  };
  const observed = detail.classification.properties.observations;
  assert.ok(observed.required.includes("evidence"));
  assert.deepEqual(observed.properties.evidence.enum, assetEvidenceCodes);
  assert.ok(observed.properties.evidence.enum.includes("macos_app_plist"));
  assert.deepEqual(observed.properties.format.enum, assetFormats);
  const { content } = paths["/shared-assets/{id}"].patch.requestBody;
  assert.deepEqual(Object.keys(content), ["application/json"]);
  assert.deepEqual(content["application/json"].schema.required, ["expected_version", "expected_metadata_etag"]);
  const correction = paths["/shared-assets/{id}/classification"].patch.requestBody.content;
  assert.deepEqual(correction["application/json"].schema.required,
    ["version_id", "expected_classification_revision", "classification_changes"]);
  assert.ok(JSON.stringify(correction["application/json"].schema).includes("\"harmony\""));
  const remove = paths["/shared-assets/{id}"].delete;
  const expected = remove.parameters.filter(p => p.in === "header" && p.required);
  assert.deepEqual(expected.map(p => [p.name, p.schema.format]), [["X-Expected-Version-Id", "uuid"]]);
  assert.deepEqual(remove.responses["200"].content["application/json"].schema.required, ["deleted", "mode", "id", "version_id", "reason"]);
  assert.ok(remove.responses["409"]);
  const upload = paths["/shared-assets/{id}/versions"].post;
  assert.deepEqual(Object.keys(upload.requestBody.content), ["application/octet-stream"]);
  assert.deepEqual(upload.parameters.filter((p) => p.in === "header" && p.required).map((p) => p.name), ["X-Expected-Version"]);
  for (const path of ["/projects/{id}/shared-assets", "/findings/{id}/shared-assets", "/platform/shared-assets"]) {
    assert.ok(paths[path].get.parameters.some((p) => p.name === "label"), `${path} 应声明业务标签筛选参数`);
  }
  assert.equal(paths["/projects/{id}/shared-assets/reclassify"], undefined, "项目级写权限不得直接暴露全局维护补算入口");
  const platformReclassify = paths["/platform/shared-assets/reclassify"]?.post as Record<string, any> | undefined;
  assert.ok(platformReclassify, "管理员全局补算端点应出现在 OpenAPI 中");
  assert.ok(platformReclassify.requestBody?.content?.["application/json"]?.schema?.properties?.dry_run);
  assert.deepEqual(
    platformReclassify.responses["200"].content["application/json"].schema.required,
    ["scheduled", "dry_run", "scope", "rule_revision", "pending"],
  );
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

test("#1806 审计证据源码（多语句 JS/TS/Python/Shell/C/Go/Rust）只进入 source 建议，不误判文档片段", async () => {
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
    assert.deepEqual(effectiveSelection(observed, {}).kinds, []);
    assert.deepEqual(effectiveSelection(observed, {}).suggestions.kinds, ["source"]);
  }
  assert.equal((await textSample("# 审计说明\n\n这里记录了一个复现步骤。")).evidence, "markdown");
});

test("#1806 GZIP 与 POSIX TAR 归档只核验有界头部，不依赖文件名且不误判随机二进制", async () => {
  const tar = buildUstarArchive("evidence/poc.js", "console.log(1);\n");
  assert.deepEqual(await inspectAsset(tar), { ...unknownAsset(), format: "tar", evidence: "tar_archive" });
  const tgz = gzipSync(tar);
  assert.deepEqual(await inspectAsset(tgz), { ...unknownAsset(), format: "gzip", evidence: "tar_archive" });
  const plainGz = gzipSync(Buffer.from("plain compressed output\n", "utf8"));
  assert.deepEqual(await inspectAsset(plainGz), { ...unknownAsset(), format: "gzip", evidence: "archive" });
  const fakeGz = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x03, 0xff, 0xff]);
  assert.deepEqual(await inspectAsset(fakeGz), { ...unknownAsset(), format: "binary", evidence: "unknown" });
});

test("#1806 结构化 JSON 结果、SARIF、JSONL 与扩展时间戳日志按内容结构识别并保持重复键冲突语义", async () => {
  const arr = [{ case: "c1", status: "pass", ms: 12 }, { case: "c2", status: "fail", ms: 34 }];
  assert.deepEqual(await inspectAsset(Buffer.from(JSON.stringify(arr))), {
    ...unknownAsset(), format: "json", evidence: "json_records", kinds: ["dataset"],
  });
  assert.equal((await inspectAsset(Buffer.from('[{"a":1,"a":2},{"a":3,"b":4}]'))).evidence, "conflict");

  const report = { target: "v8", total: 2, passed: 1, failed: 1, results: arr };
  assert.deepEqual(await json(report), {
    ...unknownAsset(), format: "json", evidence: "json_records", kinds: ["dataset"],
  });
  const sarif = { version: "2.1.0", runs: [{ tool: { driver: { name: "CodeQL" } }, results: [] }] };
  assert.deepEqual(await json(sarif), {
    ...unknownAsset(), format: "json", evidence: "sarif_report", kinds: ["dataset"],
  });
  // 带外链 path 的数组元素不得按数据集采信
  assert.equal((await inspectAsset(Buffer.from(JSON.stringify([
    { id: 1, path: "file:///etc/passwd" }, { id: 2, path: "file:///etc/hosts" },
  ])))).evidence, "unknown");

  const jsonl = '{"id":1,"case":"a"}\n{"id":2,"case":"b"}\n';
  assert.deepEqual(await textSample(jsonl), {
    ...unknownAsset(), format: "text", evidence: "json_lines", kinds: ["dataset"],
  });
  const structuredLog = '{"timestamp":"2026-12-24T10:00:00Z","level":"INFO","message":"start"}\n{"timestamp":"2026-12-24T10:00:01Z","level":"ERROR","message":"crash"}\n';
  assert.deepEqual(await textSample(structuredLog), {
    ...unknownAsset(), format: "text", evidence: "structured_log", kinds: ["log"],
  });
  assert.equal((await textSample('{"a":1,"a":2}\n{"a":1,"b":2}\n')).evidence, "conflict");

  for (const logBody of [
    "[2026-12-24 10:00:00] [INFO] harness started\n[2026-12-24 10:00:01] [WARNING] retry=1",
    "2026-12-24 10:00:00,123 CRITICAL: assertion failed",
  ]) {
    assert.deepEqual(await textSample(logBody), { ...unknownAsset(), format: "text", evidence: "timestamped_log", kinds: ["log"] });
  }
  assert.equal((await textSample("[2023-02-29 10:00:00] INFO invalid-leap-day")).evidence, "unknown");
});

test("#1806 128–256 KiB 文本直接识别，>256 KiB 做有界头部采样并保持 limit 独立语义", async () => {
  // 160 KiB（介于 128 KiB 与 256 KiB 之间）的源码不再误报 limit
  const mediumJs = "import fs from 'node:fs';\nconst rows = [\n" + "  'item',\n".repeat(16_000) + "];\nexport function count() { return rows.length; }\n";
  assert.ok(Buffer.byteLength(mediumJs) > 131_072 && Buffer.byteLength(mediumJs) < ASSET_INSPECTION_MAX_BYTES);
  assert.deepEqual((await textSample(mediumJs)).kinds, ["source"]);

  // > 256 KiB 的 .tar.gz 归档通过有界头部采样识别为 tar_archive
  const largeTar = buildUstarArchive("evidence/dump.txt", "A".repeat(320 * 1024));
  const largeTgz = gzipSync(largeTar, { level: 0 });
  assert.ok(largeTgz.length > ASSET_INSPECTION_MAX_BYTES);
  assert.deepEqual(await inspectAsset(largeTgz), { ...unknownAsset(), format: "gzip", evidence: "tar_archive" });

  // > 256 KiB 且在 256 KiB 边界跨多字节中文字符的时间戳日志可安全采样
  const logLine = "2026-12-24T10:00:00Z INFO 中文审计日志条目 payload=ok\n";
  const largeLog = Buffer.from(logLine.repeat(Math.ceil((ASSET_INSPECTION_MAX_BYTES + 4096) / Buffer.byteLength(logLine))));
  assert.ok(largeLog.length > ASSET_INSPECTION_MAX_BYTES);
  assert.deepEqual(await inspectAsset(largeLog), { ...unknownAsset(), format: "text", evidence: "timestamped_log", kinds: ["log"] });

  // > 256 KiB 未闭合的大型单个 JSON 对象保持独立 limit 语义（不猜测不完整文档）
  const hugeJson = Buffer.from(`{"records":[${'"x",'.repeat(70_000)}"end"]}`);
  assert.ok(hugeJson.length > ASSET_INSPECTION_MAX_BYTES);
  assert.deepEqual(await inspectAsset(hugeJson), { ...unknownAsset(), evidence: "limit" });

  // 超出最大头部采样上限（totalBytes > 32 MiB）保持独立 limit 语义
  const capped = await inspect(largeLog.subarray(0, ASSET_INSPECTION_MAX_BYTES), undefined, ASSET_HEAD_SAMPLE_MAX_FILE_BYTES + 1);
  assert.deepEqual(capped, { ...unknownAsset(), evidence: "limit" });
});

test("#1806 规则修订递增后旧版记录标记待补算，补算保留人工更正且新结果仅入建议", () => {
  assert.ok(ASSET_RULE_REVISION >= 11);
  const oldRow = classificationDetail({
    rule_revision: 10,
    revision: 2,
    observations_json: { ...unknownAsset(), format: "text", evidence: "unknown" },
    corrections_json: { kinds: { add: ["document"], remove: [] } },
  });
  assert.equal(oldRow.pending, true);
  assert.deepEqual(oldRow.kinds, ["document"]);
  assert.deepEqual(oldRow.suggestions.kinds, []);

  const updated = effectiveSelection(
    { ...unknownAsset(), format: "text", evidence: "source", kinds: ["source"] },
    { kinds: { add: ["document"], remove: [] } },
    ASSET_RULE_REVISION,
  );
  assert.deepEqual(updated.kinds, ["document"]);
  assert.deepEqual(updated.suggestions.kinds, ["source"]);
});

test("#1806 评审回归：头部采样 2/3/4 字节完整与截断 UTF-8 均正常识别，# 注释开头 Python 与 Markdown 互不误判", async () => {
  // 1. 256 KiB 采样边界：末尾为完整或截断的 2/3/4 字节 UTF-8 字符均不得误落 limit
  const jsHeader = "const a = 1;\nconst b = 2;\nexport function run() { return a + b; }\n// ";
  const utf8Samples: Array<{ name: string; tail: Buffer }> = [
    { name: "2-byte complete (é)", tail: Buffer.from("é", "utf8") },
    { name: "2-byte truncated", tail: Buffer.from("é", "utf8").subarray(0, 1) },
    { name: "3-byte complete (中)", tail: Buffer.from("中", "utf8") },
    { name: "3-byte truncated (2/3)", tail: Buffer.from("中", "utf8").subarray(0, 2) },
    { name: "3-byte truncated (1/3)", tail: Buffer.from("中", "utf8").subarray(0, 1) },
    { name: "4-byte complete (😀)", tail: Buffer.from("😀", "utf8") },
    { name: "4-byte truncated (3/4)", tail: Buffer.from("😀", "utf8").subarray(0, 3) },
    { name: "4-byte truncated (1/4)", tail: Buffer.from("😀", "utf8").subarray(0, 1) },
  ];
  for (const sample of utf8Samples) {
    const padBytes = ASSET_INSPECTION_MAX_BYTES - Buffer.byteLength(jsHeader, "utf8") - sample.tail.length;
    const prefix = Buffer.concat([Buffer.from(jsHeader, "utf8"), Buffer.alloc(padBytes, 0x78), sample.tail]);
    assert.equal(prefix.length, ASSET_INSPECTION_MAX_BYTES);
    const observed = await inspect(prefix, undefined, ASSET_INSPECTION_MAX_BYTES + 1024);
    assert.deepEqual(observed, { ...unknownAsset(), format: "text", evidence: "source", kinds: ["source"] }, `UTF-8 采样边界失败: ${sample.name}`);
  }

  // 2. # 注释开头、无 shebang 的 Python 脚本应识别为 source，含围栏代码块的 Markdown 仍保持 document
  const commentedPy = Buffer.from("# sample script\nimport json\n\ndef render():\n    return json.dumps(42)\n");
  assert.deepEqual(await inspectAsset(commentedPy), { ...unknownAsset(), format: "text", evidence: "source", kinds: ["source"] });

  const markdownWithPy = Buffer.from("# Sample Guide\n\nUse the following snippet to serialize values:\n\n```python\nimport json\n\ndef render():\n    return json.dumps(42)\n```\n");
  assert.deepEqual(await inspectAsset(markdownWithPy), { ...unknownAsset(), format: "text", evidence: "markdown", kinds: ["document"] });
});
