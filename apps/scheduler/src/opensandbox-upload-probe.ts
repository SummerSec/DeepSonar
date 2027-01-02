/**
 * Pre-dispatch OpenSandbox upload-channel probe (#605).
 *
 * Creates a short-lived sandbox, writes a 1KB payload through writeFilesWithRetry,
 * then destroys the sandbox. Soft-skips when DEEPSONAR_OPENSANDBOX_UPLOAD_PROBE_IMAGE
 * is unset so local/unit environments are not fail-closed on missing images.
 */
import { randomUUID } from "node:crypto";
import {
  OPENSANDBOX_ATTEMPT_META,
  OPENSANDBOX_JOB_META,
  createSdkOpenSandboxClient,
  openSandboxSecurityViolation,
  validSandboxId,
  readOpenSandboxPin,
  type OpenSandboxClient,
  type OpenSandboxConnection,
  type OpenSandboxSession,
} from "@deepsonar/runtime-sandbox";
import { config } from "./config.js";
import { warnSwallowedError } from "./safe-error-log.js";

const PROBE_TIMEOUT_MS = 20_000;
const PROBE_TTL_SECONDS = 120;
const PROBE_PAYLOAD = Buffer.alloc(1024, 0x61); // 1KB of 'a'

// 仅保留本进程拿到句柄、但销毁失败的探针。扫描标签本身不能授权删除。
const failedCleanup = new Map<string, { jobId: string; resourceId: string; destroy: () => Promise<void> }>();

export async function retryUploadProbeCleanup(resourceId: string, jobId: string, attemptId: string): Promise<boolean> {
  const entry = failedCleanup.get(attemptId);
  if (!entry || entry.jobId !== jobId || entry.resourceId !== resourceId) return false;
  await entry.destroy();
  failedCleanup.delete(attemptId);
  return true;
}

export async function defaultOpenSandboxUploadProbe(
  createClient: (connection: OpenSandboxConnection) => Pick<OpenSandboxClient, "create" | "destroy"> = createSdkOpenSandboxClient,
): Promise<void | { skipped: true }> {
  const image = config.runtime.openSandbox.uploadProbeImage?.trim() ?? "";
  if (!image) {
    return { skipped: true };
  }
  if (config.runtime.agentMode !== "real" || config.runtime.provider !== "opensandbox") {
    return { skipped: true };
  }
  if (!config.runtime.openSandbox.apiKey.trim()) {
    throw new Error("OPEN_SANDBOX_API_KEY missing for upload probe");
  }

  const pin = readOpenSandboxPin({
    sdk: config.runtime.openSandbox.sdkVersion || undefined,
    serverImage: config.runtime.openSandbox.serverImage || undefined,
    execdImage: config.runtime.openSandbox.execdImage || undefined,
    egressImage: config.runtime.openSandbox.egressImage || undefined,
  });
  const securityBackend = config.runtime.openSandbox.kubernetes ? "kubernetes" : "docker";
  const client = createClient({
    securityBackend,
    domain: config.runtime.openSandbox.domain,
    apiKey: config.runtime.openSandbox.apiKey,
    protocol: config.runtime.openSandbox.protocol,
    useServerProxy: config.runtime.openSandbox.useServerProxy,
    pin,
  });

  const jobId = randomUUID();
  const attemptId = randomUUID();
  async function cleanup(session: OpenSandboxSession): Promise<void> {
    try {
      if (!validSandboxId(session.id)) return;
      await session.kill();
    } catch (error) {
      warnSwallowedError("opensandbox-upload-probe", "kill", error);
      const destroy = client.destroy?.bind(client, session.id);
      if (destroy) {
        failedCleanup.set(attemptId, { jobId, resourceId: session.id, destroy });
        setTimeout(() => failedCleanup.delete(attemptId), PROBE_TTL_SECONDS * 1000).unref();
      }
    } finally {
      await session.close().catch(error => warnSwallowedError("opensandbox-upload-probe", "close", error));
    }
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("opensandbox upload probe timed out");
      controller.abort(error);
      reject(error);
    }, PROBE_TIMEOUT_MS);
  });
  try {
    const work = client.create({
      image,
      env: {},
      metadata: {
        "deepsonar.probe": "upload-circuit",
        [OPENSANDBOX_JOB_META]: jobId,
        [OPENSANDBOX_ATTEMPT_META]: attemptId,
      },
      resource: { cpu: "500m", memory: "256Mi" },
      timeoutSeconds: PROBE_TTL_SECONDS,
      readyTimeoutSeconds: PROBE_TIMEOUT_MS / 1000,
      signal: controller.signal,
      networkPolicy: { defaultAction: "deny", egress: [] },
      volumes: [],
    }).then(async session => {
      // 清理归拿到句柄的回调负责，迟到的会话不再写入。写入卡住时也要立即清理。
      try {
        if (!controller.signal.aborted) {
          const reason = await openSandboxSecurityViolation(session, securityBackend, controller.signal);
          if (reason) {
            const cleanup = validSandboxId(session.id) ? "" : "; cleanup_failed";
            throw new Error(`OPENSANDBOX_SECURITY_REJECTED: ${securityBackend} ${reason}${cleanup}`);
          }
          if (!controller.signal.aborted) await Promise.race([session.writeFile("/tmp/deepsonar-upload-probe.bin", PROBE_PAYLOAD), timeout]);
        }
      } finally {
        await cleanup(session);
      }
    }).catch(error => {
      if (!controller.signal.aborted) throw error;
    });
    await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
