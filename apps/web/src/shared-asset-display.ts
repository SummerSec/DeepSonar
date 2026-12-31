import {
  assetCategoryNames, assetKinds, assetPlatforms, type AssetClassificationSource, type AssetFacet,
  type AssetObservations, type AssetSelections, type SharedAssetArtifactRole,
  type SharedAssetRetentionHoldReason, type SharedAssetUsageSummary,
} from "@deepsonar/shared-types";
import type { AssetVersionGuard } from "./api";

export function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 ** 2).toFixed(1)} MB`;
}

export const facetValues = { kinds: assetKinds, platforms: assetPlatforms };
export const facetNames: Record<AssetFacet, string> = { kinds: "资料类型", platforms: "适用平台" };
export const artifactRoleLabels: Record<SharedAssetArtifactRole, string> = {
  target: "测试目标",
  spec: "接口/规范",
  harness: "复现/脚本",
  config: "配置",
  evidence: "证据",
  other: "其他",
};
export const originLabels: Record<"human" | "agent" | "system", string> = {
  human: "人工上传",
  agent: "Agent 发布",
  system: "系统生成",
};
export const classificationSourceLabels: Record<AssetClassificationSource, string> = {
  auto: "自动",
  manual: "人工",
};
export const formatNames = {
  text: "文本", json: "JSON", yaml: "YAML", zip: "ZIP", gzip: "GZIP", tar: "TAR", binary: "二进制", pdf: "PDF", unknown: "格式未确定",
} satisfies Record<AssetObservations["format"], string>;
const explanations: Record<AssetObservations["evidence"], string> = {
  openapi: "符合接口定义的版本、说明和路径结构。",
  ios_package: "目录包含 iOS 应用清单和同名程序。",
  android_package: "目录同时包含 Android 应用清单、程序和资源表。",
  harmony_package: "归档包含 HarmonyOS 应用清单或包配置。",
  elf_binary: "文件头包含 ELF 可执行文件或共享库签名。",
  squashfs_firmware: "文件头包含 SquashFS 固件镜像签名。",
  tabular_data: "文件包含表格字段定义，各行数据与字段一一对应。",
  json_records: "JSON 包含结构一致的记录数组或结构化测试与审计结果。",
  sarif_report: "JSON 符合 SARIF 静态分析与审计结果报告结构。",
  json_lines: "每行都是结构一致的 JSON 对象记录。",
  otlp_logs: "OpenTelemetry 日志按来源分组，每条记录都有时间、级别和正文。",
  structured_log: "每行都是包含时间、日志级别和正文的 JSON 日志记录。",
  delimited_table: "表格的列名不重复，各行列数相同，并含数值列。",
  timestamped_log: "每行都包含日期、时间、日志级别和事件内容。",
  html_page: "网页包含完整的 HTML 文档结构、标题和正文。",
  source: "文本包含明确的程序源码结构（如脚本解释器声明、导入语句或函数定义）。",
  markdown: "文本包含 Markdown 标题和正文。",
  pdf: "文件包含 PDF 开头和结束标记。",
  tar_archive: "文件包含有效的 TAR 归档头结构。",
  archive: "压缩包或归档文件，按需解包查看。",
  conflict: "分类依据不一致，未自动设定分类。",
  limit: "文件超出自动识别范围，仍可按名称查找。",
  unknown: "未命中强特征规则，仍可按名称和标签查找。",
};

export function evidenceText(observed: AssetObservations) {
  return explanations[observed.evidence];
}

export function facetText(values: readonly AssetSelections[AssetFacet][number][], short = false) {
  const names = values.map((v) => assetCategoryNames[v]);
  return short && names.length > 1 ? `${names[0]} +${names.length - 1}` : names.join("、");
}

interface WriteProblem {
  error?: string;
  current_version?: number;
  duplicate_version?: number;
  asset_id?: string;
  metadata_etag?: string;
}

function writeProblem(status: number, info: WriteProblem | null) {
  if (status === 401) return "登录已失效，请重新登录。";
  if (status === 403) return "当前账号无权修改此文件。";
  if (status === 404) return "文件已不在当前目录，请刷新目录。";
  switch (info?.error) {
    case "asset_classification_conflict": return "分类已更新。你的选择已保留，请先查看最新分类。";
    case "asset_version_conflict": return `文件已更新${info.current_version ? `到第 ${info.current_version} 版` : ""}。请核对后再提交。`;
    case "asset_metadata_conflict": return "文件说明已更新，请核对后再提交。";
    case "immutable_asset_key_exists": return "这个路径已有同名文件，请更换路径后另存。";
    case "asset_content_version_exists": return info.duplicate_version
      ? `内容与第 ${info.duplicate_version} 版相同，未更新。` : "内容与历史版本相同，未更新。";
    case "asset_quota_exceeded": return "存储空间不足，文件未更新。";
    case "asset_quarantined": return "文件已隔离，无法修改。";
    case "asset_archived": return "文件已归档，请先恢复后再操作。";
    case "asset_not_archived_conflict": return "文件当前不是归档状态，请刷新目录。";
    case "asset_restore_key_conflict": return "活跃目录中已有同名或冲突路径的文件，无法直接恢复，请先处理冲突文件。";
    case "invalid_asset_key": return "请用相对路径和正斜杠，避开空目录、冒号和上级目录。";
  }
  if (status === 413) return "文件过大，请选择更小的文件。";
  if (status === 409) return "路径与已有文件冲突，请检查目录和文件名。";
  if (status === 400) return "提交内容不符合要求，请检查文件和填写的内容。";
  return "保存结果暂时无法确认，请核对当前版本。";
}

export class AssetWriteError extends Error {
  readonly existing?: AssetVersionGuard;
  readonly needsReview: boolean;
  readonly versionConflict: boolean;
  readonly reviewHold: boolean;
  constructor(status: number, info: WriteProblem | null) {
    super(writeProblem(status, info));
    this.versionConflict = status === 409 && info?.error === "asset_version_conflict";
    this.reviewHold = status === 409 && info?.error === "asset_review_hold_conflict";
    this.needsReview = status === 408 || status >= 500 || this.versionConflict ||
      status === 409 && ["asset_metadata_conflict", "asset_classification_conflict"].includes(info?.error ?? "");
    if (info?.error === "immutable_asset_key_exists" && info.asset_id && info.current_version && info.metadata_etag) {
      this.existing = { id: info.asset_id, version: info.current_version, metadata_etag: info.metadata_etag };
    }
  }
}

// 没有收到可判定的写入结果时只允许先核对，不自动重发。
export function needsAssetReview(error: unknown) {
  return !(error instanceof AssetWriteError) || error.needsReview;
}

export function writeFailure(error: unknown) {
  return error instanceof AssetWriteError ? error.message : "连接中断，保存结果尚未确认。请核对当前版本后再试。";
}

export function versionResult(previous: number, next: number) {
  return previous === next ? `内容没有变化，仍为第 ${next} 版。` : `已保存第 ${next} 版，旧版本已保留。`;
}

export const retentionHoldReasonLabels: Record<SharedAssetRetentionHoldReason, string> = {
  retention_disabled: "项目未开启自动归档",
  purge_disabled: "未授权永久删除",
  review_hold: "人工审核保留",
  canvas_unfinished: "任务尚未确认结束",
  policy_not_configured: "未设置保留天数",
  within_retention_window: "最新版本或恢复时间仍在保留期内",
  within_archive_grace_window: "仍在归档清理宽限期内",
  cited_by_report: "已被定稿报告引用",
  attached_to_message: "已被人工消息附带",
  active_job_candidate: "进行中的任务仍将此资产的某个版本列为候选",
  recent_usage_observed: "保留期内存在使用记录",
  recent_access_observed: "保留期内存在服务端访问记录",
  non_project_scope: "非项目作用域资产不参与自动归档",
  quarantined: "资产已隔离",
};

export function usageStatusLabel(usage: SharedAssetUsageSummary): string {
  const parts: string[] = [];
  if (usage.cited_count > 0) parts.push(`被引用 ${usage.cited_count}`);
  if (usage.delivered_count > 0) parts.push(`已交付 ${usage.delivered_count}`);
  const accessOk = usage.preview_ok_count + usage.download_ok_count;
  if (accessOk > 0) parts.push(`服务端访问 ${accessOk}`);
  if (parts.length > 0) return parts.join(" · ");
  return usage.candidate_count > 0
    ? `未观察到交付或引用（候选绑定记录 ${usage.candidate_count}）`
    : "未观察到使用记录";
}
