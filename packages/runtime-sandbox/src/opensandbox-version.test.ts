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
  assert.equal(assertOpenSandboxSdkVersion(OPENSANDBOX_SDK_VERSION), "1.3.0");
  assert.throws(() => assertOpenSandboxSdkVersion("latest"), /OPENSANDBOX_SDK_UNPINNED/);
  assert.throws(() => assertOpenSandboxImmutableRef("opensandbox:latest", "server"), /OPENSANDBOX_PIN_UNPINNED/);
  assert.equal(
    assertOpenSandboxImmutableRef(
      "example.com/opensandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "server",
    ),
    "example.com/opensandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  );
  const pin = readOpenSandboxPin({ sdk: "1.3.0" });
  assert.equal(pin.schema, "deepsonar.opensandbox/v1");
  assert.equal(
    pin.serverImage,
    "docker.io/opensandbox/server@sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985",
  );
  assert.equal(pin.serverImage, OPENSANDBOX_SERVER_IMAGE);
  assert.equal(pin.execdImage, OPENSANDBOX_EXECD_IMAGE);
  assert.equal(pin.egressImage, OPENSANDBOX_EGRESS_IMAGE);
});

test("OpenSandbox upstream components must upgrade together after the frozen #1645 baseline (#1693)", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  assert.equal(pkg.dependencies?.["@alibaba-group/opensandbox"], OPENSANDBOX_SDK_VERSION);
  assert.equal(OPENSANDBOX_UPSTREAM_COMPONENT_VERSIONS.sdk, OPENSANDBOX_SDK_VERSION);
  assert.deepEqual(assertOpenSandboxUpstreamVersionsAligned(), {
    aligned: false,
    frozenBaseline: "issue-1645",
  });

  const digest = (hex: string) => `sha256:${hex.repeat(64)}`;
  const unified132 = {
    versions: {
      sdk: "1.3.2",
      server: "1.3.2",
      k8sServer: "1.3.2",
      execd: "1.3.2",
      egressBase: "1.3.2",
    },
    serverImage: `docker.io/opensandbox/server@${digest("1")}`,
    k8sServerImage: `docker.io/opensandbox/server@${digest("1")}`,
    execdImage: `docker.io/opensandbox/execd@${digest("2")}`,
    egressBaseImage: `docker.io/opensandbox/egress@${digest("3")}`,
  };
  assert.deepEqual(assertOpenSandboxUpstreamVersionsAligned(unified132), {
    aligned: true,
    version: "1.3.2",
  });

  // 仅升级 Server（无论是否同步修改声明版本号）均必须阻断。
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        versions: { ...OPENSANDBOX_UPSTREAM_COMPONENT_VERSIONS, server: "1.3.2" },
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
        versions: OPENSANDBOX_UPSTREAM_COMPONENT_VERSIONS,
        serverImage: `docker.io/opensandbox/server@${digest("5")}`,
        k8sServerImage: OPENSANDBOX_K8S_SERVER_IMAGE,
        execdImage: OPENSANDBOX_EXECD_IMAGE,
        egressBaseImage: OPENSANDBOX_EGRESS_BASE_IMAGE,
      }),
    /OPENSANDBOX_UPSTREAM_VERSION_SPLIT/,
  );

  // 仅升级 egressBase 而未全组统一同样必须阻断。
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        versions: { ...OPENSANDBOX_UPSTREAM_COMPONENT_VERSIONS, egressBase: "1.3.1" },
        serverImage: OPENSANDBOX_SERVER_IMAGE,
        k8sServerImage: OPENSANDBOX_K8S_SERVER_IMAGE,
        execdImage: OPENSANDBOX_EXECD_IMAGE,
        egressBaseImage: `docker.io/opensandbox/egress@${digest("6")}`,
      }),
    /OPENSANDBOX_UPSTREAM_VERSION_SPLIT/,
  );

  // 声明统一版本但保留不一致的 K8s Server 摘要、旧版 1.3.0 摘要或非官方上游引用均必须阻断。
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        ...unified132,
        k8sServerImage: `docker.io/opensandbox/server@${digest("9")}`,
      }),
    /OPENSANDBOX_UPSTREAM_K8S_SERVER_DRIFT/,
  );
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        ...unified132,
        egressBaseImage: OPENSANDBOX_EGRESS_BASE_IMAGE,
      }),
    /OPENSANDBOX_UPSTREAM_STALE_DIGEST.*egressBase/,
  );
  assert.throws(
    () =>
      assertOpenSandboxUpstreamVersionsAligned({
        ...unified132,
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
