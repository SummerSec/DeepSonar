import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
  SHARED_ASSETS_DOCKER_COMMAND_TIMEOUT_MS,
  execDockerWithBudget,
  isMissingResourceError,
  sharedAssetsCopyTimeoutMs,
} from "./shared-assets-volume.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const RECEIPT_RE = /^[1-9]\d{0,18}$/;
const VOLUME_NAME_RE = /^deepsonar-ws-snap-g([0-9a-f]{32})$/;
const OCI_IMMUTABLE_RE =
  /^(?:[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::[0-9]+)?\/)*[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$/;

export const WORKSPACE_SNAPSHOT_VOLUME_LABEL = "deepsonar.workspace_snapshot.managed";
export const WORKSPACE_SNAPSHOT_ID_LABEL = "deepsonar.workspace_snapshot.id";
export const WORKSPACE_SNAPSHOT_GENERATION_LABEL = "deepsonar.workspace_snapshot.generation";
export const WORKSPACE_SNAPSHOT_SHA_LABEL = "deepsonar.workspace_snapshot.content_sha256";
export const WORKSPACE_SNAPSHOT_RECEIPT_LABEL = "deepsonar.workspace_snapshot.allocation_receipt";
export const WORKSPACE_SNAPSHOT_SOURCE_BASELINE_MOUNT_PATH = "/workspace/.deepsonar/snapshots/source_baseline";

type DockerCommand = (...args: string[]) => Promise<string>;
type AssertPermitted = () => Promise<void>;

export interface ManagedWorkspaceSnapshotVolume {
  volumeName: string;
  snapshotId: string;
  generation?: string;
  contentSha256?: string;
  allocationReceipt?: string;
  createdAt?: string;
}

export interface EnsureWorkspaceSnapshotVolumeInput {
  snapshotId: string;
  contentSha256: string;
  /** 宿主已安全解包并通过凭据/路径/配额校验的只读源目录。 */
  prepareStagingDir: () => Promise<string>;
  assertActive: AssertPermitted;
  recordAllocation: (generation: string) => Promise<string>;
}

export interface WorkspaceSnapshotVolumeManager {
  ensurePrepared(input: EnsureWorkspaceSnapshotVolumeInput): Promise<{ volumeName: string; reused: boolean }>;
  removeVolume(
    volume: { volumeName: string; snapshotId: string; generation?: string; allocationReceipt?: string },
    assertPermitted: AssertPermitted,
  ): Promise<void>;
  listManaged(): Promise<ManagedWorkspaceSnapshotVolume[]>;
  inspectForSnapshot(volumeName: string, snapshotId: string, contentSha256: string): Promise<void>;
}

export function workspaceSnapshotVolumeName(generation: string): string {
  if (!UUID_RE.test(generation)) throw new Error("invalid workspace-snapshot generation");
  return `deepsonar-ws-snap-g${generation.toLowerCase().replaceAll("-", "")}`;
}

function helperName(generation: string): string {
  return `deepsonar-ws-snap-writer-g${generation.toLowerCase().replaceAll("-", "")}`;
}

function assertValidSnapshotVolumeInspection(
  inspected: { Name?: unknown; Labels?: unknown },
  expected: { volumeName: string; snapshotId: string; contentSha256?: string; generation?: string; allocationReceipt?: string },
): void {
  if (inspected.Name !== expected.volumeName || !VOLUME_NAME_RE.test(expected.volumeName)) {
    throw new Error("workspace snapshot volume name mismatch");
  }
  const labels = inspected.Labels && typeof inspected.Labels === "object" && !Array.isArray(inspected.Labels)
    ? (inspected.Labels as Record<string, unknown>)
    : {};
  if (labels[WORKSPACE_SNAPSHOT_VOLUME_LABEL] !== "true") {
    throw new Error("workspace snapshot volume missing managed label");
  }
  if (String(labels[WORKSPACE_SNAPSHOT_ID_LABEL] ?? "").toLowerCase() !== expected.snapshotId.toLowerCase()) {
    throw new Error("workspace snapshot volume owner mismatch");
  }
  const generation = String(labels[WORKSPACE_SNAPSHOT_GENERATION_LABEL] ?? "").toLowerCase();
  if (!UUID_RE.test(generation) || workspaceSnapshotVolumeName(generation) !== expected.volumeName) {
    throw new Error("workspace snapshot volume generation mismatch");
  }
  if (expected.generation && generation !== expected.generation.toLowerCase()) {
    throw new Error("workspace snapshot volume expected generation mismatch");
  }
  if (expected.contentSha256 && String(labels[WORKSPACE_SNAPSHOT_SHA_LABEL] ?? "").toLowerCase() !== expected.contentSha256.toLowerCase()) {
    throw new Error("workspace snapshot volume digest mismatch");
  }
  if (expected.allocationReceipt && String(labels[WORKSPACE_SNAPSHOT_RECEIPT_LABEL] ?? "") !== expected.allocationReceipt) {
    throw new Error("workspace snapshot volume allocation receipt mismatch");
  }
}

export class NoopWorkspaceSnapshotVolumeManager implements WorkspaceSnapshotVolumeManager {
  async ensurePrepared(): Promise<{ volumeName: string; reused: boolean }> {
    return { volumeName: workspaceSnapshotVolumeName(randomUUID()), reused: false };
  }
  async removeVolume(): Promise<void> {}
  async listManaged(): Promise<ManagedWorkspaceSnapshotVolume[]> {
    return [];
  }
  async inspectForSnapshot(): Promise<void> {}
}

export class DockerWorkspaceSnapshotVolumeManager implements WorkspaceSnapshotVolumeManager {
  constructor(
    private readonly helperImage: string = DEFAULT_SHARED_ASSETS_HELPER_IMAGE,
    private readonly executeDocker: DockerCommand = (...args) =>
      execDockerWithBudget("docker", args, SHARED_ASSETS_DOCKER_COMMAND_TIMEOUT_MS),
    private readonly executeCopy: DockerCommand = (...args) =>
      execDockerWithBudget("docker", args, sharedAssetsCopyTimeoutMs()),
  ) {
    if (!OCI_IMMUTABLE_RE.test(helperImage)) {
      throw new Error("工作区快照 helper 镜像必须是带小写 sha256 digest 的不可变 OCI 引用");
    }
  }

  async listManaged(): Promise<ManagedWorkspaceSnapshotVolume[]> {
    const namesRaw = await this.executeDocker("volume", "ls", "-q", "--filter", `label=${WORKSPACE_SNAPSHOT_VOLUME_LABEL}=true`);
    const names = namesRaw.split(/\r?\n/).map((line) => line.trim()).filter((line) => VOLUME_NAME_RE.test(line));
    if (names.length === 0) return [];
    const inspectedRaw = await this.executeDocker("volume", "inspect", ...names);
    const parsed = JSON.parse(inspectedRaw) as Array<Record<string, unknown>>;
    const results: ManagedWorkspaceSnapshotVolume[] = [];
    for (const item of parsed) {
      const name = typeof item.Name === "string" ? item.Name : "";
      const labels = item.Labels && typeof item.Labels === "object" && !Array.isArray(item.Labels)
        ? (item.Labels as Record<string, unknown>)
        : {};
      const snapshotId = typeof labels[WORKSPACE_SNAPSHOT_ID_LABEL] === "string" ? labels[WORKSPACE_SNAPSHOT_ID_LABEL] : "";
      if (!VOLUME_NAME_RE.test(name) || !UUID_RE.test(snapshotId)) continue;
      const generation = typeof labels[WORKSPACE_SNAPSHOT_GENERATION_LABEL] === "string" ? labels[WORKSPACE_SNAPSHOT_GENERATION_LABEL] : undefined;
      const contentSha256 = typeof labels[WORKSPACE_SNAPSHOT_SHA_LABEL] === "string" ? labels[WORKSPACE_SNAPSHOT_SHA_LABEL] : undefined;
      const allocationReceipt = typeof labels[WORKSPACE_SNAPSHOT_RECEIPT_LABEL] === "string" ? labels[WORKSPACE_SNAPSHOT_RECEIPT_LABEL] : undefined;
      results.push({
        volumeName: name,
        snapshotId: snapshotId.toLowerCase(),
        ...(generation ? { generation: generation.toLowerCase() } : {}),
        ...(contentSha256 ? { contentSha256: contentSha256.toLowerCase() } : {}),
        ...(allocationReceipt ? { allocationReceipt } : {}),
        ...(typeof item.CreatedAt === "string" ? { createdAt: item.CreatedAt } : {}),
      });
    }
    return results;
  }

  async inspectForSnapshot(volumeName: string, snapshotId: string, contentSha256: string): Promise<void> {
    const raw = await this.executeDocker("volume", "inspect", volumeName);
    const parsed = JSON.parse(raw) as Array<{ Name?: unknown; Labels?: unknown }>;
    const first = parsed[0];
    if (!first) throw new Error("workspace snapshot volume not found");
    assertValidSnapshotVolumeInspection(first, { volumeName, snapshotId, contentSha256 });
  }

  async ensurePrepared(input: EnsureWorkspaceSnapshotVolumeInput): Promise<{ volumeName: string; reused: boolean }> {
    if (!UUID_RE.test(input.snapshotId)) throw new Error("invalid workspace-snapshot id");
    if (!SHA256_RE.test(input.contentSha256)) throw new Error("invalid workspace-snapshot sha256");
    const canonicalSnapshotId = input.snapshotId.toLowerCase();
    const canonicalSha = input.contentSha256.toLowerCase();

    await input.assertActive();
    const existing = (await this.listManaged()).find(
      (item) =>
        item.snapshotId === canonicalSnapshotId
        && item.contentSha256 === canonicalSha
        && item.generation !== undefined
        && item.allocationReceipt !== undefined
        && RECEIPT_RE.test(item.allocationReceipt),
    );
    if (existing) {
      await this.inspectForSnapshot(existing.volumeName, canonicalSnapshotId, canonicalSha);
      await input.assertActive();
      return { volumeName: existing.volumeName, reused: true };
    }

    await this.executeDocker("image", "inspect", this.helperImage);
    const generation = randomUUID().toLowerCase();
    const volumeName = workspaceSnapshotVolumeName(generation);
    const helper = helperName(generation);
    await input.assertActive();
    const receipt = await input.recordAllocation(generation);
    if (!RECEIPT_RE.test(receipt)) throw new Error("invalid workspace-snapshot allocation receipt");

    let stagingDir: string | null = null;
    let helperId: string | null = null;
    let volumeCreated = false;
    try {
      stagingDir = await input.prepareStagingDir();
      await input.assertActive();
      await this.executeDocker(
        "volume",
        "create",
        "--label", `${WORKSPACE_SNAPSHOT_VOLUME_LABEL}=true`,
        "--label", `${WORKSPACE_SNAPSHOT_ID_LABEL}=${canonicalSnapshotId}`,
        "--label", `${WORKSPACE_SNAPSHOT_GENERATION_LABEL}=${generation}`,
        "--label", `${WORKSPACE_SNAPSHOT_SHA_LABEL}=${canonicalSha}`,
        "--label", `${WORKSPACE_SNAPSHOT_RECEIPT_LABEL}=${receipt}`,
        volumeName,
      );
      volumeCreated = true;
      helperId = (
        await this.executeDocker(
          "create",
          "--pull=never",
          "--name", helper,
          "--label", `${WORKSPACE_SNAPSHOT_VOLUME_LABEL}=true`,
          "--label", `${WORKSPACE_SNAPSHOT_ID_LABEL}=${canonicalSnapshotId}`,
          "--label", `${WORKSPACE_SNAPSHOT_GENERATION_LABEL}=${generation}`,
          "-v", `${volumeName}:/target`,
          this.helperImage,
          "true",
        )
      ).trim();
      await this.executeCopy("cp", `${stagingDir}/.`, `${helperId}:/target`);
      await input.assertActive();
      await this.inspectForSnapshot(volumeName, canonicalSnapshotId, canonicalSha);
      return { volumeName, reused: false };
    } catch (error) {
      if (helperId) {
        await this.executeDocker("rm", "-f", helperId).catch(() => undefined);
      }
      if (volumeCreated) {
        await this.executeDocker("volume", "rm", volumeName).catch(() => undefined);
      }
      throw error;
    } finally {
      if (helperId) {
        await this.executeDocker("rm", "-f", helperId).catch((err) => {
          if (!isMissingResourceError(err, "container", helperId!)) {
            console.warn("[workspace-snapshots] failed to remove helper container", helperId);
          }
        });
      }
      if (stagingDir) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  async removeVolume(
    volume: { volumeName: string; snapshotId: string; generation?: string; allocationReceipt?: string },
    assertPermitted: AssertPermitted,
  ): Promise<void> {
    let inspected: { Name?: unknown; Labels?: unknown };
    try {
      const raw = await this.executeDocker("volume", "inspect", volume.volumeName);
      const parsed = JSON.parse(raw) as Array<{ Name?: unknown; Labels?: unknown }>;
      if (!parsed[0]) return;
      inspected = parsed[0];
    } catch (error) {
      if (isMissingResourceError(error, "volume", volume.volumeName)) return;
      throw error;
    }
    assertValidSnapshotVolumeInspection(inspected, volume);
    await assertPermitted();
    try {
      await this.executeDocker("volume", "rm", volume.volumeName);
    } catch (error) {
      if (isMissingResourceError(error, "volume", volume.volumeName)) return;
      throw error;
    }
  }
}
