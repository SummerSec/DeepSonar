export const SCANNER_NAMES = ["cosign", "syft", "trivy", "clamav"] as const;
export type ScannerName = (typeof SCANNER_NAMES)[number];
export type ScannerImages = Record<ScannerName, string>;

const IMMUTABLE_IMAGE = /@sha256:[0-9a-f]{64}$/;

/**
 * Official pinned scanner images used when DEEPSONAR_*_IMAGE is unset or blank.
 * Digests resolved 2026-12-19 from registry Docker-Content-Digest for current
 * official releases: ghcr.io/sigstore/cosign/cosign:v3.1.7, anchore/syft:v1.58.0,
 * aquasec/trivy:0.77.0, clamav/clamav:1.5.5 (same digest as :latest).
 */
export const DEFAULT_SCANNER_IMAGES: ScannerImages = {
  cosign: "ghcr.io/sigstore/cosign/cosign@sha256:14c59b6bf8c81a92558aef3628978860e0ca4997797cff8d1bb363d61266134d",
  syft: "docker.io/anchore/syft@sha256:1be4f32a53fdf0e20751603b88a26853044648089a017cc5cad7f5778a9fda03",
  trivy: "docker.io/aquasec/trivy@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36",
  clamav: "docker.io/clamav/clamav@sha256:46eb6eaa5c37f92e472b9347090a5bb09f6d2ed57a0fce36af0843ddea98eddd",
};

export function validateScannerImages(images: ScannerImages): ScannerImages {
  const invalid = SCANNER_NAMES.filter((name) => !IMMUTABLE_IMAGE.test(images[name]));
  if (invalid.length > 0) {
    throw new Error(
      `image-admission requires immutable scanner images: ${invalid
        .map((name) => `DEEPSONAR_${name.toUpperCase()}_IMAGE`)
        .join(", ")}`,
    );
  }
  return images;
}

function envImage(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  return trimmed ? trimmed : undefined;
}

/** Unset/blank env falls back to official pins; a set value must still be an immutable digest. */
export function resolveScannerImages(env: NodeJS.ProcessEnv = process.env): ScannerImages {
  return validateScannerImages({
    cosign: envImage(env.DEEPSONAR_COSIGN_IMAGE) ?? DEFAULT_SCANNER_IMAGES.cosign,
    syft: envImage(env.DEEPSONAR_SYFT_IMAGE) ?? DEFAULT_SCANNER_IMAGES.syft,
    trivy: envImage(env.DEEPSONAR_TRIVY_IMAGE) ?? DEFAULT_SCANNER_IMAGES.trivy,
    clamav: envImage(env.DEEPSONAR_CLAMAV_IMAGE) ?? DEFAULT_SCANNER_IMAGES.clamav,
  });
}
