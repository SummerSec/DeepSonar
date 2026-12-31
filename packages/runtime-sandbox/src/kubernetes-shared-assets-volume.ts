/**
 * Scheduler-owned shared assets on Kubernetes (ADR-0033 Phase C).
 * Creates a generation-isolated, labeled PVC with isolated `published/` / `staging/` / `host-meta/`
 * layout, enforces `subPath: "published"` + `readOnly: true`, and supports on-demand publishing
 * and read-only pending-effect reconciliation. Legacy single-PVC job-only mounting is deleted.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { SHARED_ASSETS_JOB_LABEL, SHARED_ASSETS_VOLUME_LABEL } from "./runtime-shared.js";
import { warnSwallowedError } from "./safe-error-log.js";
import {
  OnDemandPublishError,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
  buildKubernetesOnDemandMountSpec,
  initializeOnDemandVolumeLayout,
  onDemandSharedAssetsVolumeName,
  publishFrozenAssetOnce,
  reconcilePendingPublish,
  type PublishFrozenAssetOnceResult,
  type ReconcilePendingPublishResult,
} from "./shared-assets-on-demand-volume.js";
import {
  SHARED_ASSETS_GENERATION_LABEL,
  assertSharedAssetManifestPaths,
  managedSharedAssetsVolumeName,
  type ManagedSharedAssetVolume,
  type PreparationInput,
  type SharedAssetOnDemandPublishInput,
  type SharedAssetOnDemandReconcileInput,
  type SharedAssetVolumeRootResolver,
  type SharedAssetsVolumeManager,
} from "./shared-assets-volume.js";

const DEFAULT_NAMESPACE = "deepsonar-opensandbox";
const ALLOCATION_RECEIPT_LABEL = "deepsonar.shared_assets.allocation_receipt";
const ALLOCATION_RECEIPT_RE = /^[1-9]\d{0,18}$/;
const MAX_ALLOCATION_RECEIPT = 9223372036854775807n;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MANAGED_GEN_PVC_RE = /^deepsonar-assets-g([0-9a-f]{32})$/;

const execFileP = promisify(execFile);
const IMMUTABLE_OCI_REF_RE = /^(?:[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::[0-9]+)?\/)*[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$/;

export type KubectlExec = (args: string[]) => Promise<string>;

function defaultKubectl(kubeconfig: string): KubectlExec {
  return async (args) => {
    const { stdout } = await execFileP("kubectl", args, {
      env: { ...process.env, KUBECONFIG: kubeconfig },
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.trim();
  };
}

function parseJson(text: string): unknown {
  if (!text) return {};
  return (text.startsWith("{") || text.startsWith("[")) ? JSON.parse(text) as unknown : { raw: text };
}

export function readDefaultStorageClass(storage: unknown): string {
  const items = storage && typeof storage === "object" && Array.isArray((storage as { items?: unknown }).items)
    ? (storage as { items: Array<{ metadata?: { name?: string } }> }).items
    : [];
  const names = items.map((item) => item.metadata?.name).filter((name): name is string => Boolean(name));
  if (names.length === 0) throw new Error("OPENSANDBOX_POC_K8S_STORAGECLASS_MISSING");
  return names.includes("local-path") ? "local-path" : names[0];
}

function readPhase(resource: unknown): string {
  return resource && typeof resource === "object" && "status" in resource
    ? String((resource as { status?: { phase?: unknown } }).status?.phase ?? "")
    : "";
}

function isMissing(error: unknown): boolean {
  const detail = error instanceof Error ? error.message : String(error);
  return /not found|NotFound/i.test(detail);
}

function safeRelativePath(input: string): string {
  const normalized = input.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!normalized || normalized.length > 320 || normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("invalid shared-assets volume path");
  }
  return normalized;
}

function assertValidAllocationReceipt(receipt: string): void {
  if (!ALLOCATION_RECEIPT_RE.test(receipt) || BigInt(receipt) > MAX_ALLOCATION_RECEIPT) {
    throw new Error("invalid shared-assets allocation receipt");
  }
}

function seederName(generation: string): string {
  return `deepsonar-assets-seed-${generation.toLowerCase().replaceAll("-", "").slice(0, 16)}`;
}

function labelsOfPvc(pvc: unknown): Record<string, string> {
  if (!pvc || typeof pvc !== "object" || !("metadata" in pvc)) return {};
  const labels = (pvc as { metadata?: { labels?: Record<string, string> } }).metadata?.labels;
  return labels && typeof labels === "object" ? labels : {};
}

export class KubernetesSharedAssetsVolumeManager implements SharedAssetsVolumeManager {
  private readonly namespace: string;
  private readonly helperImage: string;
  private readonly kubectl: KubectlExec;
  private readonly runtimeSupportsSubPath: boolean;
  private readonly volumeRootResolver?: SharedAssetVolumeRootResolver;

  constructor(input: {
    namespace?: string;
    helperImage: string;
    kubeconfig?: string;
    kubectl?: KubectlExec;
    /** 必须明确声明 Kubernetes 运行端支持 `subPath: "published"`；设为 false 时 fail closed。 */
    runtimeSupportsSubPath?: boolean;
    volumeRootResolver?: SharedAssetVolumeRootResolver;
  }) {
    if (!IMMUTABLE_OCI_REF_RE.test(input.helperImage)) {
      throw new Error("共享资产 helper 镜像必须是带小写 sha256 digest 的不可变 OCI 引用");
    }
    this.namespace = input.namespace ?? DEFAULT_NAMESPACE;
    this.helperImage = input.helperImage;
    this.kubectl = input.kubectl ?? defaultKubectl(input.kubeconfig ?? "");
    this.runtimeSupportsSubPath = input.runtimeSupportsSubPath ?? true;
    this.volumeRootResolver = input.volumeRootResolver;
    if (!input.kubectl && !input.kubeconfig?.trim()) {
      throw new Error("OPEN_SANDBOX_KUBECONFIG 或 KUBECONFIG 在 Kubernetes 共享资产路径上必填");
    }
  }

  async prepare(input: PreparationInput): Promise<string | null> {
    managedSharedAssetsVolumeName(input.jobId);
    const canonicalJobId = input.jobId.toLowerCase();
    const generation = (input.generation ?? randomUUID()).toLowerCase();
    const attemptId = input.attemptId?.trim() || undefined;
    const mountSpec = buildKubernetesOnDemandMountSpec({
      jobId: canonicalJobId,
      volumeGeneration: generation,
      candidateCount: input.candidateCount ?? input.files.length,
      initialFileCount: input.files.length,
      onDemandEnabled: input.onDemandEnabled ?? false,
      runtimeSupportsSubPath: this.runtimeSupportsSubPath,
    });
    if (!mountSpec) return null;
    const receipt = input.allocationReceipt ?? await input.allocateVolume?.();
    if (receipt !== undefined) assertValidAllocationReceipt(receipt);

    assertSharedAssetManifestPaths(input.files.map((file) => file.relativePath));
    const claimName = mountSpec.volume.persistentVolumeClaim.claimName;
    const seed = seederName(generation);
    await input.assertCurrent?.();
    const storageClass = readDefaultStorageClass(parseJson(await this.kubectl(["get", "storageclass", "-o", "json"])));
    const staging = await mkdtemp(path.join(os.tmpdir(), "deepsonar-assets-k8s-"));
    try {
      const layout = await initializeOnDemandVolumeLayout({
        volumeRoot: staging,
        jobId: canonicalJobId,
        ...(attemptId ? { attemptId } : {}),
        volumeGeneration: generation,
      });
      for (const file of input.files) {
        const relative = safeRelativePath(file.relativePath);
        if (file.versionId && file.sha256 && typeof file.byteLength === "number" && attemptId) {
          await publishFrozenAssetOnce({
            volumeRoot: staging,
            jobId: canonicalJobId,
            attemptId,
            volumeGeneration: generation,
            versionId: file.versionId,
            relativePath: relative,
            expectedSha256: file.sha256,
            expectedByteLength: file.byteLength,
            source: { kind: "file", sourcePath: file.sourcePath },
            verifyBeforePublish: () => ({ ok: true }),
          });
          continue;
        }
        const target = path.join(layout.publishedDir, ...relative.split("/"));
        await mkdir(path.dirname(target), { recursive: true });
        await cp(file.sourcePath, target, { force: false, errorOnExist: true });
      }
      await writeFile(path.join(layout.publishedDir, "catalog.json"), `${JSON.stringify(input.catalog, null, 2)}\n`, { flag: "wx" });
      const pvcPath = path.join(os.tmpdir(), `${claimName}-pvc.yaml`);
      const seederPath = path.join(os.tmpdir(), `${seed}-pod.yaml`);
      let pvcApplied = false;
      let seederApplied = false;
      try {
        try {
          await writeFile(pvcPath, this.pvcManifest(claimName, canonicalJobId, generation, storageClass, receipt));
          await writeFile(seederPath, this.seederManifest(claimName, canonicalJobId, generation, seed, receipt));
          await input.assertCurrent?.();
          pvcApplied = true;
          await this.kubectl(["apply", "-f", pvcPath, "-o", "json"]);
          seederApplied = true;
          await this.kubectl(["apply", "-f", seederPath, "-o", "json"]);
          await this.waitPhase(["pod", seed], "Running");
          await input.assertCurrent?.();
          input.onProgress?.("copy_started");
          await this.kubectl(["cp", `${staging}/.`, `${this.namespace}/${seed}:/assets`]);
          input.onProgress?.("copy_completed");
          await this.deleteNamed(["pod", seed]);
          await this.requireOwnedPvc(claimName, canonicalJobId, generation, receipt);
          await input.assertCurrent?.();
          return claimName;
        } catch (primaryError) {
          const cleanupErrors: unknown[] = [];
          if (seederApplied) {
            try {
              await this.deleteNamed(["pod", seed]);
            } catch (cleanupError) {
              cleanupErrors.push(cleanupError);
            }
          }
          if (pvcApplied) {
            try {
              await this.removeForJob(canonicalJobId, generation, undefined, receipt);
            } catch (cleanupError) {
              cleanupErrors.push(cleanupError);
            }
          }
          if (cleanupErrors.length > 0) {
            throw new AggregateError(
              [primaryError, ...cleanupErrors],
              "shared assets Kubernetes preparation and cleanup failed",
              { cause: primaryError },
            );
          }
          throw primaryError;
        }
      } finally {
        await rm(pvcPath, { force: true }).catch((err) => warnSwallowedError("k8s-shared-assets", "cleanup_pvc_manifest_tmp", err));
        await rm(seederPath, { force: true }).catch((err) => warnSwallowedError("k8s-shared-assets", "cleanup_seeder_manifest_tmp", err));
      }
    } finally {
      await rm(staging, { recursive: true, force: true }).catch((err) => warnSwallowedError("k8s-shared-assets", "cleanup_staging_dir", err));
    }
  }

  async publishOnDemand(input: SharedAssetOnDemandPublishInput): Promise<PublishFrozenAssetOnceResult> {
    if (!this.runtimeSupportsSubPath) {
      throw new OnDemandPublishError(
        "VOLUME_LAYOUT_INVALID",
        "Kubernetes 运行端未证实支持 subPath=published 隔离挂载，拒绝按需发布",
      );
    }
    const canonicalJobId = input.jobId.toLowerCase();
    const canonicalGeneration = input.generation.toLowerCase();
    const claimName = onDemandSharedAssetsVolumeName(canonicalGeneration);
    if (input.allocationReceipt !== undefined) assertValidAllocationReceipt(input.allocationReceipt);
    try {
      await this.requireOwnedPvc(claimName, canonicalJobId, canonicalGeneration, input.allocationReceipt);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const code = msg.includes("generation") ? "VOLUME_GENERATION_MISMATCH" : "VOLUME_OWNERSHIP_MISMATCH";
      throw new OnDemandPublishError(code, msg, { cause: error });
    }
    const resolvedRoot = this.volumeRootResolver
      ? await this.volumeRootResolver({ volumeName: claimName, jobId: canonicalJobId, generation: canonicalGeneration })
      : null;
    if (!resolvedRoot || !path.isAbsolute(resolvedRoot)) {
      throw new OnDemandPublishError(
        "VOLUME_LAYOUT_INVALID",
        `Kubernetes PVC ${claimName} 缺少宿主可访问卷根，无法证明同文件系统 ${SHARED_ASSETS_PUBLISHED_SUBDIR}/ 原子发布（拒绝回退全量预挂载或可写工作区）`,
      );
    }
    return publishFrozenAssetOnce({
      volumeRoot: resolvedRoot,
      jobId: canonicalJobId,
      attemptId: input.attemptId,
      volumeGeneration: canonicalGeneration,
      versionId: input.versionId,
      relativePath: input.relativePath,
      expectedSha256: input.expectedSha256,
      expectedByteLength: input.expectedByteLength,
      source: { kind: "file", sourcePath: input.sourcePath },
      verifyBeforePublish: input.verifyBeforePublish,
    });
  }

  async reconcileOnDemand(input: SharedAssetOnDemandReconcileInput): Promise<ReconcilePendingPublishResult> {
    const canonicalJobId = input.jobId.toLowerCase();
    const canonicalGeneration = input.generation.toLowerCase();
    const claimName = onDemandSharedAssetsVolumeName(canonicalGeneration);
    let pvc: unknown;
    try {
      pvc = await this.inspectPvcOrNull(claimName);
    } catch {
      return {
        status: "unknown",
        canSettleDelivered: false,
        autoReplayAllowed: false,
        reason: "io_error",
        volumeGeneration: canonicalGeneration,
        relativePath: input.relativePath,
      };
    }
    if (!pvc) {
      return reconcilePendingPublish({
        jobId: canonicalJobId,
        attemptId: input.attemptId,
        expectedVolumeGeneration: canonicalGeneration,
        volumeConfirmedAbsent: true,
        versionId: input.versionId,
        relativePath: input.relativePath,
        expectedSha256: input.expectedSha256,
        expectedByteLength: input.expectedByteLength,
      });
    }
    const labels = labelsOfPvc(pvc);
    const observedGen = labels[SHARED_ASSETS_GENERATION_LABEL]?.toLowerCase() ?? null;
    if (labels[SHARED_ASSETS_VOLUME_LABEL] !== "true" || labels[SHARED_ASSETS_JOB_LABEL] !== canonicalJobId) {
      return {
        status: "unknown",
        canSettleDelivered: false,
        autoReplayAllowed: false,
        reason: "volume_ownership_mismatch",
        volumeGeneration: canonicalGeneration,
        relativePath: input.relativePath,
      };
    }
    if (!observedGen || observedGen !== canonicalGeneration) {
      return {
        status: "unknown",
        canSettleDelivered: false,
        autoReplayAllowed: false,
        reason: "volume_generation_mismatch",
        volumeGeneration: canonicalGeneration,
        relativePath: input.relativePath,
        ...(observedGen ? { observedVolumeGeneration: observedGen } : {}),
      };
    }
    if (input.allocationReceipt !== undefined && labels[ALLOCATION_RECEIPT_LABEL] !== input.allocationReceipt) {
      return {
        status: "unknown",
        canSettleDelivered: false,
        autoReplayAllowed: false,
        reason: "volume_ownership_mismatch",
        volumeGeneration: canonicalGeneration,
        relativePath: input.relativePath,
      };
    }
    const resolvedRoot = this.volumeRootResolver
      ? await this.volumeRootResolver({ volumeName: claimName, jobId: canonicalJobId, generation: canonicalGeneration })
      : null;
    return reconcilePendingPublish({
      volumeRoot: resolvedRoot && path.isAbsolute(resolvedRoot) ? resolvedRoot : undefined,
      jobId: canonicalJobId,
      attemptId: input.attemptId,
      expectedVolumeGeneration: canonicalGeneration,
      observedVolumeGeneration: observedGen,
      versionId: input.versionId,
      relativePath: input.relativePath,
      expectedSha256: input.expectedSha256,
      expectedByteLength: input.expectedByteLength,
    });
  }

  async removeForJob(
    jobId: string,
    expectedGeneration?: string,
    assertCurrent?: () => Promise<void>,
    allocationReceipt?: string,
  ): Promise<void> {
    managedSharedAssetsVolumeName(jobId);
    if (expectedGeneration === undefined && allocationReceipt !== undefined) {
      throw new Error("allocation receipt requires an explicit shared-assets generation");
    }
    const canonicalJobId = jobId.toLowerCase();
    const resources = expectedGeneration === undefined
      ? (await this.listManaged()).filter((item) => item.jobId === canonicalJobId)
      : [{
          volumeName: onDemandSharedAssetsVolumeName(expectedGeneration),
          generation: expectedGeneration.toLowerCase(),
          allocationReceipt,
        }];
    await assertCurrent?.();
    for (const resource of resources) {
      const pvc = await this.inspectPvcOrNull(resource.volumeName);
      if (!pvc) continue;
      this.assertOwnedPvcLabels(pvc, resource.volumeName, canonicalJobId, resource.generation, resource.allocationReceipt);
      await assertCurrent?.();
      await this.deleteNamed(["pvc", resource.volumeName]);
    }
  }

  async listManaged(): Promise<ManagedSharedAssetVolume[]> {
    const listed = parseJson(await this.kubectl([
      "get", "pvc", "-n", this.namespace, "-l", `${SHARED_ASSETS_VOLUME_LABEL}=true`, "-o", "json",
    ]));
    const items = listed && typeof listed === "object" && Array.isArray((listed as { items?: unknown }).items)
      ? (listed as { items: Array<{ metadata?: { name?: string; labels?: Record<string, string>; creationTimestamp?: string } }> }).items
      : [];
    return items.flatMap((item) => {
      const volumeName = item.metadata?.name ?? "";
      if (!MANAGED_GEN_PVC_RE.test(volumeName)) return [];
      const labels = item.metadata?.labels ?? {};
      const jobId = labels[SHARED_ASSETS_JOB_LABEL]?.toLowerCase() ?? "";
      const generation = labels[SHARED_ASSETS_GENERATION_LABEL]?.toLowerCase() ?? "";
      if (!UUID_RE.test(jobId) || !UUID_RE.test(generation)) return [];
      if (onDemandSharedAssetsVolumeName(generation) !== volumeName) return [];
      const receipt = labels[ALLOCATION_RECEIPT_LABEL];
      return [{
        volumeName,
        jobId,
        generation,
        ...(typeof receipt === "string" ? { allocationReceipt: receipt } : {}),
        ...(item.metadata?.creationTimestamp ? { createdAt: item.metadata.creationTimestamp } : {}),
      }];
    });
  }

  private async inspectPvcOrNull(claimName: string): Promise<unknown | null> {
    try {
      return parseJson(await this.kubectl(["get", "pvc", claimName, "-n", this.namespace, "-o", "json"]));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  private assertOwnedPvcLabels(
    pvc: unknown,
    claimName: string,
    jobId: string,
    generation?: string,
    receipt?: string,
  ): void {
    const labels = labelsOfPvc(pvc);
    const observedGen = labels[SHARED_ASSETS_GENERATION_LABEL]?.toLowerCase();
    if (labels[SHARED_ASSETS_VOLUME_LABEL] !== "true" || labels[SHARED_ASSETS_JOB_LABEL]?.toLowerCase() !== jobId) {
      throw new Error("共享资产 PVC 不是该 Job 的调度器管理卷");
    }
    if (!observedGen || !UUID_RE.test(observedGen) || onDemandSharedAssetsVolumeName(observedGen) !== claimName) {
      throw new Error("shared assets PVC generation label invalid");
    }
    if (generation !== undefined && observedGen !== generation.toLowerCase()) {
      throw new Error("shared assets PVC generation changed");
    }
    if (receipt !== undefined && labels[ALLOCATION_RECEIPT_LABEL] !== receipt) {
      throw new Error("shared assets PVC allocation receipt changed");
    }
  }

  private async requireOwnedPvc(
    claimName: string,
    jobId: string,
    generation: string,
    receipt?: string,
  ): Promise<void> {
    const pvc = await this.inspectPvcOrNull(claimName);
    if (!pvc) throw new Error("shared assets PVC disappeared during prepare");
    this.assertOwnedPvcLabels(pvc, claimName, jobId, generation, receipt);
  }

  private pvcManifest(
    name: string,
    jobId: string,
    generation: string,
    storageClass: string,
    receipt?: string,
  ): string {
    const receiptLine = receipt !== undefined ? `\n    ${ALLOCATION_RECEIPT_LABEL}: "${receipt}"` : "";
    return `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ${name}
  namespace: ${this.namespace}
  labels:
    ${SHARED_ASSETS_VOLUME_LABEL}: "true"
    ${SHARED_ASSETS_JOB_LABEL}: "${jobId}"
    ${SHARED_ASSETS_GENERATION_LABEL}: "${generation}"${receiptLine}
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: ${storageClass}
  resources:
    requests:
      storage: 64Mi
`;
  }

  private seederManifest(
    claimName: string,
    jobId: string,
    generation: string,
    seed: string,
    receipt?: string,
  ): string {
    const receiptLine = receipt !== undefined ? `\n    ${ALLOCATION_RECEIPT_LABEL}: "${receipt}"` : "";
    return `apiVersion: v1
kind: Pod
metadata:
  name: ${seed}
  namespace: ${this.namespace}
  labels:
    ${SHARED_ASSETS_VOLUME_LABEL}: "true"
    ${SHARED_ASSETS_JOB_LABEL}: "${jobId}"
    ${SHARED_ASSETS_GENERATION_LABEL}: "${generation}"${receiptLine}
spec:
  restartPolicy: Never
  containers:
    - name: seed
      image: ${this.helperImage}
      imagePullPolicy: IfNotPresent
      command: ["sleep", "3600"]
      volumeMounts:
        - name: assets
          mountPath: /assets
      resources:
        requests:
          cpu: 50m
          memory: 64Mi
        limits:
          cpu: 200m
          memory: 128Mi
  volumes:
    - name: assets
      persistentVolumeClaim:
        claimName: ${claimName}
`;
  }

  private async waitPhase(resource: string[], phase: string, timeoutMs = 90_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const current = readPhase(parseJson(await this.kubectl(["get", ...resource, "-n", this.namespace, "-o", "json"])));
      if (current === phase) return;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    throw new Error(`OPENSANDBOX_K8S_ASSETS_WAIT: ${resource.join("/")} ${phase}`);
  }

  private async deleteNamed(resource: string[]): Promise<void> {
    try {
      await this.kubectl(["get", ...resource, "-n", this.namespace, "-o", "json"]);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    try {
      await this.kubectl(["delete", ...resource, "-n", this.namespace, "-o", "name"]);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
  }
}
