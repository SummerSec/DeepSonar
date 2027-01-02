import {
  CleanSandboxPool,
  DockerSharedAssetsCasVolumeManager,
  DockerSharedAssetsVolumeManager,
  DockerWorkspaceSnapshotVolumeManager,
  KubernetesSharedAssetsVolumeManager,
  NoopRunner,
  NoopSharedAssetsCasVolumeManager,
  NoopSharedAssetsVolumeManager,
  NoopWorkspaceSnapshotVolumeManager,
  OpenSandboxRunner,
  bindGatewayProxyToKubernetesService,
  bindGatewayProxyToOpenSandboxNetwork,
  createSdkOpenSandboxClient,
  readOpenSandboxPin,
  resolveWarmPoolMaxTotalSize,
  type OpenSandboxClient,
  type SandboxRunner,
  type SharedAssetsCasVolumeManager,
  type SharedAssetsVolumeManager,
  type WorkspaceSnapshotVolumeManager,
} from "@deepsonar/runtime-sandbox";
import { config } from "./config.js";
import {
  createWorkerPlaneOpenSandboxClient,
  registerWarmPoolImageInvalidator,
  registerWarmPoolLeaseProtectionProvider,
} from "./domains/worker-nodes/index.js";
import { inc } from "./metrics.js";
import { registerSharedAssetDeliveryRuntime } from "./domains/platform-api/registry.js";
import { createVolumeManagerDeliveryRuntime } from "./shared-asset-request-control.js";

function kubernetesSharedAssetsManager(): SharedAssetsVolumeManager {
  const kubeconfig = process.env.OPEN_SANDBOX_KUBECONFIG?.trim() || process.env.KUBECONFIG?.trim();
  if (!kubeconfig) {
    throw new Error("OPEN_SANDBOX_KUBECONFIG 或 KUBECONFIG 在 OPEN_SANDBOX_KUBERNETES=1 时必填");
  }
  return new KubernetesSharedAssetsVolumeManager({
    helperImage: config.sharedAssets.helperImage,
    kubeconfig,
    namespace: process.env.OPEN_SANDBOX_K8S_NAMESPACE?.trim() || "deepsonar-opensandbox",
  });
}

async function createRealRunner(): Promise<SandboxRunner> {
  if (config.runtime.provider !== "opensandbox") {
    throw new Error(`SANDBOX_PROVIDER=${config.runtime.provider} 已移除；real 只支持 opensandbox`);
  }
  const pin = readOpenSandboxPin({
    sdk: config.runtime.openSandbox.sdkVersion || undefined,
    serverImage: config.runtime.openSandbox.serverImage || undefined,
    execdImage: config.runtime.openSandbox.execdImage || undefined,
    egressImage: config.runtime.openSandbox.egressImage || undefined,
  });
  const client: OpenSandboxClient = config.runtime.openSandbox.kubernetes
    ? createSdkOpenSandboxClient({
      domain: config.runtime.openSandbox.domain,
      securityBackend: "kubernetes",
      apiKey: config.runtime.openSandbox.apiKey,
      protocol: config.runtime.openSandbox.protocol,
      useServerProxy: true,
      pin,
    })
    : createWorkerPlaneOpenSandboxClient({
      createClient: (connection) => createSdkOpenSandboxClient({
        ...connection,
        useServerProxy: true,
        pin,
      }),
    });
  const maxTotalWarm = config.runtime.openSandbox.kubernetes
    ? config.runtime.openSandbox.warmPoolSize * 2
    : resolveWarmPoolMaxTotalSize({
      requestedPerBucket: config.runtime.openSandbox.warmPoolSize,
      workerMaxSandboxes: config.runtime.workerNodes.maxSandboxes,
    });
  const onWarmPoolCleanupFailure = (sandboxId: string, error: unknown) => {
    inc("deepsonar_sandbox_cleanup_failed_total");
    console.warn(`[runtime] warm-pool 沙箱清理失败 sandbox=${sandboxId}:`, error instanceof Error ? error.message : error);
  };
  const warmPool = config.runtime.openSandbox.warmPoolSize > 0 && maxTotalWarm > 0
    ? new CleanSandboxPool(client, {
      kubernetesResources: config.runtime.openSandbox.kubernetes,
      maxSizePerBucket: Math.min(config.runtime.openSandbox.warmPoolSize, maxTotalWarm),
      maxTotalSize: maxTotalWarm,
      idleTtlMs: config.runtime.openSandbox.warmPoolIdleTtlSec * 1000,
      onEvent: (result) => inc("deepsonar_sandbox_warm_pool_events_total", { result }),
      onCleanupFailure: onWarmPoolCleanupFailure,
    })
    : undefined;
  if (warmPool) {
    registerWarmPoolLeaseProtectionProvider(() => ({
      ...warmPool.listProtectedLeaseHandles(), idleSandboxIds: warmPool.listIdleSandboxIds(),
    }));
  }
  const realRunner = new OpenSandboxRunner(client, {
    bind: config.runtime.openSandbox.kubernetes
      ? bindGatewayProxyToKubernetesService
      : bindGatewayProxyToOpenSandboxNetwork,
  }, {
    kubernetesResources: config.runtime.openSandbox.kubernetes,
    ...(warmPool ? { warmPool } : {}),
  });
  registerWarmPoolImageInvalidator((imageRef) => realRunner.invalidateWarmPoolImage(imageRef));
  return realRunner;
}

/**
 * 全局唯一 runner 实例（dispatcher 与 reaper 共享——沙箱注册表在实例内，
 * reaper 回收必须打到同一个实例上）
 */
export const runner: SandboxRunner =
  config.runtime.agentMode === "real" ? await createRealRunner() : new NoopRunner();

export const sharedAssetsCasVolumeManager: SharedAssetsCasVolumeManager =
  config.runtime.agentMode === "real" && !config.runtime.openSandbox.kubernetes
    ? new DockerSharedAssetsCasVolumeManager(config.sharedAssets.helperImage)
    : new NoopSharedAssetsCasVolumeManager();

export const sharedAssetsVolumeManager: SharedAssetsVolumeManager =
  config.runtime.agentMode !== "real"
    ? new NoopSharedAssetsVolumeManager()
    : config.runtime.openSandbox.kubernetes
      ? kubernetesSharedAssetsManager()
      : new DockerSharedAssetsVolumeManager(
          config.sharedAssets.helperImage,
          undefined,
          undefined,
          undefined,
          undefined,
          sharedAssetsCasVolumeManager,
        );

registerSharedAssetDeliveryRuntime(
  config.runtime.agentMode === "real" ? createVolumeManagerDeliveryRuntime(sharedAssetsVolumeManager) : null,
);

export const workspaceSnapshotVolumeManager: WorkspaceSnapshotVolumeManager =
  config.runtime.agentMode === "real" && !config.runtime.openSandbox.kubernetes
    ? new DockerWorkspaceSnapshotVolumeManager(config.sharedAssets.helperImage)
    : new NoopWorkspaceSnapshotVolumeManager();
