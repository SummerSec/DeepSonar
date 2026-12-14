/**
 * Sidecar-only delivery of per-Attempt traffic-audit ingest config (#1484 / #1546 Phase 2).
 *
 * OpenSandbox's `split_egress_env()` forwards only its fixed OPENSANDBOX_EGRESS_*
 * allowlist into the egress sidecar; custom env keys land only in the main sandbox
 * container (which the untrusted Agent controls). Therefore, the short-lived
 * ingest token and Scheduler ingest URL are written strictly into the isolated
 * egress sidecar container at 0600 owned by `mitmproxy` via stdin (never in
 * command-line argv, main sandbox env, container filesystem, logs, or snapshots).
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { TrafficAuditProvisionConfig } from "./index.js";
import { kubernetesGatewayNamespace, kubernetesKubeconfig, type KubectlExec } from "./kubernetes-gateway.js";
import { shellQuote } from "./runtime-host.js";

const execFileP = promisify(execFile);

export const TRAFFIC_AUDIT_SIDECAR_CONFIG_DIR = "/run/deepsonar-traffic-audit";
export const TRAFFIC_AUDIT_SIDECAR_CONFIG_PATH = `${TRAFFIC_AUDIT_SIDECAR_CONFIG_DIR}/ingest.json`;
export const TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE = "traffic_audit_sidecar_config_delivery_failed" as const;
export const TRAFFIC_AUDIT_SIDECAR_POD_NOT_FOUND_ERROR_CODE = "traffic_audit_sidecar_pod_not_found" as const;

export type SidecarTrafficAuditErrorCode =
  | typeof TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE
  | typeof TRAFFIC_AUDIT_SIDECAR_POD_NOT_FOUND_ERROR_CODE;

export interface SidecarTrafficAuditInjectResult {
  method: "docker-exec" | "kubectl-exec";
  exitCode: number;
  target: string;
  errorCode?: SidecarTrafficAuditErrorCode;
}

export interface SidecarTrafficAuditConfigPayload {
  ingest_url: string;
  ingest_token: string;
  job_id: string;
  attempt_id: string;
  agent_instance_id: string | null;
  agent_role: string;
  allow_tls_decryption: boolean;
  max_bytes: number;
  platform_hosts: string[];
}

export type SidecarStdinExec = (args: string[], stdinData: string) => Promise<void>;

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
    allow_tls_decryption: cfg.allowTlsDecryption === true,
    max_bytes: Math.max(1024, Math.floor(cfg.maxBytes)),
    platform_hosts: [...new Set((cfg.platformHosts ?? []).filter(Boolean))],
  };
}

/**
 * Build a secret-free atomic root shell command executed ONLY inside the egress sidecar container.
 * The JSON config payload is streamed strictly over stdin (`cat > tmp`), so neither the token
 * nor base64(payload) nor ingest_url ever appears in host argv, process tables, or command errors.
 */
export function trafficAuditSidecarInjectCommand(
  gatewayBind?: { hostname: string; ip: string },
): string {
  const hostsStep = gatewayBind
    ? `grep -F ${shellQuote(gatewayBind.hostname)} /etc/hosts >/dev/null || printf '%s %s\\n' ${shellQuote(gatewayBind.ip)} ${shellQuote(gatewayBind.hostname)} >> /etc/hosts && `
    : "";
  const dir = TRAFFIC_AUDIT_SIDECAR_CONFIG_DIR;
  const target = TRAFFIC_AUDIT_SIDECAR_CONFIG_PATH;
  const tmp = `${target}.tmp`;
  return (
    `${hostsStep}umask 077 && mkdir -p ${dir} && chmod 0700 ${dir} `
    + `&& cat > ${tmp} && chmod 0600 ${tmp} `
    + `&& if id mitmproxy >/dev/null 2>&1; then chown mitmproxy:mitmproxy ${dir} ${tmp}; fi `
    + `&& mv -f ${tmp} ${target}`
  );
}

function runWithStdin(
  binary: string,
  args: string[],
  stdinData: string,
  env?: NodeJS.ProcessEnv,
  timeoutMs = 30_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env: env ?? process.env,
      stdio: ["pipe", "ignore", "ignore"],
    });
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE));
    }, timeoutMs);
    child.on("error", () => finish(new Error(TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE)));
    child.on("close", (code) => {
      if (code === 0) finish();
      else finish(new Error(TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE));
    });
    child.stdin.on("error", () => {
      // Ignore EPIPE when the child exits early; close handler reports the fixed error code.
    });
    child.stdin.end(stdinData, "utf8");
  });
}

export async function injectTrafficAuditConfigToDockerSidecar(input: {
  sandboxId: string;
  payload: SidecarTrafficAuditConfigPayload;
  gatewayBind?: { hostname: string; ip: string };
  execWithStdin?: SidecarStdinExec;
}): Promise<SidecarTrafficAuditInjectResult> {
  const container = openSandboxEgressDockerContainerName(input.sandboxId);
  const cmd = trafficAuditSidecarInjectCommand(input.gatewayBind);
  const args = ["exec", "-i", "-u", "0:0", container, "sh", "-c", cmd];
  const stdinData = JSON.stringify(input.payload);
  try {
    if (input.execWithStdin) {
      await input.execWithStdin(args, stdinData);
    } else {
      await runWithStdin("docker", args, stdinData);
    }
    return { method: "docker-exec", exitCode: 0, target: container };
  } catch {
    return {
      method: "docker-exec",
      exitCode: 1,
      target: container,
      errorCode: TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE,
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
  kubectlWithStdin?: SidecarStdinExec;
}): Promise<SidecarTrafficAuditInjectResult> {
  const namespace = input.namespace ?? kubernetesGatewayNamespace();
  try {
    const kubeconfig = input.kubeconfig ?? (input.kubectl && input.kubectlWithStdin ? "" : kubernetesKubeconfig());
    const kubectl = input.kubectl ?? defaultKubectl(kubeconfig);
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
        errorCode: TRAFFIC_AUDIT_SIDECAR_POD_NOT_FOUND_ERROR_CODE,
      };
    }
    const cmd = trafficAuditSidecarInjectCommand();
    const args = ["exec", "-i", "-n", namespace, podName, "-c", "egress", "--", "sh", "-c", cmd];
    const stdinData = JSON.stringify(input.payload);
    if (input.kubectlWithStdin) {
      await input.kubectlWithStdin(args, stdinData);
    } else {
      await runWithStdin("kubectl", args, stdinData, { ...process.env, KUBECONFIG: kubeconfig });
    }
    return { method: "kubectl-exec", exitCode: 0, target: `${namespace}/${podName}:egress` };
  } catch {
    return {
      method: "kubectl-exec",
      exitCode: 1,
      target: `${namespace}/${input.sandboxId}`,
      errorCode: TRAFFIC_AUDIT_SIDECAR_DELIVERY_ERROR_CODE,
    };
  }
}
