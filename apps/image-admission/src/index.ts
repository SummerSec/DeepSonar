import { assertCurrentRuntimeImageKey, isRetiredRuntimeImageKey, RETIRED_RUNTIME_IMAGE_KEYS, RuntimeImageRetiredError } from "@deepsonar/shared-types";
import { AdmissionMaintenanceBlocked, admissionMaintenanceAllowsWork, createAdmissionMaintenanceGate, type AdmissionUpgradeState } from "./maintenance.js";
import { leaseTimes, reapExpiredScans, renewScan, ScanLeaseExpired, settleScan, withScanHeartbeat, type ClaimedScan, type ScanOutcome } from "./scan-lease.js";
import { execFile, spawn } from "node:child_process";
import { createDecipheriv, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { promisify } from "node:util";
import postgres from "postgres";
import {
  buildCosignVerifyArgs,
  resolveCosignVerifyPolicy,
  skippedSignatureResult,
  wrapCosignVerifyError,
} from "./cosign-verify.js";
import { normalizePreferredRegistry, pullAdmissionRuntimeImage, selectAdmissionImageRef } from "./registry-ref.js";
import { formatBackgroundTaskFailure, parseRemovableScannerContainerIds } from "./probe-cleanup.js";
import { resolveScannerImages, type ScannerName } from "./scanner-config.js";
import { SCAN_VOLUME_MOUNT, sweepScanVolume } from "./scan-volume-hygiene.js";
import {
  evaluateVulnerabilityAdmissionPolicy,
  isOfficialSource,
  shouldRevokeOnScanFailure,
} from "./trust-policy.js";
import {
  assertRuntimeManualLabel,
  RUNTIME_MANUAL_INDEX_PATH,
  validateRuntimeManualPair,
  type RuntimeManualMetadata,
} from "./runtime-manual.js";
import { normalizeAdmissionToolsManifest } from "./tool-manifest.js";
import {
  ACTIVE_RESCAN_JOB_STATUSES,
  ADMISSION_SCANNER_LABEL,
  buildClamavRunArgs,
  buildScannerRunArgs,
  resolveFailedRescanBackoffSec,
  resolveTrivyCacheVolume,
  resolveTrivyDbRepository,
  scannerContainerName,
} from "./rescan-policy.js";

const execFileP = promisify(execFile);
const databaseUrl = process.env.DATABASE_URL ?? "postgres://deepsonar:deepsonar@localhost:5432/deepsonar";
const workerId = process.env.DEEPSONAR_IMAGE_ADMISSION_WORKER_ID ?? `admission-${randomUUID().slice(0, 8)}`;
const pollMs = Math.max(1_000, Number(process.env.DEEPSONAR_IMAGE_ADMISSION_POLL_MS ?? 5_000));
const updateCheckMs = Math.max(60_000, Number(process.env.DEEPSONAR_IMAGE_UPDATE_CHECK_SEC ?? 21_600) * 1_000);
const continuousRescanMs = Math.max(60_000, Number(process.env.DEEPSONAR_IMAGE_RESCAN_SEC ?? 86_400) * 1_000);
const failedRescanBackoffSec = resolveFailedRescanBackoffSec();
const scanSweepMs = Math.max(60_000, Number(process.env.DEEPSONAR_IMAGE_SCAN_SWEEP_SEC ?? 3_600) * 1_000);
const preferredRegistry = normalizePreferredRegistry(process.env.DEEPSONAR_IMAGE_REGISTRY ?? "");
const allowedRegistries = new Set((process.env.DEEPSONAR_ALLOWED_IMAGE_REGISTRIES ?? "ghcr.io,docker.io,registry-1.docker.io").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean));
const scannerImages = resolveScannerImages();
const scanVolume = process.env.DEEPSONAR_IMAGE_SCAN_VOLUME ?? "deepsonar_admission_scan";
const trivyCacheVolume = resolveTrivyCacheVolume();
const trivyDbRepository = resolveTrivyDbRepository();
const ADMISSION_PROBE_LABEL = "deepsonar.resource=image-admission-probe";
const activeScannerContainers = new Set<string>();
const sql = postgres(databaseUrl, { max: 2, connection: { application_name: "deepsonar-image-admission" } });

function masterKey(): Buffer {
  const keyFile = process.env.DEEPSONAR_MASTER_KEY_FILE ?? "";
  const raw = keyFile && existsSync(keyFile)
    ? readFileSync(keyFile, "utf8").trim()
    : (process.env.DEEPSONAR_MASTER_KEY ?? "").trim();
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("image-admission cannot decrypt registry Credential: invalid master key");
  return key;
}

function decryptCredential(row: { ciphertext: string; nonce: string; auth_tag: string }): string {
  const decipher = createDecipheriv("aes-256-gcm", masterKey(), Buffer.from(row.nonce, "base64"));
  decipher.setAuthTag(Buffer.from(row.auth_tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(row.ciphertext, "base64")), decipher.final()]).toString("utf8");
}

function dockerLogin(registry: string, username: string, secret: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["login", registry, "--username", username, "--password-stdin"], { signal, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`registry login failed (${code}): ${stderr.slice(0, 300)}`)));
    child.stdin.end(secret);
  });
}

async function registrySession(row: ClaimedScan, signal: AbortSignal): Promise<() => Promise<void>> {
  const seed = (row.scan_seed ?? {}) as Record<string, unknown>;
  const credentialId = seed.registry_credential_id as string | undefined;
  if (!credentialId) return async () => {};
  const [credential] = await sql`
    SELECT ciphertext, nonce, auth_tag, public_metadata_json FROM credentials
    WHERE id = ${credentialId} AND kind = 'oci_registry' AND status = 'active'`;
  if (!credential) throw new Error("registry Credential is unavailable");
  const metadata = credential.public_metadata_json as Record<string, unknown>;
  const registry = String(metadata.registry ?? "").trim().toLowerCase();
  const username = String(metadata.username ?? "").trim();
  if (registry !== registryOf((row.scan_image_ref ?? row.image_ref) as string) || !username) throw new Error("registry Credential metadata does not match image registry");
  signal.throwIfAborted();
  await dockerLogin(registry, username, decryptCredential(credential as never), signal);
  return async () => { await docker(["logout", registry], 30_000).catch(() => {}); };
}

function registryOf(imageRef: string): string {
  const first = imageRef.split("/")[0]?.toLowerCase() ?? "";
  return first.includes(".") || first.includes(":") ? first : "docker.io";
}

function requireImmutableScanner(name: ScannerName): string {
  return scannerImages[name];
}

async function docker(args: string[], timeout = 15 * 60_000, signal?: AbortSignal): Promise<string> {
  await maintenance.requireActive();
  signal?.throwIfAborted();
  const { stdout } = await execFileP("docker", args, { timeout, signal, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

function isMissingContainer(error: unknown): boolean {
  const value = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
  return [value?.stderr, value?.stdout, value?.message, error]
    .map((part) => String(part ?? ""))
    .some((part) => /no such container|container .* (?:not found|does not exist)/i.test(part));
}

async function removeAdmissionProbe(containerId: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      await docker(["rm", "-f", containerId], 120_000);
      return;
    } catch (error) {
      if (isMissingContainer(error)) return;
      lastError = error;
      if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

async function cleanupAdmissionProbes(): Promise<void> {
  const probeIds = (await docker(["ps", "-aq", "--filter", `label=${ADMISSION_PROBE_LABEL}`], 30_000))
    .split(/\s+/u)
    .filter(Boolean);
  const scannerListing = await docker([
    "ps", "-a",
    "--filter", `label=${ADMISSION_SCANNER_LABEL}`,
    "--format", "{{.ID}}\t{{.State}}",
  ], 30_000);
  const scannerIds = parseRemovableScannerContainerIds(scannerListing);
  for (const id of new Set([...probeIds, ...scannerIds])) {
    await removeAdmissionProbe(id).catch((error) => {
      console.error(`[image-admission] probe cleanup failed ${id}:`, error instanceof Error ? error.message : error);
    });
  }
}

// 仅清理本进程命名的扫描容器。续期因数据库断开而失败时，清理不能再依赖数据库。
async function stopOwnedScanner(name: string) {
  await execFileP("docker", ["rm", "-f", name], { timeout: 10_000 }).catch(() => {});
}

async function runNamedScanner(
  scannerName: ScannerName,
  scanId: string,
  signal: AbortSignal,
  dockerArgs: string[],
  timeout = 15 * 60_000,
): Promise<string> {
  const nameIdx = dockerArgs.indexOf("--name");
  const containerName = nameIdx >= 0 ? dockerArgs[nameIdx + 1]! : scannerContainerName(scannerName, scanId);
  activeScannerContainers.add(containerName);
  try {
    return await docker(dockerArgs, timeout, signal);
  } catch (error) {
    if (signal.aborted) await stopOwnedScanner(containerName);
    else await removeAdmissionProbe(containerName).catch(() => {});
    throw error;
  } finally {
    activeScannerContainers.delete(containerName);
  }
}

async function scanner(name: keyof typeof scannerImages, args: string[], scanId: string, signal: AbortSignal): Promise<string> {
  const containerName = scannerContainerName(name, scanId);
  return runNamedScanner(
    name,
    scanId,
    signal,
    buildScannerRunArgs({
      scannerImage: requireImmutableScanner(name),
      scannerName: name,
      containerName,
      workerId,
      scanId,
      args,
      trivyCacheVolume,
      trivyDbRepository,
    }),
  );
}

async function verifyImageSignature(resolvedRef: string, scanId: string, signal: AbortSignal) {
  const policy = resolveCosignVerifyPolicy();
  if (policy.mode === "skip") return skippedSignatureResult(policy.reason);
  if (policy.mode === "misconfigured") throw new Error(`scanner_misconfigured: ${policy.reason}`);
  try {
    return {
      signature: JSON.parse(await scanner("cosign", buildCosignVerifyArgs(resolvedRef, policy), scanId, signal)),
      status: "verified" as const,
    };
  } catch (error) {
    throw wrapCosignVerifyError(error);
  }
}

const identity = { generation: process.env.DEEPSONAR_UPGRADE_GENERATION ?? "", version: process.env.DEEPSONAR_VERSION ?? "" };

async function readState(db: postgres.Sql | postgres.TransactionSql) {
  const [state] = await db<AdmissionUpgradeState[]>`
    SELECT phase, generation, runtime_role, target_version, CURRENT_USER AS current_role
    FROM platform_upgrade_state WHERE id = 'global' FOR SHARE`;
  return state ?? null;
}

async function requireActive(tx: postgres.TransactionSql) {
  if (!admissionMaintenanceAllowsWork(await readState(tx), identity)) throw new AdmissionMaintenanceBlocked();
}

// 暂停只拦新领取；在途扫描仍可续期、结算。与暂停更新共用行锁，防止排空后才提交领取。
async function canClaim(tx: postgres.TransactionSql) {
  await requireActive(tx);
  const [open] = await tx`SELECT id FROM global_settings WHERE id = 'global' AND NOT claims_paused FOR SHARE`;
  return Boolean(open);
}

export async function claimScan(): Promise<ClaimedScan | null> {
  return sql.begin(async (tx) => {
    if (!await canClaim(tx)) return null;
    await reapExpiredScans(tx);
    const [scan] = await tx`
      SELECT s.id, s.runtime_image_version_id
      FROM runtime_image_scans s
      WHERE s.status = 'queued'
      ORDER BY s.created_at
      FOR UPDATE SKIP LOCKED LIMIT 1`;
    if (!scan) return null;
    await tx`
      UPDATE runtime_image_scans SET status = 'claimed', worker_id = ${workerId},
        attempts = attempts + 1, started_at = clock_timestamp(), lease_token = gen_random_uuid(), ${leaseTimes(tx)}
      WHERE id = ${scan.id as string}`;
    await tx`
      UPDATE runtime_image_versions SET
        trust_status = CASE WHEN trust_status = 'trusted' THEN 'trusted' ELSE 'scanning' END,
        updated_at = now()
      WHERE id = ${scan.runtime_image_version_id as string} AND trust_status <> 'revoked'
        AND runtime_image_id NOT IN (
          SELECT id FROM runtime_images WHERE image_key = ANY(${[...RETIRED_RUNTIME_IMAGE_KEYS]}::text[])
        )`;
    const [result] = await tx<ClaimedScan[]>`
      SELECT s.id AS scan_id, s.worker_id, s.lease_token, s.result_json AS scan_seed, v.*, ri.image_key, ri.source_kind
      FROM runtime_image_scans s
      JOIN runtime_image_versions v ON v.id = s.runtime_image_version_id
      JOIN runtime_images ri ON ri.id = v.runtime_image_id
      WHERE s.id = ${scan.id as string}`;
    if (!result) throw new ScanLeaseExpired(String(scan.id));
    const refs = await tx`
      SELECT image_ref FROM runtime_image_version_refs
      WHERE version_id = ${result.id}`;
    try {
      result.scan_image_ref = selectAdmissionImageRef({
        sourceKind: String(result.source_kind),
        imageKey: String(result.image_key),
        imageRef: String(result.image_ref ?? ""),
        digest: typeof result.digest === "string" ? result.digest : null,
        preferredRegistry,
        registryRefs: refs.map((ref) => String(ref.image_ref)),
      });
    } catch (error) {
      result.scan_selection_error = error instanceof Error ? error.message : String(error);
    }
    return result;
  });
}

async function inspectAndScanAuthorized(row: ClaimedScan, signal: AbortSignal) {
  const scanId = row.scan_id;
  const scanDocker = (args: string[]) => docker(args, undefined, signal);
  if (row.scan_selection_error) throw new Error(String(row.scan_selection_error));
  const imageRef = row.scan_image_ref as string;
  const scanSeed = row.scan_seed && typeof row.scan_seed === "object"
    ? row.scan_seed as Record<string, unknown>
    : {};
  const restoreOfficialTrust = isOfficialSource(row.source_kind) && scanSeed.restore_official_trust === true;
  if (!allowedRegistries.has(registryOf(imageRef))) throw new Error(`registry not allowed: ${registryOf(imageRef)}`);

  await pullAdmissionRuntimeImage(String(row.image_key), imageRef, (ref) => scanDocker(["pull", ref]));
  const inspect = JSON.parse(await scanDocker(["image", "inspect", imageRef]))[0] as Record<string, unknown>;
  const repoDigests = (inspect.RepoDigests as string[] | undefined) ?? [];
  const resolvedRef = /@sha256:[0-9a-f]{64}$/.test(imageRef) ? imageRef : repoDigests[0];
  if (!resolvedRef) throw new Error("registry did not provide immutable RepoDigest");
  const digest = resolvedRef.match(/@(sha256:[0-9a-f]{64})$/)?.[1];
  if (!digest) throw new Error("resolved image reference has no sha256 digest");
  const labels = (((inspect.Config as Record<string, unknown> | undefined)?.Labels ?? {}) as Record<string, string>);
  if (labels["io.deepsonar.contract"] !== "deepsonar.runtime.contract/v1") {
    throw new Error("missing or unsupported io.deepsonar.contract label");
  }
  if (labels["io.deepsonar.tools-manifest"] !== "/opt/deepsonar/tool-manifest.json") {
    throw new Error("tools manifest label must point to /opt/deepsonar/tool-manifest.json");
  }

  const manualRequired = isOfficialSource(row.source_kind);
  assertRuntimeManualLabel(labels, manualRequired);

  const hardening = ["run", "--rm", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--cpus", "1", "--memory", "1g", "--pids-limit", "256", "--entrypoint", "sh", resolvedRef, "-lc"];
  const manifestText = await scanDocker([...hardening, "cat /opt/deepsonar/tool-manifest.json && test -x /bin/sh && test -d /workspace"]);
  const manifest = JSON.parse(manifestText) as { contract?: string; tools?: unknown[]; platforms?: string[]; manual?: unknown };
  const toolsManifestSha256 = (await scanDocker([...hardening, "sha256sum /opt/deepsonar/tool-manifest.json | cut -d' ' -f1"])).trim();
  if (manifest.contract !== "deepsonar.runtime.contract/v1" || !Array.isArray(manifest.tools)) {
    throw new Error("invalid tool manifest contract");
  }
  const normalizedTools = normalizeAdmissionToolsManifest(manifest.tools);
  let manual: RuntimeManualMetadata | undefined;
  if (manualRequired || manifest.manual !== undefined || labels["io.deepsonar.manuals"] !== undefined) {
    const manualText = await scanDocker([...hardening, `test -f ${RUNTIME_MANUAL_INDEX_PATH} && test -r ${RUNTIME_MANUAL_INDEX_PATH} && cat ${RUNTIME_MANUAL_INDEX_PATH}`]);
    let manualIndex: unknown;
    try {
      manualIndex = JSON.parse(manualText);
    } catch (error) {
      throw new Error(`runtime manual index is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    manual = validateRuntimeManualPair(manifest.manual, manualIndex, String(row.image_key));
  }
  await scanDocker([...hardening, "git --version && rg --version && jq --version && file --version && python3 --version && node --version"]);
  const setuid = (await scanDocker([...hardening, "find / -xdev -type f -perm /6000 -print 2>/dev/null || true"])).split("\n").filter(Boolean);

  const probeId = await scanDocker([
    "create",
    "--label", "deepsonar.managed=true",
    "--label", ADMISSION_PROBE_LABEL,
    "--label", `deepsonar.scan=${scanId}`,
    resolvedRef,
  ]);
  const archivePath = `${SCAN_VOLUME_MOUNT}/${scanId}.tar`;
  let probeError: unknown;
  try {
    // 同一 scanId 的历史残留先清掉（export 中途被杀会留下同名或 CLI 临时文件）。
    await unlink(archivePath).catch(() => {});
    await scanDocker(["export", "-o", archivePath, probeId]);
    await runNamedScanner(
      "clamav",
      scanId,
      signal,
      buildClamavRunArgs({
        scannerImage: requireImmutableScanner("clamav"),
        containerName: scannerContainerName("clamav", scanId),
        workerId,
        scanId,
        scanVolume,
        archivePath,
      }),
      30 * 60_000,
    );
  } catch (error) {
    probeError = error;
  } finally {
    const cleanup = signal.aborted ? stopOwnedScanner(probeId) : removeAdmissionProbe(probeId);
    const cleanupError = await cleanup.then(() => undefined, (error) => error);
    await unlink(archivePath).catch(() => {});
    if (probeError) throw probeError;
    if (cleanupError) throw cleanupError;
  }

  const signatureScan = await verifyImageSignature(resolvedRef, scanId, signal);
  const sbom = JSON.parse(await scanner("syft", [resolvedRef, "-o", "cyclonedx-json"], scanId, signal));
  const vulnerabilityReport = JSON.parse(await scanner("trivy", ["image", "--scanners", "vuln,secret", "--format", "json", "--severity", "HIGH,CRITICAL", resolvedRef], scanId, signal));
  const criticalCount = ((vulnerabilityReport.Results ?? []) as Array<{ Vulnerabilities?: Array<{ Severity?: string }> }>).flatMap((result) => result.Vulnerabilities ?? []).filter((item) => item.Severity === "CRITICAL").length;
  const secretCount = ((vulnerabilityReport.Results ?? []) as Array<{ Secrets?: unknown[] }>).reduce((sum, result) => sum + (result.Secrets?.length ?? 0), 0);
  const vulnPolicy = evaluateVulnerabilityAdmissionPolicy({
    sourceKind: row.source_kind,
    criticalCount,
    secretCount,
  });
  if (!vulnPolicy.ok) throw new Error(vulnPolicy.message);

  const platforms = [`${String(inspect.Os ?? "linux")}/${String(inspect.Architecture ?? "unknown")}`];
  await maintenance.requireActive();
  const scanSummary = {
    contract: "passed",
    signature: signatureScan.status,
    malware: "clean",
    licenses: "captured-in-sbom",
    critical: criticalCount,
    secrets: secretCount,
    setuid,
    worker_id: workerId,
    ...(manual ? { manual } : {}),
  };
  return { resolvedRef, digest, platforms, normalizedTools, toolsManifestSha256, sbom, signatureScan,
    scanSummary, sizeBytes: Number(inspect.Size ?? 0), restoreOfficialTrust };
}

async function finish(row: ClaimedScan, outcome: ScanOutcome, updateVersion?: (tx: postgres.TransactionSql) => Promise<void>) {
  await sql.begin(async (tx) => {
    await requireActive(tx);
    await settleScan(tx, row, outcome, updateVersion);
  });
}

export async function succeed(row: ClaimedScan, result: Awaited<ReturnType<typeof inspectAndScanAuthorized>>) {
  const { resolvedRef, digest, platforms, normalizedTools, toolsManifestSha256, sbom, signatureScan,
    scanSummary, sizeBytes, restoreOfficialTrust } = result;
  const { critical: criticalCount, secrets: secretCount } = scanSummary;
  await finish(row, { status: "succeeded", result: { ...scanSummary, resolved_ref: resolvedRef, digest } }, async (tx) => {
    await tx`
      UPDATE runtime_image_versions SET resolved_ref = ${resolvedRef}, digest = ${digest},
        platforms_json = ${tx.json(platforms as never)}, tools_json = ${tx.json(normalizedTools as never)},
        tools_manifest_sha256 = ${toolsManifestSha256},
        sbom_json = ${tx.json(sbom as never)}, signature_json = ${tx.json(signatureScan.signature as never)},
        scan_summary_json = ${tx.json(scanSummary as never)}, size_bytes = ${sizeBytes},
        scanned_at = now(),
        trust_status = CASE WHEN trust_status = 'trusted' OR ${restoreOfficialTrust} THEN 'trusted' ELSE 'quarantined' END,
        approved_by = CASE WHEN ${restoreOfficialTrust} THEN 'official-catalog-rescan' ELSE approved_by END,
        approved_at = CASE WHEN ${restoreOfficialTrust} THEN now() ELSE approved_at END,
        status_reason = NULL, updated_at = now()
      WHERE id = ${row.id} AND trust_status <> 'revoked'`;
  });
  if (restoreOfficialTrust) {
    await writeAdmissionAudit("runtime_image.trust_restored", row, {
      trust_status: "trusted",
      reason: "official_catalog_rescan",
      digest,
    });
  }
  if (isOfficialSource(row.source_kind) && (criticalCount > 0 || secretCount > 0)) {
    console.warn(`[image-admission] ${row.image_key as string}@${row.version as string}: official catalog findings recorded (critical=${criticalCount}, secrets=${secretCount}); trust preserved`);
    await writeAdmissionAudit("runtime_image.official_findings", row, {
      trust_status: row.trust_status === "trusted" || restoreOfficialTrust ? "trusted" : "quarantined",
      critical: criticalCount,
      secrets: secretCount,
    }, "error");
  }
}

async function inspectAndScan(row: ClaimedScan, signal: AbortSignal) {
  assertCurrentRuntimeImageKey(String(row.image_key));
  if (row.scan_selection_error) throw new Error(String(row.scan_selection_error));
  const closeRegistrySession = await registrySession(row, signal);
  try { return await inspectAndScanAuthorized(row, signal); }
  finally { await closeRegistrySession(); }
}

async function writeAdmissionAudit(action: string, row: Record<string, unknown>, after: Record<string, unknown>, result = "ok") {
  await sql`
    INSERT INTO audit_logs ${sql({
      actor_type: "system",
      actor_id: "image-admission",
      action,
      project_id: null,
      resource_type: "runtime_image_version",
      resource_id: String(row.id ?? ""),
      request_id: null,
      ip: null,
      user_agent: null,
      before_json: sql.json({
        image_key: row.image_key ?? null,
        version: row.version ?? null,
        trust_status: row.trust_status ?? null,
      } as never),
      after_json: sql.json(after as never),
      result,
      error_code: result === "ok" ? null : action,
    })}`.catch((error) => {
    console.error(`[image-admission] audit failed ${action}:`, error instanceof Error ? error.message : error);
  });
}

export async function fail(row: ClaimedScan, error: unknown) {
  if (error instanceof RuntimeImageRetiredError) {
    await finish(row, { status: "failed", error: error.message, code: error.code });
    return; // Preserve historical versions, Jobs, snapshots and audit facts.
  }
  const message = error instanceof Error ? error.message : String(error);
  const scanSeed = row.scan_seed && typeof row.scan_seed === "object"
    ? row.scan_seed as Record<string, unknown>
    : {};
  const restoreOfficialTrust = isOfficialSource(row.source_kind) && scanSeed.restore_official_trust === true;
  const revoke = shouldRevokeOnScanFailure({
    sourceKind: row.source_kind,
    trustStatus: row.trust_status,
    restoreOfficialTrust,
    errorMessage: message,
  });
  const preserveOfficialTrust = isOfficialSource(row.source_kind) && row.trust_status === "trusted" && !revoke;
  await finish(row, { status: "failed", error: message }, async (tx) => {
    if (preserveOfficialTrust) {
      await tx`
        UPDATE runtime_image_versions SET status_reason = ${message}, updated_at = now()
        WHERE id = ${row.id as string} AND trust_status = 'trusted'`;
      return;
    }
    await tx`
      UPDATE runtime_image_versions SET trust_status = ${revoke ? "revoked" : "rejected"},
        status_reason = ${message}, revoked_at = ${revoke ? new Date() : null}, updated_at = now()
      WHERE id = ${row.id as string} AND trust_status <> 'revoked'`;
  });
  if (preserveOfficialTrust) {
    console.error(`[image-admission] ${row.image_key as string}@${row.version as string}: scan failed; official trust preserved (${message})`);
    await writeAdmissionAudit("runtime_image.trust_preserved", row, {
      trust_status: "trusted",
      reason: "official_scan_failed_without_revoke",
      error: message.slice(0, 300),
    }, "error");
    return;
  }
  if (revoke) {
    const affected = await sql`
      UPDATE jobs SET status = 'cancelled', finished_at = now(), error = ${`runtime image automatically revoked: ${message}`}
      WHERE agent_snapshot_json #>> '{runtime_image,runtime_image_version_id}' = ${row.id as string}
        AND status IN ('pending','claimed','provisioning','running','waiting_human')
      RETURNING sandbox_id`;
    for (const job of affected) {
      if (job.sandbox_id) await docker(["rm", "-f", job.sandbox_id as string], 30_000).catch(() => {});
    }
    await writeAdmissionAudit("runtime_image.revoked", row, {
      trust_status: "revoked",
      error: message.slice(0, 300),
    }, "ok");
  }
  console.error(`[image-admission] ${row.image_key as string}@${row.version as string}: ${message}`);
}

async function tick() {
  const row = await claimScan();
  if (!row) return;
  const renew = () => sql.begin(async (tx) => {
    await requireActive(tx);
    await renewScan(tx, row);
  });
  await renew();
  try {
    const result = await withScanHeartbeat(row.scan_id, renew, (signal) => inspectAndScan(row, signal));
    await succeed(row, result);
  } catch (error) {
    if (error instanceof ScanLeaseExpired) throw error;
    if (error instanceof AdmissionMaintenanceBlocked || !await maintenance.authorized()) return;
    await fail(row, error);
  }
}

/** 只发现新 digest，不自动替换；新版本仍从 quarantined 开始。 */
async function checkTrackedTags() {
  const tracked = await sql`
    WITH current_promoted AS (
      SELECT DISTINCT ON (v.runtime_image_id) v.id
      FROM runtime_image_versions v
      JOIN runtime_images ri ON ri.id = v.runtime_image_id
      WHERE v.trust_status = 'trusted'
        AND v.promoted_at IS NOT NULL
        AND ri.enabled = true
        AND ri.image_key <> ALL(${[...RETIRED_RUNTIME_IMAGE_KEYS]}::text[])
      ORDER BY v.runtime_image_id, v.promoted_at DESC, v.approved_at DESC NULLS LAST, v.created_at DESC
    )
    SELECT v.id, v.runtime_image_id, v.version, v.image_ref, v.digest, ri.image_key
    FROM runtime_image_versions v
    JOIN runtime_images ri ON ri.id = v.runtime_image_id
    WHERE v.trust_status = 'trusted' AND ri.enabled = true
      AND v.image_ref !~ '@sha256:[0-9a-f]{64}$'
      AND (
        v.id IN (SELECT id FROM current_promoted)
        OR EXISTS (
          SELECT 1 FROM jobs j
          WHERE j.agent_snapshot_json #>> '{runtime_image,runtime_image_version_id}' = v.id::text
            AND j.status = ANY(${[...ACTIVE_RESCAN_JOB_STATUSES]}::text[])
        )
      )`;
  for (const row of tracked) {
    if (isRetiredRuntimeImageKey(row.image_key)) continue;
    try {
      await pullAdmissionRuntimeImage(String(row.image_key), String(row.image_ref), (ref) => docker(["pull", ref]));
      const raw = JSON.parse(await docker(["image", "inspect", row.image_ref as string]))[0] as { RepoDigests?: string[] };
      const resolved = raw.RepoDigests?.[0];
      const digest = resolved?.match(/@(sha256:[0-9a-f]{64})$/)?.[1];
      if (!resolved || !digest || digest === row.digest) continue;
      await sql.begin(async (tx) => {
        const [version] = await tx`
          INSERT INTO runtime_image_versions ${tx({
            runtime_image_id: row.runtime_image_id,
            version: `discovered-${new Date().toISOString().slice(0, 10)}-${digest.slice(7, 15)}`,
            image_ref: row.image_ref,
            resolved_ref: resolved,
            digest,
            trust_status: "quarantined",
            imported_by: workerId,
          } as never)}
          ON CONFLICT (runtime_image_id, digest) WHERE digest IS NOT NULL DO NOTHING RETURNING id`;
        if (version) await tx`INSERT INTO runtime_image_scans (runtime_image_version_id) VALUES (${version.id as string})`;
      });
    } catch (error) {
      console.warn(`[image-admission] update check failed for ${String(row.image_ref)}: ${error instanceof Error ? error.message : error}`);
    }
  }
}

/** 扫描卷死数据清扫（#1109）：export 中断留下的 `.tmp-*` 与 worker 死亡留下的陈旧归档
 * 都不会被 finally 的 unlink 覆盖，按 mtime 陈旧阈值定期清掉并记录回收量。 */
async function sweepScanVolumeTask() {
  const result = await sweepScanVolume();
  if (result.removed > 0 || result.failed > 0) {
    console.warn(`[image-admission] scan volume sweep removed=${result.removed} bytes=${result.bytes} skipped=${result.skipped} failed=${result.failed}`);
  }
}

/** 可信版本周期复扫。第三方扫描失败会自动 revoked；官方 catalog 只记失败与告警，不自动吊销。 */
export async function queueContinuousRescans() {
  await sql.begin(async (tx) => {
    if (!await canClaim(tx)) return;
    await reapExpiredScans(tx);
    await tx`
    WITH current_promoted AS (
      SELECT DISTINCT ON (v.runtime_image_id) v.id
      FROM runtime_image_versions v
      JOIN runtime_images ri ON ri.id = v.runtime_image_id
      WHERE v.trust_status = 'trusted'
        AND v.promoted_at IS NOT NULL
        AND ri.enabled = true
        AND ri.image_key <> ALL(${[...RETIRED_RUNTIME_IMAGE_KEYS]}::text[])
      ORDER BY v.runtime_image_id, v.promoted_at DESC, v.approved_at DESC NULLS LAST, v.created_at DESC
    )
    INSERT INTO runtime_image_scans (runtime_image_version_id)
    SELECT v.id FROM runtime_image_versions v
    JOIN runtime_images ri ON ri.id = v.runtime_image_id
    WHERE v.trust_status = 'trusted'
      AND ri.image_key <> ALL(${[...RETIRED_RUNTIME_IMAGE_KEYS]}::text[])
      AND COALESCE(v.scanned_at, '-infinity'::timestamptz) < now() - (${Math.round(continuousRescanMs / 1000)} * interval '1 second')
      AND (
        v.id IN (SELECT id FROM current_promoted)
        OR EXISTS (
          SELECT 1 FROM jobs j
          WHERE j.agent_snapshot_json #>> '{runtime_image,runtime_image_version_id}' = v.id::text
            AND j.status = ANY(${[...ACTIVE_RESCAN_JOB_STATUSES]}::text[])
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM runtime_image_scans s WHERE s.runtime_image_version_id = v.id
          AND s.status IN ('queued','claimed','running')
      )
      AND NOT EXISTS (
        SELECT 1 FROM runtime_image_scans s
        WHERE s.runtime_image_version_id = v.id
          AND s.status = 'failed'
          AND s.result_json->>'error_code' IS DISTINCT FROM 'SCAN_LEASE_EXPIRED'
          AND COALESCE(s.finished_at, s.started_at, s.created_at) > now() - (${failedRescanBackoffSec} * interval '1 second')
      )`;
  });
}

const maintenance = createAdmissionMaintenanceGate({
  identity,
  readState: () => readState(sql),
  start: (registerStop) => {
    const launch = (name: string, task: () => Promise<unknown>) => {
      void (async () => { if (await maintenance.authorized()) await task(); })().catch((error) => {
        if (!(error instanceof AdmissionMaintenanceBlocked)) {
          console.error(formatBackgroundTaskFailure(name, error));
        }
      });
    };
    for (const [name, task, interval] of [
      ["tick", tick, pollMs],
      ["checkTrackedTags", checkTrackedTags, updateCheckMs],
      ["queueContinuousRescans", queueContinuousRescans, continuousRescanMs],
      ["cleanupAdmissionProbes", cleanupAdmissionProbes, 5 * 60_000],
      ["sweepScanVolumeTask", sweepScanVolumeTask, scanSweepMs],
    ] as const) {
      const timer = setInterval(() => launch(name, task), interval);
      registerStop(() => clearInterval(timer));
    }
    launch("tick", tick);
    launch("queueContinuousRescans", queueContinuousRescans);
    launch("cleanupAdmissionProbes", cleanupAdmissionProbes);
    launch("sweepScanVolumeTask", sweepScanVolumeTask);
  },
});
export async function shutdown() {
  maintenance.close();
  const running = [...activeScannerContainers];
  activeScannerContainers.clear();
  for (const name of running) await stopOwnedScanner(name);
  await sql.end();
}

if (import.meta.main) {
  console.log(`[image-admission] worker=${workerId} poll=${pollMs}ms`);
  const maintenanceTimer = setInterval(() => void maintenance.refresh(), 1_000);
  void maintenance.refresh();
  const stop = async () => {
    clearInterval(maintenanceTimer);
    await shutdown();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
