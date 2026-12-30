import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  OPENSANDBOX_EGRESS_BASE_IMAGE,
  OPENSANDBOX_EGRESS_IMAGE,
  OPENSANDBOX_EXECD_IMAGE,
  OPENSANDBOX_K8S_SERVER_IMAGE,
  OPENSANDBOX_SDK_VERSION,
  OPENSANDBOX_SERVER_IMAGE,
  OPENSANDBOX_UPSTREAM_COMPONENT_VERSIONS,
  assertOpenSandboxImmutableRef,
  assertOpenSandboxSdkVersion,
  assertOpenSandboxUpstreamVersionsAligned,
  readOpenSandboxPin,
} from "./opensandbox-version.js";
import { AGENT_CLI_RUNTIME_ADAPTERS } from "./runtime-adapters.js";

test("OpenSandbox upgrades only accept pinned SDK and digest refs", () => {
  assert.equal(assertOpenSandboxSdkVersion(OPENSANDBOX_SDK_VERSION), "1.3.2");
  assert.throws(() => assertOpenSandboxSdkVersion("latest"), /OPENSANDBOX_SDK_UNPINNED/);
  assert.throws(() => assertOpenSandboxImmutableRef("opensandbox:latest", "server"), /OPENSANDBOX_PIN_UNPINNED/);
  assert.equal(
    assertOpenSandboxImmutableRef(
      "example.com/opensandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "server",
    ),
    "example.com/opensandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  );
  const pin = readOpenSandboxPin({ sdk: "1.3.2" });
  assert.equal(pin.schema, "deepsonar.opensandbox/v1");
  assert.equal(
    pin.serverImage,
    "docker.io/opensandbox/server@sha256:cff8e19f0c7ecc9af5e483fc913b311a238b907b5ff567f1a43a59bf84b4f4d9",
  );
  assert.equal(pin.serverImage, OPENSANDBOX_SERVER_IMAGE);
  assert.equal(OPENSANDBOX_K8S_SERVER_IMAGE, OPENSANDBOX_SERVER_IMAGE);
  assert.equal(pin.execdImage, OPENSANDBOX_EXECD_IMAGE);
  assert.equal(pin.egressImage, OPENSANDBOX_EGRESS_IMAGE);
});

test("OpenSandbox upstream components are strictly aligned on one official BOM (#1693)", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  assert.equal(pkg.dependencies?.["@alibaba-group/opensandbox"], OPENSANDBOX_SDK_VERSION);
  assert.equal(OPENSANDBOX_UPSTREAM_COMPONENT_VERSIONS.sdk, OPENSANDBOX_SDK_VERSION);
  assert.deepEqual(assertOpenSandboxUpstreamVersionsAligned(), {
    aligned: true,
    version: "1.3.2",
  });

  const digest = (hex: string) => `sha256:${hex.repeat(64)}`;
  const unified133 = {
    versions: {
      sdk: "1.3.3",
      server: "1.3.3",
      k8sServer: "1.3.3",
      execd: "1.3.3",
      egressBase: "1.3.3",
    },
    serverImage: `docker.io/opensandbox/server@${digest("1")}`,
    k8sServerImage: `docker.io/opensandbox/server@${digest("1")}`,
    execdImage: `docker.io/opensandbox/execd@${digest("2")}`,
    egressBaseImage: `docker.io/opensandbox/egress@${digest("3")}`,
  };
  assert.deepEqual(assertOpenSandboxUpstreamVersionsAligned(unified133), {
    aligned: true,
    version: "1.3.3",
  });

  // 原 #1645 过渡分裂基线已移除，任何版本分裂组合均必须阻断。
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        versions: {
          sdk: "1.3.0",
          server: "1.3.1",
          k8sServer: "1.3.0",
          execd: "1.3.0",
          egressBase: "1.3.0",
        },
        serverImage:
          "docker.io/opensandbox/server@sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985",
        k8sServerImage:
          "docker.io/opensandbox/server@sha256:7b7b314cc7e5e9c04f315d7b159ea2fd23cf473b09e9a50079991062a422c160",
        execdImage:
          "docker.io/opensandbox/execd@sha256:98b148fd299dd1b806692a9fcedc489e6ce1eaf69bf6e55d41b79cf4f6a52167",
        egressBaseImage:
          "docker.io/opensandbox/egress@sha256:754647d1dd87a177b53e724bfab15ca1d631251489b44283f3296e5423bcb67d",
      }),
    /OPENSANDBOX_UPSTREAM_VERSION_SPLIT/,
  );

  // 仅升级 Server 或 egressBase 而未全组统一均必须阻断。
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        versions: { ...OPENSANDBOX_UPSTREAM_COMPONENT_VERSIONS, server: "1.3.3" },
        serverImage: `docker.io/opensandbox/server@${digest("4")}`,
        k8sServerImage: OPENSANDBOX_K8S_SERVER_IMAGE,
        execdImage: OPENSANDBOX_EXECD_IMAGE,
        egressBaseImage: OPENSANDBOX_EGRESS_BASE_IMAGE,
      }),
    /OPENSANDBOX_UPSTREAM_VERSION_SPLIT/,
  );
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        versions: { ...OPENSANDBOX_UPSTREAM_COMPONENT_VERSIONS, egressBase: "1.3.3" },
        serverImage: OPENSANDBOX_SERVER_IMAGE,
        k8sServerImage: OPENSANDBOX_K8S_SERVER_IMAGE,
        execdImage: OPENSANDBOX_EXECD_IMAGE,
        egressBaseImage: `docker.io/opensandbox/egress@${digest("6")}`,
      }),
    /OPENSANDBOX_UPSTREAM_VERSION_SPLIT/,
  );

  // 声明统一版本但保留不一致的 K8s Server 摘要、已淘汰的 1.3.0/1.3.1 摘要或非官方上游引用均必须阻断。
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        ...unified133,
        k8sServerImage: `docker.io/opensandbox/server@${digest("9")}`,
      }),
    /OPENSANDBOX_UPSTREAM_K8S_SERVER_DRIFT/,
  );
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        ...unified133,
        serverImage:
          "docker.io/opensandbox/server@sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985",
        k8sServerImage:
          "docker.io/opensandbox/server@sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985",
      }),
    /OPENSANDBOX_UPSTREAM_STALE_DIGEST.*server/,
  );
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        ...unified133,
        egressBaseImage:
          "docker.io/opensandbox/egress@sha256:754647d1dd87a177b53e724bfab15ca1d631251489b44283f3296e5423bcb67d",
      }),
    /OPENSANDBOX_UPSTREAM_STALE_DIGEST.*egressBase/,
  );
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        ...unified133,
        egressBaseImage: `ghcr.io/summersec/deepsonar-egress@${digest("7")}`,
      }),
    /OPENSANDBOX_UPSTREAM_REF_UNSUPPORTED: egressBase/,
  );
});

test("OpenSandbox 1.3 deployments explicitly retain the 1.2 process topology", () => {
  for (const profile of ["config.toml", "config.k8s.toml", "config.k8s.external.toml"]) {
    const toml = readFileSync(new URL(`../../../deploy/opensandbox/${profile}`, import.meta.url), "utf8");
    const runtime = toml.split(/^\[/m).find(section => section.startsWith("runtime]\n"));
    assert.match(runtime ?? "", /^execd_run_as_init\s*=\s*false$/m, profile);
  }
});

test("OpenSandbox RuntimeHost is CLI-agnostic and includes Pi and DSH", () => {
  assert.equal(AGENT_CLI_RUNTIME_ADAPTERS.pi.id, "pi");
  assert.equal(AGENT_CLI_RUNTIME_ADAPTERS.dsh.id, "dsh");
  assert.equal(AGENT_CLI_RUNTIME_ADAPTERS.pi.capabilities.incrementalMessages, true);
  assert.equal(AGENT_CLI_RUNTIME_ADAPTERS.dsh.capabilities.incrementalMessages, true);
  assert.deepEqual(AGENT_CLI_RUNTIME_ADAPTERS.dsh.compatibleImageKeys, [
    "deepsonar-base",
    "deepsonar-audit",
    "deepsonar-kali-minimal",
  ]);
});
