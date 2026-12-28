import type {
  RuntimeImageRegistry,
  RuntimeImageRegistryChannel,
  RuntimeImageSummary,
  RuntimeImageTrustStatus,
  RuntimeImageVersion,
} from "../api";

export const TRUST_STYLE: Record<RuntimeImageTrustStatus, string> = {
  trusted: "border-emerald-400/20 bg-emerald-400/[.08] text-emerald-300",
  quarantined: "border-amber-400/20 bg-amber-400/[.08] text-amber-300",
  scanning: "border-sky-400/20 bg-sky-400/[.08] text-sky-300",
  disabled: "border-zinc-400/20 bg-zinc-400/[.08] text-zinc-400",
  rejected: "border-red-400/20 bg-red-400/[.08] text-red-300",
  revoked: "border-red-400/30 bg-red-400/[.12] text-red-200",
};

export function shortDigest(value: string | null) {
  return value ? `${value.slice(0, 19)}…${value.slice(-8)}` : "digest pending";
}

export function sizeLabel(bytes: number | null) {
  return bytes ? `${Math.round(bytes / 1024 / 1024)} MiB` : "—";
}

export function signatureLabel(version: RuntimeImageVersion): string {
  const status = version.scan_summary_json.signature;
  if (status === "skipped" || version.signature_json?.skipped) return "跳过";
  if (status === "verified" || version.signature_json) return "已验证";
  return "—";
}

/** 系统默认运行环境（RoleConfig.runtime_image_key=null 时调度器使用的最小 Base） */
export function isSystemBaseRuntime(image: RuntimeImageSummary): boolean {
  return image.image_key === "deepsonar-base";
}

export function isOfficialSpecialty(image: RuntimeImageSummary): boolean {
  return image.official && !isSystemBaseRuntime(image);
}

export function isThirdPartyImage(image: RuntimeImageSummary): boolean {
  return !image.official;
}

export function canApproveVersion(version: RuntimeImageVersion): { ok: boolean; reason: string } {
  const latestSucceeded = version.scans.some((scan) => scan.status === "succeeded");
  if (version.trust_status === "trusted") return { ok: false, reason: "已是可信版本" };
  if (version.trust_status === "revoked") return { ok: false, reason: "已撤销，不能再批准" };
  if (!latestSucceeded) return { ok: false, reason: "需先完成准入扫描（状态 succeeded）" };
  if (!version.digest || !version.resolved_ref) return { ok: false, reason: "尚未固定不可变 digest" };
  return { ok: true, reason: "" };
}

export function localCheckLabel(value: boolean | null | undefined): string {
  return value === true ? "通过" : value === false ? "未通过" : "未知";
}

export function localCheckStyle(value: boolean | null | undefined): string {
  return value === true
    ? "text-emerald-300 bg-emerald-400/[.08] ring-emerald-400/20"
    : value === false
      ? "text-red-300 bg-red-400/[.08] ring-red-400/20"
      : "theme-chip ring-1 ring-[var(--line)]";
}

const OFFICIAL_DESCRIPTION_ZH: Record<string, string> = {
  "deepsonar-chrome-audit": "Chrome / C++ 静态分析专项运行时（含 Semgrep C++、Clang/LLVM 与 binutils）",
  "deepsonar-chrome-fuzz": "V8 d8 模糊测试专项运行时（含 Clang/LLVM、libFuzzer 与 AFL++）",
  "deepsonar-chrome-test": "Chromium 无头浏览器与 CDP 动态验证专项运行时",
};

export function imageDescriptionLabel(image: RuntimeImageSummary): string {
  const raw = image.description?.trim() ?? "";
  if (raw && /[\u4e00-\u9fff]/u.test(raw)) return raw;
  return OFFICIAL_DESCRIPTION_ZH[image.image_key] ?? (raw || "暂无描述");
}

export function registrySourceLabel(registry: RuntimeImageRegistry): string {
  const source = registry.source;
  if (typeof source === "string") {
    if (source === "remote") return "remote（GitHub Release）";
    if (source === "bundled") return "bundled（内置回退）";
    if (source === "upload") return "手动更新市场";
    return source;
  }
  if (source && typeof source === "object") {
    return source.kind ?? source.url ?? "未说明";
  }
  const metadataSource = registry.metadata?.source;
  return typeof metadataSource === "string" ? metadataSource : "未说明";
}

export function platformLabel(platforms: string[] | null | undefined): string {
  if (!platforms?.length) return "—";
  return platforms.join(" · ");
}

export function versionMatchesPlatform(version: RuntimeImageVersion, platform: string | null): boolean {
  if (!platform) return true;
  const platforms = version.platforms_json ?? [];
  if (platforms.length === 0) return true;
  return platforms.includes(platform);
}

export function imageMatchesPlatform(image: RuntimeImageSummary, platform: string | null): boolean {
  if (!platform) return true;
  const platforms = image.platforms_json ?? [];
  if (platforms.length === 0) return true;
  return platforms.includes(platform);
}

export const PLATFORM_FILTERS = [
  { id: null as string | null, label: "全部平台" },
  { id: "linux/amd64", label: "linux/amd64" },
  { id: "linux/arm64", label: "linux/arm64" },
];

export const REGISTRY_CHANNEL_OPTIONS: ReadonlyArray<{
  id: RuntimeImageRegistryChannel;
  label: string;
  host: string;
}> = [
  { id: "github", label: "GitHub Container Registry", host: "ghcr.io" },
  { id: "dockerhub", label: "Docker Hub", host: "docker.io" },
  { id: "aliyun-acr", label: "阿里云 ACR", host: "cr.aliyuncs.com" },
];

export function registryChannelLabel(channel: RuntimeImageRegistryChannel): string {
  return REGISTRY_CHANNEL_OPTIONS.find((option) => option.id === channel)?.label ?? channel;
}

export function registryChannelMutationError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/\b403\b|PROJECT_SCOPE_FORBIDDEN|AUTH_SCOPE_REQUIRED|images:manage|权限|forbidden/i.test(message)) {
    return "当前账号无权切换官方仓库通道（需要 images:manage 权限）";
  }
  if (/\b401\b|unauthori[sz]ed|登录已失效|鉴权/i.test(message)) {
    return "登录已失效或未登录，请重新登录后再切换官方仓库通道";
  }
  return message ? `切换官方仓库通道失败：${message}` : "切换官方仓库通道失败，请稍后重试";
}

export type RuntimeImagesPageTab = "catalog" | "tools" | "requests";

export function parseRuntimeImagesPageTab(raw: string | null): RuntimeImagesPageTab {
  if (raw === "tools" || raw === "requests") return raw;
  return "catalog";
}
