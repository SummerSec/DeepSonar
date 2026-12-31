import JSZip from "jszip";
import type { AssetFacet, AssetSelections } from "@deepsonar/shared-types";

// 模拟产品资料，标签手工编写。null 表示无法判断该维度，[] 表示明确没有适用值。
export type Labels = { [K in AssetFacet]: AssetSelections[K] | null };
export type Sample = {
  split: "校准" | "留出";
  project: string;
  family: string;
  id: string;
  group: "结构" | "边界";
  bytes: Buffer;
  labels: Labels;
};

// 只模拟目录结构。固定时间、平台与条目内容，包内没有可执行文件。
async function directory(...names: string[]) {
  const zip = new JSZip();
  for (const name of names) {
    zip.file(name, "样本占位", { date: new Date("2025-01-01T00:00:00Z"), createFolders: false });
  }
  return zip.generateAsync({ type: "nodebuffer", platform: "DOS", compression: "STORE" });
}

export async function classificationSamples() {
  const rows: Sample[] = [];
  function collection(split: Sample["split"], project: string, family: string) {
    return (id: string, group: Sample["group"], input: string | object, kinds: Labels["kinds"], platforms: Labels["platforms"]) => {
      const bytes = Buffer.isBuffer(input) ? input : Buffer.from(typeof input === "string" ? input : JSON.stringify(input));
      rows.push({ split, project, family, id, group, bytes, labels: { kinds, platforms } });
    };
  }

  const library = collection("校准", "借阅", "图书馆");
  library("借阅说明", "结构", "# 借阅\n\n凭卡借书。", ["document"], []);
  library("书单", "结构", "编号,书名\n01,拾光\n02,春日", ["dataset"], []);
  library("续借", "结构", { openapi: "3.0.3", info: { title: "续借", version: "1" }, paths: {} }, ["api"], []);
  library("馆藏编号", "边界", "BOOK-0001", null, null);

  const music = collection("校准", "音符", "琴房");
  music("练习记录", "结构", "2025-02-09 15:00:00 INFO 保存完成", ["log"], []);
  music("节拍函数", "结构", "def beat(n):\n    return n % 4", ["source"], []);
  music("封面色", "边界", Buffer.from([0, 2, 3, 4]), null, null);

  const art = collection("留出", "展览", "美术馆");
  art("展品页面", "结构", "<!doctype html><html><title>画作</title><body>山水</body></html>", ["source"], []);
  art("藏品接口", "结构", { openapi: "3.1.0", info: { title: "藏品", version: "2.0" }, paths: {} }, ["api"], []);
  art("开馆指引", "结构", "## 开馆时间\r\n\r\n周二至周日", ["document"], []);
  art("展签清单", "结构", "编号,展厅,画名\nA,1,远山\nB,2,初雪", ["dataset"], []);
  art("藏品说明", "边界", "示例\nfunction caption() { return '初雪' }\n本页解释示例用法。", [], []);

  const map = collection("留出", "步行", "城市地图");
  const android = ["AndroidManifest.xml", "classes.dex", "resources.arsc"];
  const ios = ["Payload/Walk.app/Info.plist", "Payload/Walk.app/Walk"];
  const harmony = ["pack.info", "module.json"];
  map("步行版", "结构", await directory(...ios), ["package"], ["ios"]);
  map("街区版", "结构", await directory(...android, "res/marker.txt"), ["package"], ["android"]);
  map("鸿蒙版", "结构", await directory(...harmony, "ets/modules.abc"), ["package"], ["harmony"]);
  map("路线版", "结构", await directory("Payload/Route.app/Route", "Payload/Route.app/Info.plist", "readme.txt"), ["package"], ["ios"]);
  map("移动目录冲突", "边界", await directory(...android, ...ios), null, null);
  map("未完成的包", "边界", await directory("Payload/Path.app/Info.plist", "Payload/Path.app/icon.png"), null, null);
  map("归档说明", "边界", await directory("docs/AndroidManifest.xml", "docs/readme.md"), [], []);
  map("轨迹共用函数", "结构", "export function label(n) { return '第' + n + '站' }", ["source"], []);

  const note = collection("留出", "笔记", "手帐");
  note("离线手册", "结构", "%PDF-1.5\n% 模拟手册头尾\n%%EOF\n", ["document"], []);
  note("笔记合并", "结构", "def join_notes(a, b):\n    return a + b", ["source"], []);
  note("缺页说明", "边界", "%PDF-1.5\n缺尾", null, null);

  const farm = collection("留出", "花房", "温室");
  farm("固件镜像", "结构", Buffer.from("hsqs\x00\x00\x00\x00"), ["firmware"], ["linux"]);
  farm("采集记录", "结构", "时间,温度\n00:00,20\n01:00,19", ["dataset"], []);
  farm("未知图块", "边界", Buffer.from([17, 0, 42, 0, 33]), null, null);

  const shop = collection("留出", "订花", "花店");
  shop("可执行程序", "结构", Buffer.from("\x7fELF\x02\x01\x01\x00"), ["package"], ["linux"]);
  shop("库存记录", "结构", "2025-02-01T12:00:00Z INFO bouquet.count=2", ["log"], []);
  shop("花束报价", "结构", { swagger: "2.0", info: { title: "报价", version: "1.1" }, paths: {} }, ["api"], []);
  shop("运输接口", "结构", "openapi: 3.0.1\ninfo: {title: 鲜花, version: '1'}\npaths: {}", ["api"], []);
  shop("节日清单", "边界", { openapi: "3.0.0", name: "节日", paths: {} }, null, null);
  shop("说明和接口冲突", "边界", {
    openapi: "3.0.1", info: { title: "鲜花", version: "1" }, paths: {},
    resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: "1735689600000000000", severityNumber: 9, body: { stringValue: "ok" } }] }] }],
  }, null, null);

  return rows;
}
