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

function runPull(sandbox, registryPath) {
  const env = {
    ...process.env,
    PATH: `${sandbox.bin}:${process.env.PATH}`,
    DOCKER_LOG: sandbox.log,
  };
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

test("logs deduplicated sorted agent_versions from nested image.versions[].version in v2 manifest", () => {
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
    assert.match(
      res.stderr,
      new RegExp(`\\[pull-runtime-images\\] manifest=.* platform\\.version=0\\.11\\.2 agent_versions=0\\.10\\.0,0\\.11\\.1`),
    );
    assert.deepEqual(res.pulls, [
      `ghcr.io/summersec/deepsonar-base@${DIGEST_B}`,
      `ghcr.io/summersec/deepsonar-kali@${DIGEST_C}`,
    ]);
  } finally {
    sandbox.cleanup();
  }
});

test("logs agent_versions=none when nested image.versions arrays are empty", () => {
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
    assert.match(
      res.stderr,
      /\[pull-runtime-images\] manifest=.* platform\.version=0\.11\.2 agent_versions=none/,
    );
    assert.deepEqual(res.pulls, []);
  } finally {
    sandbox.cleanup();
  }
});

test("reads real bundled runtime-image-registry.json without printing agent_versions=none", () => {
  const sandbox = makeSandbox();
  try {
    const res = runPull(sandbox, bundledRegistryPath);
    assert.equal(res.status, 0, res.stderr);
    assert.match(
      res.stderr,
      /\[pull-runtime-images\] manifest=.* platform\.version=\S+ agent_versions=(?!none\b)\S+/,
    );
    assert.ok(res.pulls.length > 0, "expected at least one docker pull for bundled registry");
  } finally {
    sandbox.cleanup();
  }
});
