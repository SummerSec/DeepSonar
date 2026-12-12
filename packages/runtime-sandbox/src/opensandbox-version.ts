/** OpenSandbox upgrade pins (#162; #661): coordinate SDK/package/lock/config/fixtures/gates; never use mutable latest. */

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

/** Official multi-arch index digests. Bump with SDK; never latest. */
export const OPENSANDBOX_SERVER_IMAGE =
  "docker.io/opensandbox/server@sha256:7b7b314cc7e5e9c04f315d7b159ea2fd23cf473b09e9a50079991062a422c160";
export const OPENSANDBOX_EXECD_IMAGE =
  "docker.io/opensandbox/execd@sha256:98b148fd299dd1b806692a9fcedc489e6ce1eaf69bf6e55d41b79cf4f6a52167";
export const OPENSANDBOX_EGRESS_IMAGE =
  "ghcr.io/summersec/deepsonar-egress@sha256:25fc387534213b3d74b0ea8d0f6b48345edd15f8ccffd4c2596793a8b588487e";

const IMMUTABLE_OCI_RE = /^.+@sha256:[0-9a-f]{64}$/;

export interface OpenSandboxPin {
  schema: typeof OPENSANDBOX_PIN_SCHEMA;
  sdk: string;
  serverImage: string;
  execdImage: string;
  egressImage: string;
}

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
