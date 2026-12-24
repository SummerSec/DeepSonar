import { ImageLayers } from "../components/BusinessIcons";
import { ArrowsClockwise, DownloadSimple, MagnifyingGlass, Plus, SealCheck, ShieldWarning } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useAuth } from "../auth";
import { useConfirmDialog } from "../components/ConfirmDialog";
import {
  api,
  isSupportedRuntimeImageRegistryEnvelope,
  runtimeImageRegistryCatalog,
  type ProviderCredential,
  type RuntimeImageDetail,
  type RuntimeImageLocalCandidate,
  type RuntimeImageSummary,
  type RuntimeImageTrustStatus,
  type RuntimeImageVersion,
  type RuntimeImageRegistry,
  type RuntimeImageRegistryChannel,
  type RuntimeImagePullTask,
} from "../api";
import { SearchableSelect } from "../SearchableSelect";
import {
  isProjectRuntimeImageAvailable,
} from "../runtime-image-option";
import {
  evaluatePullTaskCatalogAlignment,
  formatPullElapsed,
  isRegistryChannelSwitchLocked,
  isRuntimeImagePullBusyError,
  preferredPullItem,
  projectBindingQueuedNotice,
  shouldKeepPollingPullStatus,
  shouldRefreshRegistryAfterPullUpdate,
  pullCounts,
  pullHeadline,
  pullItemStatusLabel,
  pullPurposeLabel,
  readinessLabel,
  registryChannelBusyNotice,
  registryChannelDeferredNotice,
  registryChannelSelectValue,
  shortImageRef,
} from "../runtime-image-pull";
import { EmptyState, HelpTip, PageHeader, PageSkeleton, formatTime } from "../ui";

const TRUST_STYLE: Record<RuntimeImageTrustStatus, string> = {
  trusted: "border-emerald-400/20 bg-emerald-400/[.08] text-emerald-300",
  quarantined: "border-amber-400/20 bg-amber-400/[.08] text-amber-300",
  scanning: "border-sky-400/20 bg-sky-400/[.08] text-sky-300",
  disabled: "border-zinc-400/20 bg-zinc-400/[.08] text-zinc-400",
  rejected: "border-red-400/20 bg-red-400/[.08] text-red-300",
  revoked: "border-red-400/30 bg-red-400/[.12] text-red-200",
};

function TrustBadge({ status }: { status: RuntimeImageTrustStatus | null }) {
  const value = status ?? "quarantined";
  return (
    <span className={`rounded-full border px-2 py-1 font-mono text-[9px] uppercase tracking-[.12em] ${TRUST_STYLE[value]}`}>
      {value}
    </span>
  );
}

function shortDigest(value: string | null) {
  return value ? `${value.slice(0, 19)}…${value.slice(-8)}` : "digest pending";
}

function sizeLabel(bytes: number | null) {
  return bytes ? `${Math.round(bytes / 1024 / 1024)} MiB` : "—";
}

function signatureLabel(version: RuntimeImageVersion): string {
  const status = version.scan_summary_json.signature;
  if (status === "skipped" || version.signature_json?.skipped) return "跳过";
  if (status === "verified" || version.signature_json) return "已验证";
  return "—";
}

/** 系统默认运行环境（RoleConfig.runtime_image_key=null 时调度器使用的最小 Base） */
function isSystemBaseRuntime(image: RuntimeImageSummary): boolean {
  return image.image_key === "deepsonar-base";
}

function isOfficialSpecialty(image: RuntimeImageSummary): boolean {
  return image.official && !isSystemBaseRuntime(image);
}

function isThirdPartyImage(image: RuntimeImageSummary): boolean {
  return !image.official;
}

function canApproveVersion(version: RuntimeImageVersion): { ok: boolean; reason: string } {
  const latestSucceeded = version.scans.some((scan) => scan.status === "succeeded");
  if (version.trust_status === "trusted") return { ok: false, reason: "已是可信版本" };
  if (version.trust_status === "revoked") return { ok: false, reason: "已撤销，不能再批准" };
  if (!latestSucceeded) return { ok: false, reason: "需先完成准入扫描（状态 succeeded）" };
  if (!version.digest || !version.resolved_ref) return { ok: false, reason: "尚未固定不可变 digest" };
  return { ok: true, reason: "" };
}

function localCheckLabel(value: boolean | null | undefined): string {
  return value === true ? "通过" : value === false ? "未通过" : "未知";
}

function localCheckStyle(value: boolean | null | undefined): string {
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

function imageDescriptionLabel(image: RuntimeImageSummary): string {
  const raw = image.description?.trim() ?? "";
  if (raw && /[\u4e00-\u9fff]/u.test(raw)) return raw;
  return OFFICIAL_DESCRIPTION_ZH[image.image_key] ?? (raw || "暂无描述");
}

function registrySourceLabel(registry: RuntimeImageRegistry): string {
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

function platformLabel(platforms: string[] | null | undefined): string {
  if (!platforms?.length) return "—";
  return platforms.join(" · ");
}

function versionMatchesPlatform(version: RuntimeImageVersion, platform: string | null): boolean {
  if (!platform) return true;
  const platforms = version.platforms_json ?? [];
  if (platforms.length === 0) return true;
  return platforms.includes(platform);
}

function imageMatchesPlatform(image: RuntimeImageSummary, platform: string | null): boolean {
  if (!platform) return true;
  const platforms = image.platforms_json ?? [];
  if (platforms.length === 0) return true;
  return platforms.includes(platform);
}

const PLATFORM_FILTERS = [
  { id: null as string | null, label: "全部平台" },
  { id: "linux/amd64", label: "linux/amd64" },
  { id: "linux/arm64", label: "linux/arm64" },
];

const REGISTRY_CHANNEL_OPTIONS: ReadonlyArray<{
  id: RuntimeImageRegistryChannel;
  label: string;
  host: string;
}> = [
  { id: "github", label: "GitHub Container Registry", host: "ghcr.io" },
  { id: "dockerhub", label: "Docker Hub", host: "docker.io" },
  { id: "aliyun-acr", label: "阿里云 ACR", host: "cr.aliyuncs.com" },
];

function registryChannelLabel(channel: RuntimeImageRegistryChannel): string {
  return REGISTRY_CHANNEL_OPTIONS.find((option) => option.id === channel)?.label ?? channel;
}

function registryChannelMutationError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/\b403\b|PROJECT_SCOPE_FORBIDDEN|AUTH_SCOPE_REQUIRED|images:manage|权限|forbidden/i.test(message)) {
    return "当前账号无权切换官方仓库通道（需要 images:manage 权限）";
  }
  if (/\b401\b|unauthori[sz]ed|登录已失效|鉴权/i.test(message)) {
    return "登录已失效或未登录，请重新登录后再切换官方仓库通道";
  }
  return message ? `切换官方仓库通道失败：${message}` : "切换官方仓库通道失败，请稍后重试";
}

function LocalCandidatePanel({
  candidate,
  canAdopt,
  busy,
  onAdopt,
}: {
  candidate: RuntimeImageLocalCandidate;
  canAdopt: boolean;
  busy: boolean;
  onAdopt: () => void;
}) {
  return (
    <div className="theme-surface mt-4 rounded-xl border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded-full px-2 py-1 font-mono text-[9px] ring-1 ${localCheckStyle(candidate.exists)}`}>本地镜像 {localCheckLabel(candidate.exists)}</span>
        <span className={`rounded-full px-2 py-1 font-mono text-[9px] ring-1 ${localCheckStyle(candidate.contract_valid)}`}>contract {localCheckLabel(candidate.contract_valid)}</span>
        <span className={`rounded-full px-2 py-1 font-mono text-[9px] ring-1 ${localCheckStyle(candidate.product_match)}`}>product {localCheckLabel(candidate.product_match)}</span>
        <span className={`rounded-full px-2 py-1 font-mono text-[9px] ring-1 ${localCheckStyle(candidate.adoptable)}`}>adoptable {localCheckLabel(candidate.adoptable)}</span>
      </div>
      <dl className="mt-3 grid gap-x-4 gap-y-2 text-[10px] sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="font-mono text-zinc-700">IMAGE REF</dt>
          <dd className="mt-0.5 break-all font-mono text-zinc-400">{candidate.image_ref || "—"}</dd>
        </div>
        <div className="min-w-0">
          <dt className="font-mono text-zinc-700">IMAGE ID（不可变）</dt>
          <dd className="mt-0.5 break-all font-mono text-zinc-400">{candidate.image_id || "—"}</dd>
        </div>
        <div className="min-w-0">
          <dt className="font-mono text-zinc-700">REPO DIGESTS</dt>
          <dd className="mt-0.5 break-all font-mono text-zinc-400">{candidate.repo_digests.length ? candidate.repo_digests.join(" · ") : "—"}</dd>
        </div>
        <div>
          <dt className="font-mono text-zinc-700">OS / ARCH</dt>
          <dd className="mt-0.5 font-mono text-zinc-400">{candidate.os || "—"} / {candidate.architecture || "—"}</dd>
        </div>
        <div className="min-w-0 sm:col-span-2">
          <dt className="font-mono text-zinc-700">IMMUTABLE REF</dt>
          <dd className="mt-0.5 break-all font-mono text-zinc-400">{candidate.immutable_ref || "—"}</dd>
        </div>
      </dl>
      {candidate.reasons.length > 0 && (
        <div className="theme-input-surface mt-3 rounded-lg px-3 py-2">
          <div className="theme-muted font-mono text-[9px] tracking-[.12em]">CHECK REASONS</div>
          <ul className="mt-1 space-y-1 text-[11px] leading-5 text-zinc-400">
            {candidate.reasons.map((reason, index) => <li key={`${index}:${reason}`}>· {reason}</li>)}
          </ul>
        </div>
      )}
      {candidate.error && (
        <p className="mt-3 rounded-lg bg-red-400/[.06] px-3 py-2 text-[11px] leading-5 text-red-300">检测诊断：{candidate.error}</p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          className="primary-button"
          disabled={!candidate.adoptable || !candidate.image_id || !canAdopt || busy}
          title={!canAdopt ? "需要管理员角色或 images:approve 权限" : !candidate.adoptable ? "检测未通过，不能授权采用" : undefined}
          onClick={onAdopt}
        >
          {busy ? "授权中…" : "授权采用此候选"}
        </button>
        {!canAdopt && <span className="text-[11px] text-amber-300/80">当前账号无 images:approve；请让管理员复核并授权。</span>}
        {canAdopt && !candidate.adoptable && <span className="theme-muted text-[11px]">仅 adoptable 候选可授权，检测本身不会改变信任状态。</span>}
      </div>
    </div>
  );
}

export function RuntimeImagesPage() {
  const confirm = useConfirmDialog();
  const { projectId: routeProjectId } = useParams<{ projectId: string }>();
  const [searchParams] = useSearchParams();
  const projectId = routeProjectId || searchParams.get("project_id") || undefined;
  const { me } = useAuth();
  const [rows, setRows] = useState<RuntimeImageSummary[]>([]);
  const [selected, setSelected] = useState<RuntimeImageDetail | null>(null);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [credentials, setCredentials] = useState<ProviderCredential[]>([]);
  const [form, setForm] = useState({
    image_key: "",
    name: "",
    description: "",
    publisher: "",
    source_url: "",
    image_ref: "",
    version: "",
    registry_credential_id: "",
  });
  const [officialRef, setOfficialRef] = useState("");
  const [officialVersion, setOfficialVersion] = useState("");
  const [registry, setRegistry] = useState<RuntimeImageRegistry | null>(null);
  const [registryLoading, setRegistryLoading] = useState(false);
  const [registryLoadError, setRegistryLoadError] = useState<string | null>(null);
  const [channelStatus, setChannelStatus] = useState<"idle" | "pending" | "success" | "error">("idle");
  const [channelMessage, setChannelMessage] = useState<string | null>(null);
  const [pendingChannel, setPendingChannel] = useState<RuntimeImageRegistryChannel | null>(null);
  const [showManual, setShowManual] = useState(false);
  const [manualForm, setManualForm] = useState({ image_key: "", name: "", description: "", publisher: "", image_ref: "", version: "" });
  const [pullStatus, setPullStatus] = useState<RuntimeImagePullTask | null>(null);
  const [pendingBindEpoch, setPendingBindEpoch] = useState(0);
  const [localPanel, setLocalPanel] = useState<string | null>(null);
  const [localRefs, setLocalRefs] = useState<Record<string, string>>({});
  const [localCandidates, setLocalCandidates] = useState<Record<string, RuntimeImageLocalCandidate | null>>({});
  const [platformFilter, setPlatformFilter] = useState<string | null>(null);
  const marketplaceRequestGeneration = useRef(0);
  const registryRequestGeneration = useRef(0);
  const pullStatusRequestGeneration = useRef(0);
  const pullStatusController = useRef<AbortController | null>(null);
  const autoPersistedPullTaskId = useRef<string | null>(null);
  const previousPullRef = useRef<{ taskId: string | null; status: RuntimeImagePullTask["status"] | undefined; completed: number }>({
    taskId: null,
    status: undefined,
    completed: 0,
  });
  const pendingProjectBinds = useRef(new Map<string, {
    image: RuntimeImageSummary;
    enabled: boolean;
  }>());
  const retryingProjectBinds = useRef(new Set<string>());

  const rememberPendingBind = (
    imageId: string,
    pending: {
      image: RuntimeImageSummary;
      enabled: boolean;
    } | null,
  ) => {
    if (pending) pendingProjectBinds.current.set(imageId, pending);
    else pendingProjectBinds.current.delete(imageId);
    setPendingBindEpoch((n) => n + 1);
  };

  const canAdoptLocal = Boolean(me && (!me.auth_required || me.actor?.role === "admin" || me.actor?.scopes.includes("admin") || me.actor?.scopes.includes("images:approve")));
  const canManageCatalog = Boolean(me && (!me.auth_required || me.actor?.role === "admin" || me.actor?.scopes.includes("admin") || me.actor?.scopes.includes("images:manage") || me.actor?.scopes.includes("images:approve")));
  const canManageRegistryChannel = Boolean(me && (!me.auth_required || me.actor?.role === "admin" || me.actor?.scopes.includes("admin") || me.actor?.scopes.includes("images:manage")));

  const formatRegistryLoadError = (cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    return /\b403\b|PROJECT_SCOPE_FORBIDDEN|images:read|权限|forbidden/i.test(message)
      ? "无法读取官方仓库通道（需要 images:read 权限）"
      : `获取市场清单失败：${message || "请稍后重试"}`;
  };

  const reload = async (keepSelected = true, rethrow = false) => {
    const generation = ++marketplaceRequestGeneration.current;
    try {
      const list = await api.runtimeImages(projectId, search || undefined);
      if (generation !== marketplaceRequestGeneration.current) return;
      setRows(list);
      if (keepSelected && selected) {
        const detail = await api.runtimeImage(selected.image.id);
        if (generation !== marketplaceRequestGeneration.current) return;
        setSelected(detail);
      }
      setError(null);
    } catch (cause) {
      if (generation !== marketplaceRequestGeneration.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
      if (rethrow) throw cause;
    } finally {
      if (generation === marketplaceRequestGeneration.current) setLoading(false);
    }
  };

  const refreshRegistry = async (rethrow = false) => {
    const generation = ++registryRequestGeneration.current;
    try {
      const nextRegistry = await api.runtimeImagesRegistry();
      if (generation !== registryRequestGeneration.current) return;
      setRegistry(nextRegistry);
      setRegistryLoadError(null);
    } catch (cause) {
      if (generation !== registryRequestGeneration.current) return;
      setRegistryLoadError(formatRegistryLoadError(cause));
      if (rethrow) throw cause;
    } finally {
      if (generation === registryRequestGeneration.current) setRegistryLoading(false);
    }
  };

  /** Refresh both the selected-channel metadata and the image rows after a catalog mutation. */
  const refreshMarketplace = async (rethrow = true) => {
    const results = await Promise.allSettled([refreshRegistry(true), reload(true, true)]);
    if (!rethrow) return;
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  };

  useEffect(() => {
    void reload(false);
    return () => {
      ++marketplaceRequestGeneration.current;
    };
  }, [projectId, search]);
  useEffect(() => {
    const controller = new AbortController();
    api.credentials(controller.signal).then((items) => { if (!controller.signal.aborted) setCredentials(items.filter((item) => item.kind === "oci_registry")); }).catch(() => { /* best-effort: oci credential list optional */ });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (projectId) {
      ++registryRequestGeneration.current;
      setRegistry(null);
      setRegistryLoading(false);
      setRegistryLoadError(null);
      setChannelStatus("idle");
      setChannelMessage(null);
      setPendingChannel(null);
      autoPersistedPullTaskId.current = null;
      return;
    }
    setRegistryLoading(true);
    setRegistryLoadError(null);
    void refreshRegistry();
    return () => {
      ++registryRequestGeneration.current;
    };
  }, [projectId]);
  useEffect(() => {
    pendingProjectBinds.current.clear();
    retryingProjectBinds.current.clear();
    setPendingBindEpoch(0);
  }, [projectId]);
  const pollPullStatus = (prefixError: boolean): AbortController => {
    pullStatusController.current?.abort();
    const controller = new AbortController();
    pullStatusController.current = controller;
    const gen = ++pullStatusRequestGeneration.current;
    void api.runtimeImagesPullStatus(controller.signal).then((next) => {
      if (!controller.signal.aborted && gen === pullStatusRequestGeneration.current) setPullStatus(next);
    }).catch((cause) => {
      if (controller.signal.aborted || gen !== pullStatusRequestGeneration.current) return;
      const msg = cause instanceof Error ? cause.message : String(cause);
      setError(prefixError ? (cause instanceof Error ? `获取拉取状态失败：${msg}` : "获取拉取状态失败") : msg);
    });
    return controller;
  };
  useEffect(() => { pollPullStatus(true); return () => { ++pullStatusRequestGeneration.current; pullStatusController.current?.abort(); }; }, [projectId]);
  useEffect(() => {
    if (!shouldKeepPollingPullStatus(pullStatus?.status, pendingProjectBinds.current.size)) return;
    let intervalController: AbortController | null = null;
    const timer = window.setInterval(() => { intervalController = pollPullStatus(false); }, 2_000);
    return () => { window.clearInterval(timer); if (intervalController && pullStatusController.current === intervalController) { ++pullStatusRequestGeneration.current; intervalController.abort(); } };
  }, [pullStatus?.status, pendingBindEpoch]);
  useEffect(() => {
    const prev = previousPullRef.current;
    const shouldRefresh = !projectId && shouldRefreshRegistryAfterPullUpdate(prev, pullStatus);
    previousPullRef.current = {
      taskId: pullStatus?.task_id ?? null,
      status: pullStatus?.status,
      completed: pullStatus?.completed ?? 0,
    };
    if (!shouldRefresh) return;
    if (pullStatus && (pullStatus.status === "succeeded" || pullStatus.status === "failed" || pullStatus.status === "interrupted")) {
      void refreshMarketplace(false);
      return;
    }
    void refreshRegistry();
  }, [projectId, pullStatus?.task_id, pullStatus?.status, pullStatus?.completed]);
  useEffect(() => {
    const timer = setInterval(() => void reload(), 5_000);
    return () => clearInterval(timer);
  }, [projectId, search, selected?.image.id]);
  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="alertdialog"]')) return;
      setSelected(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected]);

  const open = async (id: string) => {
    setBusy(id);
    try {
      const detail = await api.runtimeImage(id);
      setSelected(detail);
      setOfficialRef("");
      setOfficialVersion("");
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const importImage = async () => {
    setBusy("import");
    try {
      await api.importRuntimeImage({
        ...form,
        description: form.description || undefined,
        source_url: form.source_url || undefined,
        version: form.version || undefined,
        registry_credential_id: form.registry_credential_id || undefined,
      });
      setForm({
        image_key: "",
        name: "",
        description: "",
        publisher: "",
        source_url: "",
        image_ref: "",
        version: "",
        registry_credential_id: "",
      });
      setShowImport(false);
      await reload(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const actVersion = async (version: RuntimeImageVersion, status: "trusted" | "rejected" | "disabled" | "revoked") => {
    const reason = status === "rejected" || status === "revoked" ? window.prompt(`${status} 原因`)?.trim() : undefined;
    if ((status === "rejected" || status === "revoked") && !reason) return;
    setBusy(version.id);
    try {
      await api.setRuntimeImageVersionStatus(version.id, status, reason);
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const registerOfficial = async () => {
    if (!selected) return;
    setBusy("official-digest");
    try {
      await api.registerOfficialRuntimeDigest(selected.image.id, {
        image_ref: officialRef.trim(),
        ...(officialVersion.trim() ? { version: officialVersion.trim() } : {}),
      });
      setOfficialRef("");
      setOfficialVersion("");
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const exportRegistry = () => {
    if (!registry) return;
    const catalog = runtimeImageRegistryCatalog(registry);
    const blob = new Blob([JSON.stringify(catalog, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "runtime-image-registry.json";
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const syncRegistry = async () => {
    setBusy("registry-sync");
    try {
      const result = await api.syncRuntimeImagesRegistry();
      await refreshMarketplace();
      setNotice(`市场同步完成：${result.product_count} 个产品，${result.version_count} 个版本`);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const persistRegistryChannel = async (channel: RuntimeImageRegistryChannel) => {
    const result = await api.setRuntimeImagesRegistryChannel(channel);
    if ("saved" in result && result.saved === false) {
      if (result.task) setPullStatus(result.task);
      setPendingChannel(channel);
      setChannelStatus("pending");
      setChannelMessage(result.task
        ? registryChannelDeferredNotice(registryChannelLabel(channel), result.task.total)
        : registryChannelBusyNotice(result.task ?? null));
      return "preparing" as const;
    }
    if (!result.selected_channel) throw new Error("通道切换响应缺少 selected_channel");
    const selectedChannel = result.selected_channel;
    setPendingChannel(null);
    autoPersistedPullTaskId.current = null;
    ++registryRequestGeneration.current;
    setRegistry((current) => current ? { ...current, selected_channel: selectedChannel } : current);
    try {
      await refreshMarketplace();
      setChannelStatus("success");
      setChannelMessage(`已切换至 ${registryChannelLabel(selectedChannel)}，市场数据已刷新`);
    } catch (refreshCause) {
      const refreshMessage = refreshCause instanceof Error ? refreshCause.message : String(refreshCause);
      setChannelStatus("error");
      setChannelMessage(`已切换至 ${registryChannelLabel(selectedChannel)}，但市场数据刷新失败：${refreshMessage || "请手动刷新"}`);
    }
    return "saved" as const;
  };

  const rememberInFlightChannel = async (channel: RuntimeImageRegistryChannel) => {
    try {
      const task = await api.runtimeImagesPullStatus();
      setPullStatus(task);
      setPendingChannel(channel);
      setChannelStatus("pending");
      setChannelMessage(registryChannelBusyNotice(task));
    } catch {
      setPendingChannel(channel);
      setChannelStatus("pending");
      setChannelMessage(registryChannelBusyNotice(null));
    }
  };

  const updateRegistryChannel = async (channel: RuntimeImageRegistryChannel) => {
    if (!registry) return;
    if (channel === registry.selected_channel && !pendingChannel) return;
    if (isRegistryChannelSwitchLocked(pendingChannel, pullStatus, busy)) return;
    if (!canManageRegistryChannel) {
      setChannelStatus("error");
      setChannelMessage("当前账号无权切换官方仓库通道（需要 images:manage 权限）");
      return;
    }
    setBusy("registry-channel");
    setPendingChannel(channel);
    setChannelStatus("pending");
    setChannelMessage("正在切换官方仓库通道…");
    setError(null);
    try {
      await persistRegistryChannel(channel);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (isRuntimeImagePullBusyError(message)) {
        await rememberInFlightChannel(channel);
        return;
      }
      setChannelStatus("error");
      setChannelMessage(registryChannelMutationError(cause));
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    if (!pendingChannel || projectId) return;
    if (pullStatus?.status === "failed") {
      setChannelStatus("error");
      setChannelMessage(`准备 ${registryChannelLabel(pendingChannel)} 失败，可再次选择该通道重试`);
      return;
    }
    if (pullStatus?.status !== "succeeded") return;
    const taskId = pullStatus.task_id ?? "unknown";
    if (autoPersistedPullTaskId.current === taskId) return;
    autoPersistedPullTaskId.current = taskId;
    const channel = pendingChannel;
    setBusy("registry-channel");
    setChannelStatus("pending");
    setChannelMessage("正在保存官方仓库通道…");
    void persistRegistryChannel(channel)
      .then((outcome) => {
        if (outcome === "preparing") autoPersistedPullTaskId.current = null;
      })
      .catch((cause) => {
        autoPersistedPullTaskId.current = null;
        const message = cause instanceof Error ? cause.message : String(cause);
        if (isRuntimeImagePullBusyError(message)) {
          return rememberInFlightChannel(channel);
        }
        setChannelStatus("error");
        setChannelMessage(registryChannelMutationError(cause));
      })
      .finally(() => setBusy(null));
  }, [pendingChannel, projectId, pullStatus?.status, pullStatus?.task_id]);

  /** 手动更新市场：选择本地 runtime-image-registry.json 上传并写入 DB */
  const applyRegistryFile = async (file: File | null) => {
    if (!file) return;
    setBusy("registry-apply");
    setError(null);
    try {
      const text = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new Error("文件不是合法 JSON");
      }
      if (!isSupportedRuntimeImageRegistryEnvelope(parsed)) {
        throw new Error("请选择 runtime-image-registry.json（schema 或 schema_version 须为 v1/v2）");
      }
      const result = await api.applyRuntimeImagesRegistry(parsed);
      await refreshMarketplace();
      setNotice(`手动更新市场完成：${result.product_count} 个产品，${result.version_count} 个版本（已写入数据库）`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const pullRegistry = async () => {
    setBusy("registry-pull");
    try {
      const result = await api.pullRuntimeImagesRegistry();
      setPullStatus(result.task);
      void refreshRegistry();
      setNotice(`已启动异步拉取：${result.task.total} 个最新远程不可变版本（每产品一条）`);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const registerManual = async () => {
    setBusy("manual-digest");
    try {
      await api.registerManualRuntimeDigest({ ...manualForm, description: manualForm.description || undefined, version: manualForm.version || undefined });
      setManualForm({ image_key: "", name: "", description: "", publisher: "", image_ref: "", version: "" });
      setShowManual(false);
      await reload(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const bind = async (
    image: RuntimeImageSummary,
    enabled: boolean,
  ) => {
    if (!projectId) return;
    if (image.image_key === "deepsonar-base" && enabled === false) {
      setError("deepsonar-base 永不可在项目侧停用");
      return;
    }
    setBusy(image.id);
    try {
      const result = await api.bindProjectRuntimeImage(projectId, image.id, enabled);
      if ("saved" in result && result.saved === false) {
        rememberPendingBind(image.id, { image, enabled });
        setPullStatus(result.task);
        setNotice(projectBindingQueuedNotice(image.name, result.task));
        return;
      }
      rememberPendingBind(image.id, null);
      await reload();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (isRuntimeImagePullBusyError(message)) {
        try {
          const task = await api.runtimeImagesPullStatus();
          setPullStatus(task);
          rememberPendingBind(image.id, { image, enabled });
          setNotice(projectBindingQueuedNotice(image.name, task));
        } catch {
          setNotice(projectBindingQueuedNotice(image.name, null));
        }
        return;
      }
      setError(message);
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    if (!projectId || !pullStatus) return;
    for (const [imageId, pending] of pendingProjectBinds.current) {
      const item = preferredPullItem(pullStatus.items, pending.image.image_key);
      if (item?.status === "failed") {
        rememberPendingBind(imageId, null);
        retryingProjectBinds.current.delete(imageId);
        setError(`${pending.image.name} 拉取失败${item.error ? `：${item.error}` : ""}`);
        continue;
      }
      if (item?.status !== "succeeded" || retryingProjectBinds.current.has(imageId)) continue;
      retryingProjectBinds.current.add(imageId);
      void api.bindProjectRuntimeImage(projectId, pending.image.id, pending.enabled)
        .then(async (result) => {
          if ("saved" in result && result.saved === false) {
            if (result.task.task_id !== pullStatus.task_id) setPullStatus(result.task);
            setPendingBindEpoch((n) => n + 1);
            return;
          }
          rememberPendingBind(imageId, null);
          setNotice(`${pending.image.name} 已启用`);
          await reload();
        })
        .catch((cause) => {
          const message = cause instanceof Error ? cause.message : String(cause);
          if (isRuntimeImagePullBusyError(message)) {
            setNotice(projectBindingQueuedNotice(pending.image.name, pullStatus));
            setPendingBindEpoch((n) => n + 1);
            return;
          }
          setError(message);
        })
        .finally(() => {
          retryingProjectBinds.current.delete(imageId);
        });
    }
  }, [projectId, pullStatus]);

  const detectLocal = async (image: RuntimeImageSummary) => {
    const imageRef = (localRefs[image.id] ?? "").trim();
    if (!imageRef) {
      setError("请输入本地镜像 tag 或引用，例如 deepsonar-base:local");
      return;
    }
    setBusy(`detect-local:${image.id}`);
    setError(null);
    setLocalCandidates((current) => ({ ...current, [image.id]: null }));
    try {
      const candidate = await api.detectLocalRuntimeImage(image.id, imageRef);
      setLocalCandidates((current) => ({ ...current, [image.id]: candidate }));
      setNotice(candidate.adoptable ? `${image.name} 检测到可供管理员复核的本地候选；检测不会自动授权采用` : `${image.name} 本地候选未通过采用条件，请查看原因`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(/401|403|unauthori[sz]ed|forbidden|权限|鉴权/i.test(message) ? "没有检测本地镜像的权限（需要 images:read）" : `检测本地镜像失败：${message}`);
    } finally {
      setBusy(null);
    }
  };

  const adoptLocal = async (image: RuntimeImageSummary, candidate: RuntimeImageLocalCandidate) => {
    if (!candidate.adoptable || !candidate.image_id) return;
    if (!canAdoptLocal) {
      setError("授权采用需要管理员角色或 images:approve 权限");
      return;
    }
    const expectedImageId = candidate.image_id;
    const confirmed = await confirm({
      title: `授权采用 ${image.name}？`,
      description: `image_ref: ${candidate.image_ref}\nimage_id: ${expectedImageId}\n\n这会把当前 image_id 绑定为本机 local-docker trusted 版本；确认前请核对不可变引用。`,
      confirmLabel: "授权采用",
      tone: "danger",
    });
    if (!confirmed) return;
    setBusy(`adopt-local:${image.id}`);
    setError(null);
    try {
      await api.adoptLocalRuntimeImage(image.id, {
        image_ref: candidate.image_ref,
        expected_image_id: expectedImageId,
      });
      setNotice(`${image.name} 已授权采用本地 trusted 版本（image_id ${expectedImageId.slice(0, 19)}…）`);
      setLocalCandidates((current) => ({ ...current, [image.id]: null }));
      await reload(false);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(/401|403|unauthori[sz]ed|forbidden|权限|鉴权/i.test(message) ? "没有授权采用权限（需要管理员角色或 images:approve）" : `授权采用失败：${message}`);
    } finally {
      setBusy(null);
    }
  };

  if (loading) return <PageSkeleton rows={6} />;

  return (
    <div className="page-scroll">
      <PageHeader
        title={projectId ? "镜像 · 项目视图" : "镜像市场"}
        subtitle={undefined}
        actions={
          !projectId ? (
            <div className="flex flex-wrap items-center gap-2">
              <button className="secondary-button" disabled={busy !== null} onClick={syncRegistry} title="刷新官方镜像目录">
                <ArrowsClockwise size={14} /> 同步市场
              </button>
              <label
                className={`secondary-button cursor-pointer ${busy !== null || !canManageCatalog ? "pointer-events-none opacity-50" : ""}`}
                title="上传本地 runtime-image-registry.json"
              >
                <DownloadSimple size={14} className="rotate-180" />
                {busy === "registry-apply" ? "更新中…" : "更新清单"}
                <input
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  disabled={busy !== null || !canManageCatalog}
                  onChange={(event) => {
                    const file = event.target.files?.[0] ?? null;
                    event.target.value = "";
                    void applyRegistryFile(file);
                  }}
                />
              </label>
              <button className="secondary-button" disabled={busy !== null || pullStatus?.status === "running" || pullStatus?.status === "queued"} onClick={pullRegistry}>
                <ImageLayers size={16} /> 异步拉取
              </button>
              <button className="secondary-button" disabled={!registry} onClick={exportRegistry}>
                <DownloadSimple size={14} /> 导出清单
              </button>
              <button className="secondary-button" onClick={() => setShowManual((value) => !value)}>手动信任</button>
              <button className="primary-button" onClick={() => setShowImport((value) => !value)}><Plus size={14} /> 导入镜像</button>
            </div>
          ) : undefined
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2.5">
        <label className="selector-search min-w-[220px] flex-1 sm:max-w-[320px]">
          <MagnifyingGlass size={14} />
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索镜像名称、发布者或标识" />
        </label>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center text-[12px] text-zinc-500">
            平台
            <HelpTip label="平台筛选说明">按 CPU 架构筛选镜像版本。</HelpTip>
          </span>
          {PLATFORM_FILTERS.map((item) => (
            <button
              key={item.label}
              type="button"
              className={platformFilter === item.id ? "primary-button !py-1.5 !text-[12px]" : "secondary-button !py-1.5 !text-[12px]"}
              onClick={() => setPlatformFilter(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="mb-4 rounded-xl border border-red-400/20 bg-red-400/[.07] px-4 py-3 text-sm text-red-300">{error}</div>
      )}
      {notice && (
        <div className="mb-4 rounded-xl border border-emerald-400/20 bg-emerald-400/[.07] px-4 py-3 text-sm text-emerald-300">{notice}</div>
      )}

      {!projectId && (
        <section className="surface-shell mb-5">
          <div className="surface-core flex flex-col gap-4 p-4">
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(300px,380px)] lg:items-start">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-zinc-200">
                  <span className="font-medium">目录来源：{registry ? registrySourceLabel(registry) : registryLoading ? "加载中…" : "暂不可用"}</span>
                  {registry?.fallback
                    ? <span className="text-[12px] text-amber-400">内置回退清单</span>
                    : registry
                      ? <span className={`text-[12px] ${registry.stale ? "text-amber-400" : "text-emerald-500"}`}>{registry.stale ? "受信目录（上次成功）" : "受信目录"}</span>
                      : registryLoadError
                        ? <span className="inline-flex items-center gap-2 text-[12px] text-red-400">
                            <span>{registryLoadError}</span>
                            <button type="button" className="underline hover:text-red-300" onClick={() => { setRegistryLoading(true); setRegistryLoadError(null); void refreshRegistry(); }}>重试</button>
                          </span>
                        : null}
                  {(registry?.checked_at || (registry?.metadata && typeof registry.metadata.fetched_at === "string" && registry.metadata.fetched_at)) && (
                    <span className="font-mono text-[11px] text-zinc-500">检查于 {formatTime(registry.checked_at ?? String(registry.metadata?.fetched_at))}</span>
                  )}
                </div>
                {registry?.error && (
                  <p className="mt-1 text-[12px] text-amber-400">
                    诊断：{registry.error}{registry.stale && registry.consecutive_failures ? `（连续 ${registry.consecutive_failures} 次）` : ""}
                  </p>
                )}
              </div>
              <div className="min-w-0">
                <div className="inline-flex items-center text-[12px] text-zinc-500">
                  官方仓库通道
                  <HelpTip label="官方镜像仓库通道说明">
                    选择官方镜像拉取源，不影响下方平台筛选。
                  </HelpTip>
                </div>
                <div className="mt-1.5 flex flex-col gap-2 sm:flex-row sm:items-center">
                  <fieldset
                    className="min-w-0 flex-1"
                    disabled={!registry || registryLoading || busy !== null || !canManageRegistryChannel || isRegistryChannelSwitchLocked(pendingChannel, pullStatus, busy)}
                    aria-describedby={channelMessage || !canManageRegistryChannel ? "runtime-registry-channel-status" : undefined}
                  >
                    <SearchableSelect
                      value={registryChannelSelectValue(pendingChannel, registry?.selected_channel)}
                      onChange={(next) => void updateRegistryChannel(next as RuntimeImageRegistryChannel)}
                      options={REGISTRY_CHANNEL_OPTIONS.map((option) => ({
                        value: option.id,
                        label: `${option.label} · ${option.host}`,
                      }))}
                      placeholder={registryLoading ? "加载通道…" : "无法读取通道"}
                      ariaLabel="官方镜像仓库通道"
                      className="w-full [&>button]:w-full"
                      clearable={false}
                    />
                  </fieldset>
                  {channelStatus === "pending" && <span className="shrink-0 text-[11px] text-sky-400">切换中…</span>}
                  {channelStatus === "success" && <span className="shrink-0 text-[11px] text-emerald-500">已更新</span>}
                </div>
                {(channelMessage || !canManageRegistryChannel) && (
                  <div id="runtime-registry-channel-status" className="mt-1.5 space-y-1">
                    {channelMessage && (
                      <p className={`text-[12px] leading-5 ${channelStatus === "error" ? "text-red-400" : channelStatus === "success" ? "text-emerald-500" : "text-zinc-500"}`}>
                        {channelMessage}
                      </p>
                    )}
                    {!canManageRegistryChannel && (
                      <p className="text-[12px] leading-5 text-amber-400">当前账号仅可查看；切换需要管理员或 images:manage 权限。</p>
                    )}
                  </div>
                )}
              </div>
            </div>
            {registry?.image_status && registry.image_status.length > 0 && (
              <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 border-t border-[var(--line)] pt-3 text-[12px] sm:grid-cols-3 lg:grid-cols-4">
                {registry.image_status.map((item) => (
                  <div key={item.image_key} className="flex min-w-0 items-center justify-between gap-2">
                    <span className="truncate font-mono text-[11px] text-zinc-400" title={item.image_key}>{item.image_key}</span>
                    <span className={`shrink-0 text-[11px] ${item.readiness === "ready" ? "text-emerald-500" : item.readiness === "error" ? "text-red-400" : "text-amber-500"}`}>
                      {readinessLabel(item.readiness)}
                      {item.error_code ? ` · ${item.error_code}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {pullStatus && pullStatus.status !== "idle" && (() => {
        const pullAlignment = evaluatePullTaskCatalogAlignment(pullStatus, registry?.image_status);
        const counts = pullCounts(pullStatus);
        const headline = pullHeadline(pullStatus);
        return (
          <section className="surface-shell mb-5">
            <div className="surface-core p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[12px] font-medium text-[var(--muted)]">
                      {pullAlignment.isStaleForCurrentCatalog ? "历史镜像拉取记录" : "镜像拉取进度"}
                    </span>
                    {pullAlignment.isStaleForCurrentCatalog && (
                      <span className="rounded-full border border-[var(--toast-warn-border)] bg-[var(--toast-warn-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--toast-warn-fg)]">
                        旧版镜像摘要
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-sm text-[var(--text)]">{headline}</div>
                  <p className="mt-1 text-[12px] leading-5 text-[var(--muted)]">
                    {pullStatus.purpose ? `来源：${pullPurposeLabel(pullStatus.purpose)}` : ""}
                    {formatPullElapsed(pullStatus.started_at, pullStatus.finished_at) ? `${pullStatus.purpose ? " · " : ""}已用 ${formatPullElapsed(pullStatus.started_at, pullStatus.finished_at)}` : ""}
                    {pullStatus.finished_at ? ` · 完成于 ${formatTime(pullStatus.finished_at)}` : ""}
                    {pullStatus.status === "interrupted" ? " · 重启后不会自动继续，请重新拉取。" : ""}
                    {pullStatus.error_code ? ` · ${pullStatus.error_code}` : ""}
                  </p>
                </div>
                <span className="shrink-0 font-mono text-xs text-[var(--muted)]">
                  {`${counts.succeeded}✓ ${counts.failed}✗ / ${counts.total}`}
                </span>
              </div>
              {pullAlignment.isStaleForCurrentCatalog && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--toast-warn-border)] bg-[var(--toast-warn-bg)] px-3 py-2 text-[12px] text-[var(--toast-warn-fg)]">
                  <span>
                    该记录对应旧版目录摘要（{pullAlignment.outdatedItemCount} 项已有新版）；
                    {pullAlignment.unpulledCurrentCount > 0
                      ? `上方仍有 ${pullAlignment.unpulledCurrentCount} 个新版镜像未拉取，因此显示未就绪。`
                      : "上方状态已按当前新版目录校验。"}
                  </span>
                  {canManageCatalog && !projectId && pullAlignment.unpulledCurrentCount > 0 && (
                    <button
                      type="button"
                      className="secondary-button shrink-0"
                      disabled={busy !== null}
                      onClick={() => void pullRegistry()}
                    >
                      拉取新版镜像
                    </button>
                  )}
                </div>
              )}
              <div className="mt-3 space-y-1 text-xs text-[var(--muted)]">
                {pullStatus.items.map((item) => {
                  const refShort = shortImageRef(item.image_ref);
                  const digestShort = item.target_digest ? shortImageRef(`x@${item.target_digest}`) : "";
                  const isOutdated = pullAlignment.outdatedByKey.has(item.image_key);
                  return (
                    <div key={`${item.image_key}:${item.image_ref}`} className="flex items-start justify-between gap-3">
                      <span className="min-w-0 break-words font-mono" title={item.image_ref}>
                        {item.image_key} · {refShort}
                        {digestShort && digestShort !== refShort ? ` · ${digestShort}` : ""}
                        {item.retry_count ? ` · 重试 ${item.retry_count}` : ""}
                        {isOutdated && (
                          <span className="ml-1.5 rounded border border-[var(--toast-warn-border)] bg-[var(--toast-warn-bg)] px-1 py-px font-sans text-[10px] text-[var(--toast-warn-fg)]">
                            旧版
                          </span>
                        )}
                      </span>
                      <span className={`max-w-[58%] break-words text-right ${item.status === "failed" ? "text-[var(--toast-error-fg)]" : item.status === "succeeded" ? "text-[var(--toast-ok-fg)]" : "text-[var(--muted)]"}`}>
                        {item.status === "failed"
                          ? `${item.failure_class ? `${item.failure_class} · ` : ""}${item.error_code ? `${item.error_code} · ` : ""}${item.error || "失败：Scheduler 未返回具体原因"}`
                          : `${pullItemStatusLabel(item.status)}${formatPullElapsed(item.started_at ?? null, item.finished_at ?? null) ? ` · ${formatPullElapsed(item.started_at ?? null, item.finished_at ?? null)}` : ""}`}
                      </span>
                    </div>
                  );
                })}
              </div>
              {pullStatus.status === "failed" && pullStatus.items.some((item) => item.status === "failed") && (
                <div className="mt-3">
                  <button
                    className="secondary-button"
                    disabled={busy !== null}
                    onClick={() => {
                      const failedItems = pullStatus.items
                        .filter((item) => item.status === "failed")
                        .map((item) => ({ image_key: item.image_key, image_ref: item.image_ref }));
                      void (async () => {
                        setBusy("registry-pull");
                        setError(null);
                        try {
                          const result = await api.pullRuntimeImagesRegistry({ items: failedItems });
                          setPullStatus(result.task);
                          const nextCounts = pullCounts(result.task);
                          setNotice(`已定向重拉失败项：${nextCounts.total} 个（digest 不变）`);
                        } catch (cause) {
                          setError(cause instanceof Error ? cause.message : String(cause));
                        } finally {
                          setBusy(null);
                        }
                      })();
                    }}
                  >
                    仅重拉失败项
                  </button>
                </div>
              )}
            </div>
          </section>
        );
      })()}

      {showManual && !projectId && (
        <section className="surface-shell mb-5 border-amber-400/20">
          <div className="surface-core grid gap-3 p-5 md:grid-cols-2">
            <div className="md:col-span-2">
              <span className="font-mono text-[10px] tracking-[.16em] text-amber-300">MANUAL TRUST</span>
              <h2 className="mt-1 text-lg text-zinc-100">手动信任登记</h2>
              <p className="mt-1 text-xs leading-5 text-amber-200/70">仅管理员可用。此操作绕过镜像准入扫描，请仅登记已由你独立核验的不可变 digest；官方产品不能通过此入口登记。</p>
            </div>
            {Object.entries({ image_key: "镜像 key", name: "显示名称", publisher: "发布者", image_ref: "OCI digest（必须含 @sha256:64hex）", version: "版本（可选）", description: "说明（可选）" }).map(([key, label]) => (
              <label key={key} className={key === "image_ref" || key === "description" ? "md:col-span-2" : ""}>
                <span className="mb-1 block font-mono text-[10px] tracking-[.12em] text-zinc-600">{label}</span>
                <input className="field-input w-full font-mono text-[12px]" value={manualForm[key as keyof typeof manualForm]} onChange={(event) => setManualForm({ ...manualForm, [key]: event.target.value })} />
              </label>
            ))}
            <div className="md:col-span-2 flex justify-end">
              <button className="primary-button" disabled={busy === "manual-digest" || !manualForm.image_ref.includes("@sha256:")} onClick={() => void registerManual()}>{busy === "manual-digest" ? "登记中…" : "直接登记为 trusted"}</button>
            </div>
          </div>
        </section>
      )}

      {showImport && (
        <section className="surface-shell mb-5">
          <div className="surface-core grid gap-3 p-5 md:grid-cols-2">
            <div className="md:col-span-2">
              <span className="font-mono text-[10px] tracking-[.16em] text-acc-300">QUARANTINE IMPORT</span>
              <h2 className="mt-1 text-lg text-zinc-100">第三方镜像导入</h2>
              <p className="mt-1 text-xs text-zinc-600">
                导入只进入隔离区；独立 Worker 固定 digest、验签、生成 SBOM、扫描漏洞与凭据并完成断网自检后，仍需管理员审批。官方镜像请点开卡片用「登记官方 digest」。
              </p>
            </div>
            {Object.entries({
              image_key: "镜像 key",
              name: "显示名称",
              publisher: "发布者",
              image_ref: "OCI tag 或 digest",
              version: "版本（可选）",
              source_url: "源码 URL（可选）",
            }).map(([key, label]) => (
              <label key={key} className={key === "image_ref" ? "md:col-span-2" : ""}>
                <span className="mb-1 block font-mono text-[10px] uppercase tracking-[.12em] text-zinc-600">{label}</span>
                <input
                  className="field-input w-full"
                  value={form[key as keyof typeof form]}
                  onChange={(event) => setForm({ ...form, [key]: event.target.value })}
                />
              </label>
            ))}
            <SearchableSelect
              label="Registry Credential"
              value={form.registry_credential_id}
              onChange={(next) => setForm({ ...form, registry_credential_id: next })}
              options={[
                { value: "", label: "公开 registry" },
                ...credentials.map((credential) => ({ value: credential.id, label: `${credential.name} · ${credential.provider}` })),
                ...(form.registry_credential_id && !credentials.some((credential) => credential.id === form.registry_credential_id)
                  ? [{ value: form.registry_credential_id, label: `${form.registry_credential_id}（当前 · 凭据不可用）` }]
                  : []),
              ]}
              placeholder="公开 registry"
              ariaLabel="Registry Credential"
              className="grid gap-1"
            />
            <label>
              <span className="mb-1 block font-mono text-[10px] uppercase tracking-[.12em] text-zinc-600">说明</span>
              <input
                className="field-input w-full"
                value={form.description}
                onChange={(event) => setForm({ ...form, description: event.target.value })}
              />
            </label>
            <div className="md:col-span-2 flex justify-end gap-2">
              <button className="secondary-button" onClick={() => setShowImport(false)}>
                取消
              </button>
              <button
                className="primary-button"
                disabled={busy === "import" || !form.image_key || !form.name || !form.publisher || !form.image_ref}
                onClick={importImage}
              >
                {busy === "import" ? "导入中…" : "进入隔离区"}
              </button>
            </div>
          </div>
        </section>
      )}

      {(() => {
        const filtered = rows.filter((image) => imageMatchesPlatform(image, platformFilter));
        const systemBase = filtered.filter(isSystemBaseRuntime);
        const officialSpecialty = filtered.filter(isOfficialSpecialty);
        const thirdParty = filtered.filter(isThirdPartyImage);
        if (filtered.length === 0) {
          return (
            <EmptyState title="没有匹配的运行镜像" hint={platformFilter ? `当前平台筛选：${platformFilter}` : "第三方镜像必须先导入隔离区并完成准入"} />
          );
        }
        const sections = ([
          {
            key: "base",
            title: "系统运行环境（默认底座）",
            hint: "RoleConfig 未绑定专项镜像时，Job 使用此最小 Base。不是「与 Kali 同级可选专项」。",
            items: systemBase,
            tone: "base" as const,
          },
          {
            key: "specialty",
            title: "官方专项镜像",
            hint: "Test / Audit 等角色按需绑定；体积与工具链更重，须显式选用。",
            items: officialSpecialty,
            tone: "specialty" as const,
          },
          {
            key: "third",
            title: "第三方镜像",
            hint: "须导入隔离区 → 扫描 → 管理员批准 → 项目启用，与官方底座治理路径不同。",
            items: thirdParty,
            tone: "third" as const,
          },
        ] as const).filter((section) => section.items.length > 0);

        const renderCard = (image: RuntimeImageSummary) => (
            <article
              key={image.id}
              className={`surface-shell min-w-0 ${isSystemBaseRuntime(image) ? "ring-1 ring-sky-400/25" : ""} ${!image.official ? "ring-1 ring-amber-400/15" : ""}`}
            >
              <div className="surface-core flex h-full flex-col p-4">
                <div className="flex items-start gap-3">
                  <span className={`rounded-xl p-2.5 ring-1 ${
                    isSystemBaseRuntime(image)
                      ? "bg-sky-400/[.1] text-sky-300 ring-sky-400/25"
                      : image.official
                        ? "theme-chip text-acc-300 ring-1 ring-[var(--line)]"
                        : "bg-amber-400/[.08] text-amber-300 ring-amber-400/20"
                  }`}>
                    <ImageLayers size={20} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-[15px] font-medium text-zinc-100">{image.name}</h2>
                      {isSystemBaseRuntime(image) && (
                        <span className="rounded-full bg-sky-400/[.12] px-2 py-1 font-mono text-[8px] tracking-[.12em] text-sky-300">
                          系统底座
                        </span>
                      )}
                      {image.official && !isSystemBaseRuntime(image) && (
                        <span className="rounded-full bg-acc-400/[.1] px-2 py-1 font-mono text-[8px] tracking-[.12em] text-acc-300">
                          官方专项
                        </span>
                      )}
                      {!image.official && (
                        <span className="rounded-full bg-amber-400/[.1] px-2 py-1 font-mono text-[8px] tracking-[.12em] text-amber-300">
                          第三方
                        </span>
                      )}
                      <TrustBadge status={image.trust_status} />
                      {image.below_platform_min && (
                        <span className="rounded-full bg-rose-400/[.12] px-2 py-1 font-mono text-[8px] tracking-[.12em] text-rose-300">
                          低于本平台要求
                        </span>
                      )}
                      {registry?.image_status?.find((item) => item.image_key === image.image_key) && (
                        <span className="rounded-full border border-zinc-500/30 px-2 py-1 font-mono text-[9px] uppercase tracking-[.12em] text-zinc-400">
                          {readinessLabel(registry.image_status.find((item) => item.image_key === image.image_key)?.readiness)}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 font-mono text-[11px] text-zinc-500">{image.image_key}</p>
                    {isSystemBaseRuntime(image) && (
                      <p className="mt-1 text-[11px] leading-4 text-sky-400">
                        默认运行环境（角色未指定专项镜像时自动使用）
                      </p>
                    )}
                    {image.below_platform_min && (
                      <p className="mt-2 rounded-lg border border-rose-400/25 bg-rose-400/[.08] px-2 py-1.5 text-[11px] leading-5 text-rose-200">
                        当前选中版本低于本平台最低运行时要求，预检与建任务会拒绝冻结。
                      </p>
                    )}
                  </div>
                </div>
                <p className="mt-3 min-h-8 line-clamp-2 text-[12px] leading-5 text-zinc-500">{imageDescriptionLabel(image)}</p>
                <div className="theme-divider mt-3 grid grid-cols-2 gap-x-3 gap-y-1.5 border-y py-2 text-[11px] sm:grid-cols-3">
                  <div className="flex min-w-0 items-baseline gap-1">
                    <span className="shrink-0 text-zinc-500">发布者</span>
                    <strong className="min-w-0 truncate font-normal text-zinc-400">{image.publisher}</strong>
                  </div>
                  <div className="flex min-w-0 items-baseline gap-1">
                    <span className="shrink-0 text-zinc-500">版本</span>
                    <strong className="min-w-0 truncate font-mono font-normal text-zinc-400">{image.latest_version ?? "—"}</strong>
                  </div>
                  <div className="flex min-w-0 items-baseline gap-1">
                    <span className="shrink-0 text-zinc-500">体积</span>
                    <strong className="min-w-0 truncate font-mono font-normal text-zinc-400">{sizeLabel(image.size_bytes)}</strong>
                  </div>
                  <div className="flex min-w-0 items-baseline gap-1">
                    <span className="shrink-0 text-zinc-500">摘要</span>
                    <strong className="min-w-0 truncate font-mono font-normal text-zinc-400" title={image.digest ?? undefined}>
                      {shortDigest(image.digest)}
                    </strong>
                  </div>
                  <div className="flex min-w-0 items-baseline gap-1">
                    <span className="shrink-0 text-zinc-500">平台</span>
                    <strong className="min-w-0 truncate font-normal text-zinc-400">{platformLabel(image.platforms_json)}</strong>
                  </div>
                  <div className="flex min-w-0 items-baseline gap-1">
                    <span className="shrink-0 text-zinc-500">工具</span>
                    <strong className="min-w-0 truncate font-normal text-zinc-400">{image.tools_json?.length ?? 0} 项</strong>
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button className="secondary-button" disabled={busy === image.id} onClick={() => open(image.id)}>
                    版本与证据
                  </button>
                  {!projectId && image.official && (
                    <button
                      className="secondary-button"
                      disabled={busy === `detect-local:${image.id}` || busy === `adopt-local:${image.id}`}
                      onClick={() => setLocalPanel((current) => (current === image.id ? null : image.id))}
                    >
                      <MagnifyingGlass size={12} />
                      {localPanel === image.id ? "收起本地检测" : "检测本地镜像"}
                    </button>
                  )}
                  {projectId && image.trust_status === "trusted" && (
                    <>
                      <button
                        className={isProjectRuntimeImageAvailable(image) ? "secondary-button" : "primary-button"}
                        disabled={busy === image.id || image.image_key === "deepsonar-base"}
                        onClick={() => void bind(image, !isProjectRuntimeImageAvailable(image))}
                      >
                        {image.image_key === "deepsonar-base"
                          ? "底座恒可用"
                          : image.official
                            ? (isProjectRuntimeImageAvailable(image) ? "排除" : "恢复可用")
                            : (isProjectRuntimeImageAvailable(image) ? "停用" : "启用")}
                      </button>
                    </>
                  )}
                  {!image.latest_version && (
                    <span className="font-mono text-[9px] text-amber-400/90">无版本 · 不可选</span>
                  )}
                  <span className="ml-auto font-mono text-[10px] text-zinc-500">扫描于 {formatTime(image.scanned_at)}</span>
                </div>
                {!projectId && image.official && localPanel === image.id && (
                  <section className="mt-4 rounded-2xl border border-acc-400/20 bg-acc-400/[.04] p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <span className="font-mono text-[9px] tracking-[.14em] text-acc-300">LOCAL IMAGE GATE</span>
                        <h3 className="mt-1 text-sm font-medium text-zinc-100">只检测，不自动信任</h3>
                      </div>
                      <span className="theme-chip theme-muted rounded-full px-2 py-1 font-mono text-[9px]">transport ≠ trust</span>
                    </div>
                    <p className="mt-2 text-[11px] leading-5 text-zinc-500">
                      先在本机 docker pull / build / load，再输入本地 tag 或引用。服务端会重新读取 image ID、RepoDigest、契约和产品匹配；只有候选明确可采用时，管理员才可二次确认授权。
                    </p>
                    <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                      <input
                        className="field-input min-w-0 flex-1 font-mono text-[12px]"
                        value={localRefs[image.id] ?? ""}
                        onChange={(event) => {
                          setLocalRefs((current) => ({ ...current, [image.id]: event.target.value }));
                          setLocalCandidates((current) => ({ ...current, [image.id]: null }));
                        }}
                        placeholder={`${image.image_key}:local 或 name@sha256:…`}
                        spellCheck={false}
                      />
                      <button
                        className="primary-button shrink-0"
                        disabled={busy === `detect-local:${image.id}` || !(localRefs[image.id] ?? "").trim()}
                        onClick={() => void detectLocal(image)}
                      >
                        {busy === `detect-local:${image.id}` ? "检测中…" : "开始检测"}
                      </button>
                    </div>
                    {localCandidates[image.id] && (
                      <LocalCandidatePanel
                        candidate={localCandidates[image.id]!}
                        canAdopt={canAdoptLocal}
                        busy={busy === `adopt-local:${image.id}`}
                        onAdopt={() => void adoptLocal(image, localCandidates[image.id]!)}
                      />
                    )}
                  </section>
                )}
              </div>
            </article>
        );

        return (
          <div className="flex flex-col gap-6">
            {sections.map((section) => (
              <section key={section.key} className="flex flex-col gap-3">
                <div className="theme-divider flex flex-wrap items-end justify-between gap-2 border-b pb-2">
                  <div>
                    <h3 className={`font-mono text-[11px] font-semibold tracking-[.08em] ${
                      section.tone === "base" ? "text-sky-300" : section.tone === "specialty" ? "text-acc-300" : "text-amber-300"
                    }`}>
                      {section.title}
                      {section.hint ? <HelpTip>{section.hint}</HelpTip> : null}
                    </h3>
                  </div>
                  <span className="font-mono text-[10px] text-zinc-600">{section.items.length} 个</span>
                </div>
                <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
                  {section.items.map(renderCard)}
                </div>
              </section>
            ))}
          </div>
        );
      })()}

      {selected && (
        <div
          className="theme-overlay fixed inset-0 z-40 flex justify-end backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-label={`${selected.image.name} 运行证据`}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setSelected(null);
          }}
        >
          <aside className="theme-drawer flex h-full min-h-0 min-w-0 w-full max-w-[620px] flex-col overflow-hidden border-l">
            <header className="theme-drawer-header theme-divider flex shrink-0 items-start gap-3 border-b px-4 py-4 sm:px-6">
              <div className="min-w-0 flex-1">
                <span className="font-mono text-[9px] tracking-[.16em] text-acc-300">RUNTIME EVIDENCE</span>
                <h2 className="mt-2 break-words text-xl">{selected.image.name}</h2>
                <p className="theme-muted mt-1 break-all font-mono text-[10px]">{selected.image.image_key}</p>
              </div>
              <button className="secondary-button shrink-0" onClick={() => setSelected(null)}>
                关闭
              </button>
            </header>
            <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain p-4 sm:p-6">

            {/* 官方无版本：登记 digest（这才是「让 Kali 可选」的入口，不是第三方批准） */}
            {!projectId && selected.image.official && (
              <section className="rounded-2xl border border-acc-400/20 bg-acc-400/[.05] p-4">
                <div className="flex items-center gap-2">
                  <SealCheck size={16} className="text-acc-300" />
                  <strong className="text-[13px] font-medium">登记官方 digest</strong>
                </div>
                <p className="theme-muted mt-2 break-words text-[12px] leading-5">
                  官方镜像<strong>不会出现「导入 → 扫描 → 批准」按钮</strong>：catalog 只是占位。
                  需要配置 <code>DEEPSONAR_OFFICIAL_*_IMAGE=@sha256:…</code> 并重启，或在此粘贴不可变引用直接登记为
                  trusted。可移动 tag 会被拒绝。
                </p>
                <label className="mt-3 block">
                  <span className="theme-muted mb-1 block font-mono text-[10px] uppercase tracking-[.12em]">
                    image_ref（必须含 @sha256:）
                  </span>
                  <input
                    className="field-input w-full font-mono text-[12px]"
                    value={officialRef}
                    onChange={(e) => setOfficialRef(e.target.value)}
                    placeholder="registry/deepsonar-kali-minimal@sha256:…"
                    spellCheck={false}
                  />
                </label>
                <label className="mt-2 block">
                  <span className="theme-muted mb-1 block font-mono text-[10px] uppercase tracking-[.12em]">
                    版本名（可选）
                  </span>
                  <input
                    className="field-input w-full font-mono text-[12px]"
                    value={officialVersion}
                    onChange={(e) => setOfficialVersion(e.target.value)}
                    placeholder="configured-…"
                  />
                </label>
                <button
                  className="primary-button mt-3"
                  disabled={busy === "official-digest" || !officialRef.includes("@sha256:")}
                  onClick={() => void registerOfficial()}
                >
                  {busy === "official-digest" ? "登记中…" : "登记为可信版本"}
                </button>
            </section>
            )}

            <div className="mt-4 min-w-0 space-y-4">
              {selected.versions.some((version) => version.trust_status === "trusted") && selected.versions.some((version) => version.trust_status === "disabled") && (
                <div className="rounded-xl border border-emerald-400/15 bg-emerald-400/[.04] px-3 py-2 text-[11px] leading-5 text-zinc-400">
                  <span className="text-emerald-300">可信版本优先：</span>disabled 版本的扫描/停用诊断仍保留在下方，不会遮蔽当前可用的 trusted 版本。
                </div>
              )}
              {projectId && (
                <div className="rounded-xl border border-acc-400/20 bg-acc-400/[.05] p-3">
                  <div className="font-mono text-[9px] tracking-[.14em] text-acc-300">PROJECT AVAILABILITY</div>
                  <p className="theme-muted mt-1 text-[11px] leading-5">
                    #691：版本永远跟随平台 channel 最新 trusted，项目不能钉版本。官方镜像默认可用（deepsonar-base 不可停用）；其它官方可排除；第三方须平台绑定可见范围后才能启用。
                  </p>
                </div>
              )}
              {selected.versions.filter((version) => versionMatchesPlatform(version, platformFilter)).length === 0 ? (
                <div className="theme-surface rounded-2xl border border-dashed px-4 py-8 text-center">
                  <p className="text-[13px]">
                    {selected.versions.length === 0 ? "还没有任何版本" : `没有匹配 ${platformFilter} 的版本`}
                  </p>
                  <p className="theme-muted mt-2 text-[12px] leading-5">
                    {selected.versions.length === 0
                      ? (selected.image.official
                        ? "所以看不到「批准」——批准作用在具体 version 上。请先用上方「登记官方 digest」，或配置环境变量后重启调度器。"
                        : "请先「导入镜像」进入隔离区，等准入 Worker 扫描成功后，才会出现「批准 / 提升」。")
                      : "切换顶部 PLATFORM 筛选，或清除筛选查看全部平台版本。"}
                  </p>
                </div>
              ) : (
                [...selected.versions]
                  .filter((version) => versionMatchesPlatform(version, platformFilter))
                  .sort((left, right) => Number(right.trust_status === "trusted") - Number(left.trust_status === "trusted") || Number(right.promoted_at !== null) - Number(left.promoted_at !== null))
                  .map((version) => {
                  const approve = canApproveVersion(version);
                  return (
                    <section key={version.id} className="theme-surface min-w-0 rounded-2xl border p-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="break-words font-mono text-sm font-normal">{version.version}</strong>
                        <TrustBadge status={version.trust_status} />
                        {version.platforms_json?.map((platform) => (
                          <span key={platform} className="rounded-full bg-sky-400/[.1] px-2 py-0.5 font-mono text-[8px] tracking-[.08em] text-sky-300">
                            {platform}
                          </span>
                        ))}
                        {version.promoted_at && (
                          <span className="font-mono text-[8px] text-acc-400">PROMOTED</span>
                        )}
                      </div>
                      <p className="theme-muted mt-3 break-all font-mono text-[9px] leading-4">
                        {version.resolved_ref ?? version.image_ref}
                      </p>
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {version.tools_json.map((tool) => (
                          <span
                            key={tool.name}
                            className="theme-chip theme-muted break-words rounded-full px-2 py-1 font-mono text-[8px]"
                          >
                            {tool.name} {tool.version}
                          </span>
                        ))}
                      </div>
                      <div className="theme-muted mt-3 grid grid-cols-2 gap-2 text-[10px]">
                        <span>平台 {platformLabel(version.platforms_json)}</span>
                        <span>签名 {signatureLabel(version)}</span>
                        <span>SBOM {version.sbom_json ? "已生成" : "—"}</span>
                        <span>扫描 {formatTime(version.scanned_at)}</span>
                        <span>大小 {version.size_bytes ? `${Math.round(version.size_bytes / 1024 / 1024)} MiB` : "—"}</span>
                      </div>
                      {version.status_reason && (
                        <p className="mt-3 break-words rounded-lg bg-red-400/[.06] px-3 py-2 text-xs text-red-300">
                          {version.status_reason}
                        </p>
                      )}

                      <div className="mt-4 flex flex-wrap gap-2">
                        {!projectId && (
                          <>
                            <button
                              className="secondary-button"
                              disabled={busy === version.id}
                              onClick={() =>
                                api
                                  .rescanRuntimeImageVersion(version.id)
                                  .then(() => reload())
                                  .catch((cause) => setError(String(cause)))
                              }
                            >
                              <ArrowsClockwise size={12} />
                              重扫
                            </button>
                            <button
                              className="primary-button"
                              disabled={busy === version.id || !approve.ok}
                              title={approve.ok ? "批准为可信版本" : approve.reason}
                              onClick={() => actVersion(version, "trusted")}
                            >
                              <SealCheck size={12} />
                              批准 / 提升
                            </button>
                            <button
                              className="secondary-button"
                              disabled={busy === version.id}
                              onClick={() => actVersion(version, "disabled")}
                            >
                              禁用
                            </button>
                            <button
                              className="secondary-button text-red-300"
                              disabled={busy === version.id}
                              onClick={() => actVersion(version, "revoked")}
                            >
                              <ShieldWarning size={12} />
                              撤销
                            </button>
                          </>
                        )}
                      </div>
                      {!projectId && !approve.ok && version.trust_status !== "trusted" && (
                        <p className="theme-muted mt-2 break-words text-[11px] leading-5">
                          「批准 / 提升」不可用：{approve.reason}
                          {selected.image.official && "。官方镜像更推荐上方「登记官方 digest」。"}
                        </p>
                      )}

                      {version.scans.map((scan) => (
                        <div
                          key={scan.id}
                          className="theme-divider theme-muted mt-3 break-words border-t pt-3 font-mono text-[9px]"
                        >
                          scan {scan.id.slice(0, 8)} · {scan.status}
                          {scan.error ? ` · ${scan.error}` : ""}
                        </div>
                      ))}
                    </section>
                  );
                })
              )}
            </div>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
