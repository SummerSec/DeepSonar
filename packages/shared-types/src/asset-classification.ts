import { z } from "zod";

// 仅用于人用目录的查找与说明。空集合表示没有依据，不能由标签推断权限。
export const assetDomains = ["web", "mobile", "desktop", "iot", "server", "cloud"] as const;
export const assetKinds = ["source", "api", "document", "package", "firmware", "config", "dataset", "log"] as const;
export const assetPlatforms = ["android", "ios", "windows", "macos", "linux"] as const;
export const assetFacets = ["domains", "kinds", "platforms"] as const;
export type AssetFacet = typeof assetFacets[number];
export type AssetSelections = {
  domains: Array<typeof assetDomains[number]>;
  kinds: Array<typeof assetKinds[number]>;
  platforms: Array<typeof assetPlatforms[number]>;
};

export const assetCategoryNames = {
  web: "Web", mobile: "移动端", desktop: "桌面客户端", iot: "IoT", server: "服务端", cloud: "云平台",
  source: "源代码", api: "接口定义", document: "说明文档", package: "安装包", firmware: "固件",
  config: "配置", dataset: "数据集", log: "日志",
  android: "Android", ios: "iOS", windows: "Windows", macos: "macOS", linux: "Linux",
} satisfies Record<AssetSelections[AssetFacet][number], string>;

function changes<T extends string>(values: readonly T[]) {
  const list = z.array(z.enum(values)).max(values.length).refine(
    (items) => new Set(items).size === items.length, "同一分类只能选择一次",
  );
  return z.object({ add: list, remove: list }).strict().refine(
    ({ add, remove }) => !add.some((v) => remove.includes(v)), "同一分类不能同时添加和排除",
  );
}

export const AssetClassificationChanges = z.object({
  domains: changes(assetDomains).nullable().optional(),
  kinds: changes(assetKinds).nullable().optional(),
  platforms: changes(assetPlatforms).nullable().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, "至少更正一个分类维度");
export type AssetClassificationChanges = z.infer<typeof AssetClassificationChanges>;
export type AssetCorrections = { [K in AssetFacet]?: NonNullable<AssetClassificationChanges[K]> };

export const assetFormats = ["text", "json", "yaml", "pdf", "zip", "binary", "unknown"] as const;
export const assetEvidenceCodes = [
  "openapi", "web_manifest", "android_manifest", "macos_app_plist", "desktop_entry", "thing_description", "cloud_template", "service",
  "expo_config", "tauri_config", "tabular_data", "otlp_logs", "delimited_table", "timestamped_log", "html_page",
  "source", "markdown", "pdf", "android_package", "ios_package", "archive", "conflict", "limit", "unknown",
] as const;
export type AssetObservations = AssetSelections & {
  format: typeof assetFormats[number];
  evidence: typeof assetEvidenceCodes[number];
};
export type AssetClassification = AssetSelections & {
  // 未经独立质量验收的建议单列，不改变精确结果和未确定状态。
  suggestions: AssetSelections;
  revision: number;
  pending: boolean;
  corrected: boolean;
};
export type AssetClassificationDetail = AssetClassification & {
  rule_revision: number;
  observations: AssetObservations;
  corrections: AssetCorrections;
};
