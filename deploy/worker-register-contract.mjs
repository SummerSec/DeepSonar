import { isIPv4 } from "node:net";
/** This is the registration agent protocol, not the OpenSandbox server version. */
export const WORKER_PROTOCOL_VERSION = 1;
export function workerReleaseIdentity(env) {
  const platformVersion = env.DEEPSONAR_VERSION?.trim();
  if (!platformVersion || platformVersion.length > 128) throw new Error("worker agent requires DEEPSONAR_VERSION from its release");
  const generation = env.DEEPSONAR_DEPLOYMENT_GENERATION?.trim() ?? "";
  if (generation.length > 128) throw new Error("invalid deployment generation");
  const generationToken = env.DEEPSONAR_WORKER_GENERATION_TOKEN?.trim();
  if (generation && (!generationToken || generationToken.length > 512)) throw new Error("managed worker requires its generation enrollment token");
  return {
    body: { protocol_version: WORKER_PROTOCOL_VERSION, platform_version: platformVersion, deployment_generation: generation },
    headers: generationToken ? { "x-deepsonar-worker-generation-token": generationToken } : {},
  };
}

/** 心跳重新探测；取消配置或网关不可用时，显式撤销能力。 */
export async function workerLabels(env) {
  const labels = { kind: "remote" };
  const ip = env.DEEPSONAR_WORKER_GATEWAY_IPV4?.trim();
  if (!ip || !isIPv4(ip) || !/^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip)) return labels;
  try {
    const response = await fetch(`http://${ip}:3100/_deepsonar_health`, {
      redirect: "error", signal: AbortSignal.timeout(2000),
    });
    if (response.status === 200 && await response.text() === "ok") return { ...labels, gateway_ipv4: ip };
  } catch {
    return labels;
  }
  return labels;
}
