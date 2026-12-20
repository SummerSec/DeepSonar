#!/usr/bin/env node
/**
 * Static gate for deepsonar-reverse definition (#718).
 * Retains the historical amd64 host ledger and checks the project-scoped seed.
 * Real native OCI and Job acceptance run separately in reverse-runtime/release.
 * This static gate never claims those external checks have passed.
 */
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fail = (msg) => {
  console.error(`reverse-runtime gate: ${msg}`);
  process.exit(1);
};

// Every document this gate reads is load-bearing: a malformed file must abort
// with a readable message instead of a bare SyntaxError.
function readJson(pathname) {
  try {
    return JSON.parse(readFileSync(pathname, "utf8"));
  } catch (error) {
    console.error(`reverse gate input is not valid JSON: ${pathname}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

const config = readJson(resolve(root, "agent-harness/reverse-runtime.json"));
const dockerfile = readFileSync(resolve(root, "deploy/Dockerfile.agent-reverse"), "utf8");
const envScript = readFileSync(resolve(root, "deploy/reverse-env.sh"), "utf8");
const schemaSql = readFileSync(resolve(root, "database/schema.sql"), "utf8");
const skillPath = resolve(root, config.skill?.path ?? "skills/deepsonar-rea-cli/SKILL.md");
if (!existsSync(skillPath)) fail(`skill missing: ${skillPath}`);
const skillBody = readFileSync(skillPath, "utf8");
const skillHash = `sha256:${createHash("sha256").update(skillBody).digest("hex")}`;

if (config.contract !== "deepsonar.runtime.contract/v1") fail("contract drift");
if (config.project_opt_in !== true) fail("must remain project_opt_in");
if (config.platforms?.join(",") !== "linux/amd64,linux/arm64") fail("must declare amd64+arm64");
if (config.toolsets?.reverse?.imageKey !== "deepsonar-reverse") fail("imageKey drift");
if (config.downloads?.ghidra?.version !== "12.2") fail("Ghidra pin drift");
if (config.downloads?.ghidra?.assets?.all?.sha256 !== "2c2cd776db3c1f6a097ba418922378ac3649cadd5e844a6f5f088ae628a7be67") {
  fail("Ghidra sha256 drift");
}
if (config.managed?.npm?.["rea-agents"]?.version !== "7.2.0") fail("rea-agents version drift");
if (config.managed?.npm?.["rea-agents"]?.releaseCommit !== "b945c9c83362fc49e12082378d09f77b2a386544") fail("rea-agents releaseCommit drift");
if (config.managed?.npm?.["rea-agents"]?.integrity !== "sha512-cI5q3PhNHIhvpKtY3tqkIDcdfo79S2gcM3xtzzkkz1YYqEyfk7uvu20niLCqvMqyS4Eel03cEfxzg3xj8Ku4pg==") {
  fail("rea-agents integrity drift");
}
if (config.skill?.content_hash !== skillHash) {
  fail(`skill content_hash drift: expected ${skillHash}, got ${config.skill?.content_hash}`);
}
if (!skillBody.includes("CLI-only") && !skillBody.includes("CLI-only：")) {
  // Chinese skill uses CLI-only marker
}
if (!skillBody.includes("deepsonar-reverse")) fail("skill must name deepsonar-reverse");
if (!skillBody.includes("MCP")) fail("skill must forbid MCP");
if (!skillBody.includes("binary.rea.cli")) fail("skill must reference binary.rea.cli");

for (const required of [
  "ARG BASE_IMAGE=deepsonar-base:local",
  "FROM ${BASE_IMAGE}",
  "REA_AGENTS_VERSION=7.2.0",
  "REA_AGENTS_RELEASE_COMMIT=b945c9c83362fc49e12082378d09f77b2a386544",
  "GHIDRA_VERSION=12.2",
  "2c2cd776db3c1f6a097ba418922378ac3649cadd5e844a6f5f088ae628a7be67",
  "eclipse-temurin:25-jdk@sha256:a3004be8af9de358fb952d3535a3c3475d16d32430b9dff29f91a6fb8f9c8677",
  "NODE_MIN_VERSION=22.23.4",
  "GHIDRA_INSTALL_DIR",
  "USER deepsonar",
  'io.deepsonar.image-key="deepsonar-reverse"',
  "materialize-runtime-manuals.mjs",
  "linux_x86_64",
  "linux_arm_64",
]) {
  if (!dockerfile.includes(required)) fail(`Dockerfile missing ${required}`);
}

if (!dockerfile.includes("npm view rea-agents@${REA_AGENTS_VERSION} dist.integrity")) {
  fail("Dockerfile must verify npm integrity");
}
if (!dockerfile.includes('--integrity "$rea_tarball" "$REA_AGENTS_INTEGRITY"')) {
  fail("Dockerfile must verify downloaded tarball integrity");
}
if (dockerfile.includes("MCP") && dockerfile.toLowerCase().includes("install mcp")) {
  fail("Dockerfile must not install MCP");
}
if (!envScript.includes("imageKey == \"deepsonar-reverse\"")) fail("reverse-env must check imageKey");
if (!envScript.includes("hopper") || !envScript.includes("ida64")) fail("reverse-env must forbid hopper/ida");

if (config.toolsets?.reverse?.maxSizeMiB !== 2800) fail("reverse maxSizeMiB must be provisional 2800 until first OCI docker save");
if (config.toolsets?.reverse?.job_resource_recommendation?.memory_mib !== 4096) {
  fail("reverse job memory recommendation must be 4096 MiB (amd64 peak ~3.5 GiB)");
}
const measurementsPath = resolve(root, config.measurements?.amd64 ?? "agent-harness/reverse-amd64-measurements.json");
if (!existsSync(measurementsPath)) fail(`amd64 measurements missing: ${measurementsPath}`);
const measurements = readJson(measurementsPath);
if (measurements.schema !== "deepsonar.reverse.amd64-measurements/v1") fail("measurements schema drift");
if (!Array.isArray(measurements.queries) || measurements.queries.length < 8) fail("measurements must list amd64 query timings");
if (measurements.image_size?.provisional_maxSizeMiB !== 2800) fail("measurements provisional_maxSizeMiB drift");
// Historical host measurements are not rewritten to pretend they measured OCI/arm64.
if (measurements.arm64?.status !== "pending") fail("historical amd64-only ledger must remain honest");
for (const path of [config.validation?.workflow, config.validation?.image_smoke, config.validation?.job_e2e,
  "agent-harness/reverse-ghidra-native.sh", "agent-harness/reverse-toolchain-check.mjs",
  "agent-harness/rea-runtime/package.json", "agent-harness/rea-runtime/package-lock.json"]) {
  if (!path || !existsSync(resolve(root, path))) fail(`missing native validation input: ${path}`);
}
if (config.managed.node.engines !== "^22.23.4 || ^24.22.1 || >=26.12.1") fail("Node engines drift");
if (config.toolsets.reverse.job_resource_recommendation.ghidra_headless_maxmem !== "1536m") fail("production heap limit drift");
const workflow = readFileSync(resolve(root, config.validation.workflow), "utf8");
for (const required of ["ubuntu-24.04-arm", "reverse-native-smoke.mjs", "pnpm ci:integration:rea-job", "if: ${{ always() }}"]) {
  if (!workflow.includes(required)) fail(`native workflow missing ${required}`);
}
if (workflow.includes("setup-qemu-action") || workflow.includes("packages: write")) fail("native PR gate must not use emulation or registry writes");
const seedLine = schemaSql.split("\n").find((line) => line.trimStart().startsWith("('deepsonar-reverse',"));
if (!seedLine) fail("schema.sql must seed deepsonar-reverse (PR3 project opt-in catalog)");
if (!/'official',\s*true,\s*true,\s*true\),?$/.test(seedLine)) fail("deepsonar-reverse seed must be official + project_opt_in + enabled");
if (!existsSync(resolve(root, "agent-harness/fixtures/reverse-sample/sample.c"))) {
  fail("public reverse sample source missing");
}

const registry = readJson(resolve(root, "deploy/runtime-image-registry.json"));
const reverseImage = registry.images?.find((image) => image.image_key === "deepsonar-reverse");
if (!reverseImage) fail("registry must include deepsonar-reverse");
if (reverseImage.project_opt_in !== true) fail("registry reverse must stay project_opt_in");
if (!Array.isArray(reverseImage.versions) || reverseImage.versions.length < 1) {
  fail("registry reverse must contain at least one published version");
}
const publishedVersion = registry.platform?.version;
if (typeof publishedVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(publishedVersion)) {
  fail("registry must identify a published platform version");
}
// Runtime versions are their own axis (docs/RELEASE_RUNTIME_IMAGES.md): a reused
// build keeps the version that first produced its digest, because relabelling it
// would let unchanged content satisfy a newer minimum-runtime floor. The gate
// therefore pins artifact identity, which is what admission actually resolves.
const floor = registry.min_runtime_image?.version;
if (typeof floor !== "string" || !/^\d+\.\d+\.\d+$/.test(floor)) fail("registry must declare min_runtime_image.version");
const versionParts = (value) => String(value).split(".").map((part) => Number(part));
const compareVersion = (left, right) => {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < 3; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
};
// Same selection the Scheduler uses for bulk pulls: newest label wins.
const reverseVersion = [...reverseImage.versions].sort((left, right) => compareVersion(right.version, left.version))[0];
if (!/^\d+\.\d+\.\d+$/.test(String(reverseVersion.version))) fail("registry reverse version must be a stable X.Y.Z identity");
if (compareVersion(reverseVersion.version, floor) < 0) {
  fail(`registry reverse version ${reverseVersion.version} is below the minimum runtime floor ${floor}`);
}
const reverseDigest = reverseVersion.digest;
if (typeof reverseDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(reverseDigest)) {
  fail("reverse version must use a canonical immutable digest");
}
if ((reverseVersion.platforms || []).join(",") !== "linux/amd64,linux/arm64") fail("reverse platforms must be amd64+arm64");
for (const channel of ["github", "dockerhub", "aliyun-acr"]) {
  const evidence = reverseVersion.registry_evidence?.[channel];
  if (!evidence?.available) fail(`${channel} evidence must be available`);
  if (evidence.inspect_digest !== reverseDigest) fail(`${channel} inspect_digest must match canonical digest`);
}

console.log("reverse-runtime static gate passed (measurements ledger + schema seed present; native/Job CI wired; this check does not execute OCI)");
