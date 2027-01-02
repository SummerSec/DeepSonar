import { defaultKubectl, kubernetesGatewayNamespace, kubernetesKubeconfig } from "./kubernetes-gateway.js";
import type { OpenSandboxSession } from "./opensandbox.js";
import { docker } from "./runtime-docker.js";

export type SecurityBackend = "docker" | "kubernetes";

export function openSandboxDockerContainerName(sandboxId: string): string {
  return `sandbox-${sandboxId}`;
}

/** 只从创建宿主读取。远端 SDK 没有宿主回执，不能用调度机上的同名容器代替。 */
export async function readOpenSandboxSecurity(id: string, backend: SecurityBackend): Promise<unknown> {
  const raw = backend === "docker"
    ? await docker("container", "inspect", "--format",
      '{"Name":{{json .Name}},"State":{"Running":{{json .State.Running}}},"AppArmorProfile":{{json .AppArmorProfile}},"HostConfig":{{json .HostConfig}}}',
      openSandboxDockerContainerName(id))
    : await defaultKubectl(kubernetesKubeconfig())([
      "get", "pods", "-n", kubernetesGatewayNamespace(), "-l", `opensandbox.io/id=${id}`, "-o", "json",
    ]);
  return JSON.parse(raw);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function dropsAll(value: unknown): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === "ALL";
}

function dockerViolation(data: Record<string, unknown>, id: string): string | undefined {
  if (data.Name !== `/${openSandboxDockerContainerName(id)}` || !record(data.State) || data.State.Running !== true) return "identity";
  const host = data.HostConfig;
  if (!record(host)) return "HostConfig";
  if (host.Privileged !== false) return "Privileged";
  if (!dropsAll(host.CapDrop)) return "CapDrop";
  // Docker 用 null 表示未添加能力；字段缺失则没有证据。
  if (host.CapAdd !== null && !(Array.isArray(host.CapAdd) && host.CapAdd.length === 0)) return "CapAdd";
  if (!Array.isArray(host.SecurityOpt) || host.SecurityOpt.length !== 1
    || !["no-new-privileges", "no-new-privileges:true", "no-new-privileges=true"].includes(host.SecurityOpt[0])) return "SecurityOpt";
  if (data.AppArmorProfile !== "" && data.AppArmorProfile !== "docker-default") return "AppArmorProfile";
}

function kubernetesViolation(data: Record<string, unknown>, id: string): string | undefined {
  const pod: unknown = Array.isArray(data.items) && data.items.length === 1 ? data.items[0] : undefined;
  if (!record(pod) || !record(pod.metadata) || pod.metadata.deletionTimestamp || !record(pod.metadata.labels)
    || pod.metadata.labels["opensandbox.io/id"] !== id || !record(pod.spec) || !Array.isArray(pod.spec.containers)
    || !record(pod.status) || !Array.isArray(pod.status.containerStatuses)) return "identity";
  // BatchSandbox 只有一个主容器，不能按顺序误读 egress 的权限。
  const main = pod.spec.containers.filter((c: unknown) => !record(c) || c.name !== "egress");
  const container: unknown = main[0];
  if (main.length !== 1 || !record(container) || typeof container.name !== "string" || !container.name
    || !pod.status.containerStatuses.some((s: unknown) => record(s) && s.name === container.name
      && record(s.state) && record(s.state.running))) return "identity";
  const context = container.securityContext;
  if (!record(context) || context.allowPrivilegeEscalation !== false
    || (context.privileged !== undefined && context.privileged !== false)) return "securityContext";
  const caps = context.capabilities;
  if (!record(caps) || !dropsAll(caps.drop)) return "CapDrop";
  if (caps.add !== undefined && !(Array.isArray(caps.add) && caps.add.every(cap => cap === "SYS_ADMIN"))) return "CapAdd";
  const defaults = pod.spec.securityContext;
  if (defaults !== undefined && !record(defaults)) return "securityContext";
  for (const key of ["seccompProfile", "appArmorProfile"]) {
    const profile = context[key] === undefined ? defaults?.[key] : context[key];
    if (profile !== undefined && !(record(profile) && (profile.type === "RuntimeDefault" || profile.type === "Unconfined"))) return key;
  }
}

export async function securityViolation(session: OpenSandboxSession, backend: SecurityBackend): Promise<string | undefined> {
  try {
    const data = await session.inspectSecurity?.(backend);
    if (!record(data)) return "inspect";
    return backend === "docker" ? dockerViolation(data, session.id) : kubernetesViolation(data, session.id);
  } catch {
    // 命令错误与 JSON 解析异常可能携带宿主路径、环境变量或凭据。
    return "inspect";
  }
}
