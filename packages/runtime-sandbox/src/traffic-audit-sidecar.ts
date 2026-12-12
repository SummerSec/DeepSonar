/**
 * Sidecar-only delivery of per-Attempt traffic-audit ingest config (#1484 Phase 2).
 *
 * OpenSandbox's `split_egress_env()` forwards only its fixed OPENSANDBOX_EGRESS_*
 * allowlist into the egress sidecar; custom env keys land only in the main sandbox
 * container (which the untrusted Agent controls). Therefore, the short-lived
 * ingest token and Scheduler ingest URL are written strictly into the isolated
 * egress sidecar container at 0600 owned by `mitmproxy`, never into the main
 * sandbox env, container filesystem, or frozen Job snapshot.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { TrafficAuditProvisionConfig } from "./index.js";
import { kubernetesGatewayNamespace, kubernetesKubeconfig, type KubectlExec } from "./kubernetes-gateway.js";
import { docker as defaultDocker } from "./runtime-docker.js";
import { shellQuote } from "./runtime-host.js";

const execFileP = promisify(execFile);

export const TRAFFIC_AUDIT_SIDECAR_CONFIG_DIR = "/run/deepsonar-traffic-audit";
export const TRAFFIC_AUDIT_SIDECAR_CONFIG_PATH = `${TRAFFIC_AUDIT_SIDECAR_CONFIG_DIR}/ingest.json`;

export interface SidecarTrafficAuditInjectResult {
  method: "docker-exec" | "kubectl-exec";
  exitCode: number;
  target: string;
  error?: string;
}

export interface SidecarTrafficAuditConfigPayload {
  ingest_url: string;
  ingest_token: string;
  job_id: string;
  attempt_id: string;
  agent_instance_id: string | null;
  agent_role: string;
  max_bytes: number;
  platform_hosts: string[];
}

export function openSandboxEgressDockerContainerName(sandboxId: string): string {
  return `sandbox-egress-${sandboxId}`;
}

export function buildSidecarTrafficAuditConfigPayload(input: {
  jobId: string;
  attemptId: string;
  trafficAudit: TrafficAuditProvisionConfig;
}): SidecarTrafficAuditConfigPayload | null {
  const cfg = input.trafficAudit;
  if (!cfg.enabled || !cfg.ingestUrl || !cfg.ingestToken) return null;
  return {
    ingest_url: cfg.ingestUrl,
    ingest_token: cfg.ingestToken,
    job_id: input.jobId,
    attempt_id: input.attemptId,
    agent_instance_id: cfg.agentInstanceId ?? null,
    agent_role: cfg.agentRole || "unknown",
    max_bytes: Math.max(1024, Math.floor(cfg.maxBytes)),
    platform_hosts: [...new Set((cfg.platformHosts ?? []).filter(Boolean))],
  };
}

/**
 * Build an atomic root shell command executed ONLY inside the egress sidecar container.
 * Uses base64 so no shell-quoting edge cases occur and atomically replaces the 0600 file.
 */
export function trafficAuditSidecarInjectCommand(
  payload: SidecarTrafficAuditConfigPayload,
  gatewayBind?: { hostname: string; ip: string },
): string {
  const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const hostsStep = gatewayBind
    ? `grep -F ${shellQuote(gatewayBind.hostname)} /etc/hosts >/dev/null || printf '%s %s\\n' ${shellQuote(gatewayBind.ip)} ${shellQuote(gatewayBind.hostname)} >> /etc/hosts && `
    : "";
  const dir = TRAFFIC_AUDIT_SIDECAR_CONFIG_DIR;
  const target = TRAFFIC_AUDIT_SIDECAR_CONFIG_PATH;
  const tmp = `${target}.tmp`;
  return (
    `${hostsStep}umask 077 && mkdir -p ${dir} && chmod 0700 ${dir} `
    + `&& printf '%s' '${b64}' | base64 -d > ${tmp} && chmod 0600 ${tmp} `
    + `&& if id mitmproxy >/dev/null 2>&1; then chown mitmproxy:mitmproxy ${dir} ${tmp}; fi `
    + `&& mv -f ${tmp} ${target}`
  );
}

export async function injectTrafficAuditConfigToDockerSidecar(input: {
  sandboxId: string;
  payload: SidecarTrafficAuditConfigPayload;
  gatewayBind?: { hostname: string; ip: string };
  exec?: (...args: string[]) => Promise<string>;
}): Promise<SidecarTrafficAuditInjectResult> {
  const container = openSandboxEgressDockerContainerName(input.sandboxId);
  const run = input.exec ?? defaultDocker;
  const cmd = trafficAuditSidecarInjectCommand(input.payload, input.gatewayBind);
  try {
    await run("exec", "-u", "0:0", container, "sh", "-c", cmd);
    return { method: "docker-exec", exitCode: 0, target: container };
  } catch (error) {
    return {
      method: "docker-exec",
      exitCode: 1,
      target: container,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function defaultKubectl(kubeconfig: string): KubectlExec {
  return async (args) => {
    const { stdout } = await execFileP("kubectl", args, {
      env: { ...process.env, KUBECONFIG: kubeconfig },
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    return stdout.trim();
  };
}

export async function injectTrafficAuditConfigToKubernetesSidecar(input: {
  sandboxId: string;
  payload: SidecarTrafficAuditConfigPayload;
  namespace?: string;
  kubeconfig?: string;
  kubectl?: KubectlExec;
}): Promise<SidecarTrafficAuditInjectResult> {
  const namespace = input.namespace ?? kubernetesGatewayNamespace();
  try {
    const kubectl = input.kubectl ?? defaultKubectl(input.kubeconfig ?? kubernetesKubeconfig());
    const podName = (await kubectl([
      "get", "pods", "-n", namespace,
      "-l", `opensandbox.io/id=${input.sandboxId}`,
      "-o", "jsonpath={.items[0].metadata.name}",
    ])).trim();
    if (!podName) {
      return {
        method: "kubectl-exec",
        exitCode: 1,
        target: `${namespace}/${input.sandboxId}`,
        error: "egress sidecar pod not found",
      };
    }
    const cmd = trafficAuditSidecarInjectCommand(input.payload);
    await kubectl(["exec", "-n", namespace, podName, "-c", "egress", "--", "sh", "-c", cmd]);
    return { method: "kubectl-exec", exitCode: 0, target: `${namespace}/${podName}:egress` };
  } catch (error) {
    return {
      method: "kubectl-exec",
      exitCode: 1,
      target: `${namespace}/${input.sandboxId}`,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
