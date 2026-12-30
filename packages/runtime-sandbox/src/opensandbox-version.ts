/** OpenSandbox upgrade pins (#162; #661; #1693): coordinate SDK/package/lock/config/Dockerfile/fixtures/gates; never use mutable latest. */

export const OPENSANDBOX_PIN_SCHEMA = "deepsonar.opensandbox/v1" as const;
export const OPENSANDBOX_SDK_VERSION = "1.3.2";
export const OPENSANDBOX_JOB_META = "deepsonar.job";
export const OPENSANDBOX_ATTEMPT_META = "deepsonar.attempt";

/** Same canonical UUID guard as Docker leftover enumeration. */
export const CANONICAL_RUNTIME_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isManagedRuntimeResource(resource: { jobId?: string | null; attemptId?: string | null }): boolean {
  return CANONICAL_RUNTIME_UUID_RE.test(String(resource.jobId ?? ""))
    && CANONICAL_RUNTIME_UUID_RE.test(String(resource.attemptId ?? ""));
}

/**
 * 官方多架构 OCI 索引摘要。
 * 后续升级上游版本时必须按同一官方 BOM 同步更新 SDK、Docker/K8s Server、execd 与 Egress Dockerfile FROM 基底（#1693），严禁使用 latest。
 */
export const OPENSANDBOX_SERVER_IMAGE =
  "docker.io/opensandbox/server@sha256:cff8e19f0c7ecc9af5e483fc913b311a238b907b5ff567f1a43a59bf84b4f4d9";
export const OPENSANDBOX_EXECD_IMAGE =
  "docker.io/opensandbox/execd@sha256:4272b5446dc12cf8a8911bc0cd9a412fe2b167bf57f3bfec6bb188f132b50d5e";
export const OPENSANDBOX_EGRESS_IMAGE =
  "ghcr.io/summersec/deepsonar-egress@sha256:c540e0ee555c60129be9d5ef5c6c905ec64eb931ee207d21cba2ba8724d1a71f";

/** 外置 Kubernetes Compose 默认 Server 摘要与 deploy/Dockerfile.opensandbox-egress 的官方上游基底（#1693）。 */
export const OPENSANDBOX_K8S_SERVER_IMAGE =
  "docker.io/opensandbox/server@sha256:cff8e19f0c7ecc9af5e483fc913b311a238b907b5ff567f1a43a59bf84b4f4d9";
export const OPENSANDBOX_EGRESS_BASE_IMAGE =
  "docker.io/opensandbox/egress@sha256:7fb5d003d625bf2c6958c27a634ce4a958a3f330d62ff0d40028fec35d64e7dc";

const IMMUTABLE_OCI_RE = /^.+@sha256:[0-9a-f]{64}$/;
const OFFICIAL_SERVER_OCI_RE = /^docker\.io\/opensandbox\/server@sha256:[0-9a-f]{64}$/;
const OFFICIAL_EXECD_OCI_RE = /^docker\.io\/opensandbox\/execd@sha256:[0-9a-f]{64}$/;
const OFFICIAL_EGRESS_BASE_OCI_RE = /^docker\.io\/opensandbox\/egress@sha256:[0-9a-f]{64}$/;

export interface OpenSandboxPin {
  schema: typeof OPENSANDBOX_PIN_SCHEMA;
  sdk: string;
  serverImage: string;
  execdImage: string;
  egressImage: string;
}

export interface OpenSandboxUpstreamComponentVersions {
  sdk: string;
  server: string;
  k8sServer: string;
  execd: string;
  egressBase: string;
}

export interface OpenSandboxUpstreamPinSet {
  versions: OpenSandboxUpstreamComponentVersions;
  serverImage: string;
  k8sServerImage: string;
  execdImage: string;
  egressBaseImage: string;
}

export type OpenSandboxUpstreamAlignmentResult = { aligned: true; version: string };

/** 各上游 OpenSandbox 组件声明的发行版本号；后续升级上游版本时必须全组统一（#1693）。 */
export const OPENSANDBOX_UPSTREAM_COMPONENT_VERSIONS: Readonly<OpenSandboxUpstreamComponentVersions> = {
  sdk: OPENSANDBOX_SDK_VERSION,
  server: "1.3.2",
  k8sServer: "1.3.2",
  execd: "1.3.2",
  egressBase: "1.3.2",
};

/** 已淘汰的历史上游摘要（1.3.0 / 1.3.1），防止声明新统一版本时残留旧摘要（#1693）。 */
const RETIRED_UPSTREAM_DIGESTS: Readonly<{
  server: readonly string[];
  execd: readonly string[];
  egressBase: readonly string[];
}> = {
  server: [
    "docker.io/opensandbox/server@sha256:7b7b314cc7e5e9c04f315d7b159ea2fd23cf473b09e9a50079991062a422c160",
    "docker.io/opensandbox/server@sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985",
  ],
  execd: [
    "docker.io/opensandbox/execd@sha256:98b148fd299dd1b806692a9fcedc489e6ce1eaf69bf6e55d41b79cf4f6a52167",
  ],
  egressBase: [
    "docker.io/opensandbox/egress@sha256:754647d1dd87a177b53e724bfab15ca1d631251489b44283f3296e5423bcb67d",
  ],
};

export function assertOpenSandboxSdkVersion(version: string): string {
  const trimmed = version.trim();
  if (!trimmed || trimmed === "latest" || trimmed.startsWith("latest") || trimmed.endsWith("@latest")) {
    throw new Error("OPENSANDBOX_SDK_UNPINNED");
  }
  return trimmed;
}

export function assertOpenSandboxImmutableRef(ref: string, label: string): string {
  const trimmed = ref.trim();
  if (!trimmed || /(?:^|[/:])latest$/i.test(trimmed) || !IMMUTABLE_OCI_RE.test(trimmed)) {
    throw new Error(`OPENSANDBOX_PIN_UNPINNED: ${label}`);
  }
  return trimmed;
}

function assertOfficialUpstreamRef(ref: string, pattern: RegExp, label: string): string {
  const trimmed = assertOpenSandboxImmutableRef(ref, label);
  if (!pattern.test(trimmed)) {
    throw new Error(`OPENSANDBOX_UPSTREAM_REF_UNSUPPORTED: ${label}`);
  }
  return trimmed;
}

export function assertOpenSandboxUpstreamVersionsAligned(
  input: OpenSandboxUpstreamPinSet = {
    versions: OPENSANDBOX_UPSTREAM_COMPONENT_VERSIONS,
    serverImage: OPENSANDBOX_SERVER_IMAGE,
    k8sServerImage: OPENSANDBOX_K8S_SERVER_IMAGE,
    execdImage: OPENSANDBOX_EXECD_IMAGE,
    egressBaseImage: OPENSANDBOX_EGRESS_BASE_IMAGE,
  },
): OpenSandboxUpstreamAlignmentResult {
  const sdk = assertOpenSandboxSdkVersion(input.versions.sdk);
  const server = assertOpenSandboxSdkVersion(input.versions.server);
  const k8sServer = assertOpenSandboxSdkVersion(input.versions.k8sServer);
  const execd = assertOpenSandboxSdkVersion(input.versions.execd);
  const egressBase = assertOpenSandboxSdkVersion(input.versions.egressBase);
  const serverImage = assertOfficialUpstreamRef(input.serverImage, OFFICIAL_SERVER_OCI_RE, "server");
  const k8sServerImage = assertOfficialUpstreamRef(input.k8sServerImage, OFFICIAL_SERVER_OCI_RE, "k8sServer");
  const execdImage = assertOfficialUpstreamRef(input.execdImage, OFFICIAL_EXECD_OCI_RE, "execd");
  const egressBaseImage = assertOfficialUpstreamRef(input.egressBaseImage, OFFICIAL_EGRESS_BASE_OCI_RE, "egressBase");

  const uniqueVersions = new Set([sdk, server, k8sServer, execd, egressBase]);
  if (uniqueVersions.size !== 1) {
    throw new Error(
      `OPENSANDBOX_UPSTREAM_VERSION_SPLIT: upstream OpenSandbox components must upgrade together on one official BOM (#1693); got sdk=${sdk}, server=${server}, k8sServer=${k8sServer}, execd=${execd}, egressBase=${egressBase}`,
    );
  }
  if (k8sServerImage !== serverImage) {
    throw new Error(
      `OPENSANDBOX_UPSTREAM_K8S_SERVER_DRIFT: Docker and external K8s server both declare ${sdk} but pin different digests`,
    );
  }
  if (sdk !== "1.3.0" && sdk !== "1.3.1") {
    const staleComponents: string[] = [];
    if (RETIRED_UPSTREAM_DIGESTS.server.includes(serverImage)) staleComponents.push("server");
    if (RETIRED_UPSTREAM_DIGESTS.execd.includes(execdImage)) staleComponents.push("execd");
    if (RETIRED_UPSTREAM_DIGESTS.egressBase.includes(egressBaseImage)) staleComponents.push("egressBase");
    if (staleComponents.length > 0) {
      throw new Error(
        `OPENSANDBOX_UPSTREAM_STALE_DIGEST: declared unified ${sdk} still references retired 1.3.0/1.3.1 digest for ${staleComponents.join(", ")}`,
      );
    }
  }
  return { aligned: true, version: sdk };
}

export function readOpenSandboxPin(input: {
  sdk?: string;
  serverImage?: string;
  execdImage?: string;
  egressImage?: string;
}): OpenSandboxPin {
  return {
    schema: OPENSANDBOX_PIN_SCHEMA,
    sdk: assertOpenSandboxSdkVersion(input.sdk ?? OPENSANDBOX_SDK_VERSION),
    serverImage: assertOpenSandboxImmutableRef(input.serverImage || OPENSANDBOX_SERVER_IMAGE, "server"),
    execdImage: assertOpenSandboxImmutableRef(input.execdImage || OPENSANDBOX_EXECD_IMAGE, "execd"),
    egressImage: assertOpenSandboxImmutableRef(input.egressImage || OPENSANDBOX_EGRESS_IMAGE, "egress"),
  };
}
