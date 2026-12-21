/** OpenSandbox upgrade pins (#162; #661; #1693): coordinate SDK/package/lock/config/Dockerfile/fixtures/gates; never use mutable latest. */

export const OPENSANDBOX_PIN_SCHEMA = "deepsonar.opensandbox/v1" as const;
export const OPENSANDBOX_SDK_VERSION = "1.3.0";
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
  "docker.io/opensandbox/server@sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985";
export const OPENSANDBOX_EXECD_IMAGE =
  "docker.io/opensandbox/execd@sha256:98b148fd299dd1b806692a9fcedc489e6ce1eaf69bf6e55d41b79cf4f6a52167";
export const OPENSANDBOX_EGRESS_IMAGE =
  "ghcr.io/summersec/deepsonar-egress@sha256:b1a6e327dbafc0ea42679d7fc350e0c1ec95fcb6218d5d6ba410b8889cb8e50b";

/** 外置 Kubernetes Compose 默认 Server 摘要与 deploy/Dockerfile.opensandbox-egress 的官方上游基底（#1693）。 */
export const OPENSANDBOX_K8S_SERVER_IMAGE =
  "docker.io/opensandbox/server@sha256:7b7b314cc7e5e9c04f315d7b159ea2fd23cf473b09e9a50079991062a422c160";
export const OPENSANDBOX_EGRESS_BASE_IMAGE =
  "docker.io/opensandbox/egress@sha256:754647d1dd87a177b53e724bfab15ca1d631251489b44283f3296e5423bcb67d";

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

export type OpenSandboxUpstreamAlignmentResult =
  | { aligned: true; version: string }
  | { aligned: false; frozenBaseline: "issue-1645" };

/** 各上游 OpenSandbox 组件声明的发行版本号；后续升级上游版本时必须全组统一（#1693）。 */
export const OPENSANDBOX_UPSTREAM_COMPONENT_VERSIONS: Readonly<OpenSandboxUpstreamComponentVersions> = {
  sdk: OPENSANDBOX_SDK_VERSION,
  server: "1.3.1",
  k8sServer: "1.3.0",
  execd: "1.3.0",
  egressBase: "1.3.0",
};

/**
 * #1645 遗留的一次性冻结过渡基线（Docker Server 1.3.1；SDK / 外置 K8s Server / execd / Egress 基底 1.3.0）。
 * 待 #1693 随包含 0b51b7509e 的上游正式版成组升级全部组件时一并删除。
 */
const FROZEN_ISSUE_1645_SPLIT: Readonly<OpenSandboxUpstreamPinSet> = {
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
  if (uniqueVersions.size === 1) {
    if (k8sServerImage !== serverImage) {
      throw new Error(
        `OPENSANDBOX_UPSTREAM_K8S_SERVER_DRIFT: Docker and external K8s server both declare ${sdk} but pin different digests`,
      );
    }
    if (sdk !== "1.3.0") {
      const staleComponents: string[] = [];
      if (serverImage === FROZEN_ISSUE_1645_SPLIT.k8sServerImage) staleComponents.push("server");
      if (execdImage === FROZEN_ISSUE_1645_SPLIT.execdImage) staleComponents.push("execd");
      if (egressBaseImage === FROZEN_ISSUE_1645_SPLIT.egressBaseImage) staleComponents.push("egressBase");
      if (staleComponents.length > 0) {
        throw new Error(
          `OPENSANDBOX_UPSTREAM_STALE_DIGEST: declared unified ${sdk} still references 1.3.0 digest for ${staleComponents.join(", ")}`,
        );
      }
    }
    return { aligned: true, version: sdk };
  }

  const matchesFrozen1645 =
    sdk === FROZEN_ISSUE_1645_SPLIT.versions.sdk
    && server === FROZEN_ISSUE_1645_SPLIT.versions.server
    && k8sServer === FROZEN_ISSUE_1645_SPLIT.versions.k8sServer
    && execd === FROZEN_ISSUE_1645_SPLIT.versions.execd
    && egressBase === FROZEN_ISSUE_1645_SPLIT.versions.egressBase
    && serverImage === FROZEN_ISSUE_1645_SPLIT.serverImage
    && k8sServerImage === FROZEN_ISSUE_1645_SPLIT.k8sServerImage
    && execdImage === FROZEN_ISSUE_1645_SPLIT.execdImage
    && egressBaseImage === FROZEN_ISSUE_1645_SPLIT.egressBaseImage;

  if (matchesFrozen1645) {
    return { aligned: false, frozenBaseline: "issue-1645" };
  }

  throw new Error(
    `OPENSANDBOX_UPSTREAM_VERSION_SPLIT: upstream OpenSandbox components must upgrade together on one official BOM (#1693); got sdk=${sdk}, server=${server}, k8sServer=${k8sServer}, execd=${execd}, egressBase=${egressBase}`,
  );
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
