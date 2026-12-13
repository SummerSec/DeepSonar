/**
 * Static gate for control-plane multi-arch publish (#598 & #1581).
 * Does not call registries (no flaky network). Verifies:
 * - web / image-admission / device-broker share one multi-arch node:24-alpine@sha256 pin
 * - scheduler pins multi-arch node:24-bookworm-slim@sha256 matching agent-harness/runtime-images.json (glibc for built-in Lean 4 Vulnology)
 * - none of the pins use the historical amd64-only digest that blocked arm64
 * - scheduler pins TARGETARCH checksums for kubectl, static docker CLI, and Lean 4.19.0 + exact Vulnology commit + LEAN_SYSROOT
 * - release.yml matrix lists linux/amd64,linux/arm64 for control-plane + republish images
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

/** Historical pin that only carried linux/amd64 (plus attestation) — must not regress. */
const AMD64_ONLY_NODE_DIGEST =
  "sha256:7fddd9ddeae8196abf4a3ef2de34e11f7b1a722119f91f28ddf1e99dcafdf114";

const ALPINE_FROM_RE =
  /FROM\s+node:24-alpine@(sha256:[a-f0-9]{64})(?:\s+AS\s+\w+)?/g;

const alpineControlPlaneDockerfiles = [
  "deploy/Dockerfile.web",
  "deploy/Dockerfile.image-admission",
  "deploy/Dockerfile.device-broker",
];

const alpineDigests = [];
for (const rel of alpineControlPlaneDockerfiles) {
  const source = read(rel);
  const found = [...source.matchAll(ALPINE_FROM_RE)].map((m) => m[1]);
  assert.ok(found.length >= 1, `${rel} must pin node:24-alpine@sha256`);
  for (const d of found) {
    assert.notEqual(
      d,
      AMD64_ONLY_NODE_DIGEST,
      `${rel} must not use amd64-only node digest ${AMD64_ONLY_NODE_DIGEST} (#598)`,
    );
    alpineDigests.push(d);
  }
}
assert.equal(
  new Set(alpineDigests).size,
  1,
  `alpine control-plane Dockerfiles must share one node:24-alpine digest; got ${[...new Set(alpineDigests)].join(", ")}`,
);

const runtimeImages = JSON.parse(read("agent-harness/runtime-images.json"));
const expectedBookwormBase = runtimeImages.baseImage;
assert.match(
  expectedBookwormBase,
  /^node:24-bookworm-slim@sha256:[a-f0-9]{64}$/,
  "runtime-images.json baseImage must pin node:24-bookworm-slim@sha256",
);

const scheduler = read("deploy/Dockerfile.scheduler");
const schedulerBaseMatch = scheduler.match(
  /ARG\s+SCHEDULER_NODE_BASE=(node:24-bookworm-slim@sha256:[a-f0-9]{64})/,
);
assert.ok(
  schedulerBaseMatch,
  "deploy/Dockerfile.scheduler must pin ARG SCHEDULER_NODE_BASE=node:24-bookworm-slim@sha256 (#1581)",
);
assert.equal(
  schedulerBaseMatch[1],
  expectedBookwormBase,
  `deploy/Dockerfile.scheduler base must match runtime-images.json multi-arch baseImage (${expectedBookwormBase})`,
);
assert.notEqual(
  schedulerBaseMatch[1].split("@")[1],
  AMD64_ONLY_NODE_DIGEST,
  "scheduler must not use amd64-only node digest",
);

assert.match(scheduler, /^ARG TARGETARCH$/m, "scheduler must declare bare ARG TARGETARCH (without hardcoded =amd64 default)");
assert.doesNotMatch(
  scheduler,
  /ARG TARGETARCH=amd64/,
  "scheduler must not override BuildKit TARGETARCH with hardcoded =amd64",
);
assert.match(
  scheduler,
  /if \[ "\$arch" = "amd64" \]; then[\s\S]*?sha="[a-f0-9]{64}"/,
  "scheduler must pin kubectl amd64 sha",
);
assert.match(
  scheduler,
  /elif \[ "\$arch" = "arm64" \]; then[\s\S]*?sha="[a-f0-9]{64}"/,
  "scheduler must pin kubectl arm64 sha for TARGETARCH=arm64",
);
assert.match(
  scheduler,
  /docker_sha="[a-f0-9]{64}"[\s\S]*?elif \[ "\$arch" = "arm64" \]; then[\s\S]*?docker_sha="[a-f0-9]{64}"/,
  "scheduler must pin static docker CLI sha256 for both amd64 and arm64",
);
assert.match(
  scheduler,
  /lean_sha="[a-f0-9]{64}"[\s\S]*?elif \[ "\$arch" = "arm64" \]; then[\s\S]*?lean_sha="[a-f0-9]{64}"/,
  "scheduler must pin Lean 4 toolchain sha256 for both amd64 and arm64 (#1581)",
);
assert.match(
  scheduler,
  /ARG VULNOLOGY_COMMIT=[a-f0-9]{64}/,
  "scheduler must pin exact 64-hex SHA-256 DeepSonar-Vulnology commit (#1581)",
);
assert.match(
  scheduler,
  /ENV LEAN_SYSROOT=\/usr\/local\/lib\/lean-sysroot/,
  "scheduler must set LEAN_SYSROOT for built-in Lean 4 Vulnology kernel (#1581)",
);
assert.match(
  scheduler,
  /RUN node agent-harness\/smoke-vulnology-serve\.mjs/,
  "scheduler Dockerfile must run Scheduler serve client offline smoke (#1581)",
);

const controlPlaneWorkflow = read(".github/workflows/control-plane-image-versions.yml");
assert.match(
  controlPlaneWorkflow,
  /scheduler-vulnology-serve-smoke:/,
  "control-plane-image-versions.yml must define dual-arch scheduler-vulnology-serve-smoke job (#1581)",
);
assert.match(controlPlaneWorkflow, /platform:\s*linux\/amd64/, "serve smoke matrix must cover linux/amd64");
assert.match(controlPlaneWorkflow, /platform:\s*linux\/arm64/, "serve smoke matrix must cover linux/arm64");
assert.match(
  controlPlaneWorkflow,
  /smoke-vulnology-serve\.mjs/,
  "serve smoke matrix must execute smoke-vulnology-serve.mjs inside final image",
);

const release = read(".github/workflows/release.yml");
const requiredMatrix = [
  "scheduler",
  "web",
  "image-admission",
  "assets-helper",
  "silo",
];
for (const name of requiredMatrix) {
  const re = new RegExp(
    String.raw`name:\s*${name},[^}\n]*platforms:\s*"([^"]+)"`,
  );
  const m = release.match(re);
  assert.ok(m, `release.yml images matrix missing entry for ${name}`);
  const platforms = m[1].split(",").map((p) => p.trim());
  assert.ok(
    platforms.includes("linux/amd64") && platforms.includes("linux/arm64"),
    `release.yml ${name} platforms must include linux/amd64 and linux/arm64; got ${m[1]}`,
  );
}

console.log(
  `control-plane platforms ok: scheduler=${schedulerBaseMatch[1]}; alpine=${alpineDigests[0]}; release matrix amd64+arm64 for ${requiredMatrix.join(", ")}`,
);
