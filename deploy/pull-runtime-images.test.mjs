import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const deployDir = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(deployDir, "pull-runtime-images.sh");
const bundledRegistryPath = join(deployDir, "runtime-image-registry.json");

const FAKE_DOCKER = `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_LOG"
exit 0
`;

const DIGEST_A = "sha256:" + "a".repeat(64);
const DIGEST_B = "sha256:" + "b".repeat(64);
const DIGEST_C = "sha256:" + "c".repeat(64);

function hostPlatform() {
  if (process.arch === "x64") return "linux/amd64";
  if (process.arch === "arm64") return "linux/arm64";
  return null;
}

function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "ds-pull-runtime-images-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), FAKE_DOCKER, { mode: 0o755 });
  const log = join(root, "docker.log");
  return {
    root,
    bin,
    log,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function runPull(sandbox, registryPath, extraEnv = {}) {
  const env = {
    ...process.env,
    PATH: `${sandbox.bin}:${process.env.PATH}`,
    DOCKER_LOG: sandbox.log,
    ...extraEnv,
  };
  if (!("DEEPSONAR_RUNTIME_REGISTRY_CHANNEL" in extraEnv)) {
    delete env.DEEPSONAR_RUNTIME_REGISTRY_CHANNEL;
  }
  const result = spawnSync("bash", [scriptPath, "--file", registryPath], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  const pulls = existsSync(sandbox.log)
    ? readFileSync(sandbox.log, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.startsWith("pull "))
        .map((line) => line.slice(5))
    : [];
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    pulls,
  };
}

function extractDiagnostic(stderr) {
  const match = stderr.match(
    /^\[pull-runtime-images\] manifest=.* platform\.version=(\S+) agent_versions=(\S+)$/m,
  );
  assert.ok(match, `expected [pull-runtime-images] diagnostic line in stderr, got:\n${stderr}`);
  return { platformVersion: match[1], agentVersions: match[2] };
}

function expectedAgentVersionsFrom(registry) {
  const versions = [
    ...new Set(
      registry.images
        .flatMap((image) =>
          Array.isArray(image?.versions) ? image.versions.map((version) => version?.version) : [],
        )
        .filter(Boolean),
    ),
  ].sort();
  return versions.join(",") || "none";
}

function unixTest(title, fn) {
  test(title, (t) => {
    if (process.platform === "win32") return t.skip("Unix sh fake docker fixture is not applicable on win32");
    return fn(t);
  });
}

unixTest("logs deduplicated sorted agent_versions from nested image.versions[].version in v2 manifest", () => {
  const sandbox = makeSandbox();
  try {
    const manifestPath = join(sandbox.root, "registry.json");
    const manifest = {
      schema: "deepsonar.registry/v2",
      selected_channel: "github",
      platform: { version: "0.11.2" },
      images: [
        {
          image_key: "deepsonar-base",
          versions: [
            {
              version: "0.11.1",
              digest: DIGEST_B,
              platforms: ["linux/amd64", "linux/arm64"],
              registry_refs: { github: `ghcr.io/summersec/deepsonar-base@${DIGEST_B}` },
            },
            {
              version: "0.10.0",
              digest: DIGEST_A,
              platforms: ["linux/amd64", "linux/arm64"],
              registry_refs: { github: `ghcr.io/summersec/deepsonar-base@${DIGEST_A}` },
            },
          ],
        },
        {
          image_key: "deepsonar-kali",
          versions: [
            {
              version: "0.11.1",
              digest: DIGEST_C,
              platforms: ["linux/amd64", "linux/arm64"],
              registry_refs: { github: `ghcr.io/summersec/deepsonar-kali@${DIGEST_C}` },
            },
          ],
        },
      ],
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const res = runPull(sandbox, manifestPath);
    assert.equal(res.status, 0, res.stderr);
    const diag = extractDiagnostic(res.stderr);
    assert.equal(diag.platformVersion, "0.11.2");
    assert.equal(diag.agentVersions, "0.10.0,0.11.1");
    assert.deepEqual(res.pulls, [
      `ghcr.io/summersec/deepsonar-base@${DIGEST_B}`,
      `ghcr.io/summersec/deepsonar-kali@${DIGEST_C}`,
    ]);
  } finally {
    sandbox.cleanup();
  }
});

unixTest("logs agent_versions=none when nested image.versions arrays are empty", () => {
  const sandbox = makeSandbox();
  try {
    const manifestPath = join(sandbox.root, "registry-empty.json");
    const manifest = {
      schema: "deepsonar.registry/v2",
      selected_channel: "github",
      platform: { version: "0.11.2" },
      images: [
        { image_key: "deepsonar-base", versions: [] },
        { image_key: "deepsonar-kali", versions: [] },
      ],
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const res = runPull(sandbox, manifestPath);
    assert.equal(res.status, 0, res.stderr);
    const diag = extractDiagnostic(res.stderr);
    assert.equal(diag.platformVersion, "0.11.2");
    assert.equal(diag.agentVersions, "none");
    assert.deepEqual(res.pulls, []);
  } finally {
    sandbox.cleanup();
  }
});

unixTest("reads real bundled runtime-image-registry.json and logs exact nested agent_versions", (t) => {
  const platform = hostPlatform();
  if (!platform) return t.skip(`unsupported host architecture: ${process.arch}`);
  const sandbox = makeSandbox();
  try {
    const bundled = JSON.parse(readFileSync(bundledRegistryPath, "utf8"));
    // Single-arch opt-in images (e.g. deepsonar-chrome-asan on linux/amd64) fail closed on other architectures.
    const compatibleImages = bundled.images.filter(
      (image) =>
        !Array.isArray(image.versions) ||
        image.versions.length === 0 ||
        image.versions.some((version) => Array.isArray(version.platforms) && version.platforms.includes(platform)),
    );
    const filteredManifest = { ...bundled, images: compatibleImages };
    const manifestPath = join(sandbox.root, "bundled-host-platform.json");
    writeFileSync(manifestPath, JSON.stringify(filteredManifest));

    const expectedVersions = expectedAgentVersionsFrom(filteredManifest);
    assert.notEqual(expectedVersions, "none", "expected bundled registry to declare nested versions");

    const res = runPull(sandbox, manifestPath);
    assert.equal(res.status, 0, res.stderr);
    const diag = extractDiagnostic(res.stderr);
    assert.equal(diag.platformVersion, bundled.platform?.version ?? "unknown");
    assert.equal(diag.agentVersions, expectedVersions);
    assert.ok(res.pulls.length > 0, "expected at least one docker pull for bundled registry");
  } finally {
    sandbox.cleanup();
  }
});
