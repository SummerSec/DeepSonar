import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ACTIVE_RESCAN_JOB_STATUSES,
  ADMISSION_SCANNER_LABEL,
  DEFAULT_FAILED_RESCAN_BACKOFF_SEC,
  DEFAULT_TRIVY_CACHE_VOLUME,
  TRIVY_CACHE_DIR,
  buildClamavRunArgs,
  buildScannerRunArgs,
  resolveFailedRescanBackoffSec,
  resolveTrivyCacheVolume,
  resolveTrivyDbRepository,
  scannerContainerName,
} from "./rescan-policy.js";

test("active rescan job statuses exclude historical terminal failures", () => {
  assert.deepEqual(ACTIVE_RESCAN_JOB_STATUSES, [
    "pending",
    "claimed",
    "provisioning",
    "running",
    "waiting_human",
  ]);
  for (const terminal of ["failed", "timeout", "orphan", "succeeded", "cancelled"]) {
    assert.equal((ACTIVE_RESCAN_JOB_STATUSES as readonly string[]).includes(terminal), false);
  }
});

test("resolveFailedRescanBackoffSec defaults and clamps invalid or tiny values", () => {
  assert.equal(resolveFailedRescanBackoffSec({}), DEFAULT_FAILED_RESCAN_BACKOFF_SEC);
  assert.equal(resolveFailedRescanBackoffSec({ DEEPSONAR_IMAGE_FAILED_RESCAN_BACKOFF_SEC: "not-a-number" }), DEFAULT_FAILED_RESCAN_BACKOFF_SEC);
  assert.equal(resolveFailedRescanBackoffSec({ DEEPSONAR_IMAGE_FAILED_RESCAN_BACKOFF_SEC: "5" }), 60);
  assert.equal(resolveFailedRescanBackoffSec({ DEEPSONAR_IMAGE_FAILED_RESCAN_BACKOFF_SEC: "7200.9" }), 7200);
});

test("resolveTrivyCacheVolume and resolveTrivyDbRepository trim blank values", () => {
  assert.equal(resolveTrivyCacheVolume({}), DEFAULT_TRIVY_CACHE_VOLUME);
  assert.equal(resolveTrivyCacheVolume({ DEEPSONAR_TRIVY_CACHE_VOLUME: "  " }), DEFAULT_TRIVY_CACHE_VOLUME);
  assert.equal(resolveTrivyCacheVolume({ DEEPSONAR_TRIVY_CACHE_VOLUME: "custom_trivy" }), "custom_trivy");
  assert.equal(resolveTrivyDbRepository({}), undefined);
  assert.equal(resolveTrivyDbRepository({ DEEPSONAR_TRIVY_DB_REPOSITORY: "  " }), undefined);
  assert.equal(resolveTrivyDbRepository({ DEEPSONAR_TRIVY_DB_REPOSITORY: "ghcr.io/example/trivy-db:2" }), "ghcr.io/example/trivy-db:2");
});

test("buildScannerRunArgs names, labels, mounts Trivy cache, and leaves syft/cosign free of Trivy flags", () => {
  const name = scannerContainerName("trivy", "12345678-aaaa-bbbb-cccc-000000000000");
  assert.match(name, /^deepsonar-admission-trivy-12345678-aaa-/);

  const trivyArgs = buildScannerRunArgs({
    scannerImage: "docker.io/aquasec/trivy@sha256:aaa",
    scannerName: "trivy",
    containerName: name,
    workerId: "admission-test",
    scanId: "scan-1",
    args: ["image", "--scanners", "vuln,secret", "example/image@sha256:bbb"],
    trivyCacheVolume: "deepsonar_trivy_cache",
    trivyDbRepository: "registry.example/aquasec/trivy-db:2",
  });
  assert.deepEqual(trivyArgs, [
    "run",
    "--rm",
    "--name",
    name,
    "--label",
    "deepsonar.managed=true",
    "--label",
    ADMISSION_SCANNER_LABEL,
    "--label",
    "deepsonar.worker=admission-test",
    "--label",
    "deepsonar.scan=scan-1",
    "--network",
    "bridge",
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock",
    "-v",
    `deepsonar_trivy_cache:${TRIVY_CACHE_DIR}`,
    "docker.io/aquasec/trivy@sha256:aaa",
    "image",
    "--cache-dir",
    TRIVY_CACHE_DIR,
    "--db-repository",
    "registry.example/aquasec/trivy-db:2",
    "--scanners",
    "vuln,secret",
    "example/image@sha256:bbb",
  ]);

  const syftArgs = buildScannerRunArgs({
    scannerImage: "docker.io/anchore/syft@sha256:ccc",
    scannerName: "syft",
    containerName: "deepsonar-admission-syft-1",
    workerId: "admission-test",
    args: ["example/image@sha256:bbb", "-o", "cyclonedx-json"],
    trivyCacheVolume: "deepsonar_trivy_cache",
    trivyDbRepository: "registry.example/aquasec/trivy-db:2",
  });
  assert.equal(syftArgs.includes(`deepsonar_trivy_cache:${TRIVY_CACHE_DIR}`), false);
  assert.equal(syftArgs.includes("--cache-dir"), false);
  assert.equal(syftArgs.includes("--db-repository"), false);
  assert.equal(syftArgs.includes("--name"), true);
  assert.equal(syftArgs.includes(ADMISSION_SCANNER_LABEL), true);
});

test("buildClamavRunArgs preserves isolated network and read-only scan mount with scanner labels", () => {
  const args = buildClamavRunArgs({
    scannerImage: "docker.io/clamav/clamav@sha256:ddd",
    containerName: "deepsonar-admission-clamav-1",
    workerId: "admission-test",
    scanId: "scan-2",
    scanVolume: "deepsonar_admission_scan",
    archivePath: "/scan/scan-2.tar",
  });
  assert.deepEqual(args, [
    "run",
    "--rm",
    "--name",
    "deepsonar-admission-clamav-1",
    "--label",
    "deepsonar.managed=true",
    "--label",
    ADMISSION_SCANNER_LABEL,
    "--label",
    "deepsonar.worker=admission-test",
    "--label",
    "deepsonar.scan=scan-2",
    "--network",
    "none",
    "-v",
    "deepsonar_admission_scan:/scan:ro",
    "--entrypoint",
    "clamscan",
    "docker.io/clamav/clamav@sha256:ddd",
    "--infected",
    "--no-summary",
    "/scan/scan-2.tar",
  ]);
});

test("image-admission index scopes rescans to current promoted or active jobs, applies failure backoff, and cleans scanner containers", () => {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(source, /WITH current_promoted AS/);
  assert.match(source, /SELECT DISTINCT ON \(v\.runtime_image_id\)/);
  assert.match(source, /ACTIVE_RESCAN_JOB_STATUSES/);
  assert.doesNotMatch(source, /'waiting_human','failed','timeout','orphan'/);
  assert.match(source, /failedRescanBackoffSec/);
  assert.match(source, /s\.status = 'failed'/);
  assert.match(source, /buildScannerRunArgs/);
  assert.match(source, /buildClamavRunArgs/);
  assert.match(source, /activeScannerContainers/);
  assert.match(source, /removeAdmissionProbe\(containerName\)/);
  assert.match(source, /label=\$\{ADMISSION_SCANNER_LABEL\}/);
});
