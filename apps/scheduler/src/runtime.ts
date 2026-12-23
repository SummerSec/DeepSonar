import {
  CleanSandboxPool,
  DockerSharedAssetsVolumeManager,
  DockerWorkspaceSnapshotVolumeManager,
  KubernetesSharedAssetsVolumeManager,
  NoopRunner,
  NoopSharedAssetsVolumeManager,
  NoopWorkspaceSnapshotVolumeManager,
  OpenSandboxRunner,
  bindGatewayProxyToKubernetesService,
  bindGatewayProxyToOpenSandboxNetwork,
  createSdkOpenSandboxClient,
  readOpenSandboxPin,
  type OpenSandboxClient,
  type SandboxRunner,
  type SharedAssetsVolumeManager,
  type WorkspaceSnapshotVolumeManager,
} from "@deepsonar/runtime-sandbox";
import { config } from "./config.js";
import { createWorkerPlaneOpenSandboxClient, registerWarmPoolSandboxIdsProvider } from "./domains/worker-nodes/index.js";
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
  const warmPool = config.runtime.openSandbox.warmPoolSize > 0
    ? new CleanSandboxPool(client, {
      maxSizePerBucket: config.runtime.openSandbox.warmPoolSize,
      idleTtlMs: config.runtime.openSandbox.warmPoolIdleTtlSec * 1000,
      onEvent: (result) => inc("deepsonar_sandbox_warm_pool_events_total", { result }),
    })
    : undefined;
  if (warmPool) {
    registerWarmPoolSandboxIdsProvider(() => warmPool.listIdleSandboxIds());
  }
  return new OpenSandboxRunner(client, {
    bind: config.runtime.openSandbox.kubernetes
      ? bindGatewayProxyToKubernetesService
      : bindGatewayProxyToOpenSandboxNetwork,
  }, {
    kubernetesResources: config.runtime.openSandbox.kubernetes,
    ...(warmPool ? { warmPool } : {}),
  });
}

/**
 * 全局唯一 runner 实例（dispatcher 与 reaper 共享——沙箱注册表在实例内，
 * reaper 回收必须打到同一个实例上）
 */
export const runner: SandboxRunner =
  config.runtime.agentMode === "real" ? await createRealRunner() : new NoopRunner();

export const sharedAssetsVolumeManager: SharedAssetsVolumeManager =
  config.runtime.agentMode !== "real"
    ? new NoopSharedAssetsVolumeManager()
    : config.runtime.openSandbox.kubernetes
      ? kubernetesSharedAssetsManager()
      : new DockerSharedAssetsVolumeManager(config.sharedAssets.helperImage);

registerSharedAssetDeliveryRuntime(
  config.runtime.agentMode === "real" ? createVolumeManagerDeliveryRuntime(sharedAssetsVolumeManager) : null,
);

export const workspaceSnapshotVolumeManager: WorkspaceSnapshotVolumeManager =
  config.runtime.agentMode === "real" && !config.runtime.openSandbox.kubernetes
    ? new DockerWorkspaceSnapshotVolumeManager(config.sharedAssets.helperImage)
    : new NoopWorkspaceSnapshotVolumeManager();
