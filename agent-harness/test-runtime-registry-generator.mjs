import assert from "node:assert/strict";
import { assertPlatformManifest, versionsForUnchangedDigest } from "./generate-runtime-image-registry.mjs";
import { verifyPlatformRelease, platformEnvExample } from "./check-platform-release.mjs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const generator = path.join(root, "agent-harness", "generate-runtime-image-registry.mjs");
// Fail with a readable message instead of a bare SyntaxError: this fixture is the
// baseline the generator is compared against, so a malformed catalog must abort.
function readJson(pathname) {
  try {
    return JSON.parse(readFileSync(pathname, "utf8"));
  } catch (error) {
    console.error(`test fixture is not valid JSON: ${pathname}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

const template = readJson(path.join(root, "deploy", "runtime-image-registry.json"));
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "deepsonar-runtime-registry-v2-"));
const descriptorDir = path.join(tempRoot, "descriptors");
const outputPath = path.join(tempRoot, "runtime-image-registry.json");
const digest = `sha256:${"a".repeat(64)}`;
const manualSha256 = "c".repeat(64);
const manual = {
  contract: "deepsonar.runtime.manuals/v1",
  path: "/opt/deepsonar/manuals/index.json",
  version: "2026.09.17",
  sha256: manualSha256,
  count: 12,
};
const channels = {
  github: `ghcr.io/summersec/deepsonar-base@${digest}`,
  dockerhub: `docker.io/sumsec/deepsonar-base@${digest}`,
  "aliyun-acr": `crpi-6s5wwv0nhl6dq1l0.cn-hangzhou.personal.cr.aliyuncs.com/summersec/deepsonar-base@${digest}`,
};

function recordFor(imageKey, channel, available = true) {
  if (!available) return { available: false, provenance: "unavailable", reason: "credentials_missing" };
  const ref = channels[channel].replace("deepsonar-base", imageKey);
  return { available: true, ref, inspect_digest: digest, provenance: channel === "github" ? "build-push+inspect" : "cross-registry-copy+inspect" };
}

function writeDescriptors({ optional = "all", mutate } = {}) {
  mkdirSync(descriptorDir, { recursive: true });
  for (const [index, image] of template.images.entries()) {
    const imageKey = image.image_key;
    const records = { github: recordFor(imageKey, "github") };
    if (optional === "all") {
      records.dockerhub = recordFor(imageKey, "dockerhub");
      records["aliyun-acr"] = recordFor(imageKey, "aliyun-acr");
    } else if (optional === "unavailable") {
      records.dockerhub = recordFor(imageKey, "dockerhub", false);
      records["aliyun-acr"] = recordFor(imageKey, "aliyun-acr", false);
    }
    const descriptor = {
      image_key: imageKey,
      version: "0.1.0",
      digest,
      platforms: ["linux/amd64", "linux/arm64"],
      size_bytes: 100 + index,
      platform_size_bytes: { "linux/amd64": 100 + index, "linux/arm64": 120 + index },
      tools: [{ name: "git", version: "2.39.5", capabilities: ["source-control"] }],
      manual: { ...manual },
      registry_records: records,
    };
    mutate?.(descriptor, imageKey);
    writeFileSync(path.join(descriptorDir, `${imageKey.replace("deepsonar-", "")}.json`), `${JSON.stringify(descriptor)}\n`);
  }
}

function runGenerator(env = {}) {
  for (const key of ["scheduler", "web", "image-admission"]) {
    const imageKey = `deepsonar-${key}`;
    writeFileSync(path.join(descriptorDir, `${key}.json`), JSON.stringify({
      image_key: imageKey, version: (env.VERSION ?? "0.1.0").replace(/^v/, ""), digest,
      platforms: ["linux/amd64", "linux/arm64"],
      platform_digests: { "linux/amd64": digest, "linux/arm64": `sha256:${"b".repeat(64)}` },
      registry_records: Object.fromEntries(Object.keys(channels).map(channel => [channel, recordFor(imageKey, channel)])),
    }));
  }
  return execFileSync(process.execPath, [generator, descriptorDir, outputPath], {
    env: { ...process.env, VERSION: "0.1.0", PLATFORM_RELEASE_COMMIT: "a".repeat(40), ...env },
    stdio: "pipe",
  });
}

try {
  // All three destinations are actual inspected refs and are consolidated
  // into one canonical multi-platform v2 version.
  writeDescriptors();
  runGenerator();
  const generated = JSON.parse(readFileSync(outputPath, "utf8"));
  assert.equal(generated.schema, "deepsonar.registry/v2");
  assert.equal(generated.schema_version, 2);
  for (const image of generated.images) {
    assert.equal(image.versions.length, 1);
    const version = image.versions[0];
    assert.deepEqual(version.platforms, ["linux/amd64", "linux/arm64"]);
    assert.equal(version.digest, digest);
    assert.equal(version.registry_refs.github, `ghcr.io/summersec/${image.image_key}@${digest}`);
    assert.equal(version.registry_refs.dockerhub, `docker.io/sumsec/${image.image_key}@${digest}`);
    assert.match(version.registry_refs["aliyun-acr"], /^crpi-6s5wwv0nhl6dq1l0\.cn-hangzhou\.personal\.cr\.aliyuncs\.com\/summersec\//);
    assert.equal(version.image_ref, version.registry_refs.github);
    assert.equal(version.registry_evidence.github.inspect_digest, digest);
    assert.deepEqual(version.tools, [{ name: "git", version: "2.39.5", capabilities: ["source-control"] }]);
    assert.deepEqual(version.manual, manual);
  }
  execFileSync(process.execPath, [generator, "--check", outputPath], { stdio: "pipe" });
  assert.equal(generated.platform_version, "0.1.0");
  assert.equal(generated.min_runtime_image.version, "0.2.7");

  // Every descriptor carries all three channel outcomes. Missing optional
  // credentials are explicit unavailable records, never silent omission.
  writeDescriptors({ optional: "unavailable" });
  runGenerator();
  const unavailable = JSON.parse(readFileSync(outputPath, "utf8"));
  for (const image of unavailable.images) {
    const version = image.versions[0];
    assert.equal(version.registry_evidence.dockerhub.available, false);
    assert.equal(version.registry_evidence.dockerhub.provenance, "unavailable");
    assert.equal(version.registry_evidence["aliyun-acr"].available, false);
    assert.equal(version.registry_refs.dockerhub, undefined);
  }

  const assertGenerationFails = (message, mutate) => {
    writeDescriptors({ mutate });
    assert.throws(() => runGenerator(), message);
  };
  assertGenerationFails(/inspect_digest.*canonical|digest/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") descriptor.registry_records.dockerhub = {
      available: true,
      ref: `docker.io/sumsec/${imageKey}@${"b".repeat(64)}`,
      inspect_digest: `sha256:${"b".repeat(64)}`,
      provenance: "cross-registry-copy+inspect",
    };
  });
  assertGenerationFails(/inspect|evidence|registry_records/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") descriptor.registry_records.dockerhub = {
      available: true,
      ref: `docker.io/sumsec/${imageKey}@${digest}`,
      provenance: "cross-registry-copy",
    };
  });
  assertGenerationFails(/unknown channel|未知 channel/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") descriptor.registry_records.evil = {
      available: true,
      ref: `docker.io/summersec/${imageKey}@${digest}`,
      inspect_digest: digest,
      provenance: "cross-registry-copy+inspect",
    };
  });
  assertGenerationFails(/server-owned dockerhub host\/namespace/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") {
      descriptor.registry_records.dockerhub.ref = `docker.io/summersec/${imageKey}@${digest}`;
    }
  });

  assertGenerationFails(/provenance/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") descriptor.registry_records.dockerhub.provenance = "build-push+inspect";
  });
  assertGenerationFails(/reason/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") descriptor.registry_records.dockerhub = { available: false, provenance: "unavailable", reason: "credentials missing" };
  });
  assertGenerationFails(/must include.*evidence|registry_records/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") delete descriptor.registry_records.dockerhub;
  });
  assertGenerationFails(/unknown fields/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") descriptor.untrusted_extra = true;
  });
  assertGenerationFails(/manual/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") delete descriptor.manual;
  });
  assertGenerationFails(/manual sha256/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") descriptor.manual.sha256 = "invalid";
  });
  assertGenerationFails(/tools/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") descriptor.tools = [];
  });
  assertGenerationFails(/tools/i, (descriptor, imageKey) => {
    if (imageKey === "deepsonar-base") descriptor.tools = [{ name: "git", version: "2.39.5", extra: true }];
  });

  const assertRegistryCheckFails = (message, mutate) => {
    writeDescriptors();
    runGenerator();
    const candidate = JSON.parse(readFileSync(outputPath, "utf8"));
    mutate(candidate);
    writeFileSync(outputPath, `${JSON.stringify(candidate)}\n`);
    assert.throws(() => execFileSync(process.execPath, [generator, "--check", outputPath], { stdio: "pipe" }), message);
  };
  assertRegistryCheckFails(/unknown fields/i, (candidate) => { candidate.untrusted_extra = true; });
  assertRegistryCheckFails(/unknown fields/i, (candidate) => { candidate.images[0].untrusted_extra = true; });
  assertRegistryCheckFails(/unknown fields/i, (candidate) => { candidate.images[0].versions[0].untrusted_extra = true; });
  assertRegistryCheckFails(/manual path/i, (candidate) => { candidate.images[0].versions[0].manual.path = "/tmp/index.json"; });
  assertRegistryCheckFails(/unknown fields/i, (candidate) => { candidate.images[0].versions[0].registry_evidence.github.untrusted_extra = true; });
  assertRegistryCheckFails(/registry_evidence|provenance/i, (candidate) => { candidate.images[0].versions[0].registry_evidence.github.provenance = "cross-registry-copy+inspect"; });
  assertRegistryCheckFails(/registry_evidence|unavailable|reason/i, (candidate) => { candidate.images[0].versions[0].registry_evidence.dockerhub.reason = "credentials missing"; });
  assertRegistryCheckFails(/exactly the official image keys/i, (candidate) => { candidate.images.pop(); });
  assertRegistryCheckFails(/unavailable evidence cannot coexist|registry_evidence/i, (candidate) => {
    const version = candidate.images[0].versions[0];
    version.registry_evidence.dockerhub = { available: false, provenance: "unavailable", reason: "credentials_missing" };
  });

  // --check accepts a historical v1 catalog only when offline manuals are present.
  const v1Path = path.join(tempRoot, "legacy-v1.json");
  writeFileSync(v1Path, JSON.stringify({
    schema: "deepsonar.registry/v1",
    images: template.images.map((image) => ({
      ...image,
      versions: [{ version: "0.1.0-linux-amd64", image_ref: `ghcr.io/summersec/${image.image_key}@${digest}`, platforms: ["linux/amd64"], size_bytes: 42, manual: { ...manual } }],
    })),
  }));
  execFileSync(process.execPath, [generator, "--check", v1Path], { stdio: "pipe" });
  const v1MissingManualPath = path.join(tempRoot, "legacy-v1-missing-manual.json");
  writeFileSync(v1MissingManualPath, JSON.stringify({
    schema: "deepsonar.registry/v1",
    images: template.images.map((image) => ({
      ...image,
      versions: [{ version: "0.1.0-linux-amd64", image_ref: `ghcr.io/summersec/${image.image_key}@${digest}`, platforms: ["linux/amd64"], size_bytes: 42 }],
    })),
  }));
  assert.throws(() => execFileSync(process.execPath, [generator, "--check", v1MissingManualPath], { stdio: "pipe" }), /manual/i);

  const duplicateV1Path = path.join(tempRoot, "legacy-v1-duplicate.json");
  const duplicateImages = JSON.parse(readFileSync(v1Path, "utf8"));
  duplicateImages.images[1].versions[0].image_ref = duplicateImages.images[0].versions[0].image_ref;
  writeFileSync(duplicateV1Path, JSON.stringify(duplicateImages));
  assert.throws(() => execFileSync(process.execPath, [generator, "--check", duplicateV1Path], { stdio: "pipe" }), /duplicate/i);
  const duplicateAliasPath = path.join(tempRoot, "legacy-v1-overlap.json");
  const duplicateAlias = JSON.parse(readFileSync(v1Path, "utf8"));
  duplicateAlias.images[0].versions.push({ version: "0.1.1-linux-amd64", image_ref: duplicateAlias.images[0].versions[0].image_ref, platforms: ["linux/amd64"], size_bytes: 42, manual: { ...manual } });
  writeFileSync(duplicateAliasPath, JSON.stringify(duplicateAlias));
  assert.throws(() => execFileSync(process.execPath, [generator, "--check", duplicateAliasPath], { stdio: "pipe" }), /duplicate/i);
  const duplicateMissingPlatformPath = path.join(tempRoot, "legacy-v1-missing-platform.json");
  const duplicateMissingPlatform = JSON.parse(readFileSync(v1Path, "utf8"));
  duplicateMissingPlatform.images[0].versions.push({ version: "0.1.1", image_ref: duplicateMissingPlatform.images[0].versions[0].image_ref, manual: { ...manual } });
  writeFileSync(duplicateMissingPlatformPath, JSON.stringify(duplicateMissingPlatform));
  assert.throws(() => execFileSync(process.execPath, [generator, "--check", duplicateMissingPlatformPath], { stdio: "pipe" }), /duplicate/i);

  // Unchanged digest reuses the previous version row; only changed products bump.
  const previousPath = path.join(tempRoot, "previous-registry.json");
  writeDescriptors();
  runGenerator({ VERSION: "0.1.0" });
  const first = JSON.parse(readFileSync(outputPath, "utf8"));
  const historicalWithoutManual = structuredClone(first);
  for (const image of historicalWithoutManual.images) delete image.versions[0].manual;
  writeFileSync(previousPath, `${JSON.stringify(historicalWithoutManual, null, 2)}\n`);
  runGenerator({ VERSION: "0.2.0", PREVIOUS_REGISTRY: previousPath });
  const reused = JSON.parse(readFileSync(outputPath, "utf8"));
  assert.equal(reused.platform_version, "0.2.0");
  for (const image of reused.images) {
    assert.equal(image.versions.length, 1);
    assert.equal(image.versions[0].version, "0.1.0");
    assert.equal(image.versions[0].digest, digest);
    assert.deepEqual(image.versions[0].manual, manual);
  }
  const changedDigest = `sha256:${"b".repeat(64)}`;
  writeDescriptors({
    mutate(descriptor, imageKey) {
      if (imageKey !== "deepsonar-base") return;
      descriptor.digest = changedDigest;
      for (const channel of Object.keys(descriptor.registry_records)) {
        const record = descriptor.registry_records[channel];
        if (!record.available) continue;
        record.inspect_digest = changedDigest;
        record.ref = record.ref.replace(digest, changedDigest);
      }
    },
  });
  runGenerator({ VERSION: "0.2.0", PREVIOUS_REGISTRY: previousPath });
  const mixed = JSON.parse(readFileSync(outputPath, "utf8"));
  const byKey = Object.fromEntries(mixed.images.map((image) => [image.image_key, image.versions[0]]));
  assert.equal(byKey["deepsonar-base"].version, "0.2.0");
  assert.equal(byKey["deepsonar-base"].digest, changedDigest);
  assert.equal(byKey["deepsonar-audit"].version, "0.1.0");
  assert.equal(byKey["deepsonar-audit"].digest, digest);
  const workflow = readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8");
  assert.ok(!workflow.includes("DEEPSONAR_IMAGE_TAG"));
  assert.ok(workflow.indexOf("check-platform-release.mjs --check") < workflow.indexOf("准备 v2 Release asset"));
  assert.ok(workflow.includes('export PLATFORM_RELEASE_COMMIT="$(git rev-parse HEAD)"'));
  // #893: the writeback shell moved into a shared script so the resume entry can reuse
  // it; the invariants follow the code instead of a specific workflow file.
  const writebackScript = readFileSync(path.join(root, "agent-harness/release-writeback.sh"), "utf8");
  assert.ok(workflow.includes("agent-harness/release-writeback.sh"));
  assert.ok(writebackScript.includes('git show "origin/${DEFAULT_BRANCH}:$env_file" > "$tmp_env"'));
  assert.ok(writebackScript.includes('check-platform-release.mjs --write-env'));
  const platform = mixed.platform;
  assert.equal(platform.version, "0.2.0");
  assert.equal(platform.commit_sha, "a".repeat(40));
  assert.ok(platform.schema_version > 0);
  const inspect = () => ({ manifests: Object.entries(platform.images.scheduler.child_digests).map(([arch, digest]) => ({
    mediaType: "application/vnd.oci.image.manifest.v1+json", digest,
    platform: { os: "linux", architecture: arch.split("/")[1] },
  })) });
  let inspections = 0;
  verifyPlatformRelease(mixed, () => { inspections++; return inspect(); });
  assert.equal(inspections, 9, "all three channels of all three platform images must be inspected");
  assert.throws(() => verifyPlatformRelease(mixed, () => { const value = inspect(); value.manifests[0].digest = `sha256:${"f".repeat(64)}`; return value; }), /payload mismatch/);
  for (const mutate of [
    value => { delete value.images.web; },
    value => { value.version = "9.0.0"; },
    value => { value.commit_sha = "not-a-commit"; },
    value => { value.commit_sha = 1234567; },
    value => { value.changelog_url = "https://github.com/SummerSec/DeepSonar/blob/has space"; },
    value => { value.schema_version = 0; },
    value => { delete value.images.web.child_digests["linux/arm64"]; },
    value => { value.images.web.registry_refs.github = channels.github; },
    value => { value.images.web.registry_evidence.github.inspect_digest = `sha256:${"f".repeat(64)}`; },
    value => { value.images.web.extra = true; },
  ]) {
    const invalid = structuredClone(platform); mutate(invalid);
    assert.throws(() => assertPlatformManifest(invalid, mixed.platform_version));
    const invalidPath = path.join(tempRoot, "invalid-platform.json");
    writeFileSync(invalidPath, JSON.stringify({ ...mixed, platform: invalid }));
    assert.throws(() => execFileSync(process.execPath, [generator, "--check", invalidPath], { stdio: "pipe" }));
  }
  const example = "# preserve\nDEEPSONAR_VERSION=old\n" + Object.entries(platform.images).map(([key, image]) =>
    `DEEPSONAR_${key.replaceAll("-", "_").toUpperCase()}_IMAGE=${image.registry_refs["aliyun-acr"]}\n`).join("") + "UNRELATED=keep\n";
  const updated = platformEnvExample(mixed, example);
  assert.ok(platformEnvExample(mixed, example.replaceAll("\n", "\r\n")).includes("DEEPSONAR_VERSION=0.2.0"));
  assert.ok(updated.includes(`DEEPSONAR_WEB_IMAGE=${platform.images.web.registry_refs["aliyun-acr"]}`));
  assert.ok(updated.includes("UNRELATED=keep"));
  for (const channel of ["github", "dockerhub", "aliyun-acr"]) {
    const input = example.replace(platform.images.web.registry_refs["aliyun-acr"], platform.images.web.registry_refs[channel].replace(digest, `sha256:${"f".repeat(64)}`));
    assert.ok(platformEnvExample(mixed, input).includes(`DEEPSONAR_WEB_IMAGE=${platform.images.web.registry_refs[channel]}`));
  }
  assert.throws(() => platformEnvExample(mixed, example.replace("/summersec/deepsonar-web@", "/other/deepsonar-web@")), /channel is unavailable/);
  const noAcr = structuredClone(mixed);
  delete noAcr.platform.images.web.registry_refs["aliyun-acr"];
  noAcr.platform.images.web.registry_evidence["aliyun-acr"] = { available: false, provenance: "unavailable", reason: "credentials_missing" };
  assert.throws(() => platformEnvExample(noAcr, example), /channel is unavailable/);
  for (const declaration of ["DEEPSONAR_WEB_IMAGE=duplicate", "export DEEPSONAR_WEB_IMAGE=duplicate", "  DEEPSONAR_WEB_IMAGE = duplicate", "DEEPSONAR_WEB_IMAGE: duplicate", "DEEPSONAR_WEB_IMAGE", "export DEEPSONAR_VERSION: duplicate"]) {
    assert.throws(() => platformEnvExample(mixed, example + declaration + "\n"), /exactly one canonical/);
  }
  for (const declaration of ["DEEPSONAR_IMAGE_TAG=old", "export DEEPSONAR_IMAGE_TAG=old", "  DEEPSONAR_IMAGE_TAG : old", "DEEPSONAR_IMAGE_TAG"]) {
    assert.throws(() => platformEnvExample(mixed, example + declaration + "\n"), /obsolete/);
  }
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

// A reused build keeps the version that first produced its digest. Relabelling it
// at release time would let unchanged content satisfy a newer minimum-runtime
// floor, so the runtime version axis stays independent of the platform version.
{
  const digest = `sha256:${"a".repeat(64)}`;
  const previous = [{ version: "0.6.4", digest, platforms: ["linux/amd64", "linux/arm64"],
    registry_refs: { github: `ghcr.io/summersec/deepsonar-reverse@${digest}` } }];
  const next = { version: "0.6.6", digest, platforms: ["linux/amd64", "linux/arm64"] };
  const reused = versionsForUnchangedDigest(previous, next);
  assert.equal(reused.length, 1, "one entry per digest: reuse must not append a duplicate");
  assert.equal(reused[0].version, "0.6.4", "a reused digest keeps the version that built it, even for reverse");
  assert.equal(reused[0].digest, digest);
  const freshDigest = `sha256:${"b".repeat(64)}`;
  const replaced = versionsForUnchangedDigest(previous, { ...next, digest: freshDigest });
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].digest, freshDigest);
  assert.equal(replaced[0].version, "0.6.6", "a fresh digest carries the new release version");

  // 未变摘要自动补齐缺失的 tools 与 tools_manifest_sha256，遇到冲突时按 fail closed 拒绝。
  const toolsShaA = "1".repeat(64);
  const toolsShaB = "2".repeat(64);
  const toolsA = [{ name: "curl", version: "8.18.0-2", capabilities: ["http-client"] }];
  const toolsB = [{ name: "curl", version: "bundled", capabilities: ["http-client"] }];
  const backfilled = versionsForUnchangedDigest(previous, {
    ...next,
    tools_manifest_sha256: toolsShaA,
    tools: toolsA,
  });
  assert.equal(backfilled.length, 1);
  assert.equal(backfilled[0].version, "0.6.4", "backfill keeps the original version for an unchanged digest");
  assert.equal(backfilled[0].tools_manifest_sha256, toolsShaA);
  assert.deepEqual(backfilled[0].tools, toolsA);

  const unchanged = versionsForUnchangedDigest(backfilled, {
    ...next,
    tools_manifest_sha256: toolsShaA,
    tools: structuredClone(toolsA),
  });
  assert.equal(unchanged, backfilled, "matching tools and tools_manifest_sha256 keep previous versions array intact");

  const shaOnlyBackfilled = versionsForUnchangedDigest(
    [{ ...previous[0], tools: toolsA }],
    { ...next, tools_manifest_sha256: toolsShaA, tools: structuredClone(toolsA) },
  );
  assert.equal(shaOnlyBackfilled[0].tools_manifest_sha256, toolsShaA);
  assert.deepEqual(shaOnlyBackfilled[0].tools, toolsA);

  assert.throws(
    () => versionsForUnchangedDigest(backfilled, { ...next, tools_manifest_sha256: toolsShaA, tools: toolsB }),
    /conflicting runtime tools metadata/,
  );
  assert.throws(
    () => versionsForUnchangedDigest(backfilled, { ...next, tools_manifest_sha256: toolsShaB, tools: toolsA }),
    /conflicting tools_manifest_sha256 metadata/,
  );
}

console.log("runtime registry generator v2 descriptors, optional channels, strict evidence and v1 check passed");
