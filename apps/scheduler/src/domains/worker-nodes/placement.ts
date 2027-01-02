import { isIPv4 } from "node:net";
import { DEEPSONAR_GATEWAY_PROXY_HOST, OPENSANDBOX_TRAFFIC_AUDIT_META, type OpenSandboxCreateInput } from "@deepsonar/runtime-sandbox";
import { config } from "../../config.js";
import type { WorkerNodeRecord } from "./model.js";

// 网络和挂载条件独立于宿主权限回执，派发必须同时满足两者。
export type WorkerPlacement = "isolated" | "gateway" | "local";

export function sandboxPlacement(input: {
  networkPolicy: OpenSandboxCreateInput["networkPolicy"];
  hasVolumes: boolean;
  trafficAudit: boolean;
}): WorkerPlacement {
  if (input.hasVolumes || input.trafficAudit) return "local";
  const { defaultAction, egress } = input.networkPolicy;
  if (egress.length === 0) return defaultAction === "deny" ? "isolated" : "gateway";
  if (defaultAction === "deny" && egress.length === 1 && egress[0]?.action === "allow"
    && egress[0].target === DEEPSONAR_GATEWAY_PROXY_HOST) return "gateway";
  return "local";
}

export function createPlacement(input: Pick<OpenSandboxCreateInput, "volumes" | "networkPolicy" | "metadata">): WorkerPlacement {
  return sandboxPlacement({
    networkPolicy: input.networkPolicy,
    hasVolumes: input.volumes.length > 0,
    trafficAudit: input.metadata[OPENSANDBOX_TRAFFIC_AUDIT_META] === "enabled",
  });
}

type WorkerHost = Pick<WorkerNodeRecord, "id" | "kind" | "labels">;

/** 只有本机能读取创建引擎的安全配置，远端网关与节点自报不能替代回执。 */
export function workerSecurityBackend(node: Pick<WorkerNodeRecord, "kind">) {
  return node.kind === "local" ? "docker" : undefined;
}

/** 节点只能报告可达性；网关地址必须与控制面为该节点固定的私网地址一致。 */
export function remoteGatewayIp(node: WorkerHost): string | undefined {
  const ip = node.labels.gateway_ipv4;
  const origin = `http://${DEEPSONAR_GATEWAY_PROXY_HOST}:3100`;
  if (config.gateway.sandboxUrl !== `${origin}/gateway` || config.platformApi.sandboxUrl !== `${origin}/control/v1`) return undefined;
  if (node.kind !== "remote" || !ip || !isIPv4(ip) || !/^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip)) return undefined;
  return config.runtime.workerNodes.gateways.includes(`${node.id}=${ip}`) ? ip : undefined;
}

/** 优先消耗能力刚好够用的节点，为本地独占任务保留本机容量。 */
export function workerRank(node: WorkerHost): number {
  if (node.kind === "local") return 2;
  return remoteGatewayIp(node) ? 1 : 0;
}

const minimumRank = { isolated: 0, gateway: 1, local: 2 } satisfies Record<WorkerPlacement, number>;

export function supportsPlacement(node: WorkerHost, placement: WorkerPlacement): boolean {
  return workerRank(node) >= minimumRank[placement];
}
