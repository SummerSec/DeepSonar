import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assertPlatformManifest } from "./generate-runtime-image-registry.mjs";
import { inspectRuntimePlatformDigests, samePlatformDigests } from "./runtime-platform-manifests.mjs";

export function verifyPlatformRelease(catalog, inspectManifest) {
  const platform = assertPlatformManifest(catalog.platform, catalog.platform_version);
  for (const [key, image] of Object.entries(platform.images)) {
    for (const [channel, ref] of Object.entries(image.registry_refs)) {
      const actual = inspectRuntimePlatformDigests(ref, image.platforms, inspectManifest);
      if (!samePlatformDigests(actual, image.child_digests)) throw new Error(`${key} ${channel} platform payload mismatch`);
    }
  }
}

function assertValidImageManifest(manifest, ref) {
  if (!manifest || typeof manifest !== "object") {
    throw new Error(`OpenSandbox manifest unavailable for ${ref}`);
  }
  const hasIndex = Array.isArray(manifest.manifests) && manifest.manifests.length > 0;
  const hasSingle = typeof manifest.config?.digest === "string" && Array.isArray(manifest.layers);
  if (!hasIndex && !hasSingle) {
    throw new Error(`OpenSandbox manifest invalid for ${ref}`);
  }
}

export async function verifyOpenSandboxReleaseImagesAsync(refs, inspectManifest) {
  const list = Array.isArray(refs)
    ? refs
    : [refs?.serverImage, refs?.execdImage, refs?.egressImage].filter(Boolean);
  if (list.length === 0) return [];
  const checked = [];
  for (const ref of new Set(list)) {
    if (typeof ref !== "string" || !/^[^@\s]+@sha256:[0-9a-f]{64}$/.test(ref)) {
      throw new Error(`OpenSandbox image ref must be an immutable digest: ${String(ref)}`);
    }
    const manifest = await inspectManifest(ref);
    assertValidImageManifest(manifest, ref);
    checked.push(ref);
  }
  return checked;
}

/**
 * Async twin of verifyPlatformRelease for hosts without docker buildx (#845).
 * Same platform/child-digest checks; only the manifest source differs.
 * Optionally verifies OpenSandbox dependency image manifests when supplied (#1977).
 */
export async function verifyPlatformReleaseAsync(catalog, inspectManifest, options = {}) {
  const platform = assertPlatformManifest(catalog.platform, catalog.platform_version);
  for (const [key, image] of Object.entries(platform.images)) {
    for (const [channel, ref] of Object.entries(image.registry_refs)) {
      const actual = await inspectManifest(ref, image.platforms);
      if (!samePlatformDigests(actual, image.child_digests)) throw new Error(`${key} ${channel} platform payload mismatch`);
    }
  }
  const openSandboxRefs = options.openSandboxRefs ?? catalog.opensandbox_images;
  if (openSandboxRefs) {
    await verifyOpenSandboxReleaseImagesAsync(
      openSandboxRefs,
      options.inspectOpenSandboxManifest ?? inspectManifest,
    );
  }
}

export function platformEnvExample(catalog, contents) {
  const platform = assertPlatformManifest(catalog.platform, catalog.platform_version);
  const assignmentPattern = (name) => new RegExp(`^[ \t]*(?:export[ \t]+)?${name}(?:[ \t]*[=:]|[ \t]*$)`, "gm");
  if (assignmentPattern("DEEPSONAR_IMAGE_TAG").test(contents)) throw new Error("obsolete image tag variable in deployment example");
  const values = { DEEPSONAR_VERSION: platform.version };
  for (const key of Object.keys(platform.images)) values[`DEEPSONAR_${key.replaceAll("-", "_").toUpperCase()}_IMAGE`] = undefined;
  for (const name of Object.keys(values)) {
    const pattern = new RegExp(`^${name}=([^\\r\\n]*)$`, "gm");
    const declarations = [...contents.matchAll(assignmentPattern(name))];
    const canonical = [...contents.matchAll(pattern)];
    if (declarations.length !== 1 || canonical.length !== 1) throw new Error(`expected exactly one canonical ${name} assignment`);
    if (name !== "DEEPSONAR_VERSION") {
      const key = name.slice("DEEPSONAR_".length, -"_IMAGE".length).toLowerCase().replaceAll("_", "-");
      const current = canonical[0][1];
      if (!/^[^@\s]+@sha256:[0-9a-f]{64}$/.test(current)) throw new Error(`${name} must contain an immutable image reference`);
      const repository = current.slice(0, current.indexOf("@"));
      const matches = Object.values(platform.images[key].registry_refs).filter(ref => ref.slice(0, ref.indexOf("@")) === repository);
      if (matches.length !== 1) throw new Error(`${name} current registry channel is unavailable or does not match the release`);
      values[name] = matches[0];
    }
    contents = contents.replace(pattern, `${name}=${values[name]}`);
  }
  return contents;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [mode, catalogPath, envPath] = process.argv.slice(2);
  const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  if (mode === "--check") verifyPlatformRelease(catalog);
  else if (mode === "--write-env" && envPath) writeFileSync(envPath, platformEnvExample(catalog, readFileSync(envPath, "utf8")));
  else throw new Error("usage: --check <catalog> | --write-env <catalog> <env-example>");
}
