import { randomUUID } from "node:crypto";
import type { ScannerName } from "./scanner-config.js";

/**
 * Only non-terminal Jobs pin a runtime image version for tracked-tag polling and
 * continuous rescanning. Historical terminal Jobs (`failed`, `timeout`, `orphan`)
 * stay auditable in DB without forcing obsolete versions to rescan forever.
 */
export const ACTIVE_RESCAN_JOB_STATUSES = [
  "pending",
  "claimed",
  "provisioning",
  "running",
  "waiting_human",
] as const;

export const ADMISSION_SCANNER_LABEL = "deepsonar.resource=image-admission-scanner";
export const DEFAULT_TRIVY_CACHE_VOLUME = "deepsonar_trivy_cache";
export const TRIVY_CACHE_DIR = "/root/.cache";
export const DEFAULT_FAILED_RESCAN_BACKOFF_SEC = 3_600;
export const MIN_FAILED_RESCAN_BACKOFF_SEC = 60;

export function resolveFailedRescanBackoffSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.DEEPSONAR_IMAGE_FAILED_RESCAN_BACKOFF_SEC ?? DEFAULT_FAILED_RESCAN_BACKOFF_SEC);
  if (!Number.isFinite(raw)) return DEFAULT_FAILED_RESCAN_BACKOFF_SEC;
  return Math.max(MIN_FAILED_RESCAN_BACKOFF_SEC, Math.trunc(raw));
}

export function resolveTrivyCacheVolume(env: NodeJS.ProcessEnv = process.env): string {
  const trimmed = env.DEEPSONAR_TRIVY_CACHE_VOLUME?.trim() ?? "";
  return trimmed || DEFAULT_TRIVY_CACHE_VOLUME;
}

export function resolveTrivyDbRepository(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const trimmed = env.DEEPSONAR_TRIVY_DB_REPOSITORY?.trim() ?? "";
  return trimmed || undefined;
}

export function scannerContainerName(scannerName: ScannerName, scanId?: string): string {
  const scope = scanId?.replace(/[^a-zA-Z0-9.-]/g, "").slice(0, 12) || randomUUID().slice(0, 8);
  const nonce = randomUUID().slice(0, 8);
  return `deepsonar-admission-${scannerName}-${scope}-${nonce}`;
}

export function buildScannerRunArgs(input: {
  scannerImage: string;
  scannerName: ScannerName;
  containerName: string;
  workerId: string;
  scanId?: string;
  args: string[];
  trivyCacheVolume?: string;
  trivyDbRepository?: string;
  extraDockerArgs?: string[];
}): string[] {
  const dockerArgs = [
    "run",
    "--rm",
    "--name",
    input.containerName,
    "--label",
    "deepsonar.managed=true",
    "--label",
    ADMISSION_SCANNER_LABEL,
    "--label",
    `deepsonar.worker=${input.workerId}`,
    ...(input.scanId ? ["--label", `deepsonar.scan=${input.scanId}`] : []),
    "--network",
    "bridge",
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock",
  ];
  let effectiveArgs = input.args;
  if (input.scannerName === "trivy") {
    const cacheVolume = input.trivyCacheVolume?.trim() || DEFAULT_TRIVY_CACHE_VOLUME;
    dockerArgs.push("-v", `${cacheVolume}:${TRIVY_CACHE_DIR}`);
    if (input.args[0] === "image") {
      const injected: string[] = [];
      if (!input.args.includes("--cache-dir")) {
        injected.push("--cache-dir", TRIVY_CACHE_DIR);
      }
      if (input.trivyDbRepository?.trim() && !input.args.includes("--db-repository")) {
        injected.push("--db-repository", input.trivyDbRepository.trim());
      }
      if (injected.length > 0) {
        effectiveArgs = ["image", ...injected, ...input.args.slice(1)];
      }
    }
  }
  if (input.extraDockerArgs?.length) {
    dockerArgs.push(...input.extraDockerArgs);
  }
  return [...dockerArgs, input.scannerImage, ...effectiveArgs];
}

export function buildClamavRunArgs(input: {
  scannerImage: string;
  containerName: string;
  workerId: string;
  scanId: string;
  scanVolume: string;
  archivePath: string;
}): string[] {
  return [
    "run",
    "--rm",
    "--name",
    input.containerName,
    "--label",
    "deepsonar.managed=true",
    "--label",
    ADMISSION_SCANNER_LABEL,
    "--label",
    `deepsonar.worker=${input.workerId}`,
    "--label",
    `deepsonar.scan=${input.scanId}`,
    "--network",
    "none",
    "-v",
    `${input.scanVolume}:/scan:ro`,
    "--entrypoint",
    "clamscan",
    input.scannerImage,
    "--infected",
    "--no-summary",
    input.archivePath,
  ];
}
