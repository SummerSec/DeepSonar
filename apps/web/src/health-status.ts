import { formatBytes } from "./shared-asset-display";

export type HealthOpenSandboxLevel = "ok" | "error" | "unconfigured" | "skipped";

export type HealthOpenSandbox = {
  level: HealthOpenSandboxLevel;
  ready: boolean;
};

/** Operator-facing /health.opensandbox line. Skipped (fake / 未探测) stays hidden. */
export function formatHealthOpenSandbox(status: HealthOpenSandbox | null | undefined): string | null {
  if (status?.level === "ok") return status.ready ? "OpenSandbox 就绪" : "OpenSandbox 暂停领取";
  if (status?.level === "error") return "OpenSandbox 不可达";
  if (status?.level === "unconfigured") return "OpenSandbox 未配置";
  return null;
}

export function healthOpenSandboxDegraded(status: HealthOpenSandbox | null | undefined): boolean {
  return status != null && status.level !== "skipped" && !status.ready;
}

const phases = {
  resolving: "正在确认所需镜像", downloading: "下载中", extracting: "解压中",
  verifying: "校验中", gateway: "正在连接网关",
};
const nextSteps = {
  timeout: "下载超时，请检查网络",
  transport: "连接中断，请检查网络",
  auth: "仓库拒绝访问，请检查登录凭据",
  digest_missing: "找不到指定版本，请核对镜像目录",
  disk_full: "磁盘空间不足，请清理磁盘",
  other: "准备失败，请联系管理员检查运行环境",
};
export type WarmupHealth = {
  status: "idle" | "preparing" | "ready" | "failed";
  error: string | null;
  retry_at: string | null;
  required: number;
  attempt: number;
  progress?: {
    stage: keyof typeof phases;
    image: string | null;
    version: string | null;
    completed: number;
    pull_attempt: number;
    failure: keyof typeof nextSteps | null;
    downloaded_bytes: number | null;
    total_bytes: number | null;
  };
};

export function warmupNotice(state?: WarmupHealth | null) {
  if (!state || state.status === "ready" || state.status === "idle") return null;
  const p = state.progress;
  const current = p?.downloaded_bytes;
  const total = p?.total_bytes;
  const percent = current != null && current >= 0 && total && total >= current
    ? Math.floor(current / total * 100) : null;
  const failed = state.status === "failed";
  const details = [
    p && state.required > 0 && `镜像已就绪 ${p.completed}/${state.required}`,
    [p?.image, p?.version].filter(Boolean).join(" "),
    !failed && state.attempt > 1 && `准备重试中（第 ${state.attempt - 1} 次）`,
    !failed && p && p.pull_attempt > 1 && `下载重试中（第 ${p.pull_attempt - 1} 次）`,
    !failed && (p ? phases[p.stage] : "准备中"),
    current != null && `已下载 ${formatBytes(current)}${percent !== null && total ? ` / ${formatBytes(total)}（${percent}%）` : ""}`,
    failed && (p?.failure ? (p.stage === "gateway" ? "网关连接失败，请检查网关服务" : nextSteps[p.failure]) : "如持续失败，请联系管理员"),
    failed && state.retry_at && `将自动重试（第 ${state.attempt} 次）`,
  ].filter(Boolean).join(" · ");
  return { title: failed ? "运行环境准备失败" : "任务等待运行环境", details, percent, failed };
}
