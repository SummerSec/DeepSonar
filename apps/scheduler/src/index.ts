import { startAssetUploadCleanup } from "./domains/shared-assets/upload-storage.js";
import { startSharedAssetRetentionCleanup } from "./domains/shared-assets/usage-retention.js";
import { startSharedAssetsCasVolumeGc } from "./shared-assets-cas-gc.js";
import { startFindingFeatureWorker } from "./domains/project-finding-research/worker.js";
import { bootFindingQualityAssets } from "./domains/project-finding-research/quality-assets.js";
import { startFindingQualityWorker } from "./domains/project-finding-research/quality-worker.js";
import { createPlatformMaintenanceGate, registerPlatformMaintenanceGuard, type PlatformUpgradeState } from "./platform-maintenance.js";
import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { getSharedAssetBlobStore } from "./blob-store/index.js";
import { buildTrustProxyOption, config, managesHostDockerRuntime } from "./config.js";
import { migrate, sql, SCHEMA_VERSION } from "./db.js";
import { drainInFlight, kickDispatcher, startDispatcher } from "./dispatcher.js";
import { startProjectGoalAutopilotWorker } from "./domains/project-goal-autopilot/worker.js";
import { startReaper } from "./reaper.js";
import { reconcileOnBoot } from "./reconcile.js";
import { DEFAULT_EFFECT_RECONCILE_LIMIT, startEffectReconcileLoop } from "./effect-reconcile-loop.js";
import { reconcileHumanWaitRuns } from "./dispatcher-human-wait.js";
import { reconcileObservedRuntimeCleanup } from "./runtime-process-cleanup.js";
import { pumpHumanContinuations } from "./domains/job-control/human-continuation-pump.js";
import { runner } from "./runtime.js";
import { warnSwallowedError } from "./safe-error-log.js";
import { inc } from "./metrics.js";
import { registerRoutes } from "./routes.js";
import { startTransferWorker } from "./transfer/worker.js";
import {
  bootstrapOfficialRuntimeImages,
  reconcileRuntimeImagePullTasksOnBoot,
  startRuntimeImageRegistrySync,
} from "./runtime-images.js";
import { useSqlRuntimeImagePullTaskStore } from "./runtime-image-pull-status.js";
import {
  GATEWAY_UPSTREAM_SOCKET_NAME,
  gatewayUpstreamSocketFromEnv,
  preheatManagedGateway,
} from "@deepsonar/runtime-sandbox";
import { relayTargetHost, startGatewayUpstreamSocket } from "./gateway-upstream-socket.js";
import { startRuntimeImageWarmupOnBoot, prepareRuntimeImageWarmupForMaintenance } from "./runtime-image-warmup.js";
import { bootstrapOfficialSkillCatalog } from "./domains/skill-source/official-catalog-publication.js";
import { startSkillSourceBootSync } from "./skill-sources.js";
import { startSkillSourceRefreshLoop, warnIfSkillSourcesNeverRefresh } from "./skill-source-refresh.js";
import { dispatcherRuntimeStatus, markDispatcherEnabled } from "./startup-status.js";
import { normalizePendingJobPriorities, scrubLeftoverStoredRules, scrubRedundantConfigSurface } from "./core.js";
import { scrubIgnoredProjectRoleConfigIdentity } from "./domains/role-runtime-snapshot/index.js";
import { normalizePendingVerificationRounds } from "./verify.js";
import {
  drainPostCommitVulnologyObservations,
  reconcileDeferredFindingReportsOnBoot,
} from "./verify-vulnology-orchestration.js";
import { ensureBootstrapAdmin } from "./users.js";
import { refreshHostDiskPressure, startHostDiskMonitor } from "./host-disk.js";
import { startRuntimeImageGc } from "./runtime-image-gc.js";
import { startTrafficAuditRetentionCleanup } from "./domains/traffic-audit/retention-cleanup.js";
import { seedLocalWorkerNode } from "./domains/worker-nodes/index.js";
import { registerProductionDeterministicVerifyExecutor } from "./deterministic-verify-executor.js";

async function main() {
  // Preload must observe the complete governed graph before any SQL or service starts.
  bootFindingQualityAssets();
  registerProductionDeterministicVerifyExecutor({ runner });
  // 运行时 SDK 内部个别异步错误会以 unhandledRejection 冒出（如 daemon 启动失败），
  // 绝不能因此崩掉整个调度进程 —— 记日志即可，job 级错误由 runJob 的 try/catch 兜底
  process.on("unhandledRejection", (reason) => {
    console.error("[fatal-guard] unhandledRejection:", reason instanceof Error ? reason.message : reason);
  });

  // Fail fast on invalid BLOB_STORE / missing S3 bucket (shared-asset CAS only).
  const sharedAssetBlobs = getSharedAssetBlobStore();
  console.log(
    sharedAssetBlobs.kind === "s3"
      ? `[boot] shared-asset BlobStore=s3 bucket=${config.storage.s3.bucket} endpoint=${config.storage.s3.endpoint || "(default AWS)"}`
      : `[boot] shared-asset BlobStore=fs root=${config.storage.blobDir}`,
  );

  console.log("[boot] 校验 / 引导数据库 schema…");
  const applied = await migrate();
  if (applied.length > 0) console.log(`[boot] 已应用: ${applied.join(", ")}`);
  else   console.log("[boot] schema 已就绪");
  const identity = {
    generation: process.env.DEEPSONAR_UPGRADE_GENERATION ?? "",
    version: process.env.DEEPSONAR_VERSION ?? "",
  };
  let stopRuntimeImageWarmup = () => {};
  let stopGatewayUpstreamSocket: () => Promise<void> = async () => {};
  const qualityDrains = new Set<Promise<void>>();
  const maintenance = createPlatformMaintenanceGate({
    identity,
    readState: async () => {
      const [state] = await sql`
        SELECT phase, generation, runtime_role, target_version, CURRENT_USER AS current_role,
               (SELECT version FROM schema_meta WHERE id = 'global') AS schema_version
        FROM platform_upgrade_state WHERE id = 'global'`;
      if (!state || Number(state.schema_version) !== SCHEMA_VERSION) return null;
      return state as unknown as PlatformUpgradeState;
    },
    onClose: () => {
      markDispatcherEnabled(false);
    },
    start: (registerStop) => {
      registerStop(startSkillSourceBootSync());
      warnIfSkillSourcesNeverRefresh({
        bootSync: config.skillSources.bootSync,
        refreshIntervalSec: config.skillSources.refreshIntervalSec,
      });
      registerStop(startSkillSourceRefreshLoop());
      registerStop(startReaper());
      registerStop(startTransferWorker());
      registerStop(startAssetUploadCleanup());
      registerStop(startSharedAssetRetentionCleanup());
      registerStop(startSharedAssetsCasVolumeGc());
      registerStop(startFindingFeatureWorker());
      const stopQualityWorker = startFindingQualityWorker();
      registerStop(() => {
        // The maintenance gate stops synchronously; retain this owned SQL tick
        // until it settles, including across close/reopen cycles.
        const drain = stopQualityWorker();
        qualityDrains.add(drain);
        void drain.finally(() => qualityDrains.delete(drain));
      });
      registerStop(startRuntimeImageRegistrySync());
      registerStop(startRuntimeImageGc());
      registerStop(startTrafficAuditRetentionCleanup());
      registerStop(managesHostDockerRuntime() ? startHostDiskMonitor(() => {
        if (dispatcherRuntimeStatus().enabled) kickDispatcher();
      }) : () => {});
      registerStop(startDispatcher());
      registerStop(startProjectGoalAutopilotWorker());
      markDispatcherEnabled(true);
    },
  });
  await maintenance.refresh();
  if (!maintenance.identityMatches()) throw new Error("platform upgrade state does not authorize this runtime");
  const candidateBoot = maintenance.status().upgrade_phase === "preparing";
  await bootstrapOfficialSkillCatalog();
  const bootstrapAdmin = await ensureBootstrapAdmin();
  if (bootstrapAdmin.created) console.log("[boot] 已通过部署秘密初始化管理员账号");
  const localWorker = await seedLocalWorkerNode();
  if (localWorker) {
    console.log(`[boot] execution-plane local worker ${localWorker.id} @ ${localWorker.endpoint}`);
  }
  const scrubbed = await scrubIgnoredProjectRoleConfigIdentity(sql);
  if (scrubbed.runtime_image_keys > 0 || scrubbed.inherit_global_models > 0) {
    console.warn(
      `[boot] scrubbed leftover project RoleConfig identity: images=${scrubbed.runtime_image_keys}, inherit_global_models=${scrubbed.inherit_global_models}`,
    );
  }
  const scrubbedRules = await scrubLeftoverStoredRules(sql);
  if (scrubbedRules.global > 0 || scrubbedRules.projects > 0) {
    console.warn(
      `[boot] scrubbed leftover rules_json keys: global=${scrubbedRules.global}, projects=${scrubbedRules.projects}`,
    );
  }
  const scrubbedConfig = await scrubRedundantConfigSurface(sql);
  if (scrubbedConfig.protocols > 0 || scrubbedConfig.imagePolicies > 0 || scrubbedConfig.roleKnobs > 0) {
    console.warn(
      `[boot] scrubbed redundant config surface: protocols=${scrubbedConfig.protocols}, imagePolicies=${scrubbedConfig.imagePolicies}, roleKnobs=${scrubbedConfig.roleKnobs}`,
    );
  }
  useSqlRuntimeImagePullTaskStore();
  await reconcileRuntimeImagePullTasksOnBoot();
  await bootstrapOfficialRuntimeImages();
  if (managesHostDockerRuntime()) await refreshHostDiskPressure();

  const app = Fastify({
    logger: { level: "info" },
    trustProxy: buildTrustProxyOption(config.http.trustProxyHops),
  });
  registerPlatformMaintenanceGuard(app, maintenance, identity.version);
  await app.register(websocket);
  registerRoutes(app);

  // 重启 reconcile（JOB-04）：先对齐 DB↔docker，再放行调度
  await reconcileOnBoot();
  // #874：unknown 外部效果在运行期必须有自动对账入口，不能只依赖升级期的人工 CLI。
  let humanWaitCleanupReady = false;
  let humanWaitCleanupCursor: string | undefined;
  let lastZeroProgressReconcileSig: string | null = null;
  const effectReconcile = startEffectReconcileLoop({
    db: sql as unknown as Parameters<typeof startEffectReconcileLoop>[0]["db"],
    humanWaitReconcile: async () => {
      if (!humanWaitCleanupReady) return;
      await reconcileObservedRuntimeCleanup(sql, runner, 4);
      const result = await reconcileHumanWaitRuns(sql, runner, DEFAULT_EFFECT_RECONCILE_LIMIT, humanWaitCleanupCursor);
      humanWaitCleanupCursor = result.nextJobId;
      await pumpHumanContinuations();
      if (result.scanned > 0) console.log(`[reconcile] human wait cleanup settled=${result.settled} blocked=${result.blocked}`);
    },
    onResult: (result, operationId) => {
      if (result.applied === 0 && result.remaining_unknown === 0) {
        lastZeroProgressReconcileSig = null;
        return;
      }
      const undecided = result.summary?.undecided_count ?? "?";
      const awaitingUsage = result.usage_awaiting_verification_count ?? 0;
      const blockingUndecided = result.blocking_undecided_count ?? undecided;
      const sig = `${result.remaining_unknown}:${undecided}:${blockingUndecided}:${awaitingUsage}`;
      if (result.applied === 0 && sig === lastZeroProgressReconcileSig) return;
      lastZeroProgressReconcileSig = result.applied === 0 ? sig : null;
      console.log(
        `[reconcile] effects operation=${operationId} applied=${result.applied} ` +
          `remaining_unknown=${result.remaining_unknown} undecided=${undecided} ` +
          `blocking_undecided=${blockingUndecided} usage_awaiting_verification=${awaitingUsage}`,
      );
    },
    onError: (error) => {
      console.warn(`[reconcile] effect reconciliation failed: ${error instanceof Error ? error.message : String(error)}`);
    },
  });
  await effectReconcile.runOnce();
  const normalizedRounds = await normalizePendingVerificationRounds();
  if (normalizedRounds.missingJobReclassified > 0 || normalizedRounds.staleJobRepaired > 0) {
    console.warn(
      `[boot] normalized verification rounds: missing=${normalizedRounds.missingJobReclassified}/${normalizedRounds.missingJobExamined}, ` +
        `stale=${normalizedRounds.staleJobRepaired}/${normalizedRounds.staleJobExamined}`,
    );
  }
  const deferredReports = await reconcileDeferredFindingReportsOnBoot();
  if (deferredReports.examined > 0) {
    console.warn(
      `[boot] reconciled deferred vulnology finding reports: examined=${deferredReports.examined}, ` +
        `observationWritten=${deferredReports.observationWritten}, reportsDispatched=${deferredReports.reportsDispatched}`,
    );
  }
  const normalizedPriorities = await normalizePendingJobPriorities();
  if (normalizedPriorities.updated > 0) {
    console.warn(`[boot] normalized ${normalizedPriorities.updated}/${normalizedPriorities.examined} pending Job priorities`);
  }

  const maintenanceTimer = setInterval(() => void maintenance.refresh(), 1_000);
  maintenanceTimer.unref();

  const shutdown = async () => {
    effectReconcile.stop();
    clearInterval(maintenanceTimer);
    maintenance.close();
    await stopGatewayUpstreamSocket().catch((err) => warnSwallowedError("shutdown", "stop_gateway_upstream_socket", err));
    stopRuntimeImageWarmup();
    // 优雅退出（§12.2）：先等在执行的 job 收尾，再回收预热池并关 HTTP 与 DB
    await drainInFlight(15_000);
    await (runner as { close?: () => Promise<void> }).close?.().catch((error) => {
      inc("deepsonar_sandbox_cleanup_failed_total");
      console.error("[shutdown] 关闭预热沙箱池失败:", error instanceof Error ? error.message : error);
    });
    await app.close();
    await Promise.all(qualityDrains);
    await drainPostCommitVulnologyObservations(15_000).catch((err) =>
      warnSwallowedError("shutdown", "drain_post_commit_vulnology", err),
    );
    await sql.end();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await app.listen({ port: config.port, host: config.host });
  // Remote heartbeat must be reachable; cleanup IO must not delay HTTP startup.
  humanWaitCleanupReady = true;
  void effectReconcile.runOnce();
  console.log(`[boot] scheduler 已启动: http://${config.host}:${config.port}`);
  // #685: bridge deploys keep Scheduler off sandbox networks; the managed proxy
  // reaches it through this socket on a shared volume instead of DNS.
  let relayStarted = false;
  const ensureRelay = async () => {
    if (relayStarted) return;
    const upstreamSocket = gatewayUpstreamSocketFromEnv();
    if (upstreamSocket) {
      const relay = await startGatewayUpstreamSocket({
        dir: upstreamSocket.dir,
        socketName: GATEWAY_UPSTREAM_SOCKET_NAME,
        targetHost: relayTargetHost(config.host),
        targetPort: config.port,
      });
      stopGatewayUpstreamSocket = relay.close;
      console.log(`[gateway-upstream] proxy upstream socket ready: ${relay.path} (volume ${upstreamSocket.volume})`);
    }
    relayStarted = true;
  };
  if (candidateBoot) await ensureRelay();
  const afterPrepare = async (refs: Array<{ image_ref: string; image_key?: string }>) => {
    await ensureRelay();
    if (config.runtime.agentMode === "fake" || config.runtime.provider !== "opensandbox") return;
    const base = refs.find((item) => item.image_key === "deepsonar-base") ?? refs[0];
    if (!base) return;
    await preheatManagedGateway({
      upstreamUrl: config.gateway.proxyUpstreamUrl,
      image: base.image_ref,
      createTimeoutMs: config.gateway.createTimeoutSec * 1000,
    });
  };
  const bootReady = () => {
    maintenance.setBootReady();
    void maintenance.refresh();
  };
  if (candidateBoot) {
    await prepareRuntimeImageWarmupForMaintenance(afterPrepare);
    bootReady();
  } else {
    // Preserve ordinary startup retries; the dispatcher still starts only after
    // warmup and a fresh successful DB authorization read.
    await maintenance.refresh();
    maintenance.enableWarmupConsole();
    stopRuntimeImageWarmup = startRuntimeImageWarmupOnBoot(bootReady, {
      afterPrepare,
      async checkActive() {
        await maintenance.refresh();
        if (!maintenance.warming()) throw new Error("platform not active");
      },
    });
  }
}

main().catch((e) => {
  console.error("[boot] 启动失败:", e);
  process.exit(1);
});
