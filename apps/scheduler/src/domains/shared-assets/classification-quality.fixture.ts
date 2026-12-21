import JSZip from "jszip";
import type { AssetFacet, AssetSelections } from "@deepsonar/shared-types";

// 模拟产品资料，标签手工编写。null 表示无法判断该维度，[] 表示明确没有适用值。
export type Labels = { [K in AssetFacet]: AssetSelections[K] | null };
export type Sample = {
  split: "校准" | "留出";
  project: string;
  family: string;
  id: string;
  group: "结构" | "归属" | "边界";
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
    return (id: string, group: Sample["group"], input: string | object, domains: Labels["domains"],
      kinds: Labels["kinds"], platforms: Labels["platforms"]) => {
      const bytes = Buffer.isBuffer(input) ? input : Buffer.from(typeof input === "string" ? input : JSON.stringify(input));
      rows.push({ split, project, family, id, group, bytes, labels: { domains, kinds, platforms } });
    };
  }

  const library = collection("校准", "借阅", "图书馆");
  library("借阅首页", "结构", { name: "借阅", start_url: "/books", display: "browser" }, ["web"], ["config"], []);
  library("借阅说明", "结构", "# 借阅\n\n凭卡借书。", [], ["document"], []);
  library("书单", "结构", "编号,书名\n01,拾光\n02,春日", [], ["dataset"], []);
  library("续借", "归属", { openapi: "3.0.3", info: { title: "续借", version: "1" }, paths: {} },
    ["web", "mobile"], ["api"], []);
  library("馆藏编号", "边界", "BOOK-0001", null, null, null);

  const music = collection("校准", "音符", "琴房");
  music("乐谱入口", "结构", "[Desktop Entry]\nName=乐谱\nType=Application\nExec=score", ["desktop"], ["config"], null);
  music("练习记录", "结构", "2025-02-09 15:00:00 INFO 保存完成", [], ["log"], []);
  music("节拍函数", "结构", "def beat(n):\n    return n % 4", [], ["source"], []);
  music("谱架", "结构", { "@context": "https://www.w3.org/2019/wot/td/v1", title: "谱架", actions: {} },
    ["iot"], ["config"], []);
  music("封面色", "边界", Buffer.from([0, 2, 3, 4]), null, null, null);

  // 结构组按文件内可见的标记标注，归属组额外使用模拟的产品背景。边界组覆盖未知、反例与冲突。
  const art = collection("留出", "展览", "美术馆");
  art("展厅首页", "结构", { short_name: "展厅", start_url: "./hall", display: "standalone" }, ["web"], ["config"], []);
  art("展览导览", "结构", { name: "导览", start_url: "/guide", display: "minimal-ui" }, ["web"], ["config"], []);
  art("展品页面", "结构", "<!doctype html><html><title>画作</title><body>山水</body></html>", ["web"], ["source"], []);
  art("藏品接口", "归属", { openapi: "3.1.0", info: { title: "藏品", version: "2.0" }, paths: {} },
    ["web", "mobile"], ["api"], []);
  art("开馆指引", "结构", "## 开馆时间\r\n\r\n周二至周日", [], ["document"], []);
  art("前台手册", "归属", "# 展品录入\n\n使用统一编号。", ["desktop", "web"], ["document"], ["windows", "macos"]);
  art("展签清单", "结构", "编号,展厅,画名\nA,1,远山\nB,2,初雪", [], ["dataset"], []);
  art("展品标题", "边界", { name: "Windows Android 桌面端", title: "Web 云平台", display: "browser" }, [], [], []);
  art("藏品说明", "边界", "示例\nfunction caption() { return '初雪' }\n本页解释示例用法。", [], ["document"], []);

  const map = collection("留出", "步行", "城市地图");
  map("街区入口", "结构", '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application/></manifest>',
    ["mobile"], ["config"], ["android"]);
  map("线路入口", "结构", '<?xml version="1.0"?>\n<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n<application android:label="地图" />\n</manifest>',
    ["mobile"], ["config"], ["android"]);
  const android = ["AndroidManifest.xml", "classes.dex", "resources.arsc"];
  const ios = ["Payload/Walk.app/Info.plist", "Payload/Walk.app/Walk"];
  map("步行版", "结构", await directory(...ios), ["mobile"], ["package"], ["ios"]);
  map("街区版", "结构", await directory(...android, "res/marker.txt"), ["mobile"], ["package"], ["android"]);
  map("路线版", "结构", await directory("Payload/Route.app/Route", "Payload/Route.app/Info.plist", "readme.txt"),
    ["mobile"], ["package"], ["ios"]);
  map("移动目录冲突", "边界", await directory(...android, ...ios), null, null, null);
  map("未完成的包", "边界", await directory("Payload/Path.app/Info.plist", "Payload/Path.app/icon.png"), null, null, null);
  map("归档说明", "边界", await directory("docs/AndroidManifest.xml", "docs/readme.md"), [], [], []);
  map("轨迹共用函数", "归属", "export function label(n) { return '第' + n + '站' }",
    ["web", "mobile", "desktop"], ["source"], ["android", "ios"]);
  map("鸿蒙定位说明", "归属", "# 鸿蒙步行导航\n\n使用城市地图服务接口。", ["mobile"], ["document"], ["harmony"]);
  map("鸿蒙术语对照", "边界", "HarmonyOS 与 OpenHarmony 界面文案对照表。", [], ["document"], []);

  const note = collection("留出", "笔记", "手帐");
  note("便签入口", "结构", "[Desktop Entry]\nType=Application\nName=便签\nExec=memo", ["desktop"], ["config"], null);
  note("日历入口", "结构", "[Desktop Entry]\r\nName=日历\r\nExec=calendar\r\nType=Application", ["desktop"], ["config"], null);
  note("桌面偏好", "结构", "Windows Registry Editor Version 5.00\n\n; 便签配色说明", ["desktop"], ["config"], ["windows"]);
  note("笔记偏好", "结构", "<plist><dict><key>NSPrincipalClass</key><string>NSApplication</string></dict></plist>",
    ["desktop"], ["config"], ["macos"]);
  note("离线手册", "结构", "%PDF-1.5\n% 模拟手册头尾\n%%EOF\n", [], ["document"], []);
  note("笔记合并", "归属", "def join_notes(a, b):\n    return a + b", ["desktop"], ["source"], ["linux"]);
  note("字体说明", "边界", "Android、Windows、Linux、macOS、iOS 字体对照。", [], ["document"], []);
  note("残缺入口", "边界", "[Desktop Entry]\nName=未完成\nType=Application", null, null, null);

  const farm = collection("留出", "花房", "温室");
  farm("湿度计", "结构", { "@context": ["https://www.w3.org/2022/wot/td/v1.1"], title: "湿度计", properties: { humidity: {} } },
    ["iot"], ["config"], []);
  farm("灯光", "结构", { "@context": "https://www.w3.org/2019/wot/td/v1", title: "灯光", events: {} },
    ["iot"], ["config"], []);
  farm("浇灌器", "结构", { "@context": "https://www.w3.org/2022/wot/td/v1.1", title: "浇灌器", actions: {} },
    ["iot"], ["config"], []);
  farm("温度计镜像占位", "归属", Buffer.from([0, 37, 11, 58, 2]), ["iot"], ["firmware"], []);
  farm("湿度计镜像占位", "归属", Buffer.from([18, 0, 29, 8, 14, 55]), ["iot"], ["firmware"], []);
  farm("采集记录", "归属", "时间,温度\n00:00,20\n01:00,19", ["iot", "server"], ["dataset"], []);
  farm("温度日记", "边界", { "@context": "日记", title: "温度记录", properties: {} }, [], [], []);
  farm("缺页说明", "边界", "%PDF-1.5\n缺尾", null, null, null);

  const shop = collection("留出", "订花", "花店");
  shop("订花服务", "结构", { apiVersion: "v1", kind: "Service", metadata: { name: "bouquet" }, spec: { ports: [{ port: 80 }] } },
    ["server"], ["config"], null);
  shop("库存服务", "结构", { kind: "Service", metadata: { name: "stock" }, apiVersion: "v1",
    spec: { ports: [{ port: 443, name: "stock" }] } }, ["server"], ["config"], null);
  shop("库存记录", "归属", "2025-02-01T12:00:00Z INFO bouquet.count=2", ["server"], ["log"], ["linux"]);
  shop("花束报价", "归属", { swagger: "2.0", info: { title: "报价", version: "1.1" }, paths: {} },
    ["server", "cloud"], ["api"], []);
  shop("运输接口", "结构", "openapi: 3.0.1\ninfo: {title: 鲜花, version: '1'}\npaths: {}", null, ["api"], []);
  shop("节日清单", "边界", { openapi: "3.0.0", name: "节日", paths: {} }, null, null, null);
  shop("说明和接口冲突", "边界", { openapi: "3.0.1", info: { title: "鲜花", version: "1" }, paths: {},
    name: "礼盒", display: "fullscreen", start_url: "/flowers" }, null, null, null);

  const photo = collection("留出", "相册", "相片冲印");
  photo("云相册", "结构", { AWSTemplateFormatVersion: "2010-09-09", Resources: { Album: { Type: "AWS::S3::Bucket" } } },
    ["cloud"], ["config"], []);
  photo("图片队列", "结构", { Resources: { Prints: { Type: "AWS::SQS::Queue" } }, AWSTemplateFormatVersion: "2010-09-09" },
    ["cloud"], ["config"], []);
  photo("照片存储", "结构", { type: "Microsoft.Storage/storageAccounts", apiVersion: "2023-01-01", name: "photos" },
    ["cloud"], ["config"], []);
  photo("相册同步", "归属", "# 同步说明\n\n统一使用相册编号。", ["cloud", "mobile"], ["document"], ["android", "ios"]);
  photo("预览记录", "归属", "2025-01-01 12:00 INFO album.preview=ready", ["cloud", "server"], ["log"], null);
  photo("普通资源", "边界", { Resources: { Album: { Type: "相片" } }, title: "云上相册" }, [], [], []);
  photo("未知图块", "边界", Buffer.from([17, 0, 42, 0, 33]), null, null, null);
  return rows;
}
