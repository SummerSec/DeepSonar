import { defaultKubectl, kubernetesGatewayNamespace, kubernetesKubeconfig } from "./kubernetes-gateway.js";
import type { OpenSandboxSession } from "./opensandbox.js";
import { dockerTimed } from "./runtime-docker.js";
import { OPENSANDBOX_EXECD_IMAGE } from "./opensandbox-version.js";
import { openSandboxEgressDockerContainerName } from "./traffic-audit-sidecar.js";

export type SecurityBackend = "docker" | "kubernetes";

export function hostSecurityBackend(kubernetes: boolean, requested?: boolean): SecurityBackend {
  if (requested !== undefined && requested !== kubernetes) throw new Error("OPENSANDBOX_BACKEND_MISMATCH");
  return kubernetes ? "kubernetes" : "docker";
}

export function validSandboxId(id: string): boolean {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id);
}

export function openSandboxDockerContainerName(sandboxId: string): string {
  return `sandbox-${sandboxId}`;
}

/** 只从创建宿主读取。远端 SDK 没有宿主回执，不能用调度机上的同名容器代替。 */
export async function readOpenSandboxSecurity(id: string, backend: SecurityBackend, signal?: AbortSignal): Promise<unknown> {
  const raw = backend === "docker"
    ? await dockerTimed(15_000, ["container", "inspect", "--format",
      '{"Name":{{json .Name}},"State":{"Running":{{json .State.Running}}},"AppArmorProfile":{{json .AppArmorProfile}},"HostConfig":{{json .HostConfig}}}',
      openSandboxDockerContainerName(id)], signal)
    : await defaultKubectl(kubernetesKubeconfig(), signal)([
      "get", "pods", "-n", kubernetesGatewayNamespace(), "-l", `opensandbox.io/id=${id}`, "-o", "json",
    ]);
  const data: unknown = JSON.parse(raw);
  if (backend === "docker" && record(data) && record(data.HostConfig)) {
    // Docker 可能把共享网络的侧车名称规范化为完整容器 ID，只信同一引擎对本次侧车的解析。
    const mode = data.HostConfig.NetworkMode;
    if (typeof mode === "string" && /^container:[0-9a-f]{64}$/.test(mode)) {
      data.egressId = await dockerTimed(15_000, ["container", "inspect", "--format", "{{.Id}}", openSandboxEgressDockerContainerName(id)], signal);
    }
  }
  return data;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function dropsAll(value: unknown): boolean {
  // OpenSandbox 会合并网络策略的额外丢弃项；Docker Engine 可将它们规范成 CAP_ 前缀。
  return Array.isArray(value) && value.includes("ALL")
    && value.every(cap => typeof cap === "string" && /^(?:ALL|(?:CAP_)?NET_(?:ADMIN|RAW))$/.test(cap));
}

function dockerViolation(data: Record<string, unknown>, id: string): string | undefined {
  const name = openSandboxDockerContainerName(id);
  if ((data.Name !== `/${name}` && data.Name !== name) || !record(data.State) || data.State.Running !== true) return "identity";
  const host = data.HostConfig;
  if (!record(host)) return "HostConfig";
  if (host.Privileged !== false) return "Privileged";
  if (host.PidMode !== "") return "PidMode";
  if (host.IpcMode !== "" && host.IpcMode !== "private" && host.IpcMode !== "none") return "IpcMode";
  const mode = host.NetworkMode;
  if (typeof mode !== "string" || !mode || mode === "host") return "NetworkMode";
  if (mode.startsWith("container:") && mode !== `container:${openSandboxEgressDockerContainerName(id)}`
    && !(typeof data.egressId === "string" && /^[0-9a-f]{64}$/.test(data.egressId) && mode === `container:${data.egressId}`)) return "NetworkMode";
  for (const key of ["MaskedPaths", "ReadonlyPaths"]) {
    // null 表示引擎默认保护；显式空数组会清空这组保护。
    const paths = host[key];
    if (paths != null && (!Array.isArray(paths) || !paths.length
      || !paths.every(path => typeof path === "string" && path.startsWith("/")))) return key;
  }
  if (!dropsAll(host.CapDrop)) return "CapDrop";
  // Docker 用 null 表示未添加能力；字段缺失则没有证据。
  if (host.CapAdd !== null && !(Array.isArray(host.CapAdd) && host.CapAdd.length === 0)) return "CapAdd";
  const opts = host.SecurityOpt;
  if (!Array.isArray(opts)) return "SecurityOpt";
  // Podman 可显式返回 SELinux 默认受限类型；不接受关闭标签或其他安全覆盖。
  const nnp = opts.filter(opt => opt !== "label=type:container_t");
  if (opts.length > 2 || nnp.length !== 1
    || !["no-new-privileges", "no-new-privileges:true", "no-new-privileges=true"].includes(nnp[0])) return "SecurityOpt";
  if (data.AppArmorProfile !== "" && data.AppArmorProfile !== "docker-default") return "AppArmorProfile";
}

function kubernetesViolation(data: Record<string, unknown>, id: string): string | undefined {
  const pod: unknown = Array.isArray(data.items) && data.items.length === 1 ? data.items[0] : undefined;
  if (!record(pod) || !record(pod.metadata) || pod.metadata.deletionTimestamp || !record(pod.metadata.labels)
    || pod.metadata.labels["opensandbox.io/id"] !== id || !record(pod.spec) || !Array.isArray(pod.spec.containers)
    || !record(pod.status) || !Array.isArray(pod.status.containerStatuses)) return "identity";
  if (pod.spec.runtimeClassName !== "kata-qemu") return "runtimeClassName";
  for (const key of ["hostNetwork", "hostPID", "hostIPC", "shareProcessNamespace"]) {
    if (pod.spec[key] !== undefined && pod.spec[key] !== false) return key;
  }
  const ephemeral = pod.spec.ephemeralContainers;
  if (ephemeral !== undefined && (!Array.isArray(ephemeral) || ephemeral.length)) return "ephemeralContainers";
  // BatchSandbox 只有一个主容器，不能按顺序误读 egress 的权限。
  const main = pod.spec.containers.filter((c: unknown) => !record(c) || c.name !== "egress");
  const container: unknown = main[0];
  if (main.length !== 1 || !record(container) || container.name !== "sandbox"
    || !pod.status.containerStatuses.some((s: unknown) => record(s) && s.name === container.name
      && record(s.state) && record(s.state.running))) return "identity";
  const { spec, metadata } = pod;
  // 名称和镜像只能标识安装器，不能豁免它的权限核验。
  const init: unknown = Array.isArray(spec.initContainers) && spec.initContainers.length === 1 ? spec.initContainers[0] : undefined;
  if (!record(init) || init.name !== "execd-installer" || init.image !== OPENSANDBOX_EXECD_IMAGE
    || containerViolation(init, spec, metadata, false)) return "initContainers";
  const mount: unknown = Array.isArray(init.volumeMounts) && init.volumeMounts.length === 1 ? init.volumeMounts[0] : undefined;
  const volumes = Array.isArray(spec.volumes) ? spec.volumes.filter((v: unknown) => record(v) && v.name === "opensandbox-bin") : [];
  if (!record(mount) || mount.name !== "opensandbox-bin" || mount.mountPath !== "/opt/opensandbox"
    || volumes.length !== 1 || !record(volumes[0]?.emptyDir) || volumes[0].hostPath !== undefined) return "initContainers";
  return containerViolation(container, spec, metadata, true);
}

function containerViolation(
  container: Record<string, unknown>, spec: Record<string, unknown>, metadata: Record<string, unknown>, main: boolean,
): string | undefined {
  const annotations = metadata.annotations;
  if (annotations !== undefined) {
    if (!record(annotations)) return "appArmorProfile";
    const legacy = annotations[`container.apparmor.security.beta.kubernetes.io/${container.name}`];
    if (legacy !== undefined && legacy !== "runtime/default" && !(main && legacy === "unconfined")) return "appArmorProfile";
  }
  const context = container.securityContext;
  if (!record(context) || context.allowPrivilegeEscalation !== false
    || (context.privileged !== undefined && context.privileged !== false)) return "securityContext";
  if (context.procMount !== undefined && context.procMount !== "Default") return "procMount";
  const caps = context.capabilities;
  if (!record(caps) || !dropsAll(caps.drop)) return "CapDrop";
  if (caps.add !== undefined && !(Array.isArray(caps.add) && caps.add.every(cap => main && cap === "SYS_ADMIN"))) return "CapAdd";
  const defaults = spec.securityContext;
  if (defaults !== undefined && !record(defaults)) return "securityContext";
  for (const key of ["seccompProfile", "appArmorProfile"]) {
    const profile = context[key] === undefined ? defaults?.[key] : context[key];
    if (profile !== undefined && !(record(profile) && (profile.type === "RuntimeDefault" || (main && profile.type === "Unconfined")))) return key;
  }
}

export async function securityViolation(session: OpenSandboxSession, backend: SecurityBackend, signal?: AbortSignal): Promise<string | undefined> {
  try {
    if (!validSandboxId(session.id)) return "identity";
    const data = await session.inspectSecurity?.(backend, signal);
    if (!record(data)) return "inspect";
    return backend === "docker" ? dockerViolation(data, session.id) : kubernetesViolation(data, session.id);
  } catch {
    // 命令错误与 JSON 解析异常可能携带宿主路径、环境变量或凭据。
    return "inspect";
  }
}
