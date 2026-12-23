import {
  parseClaimRecord,
  parseDeliveredRecord,
  validateOnDemandFileParams,
  type DeliveredAttemptRecord,
  type OnDemandVolumeMetadata,
  type ReconcilePendingPublishResult,
} from "./shared-assets-on-demand-volume.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ReconcileObservedSnapshot {
  metadata: OnDemandVolumeMetadata | null;
  targetState:
    | { kind: "absent" }
    | { kind: "symlink_or_layout_invalid" }
    | { kind: "path_type_mismatch" }
    | { kind: "file"; publishedPath: string; byteLength: number; sha256: string };
  rawClaim: unknown | null;
  rawDelivered: unknown | null;
  rawAttempts: unknown[];
}

export function evaluateReconcileObservedSnapshot(
  input: {
    jobId: string;
    attemptId: string;
    expectedVolumeGeneration: string;
    observedVolumeGeneration?: string | null;
    versionId: string;
    relativePath: string;
    expectedSha256: string;
    expectedByteLength: number;
    mountPath?: string;
  },
  snapshot: ReconcileObservedSnapshot,
): ReconcilePendingPublishResult {
  const {
    canonicalJobId,
    attemptId,
    canonicalGeneration,
    versionId,
    relativePath,
    expectedSha256,
    expectedByteLength,
    mountPath,
  } = validateOnDemandFileParams({
    jobId: input.jobId,
    attemptId: input.attemptId,
    volumeGeneration: input.expectedVolumeGeneration,
    versionId: input.versionId,
    relativePath: input.relativePath,
    expectedSha256: input.expectedSha256,
    expectedByteLength: input.expectedByteLength,
    mountPath: input.mountPath,
  });

  const notVisible = (reason: "target_absent" | "volume_absent"): ReconcilePendingPublishResult => ({
    status: "not_visible", canSettleDelivered: false, autoReplayAllowed: false,
    reason, volumeGeneration: canonicalGeneration, relativePath,
  });
  const unknown = (
    reason: Extract<ReconcilePendingPublishResult, { status: "unknown" }>["reason"],
    observedVolumeGeneration?: string,
  ): ReconcilePendingPublishResult => ({
    status: "unknown", canSettleDelivered: false, autoReplayAllowed: false,
    reason, volumeGeneration: canonicalGeneration, relativePath,
    ...(observedVolumeGeneration !== undefined ? { observedVolumeGeneration } : {}),
  });
  const mismatch = (
    reason: Extract<ReconcilePendingPublishResult, { status: "mismatch" }>["reason"],
    details?: { observedByteLength?: number; observedSha256?: string; observedVersionId?: string },
  ): ReconcilePendingPublishResult => ({
    status: "mismatch", canSettleDelivered: false, autoReplayAllowed: false,
    reason, volumeGeneration: canonicalGeneration, relativePath, ...details,
  });

  const { metadata } = snapshot;
  if (!metadata) return unknown("volume_metadata_missing");

  const observedExternalGeneration = typeof input.observedVolumeGeneration === "string"
    && UUID_RE.test(input.observedVolumeGeneration)
    ? input.observedVolumeGeneration.toLowerCase()
    : null;

  if (input.observedVolumeGeneration !== undefined && input.observedVolumeGeneration !== null && !observedExternalGeneration) {
    return unknown("volume_generation_unverified");
  }
  if (observedExternalGeneration && metadata.volumeGeneration !== observedExternalGeneration) {
    return unknown("volume_generation_mismatch", metadata.volumeGeneration);
  }
  if (metadata.volumeGeneration !== canonicalGeneration) {
    return unknown("volume_generation_mismatch", metadata.volumeGeneration);
  }
  if (metadata.jobId !== canonicalJobId || (metadata.attemptId !== undefined && metadata.attemptId !== attemptId)) {
    return unknown("volume_ownership_mismatch");
  }

  if (snapshot.targetState.kind === "absent") return notVisible("target_absent");
  if (snapshot.targetState.kind === "symlink_or_layout_invalid") return unknown("volume_layout_invalid");
  if (snapshot.targetState.kind === "path_type_mismatch") return mismatch("path_type_mismatch");

  const observed = snapshot.targetState;
  if (observed.byteLength !== expectedByteLength) {
    return mismatch("byte_length_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
  }
  if (observed.sha256 !== expectedSha256) {
    return mismatch("sha256_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
  }

  if (snapshot.rawClaim === null) return unknown("provenance_missing");
  const claim = parseClaimRecord(snapshot.rawClaim);
  if (!claim) return unknown("volume_layout_invalid");
  if (claim.volumeGeneration !== canonicalGeneration) return unknown("volume_generation_mismatch", claim.volumeGeneration);
  if (claim.jobId !== canonicalJobId) return unknown("volume_ownership_mismatch");
  if (claim.versionId !== versionId) {
    return mismatch("version_mismatch", {
      observedByteLength: observed.byteLength, observedSha256: observed.sha256, observedVersionId: claim.versionId,
    });
  }
  if (claim.byteLength !== expectedByteLength) {
    return mismatch("byte_length_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
  }
  if (claim.sha256 !== expectedSha256) {
    return mismatch("sha256_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
  }

  const checkAttemptRecord = (record: DeliveredAttemptRecord): ReconcilePendingPublishResult | null => {
    if (record.volumeGeneration !== canonicalGeneration) return unknown("volume_generation_mismatch", record.volumeGeneration);
    if (record.jobId !== canonicalJobId) return unknown("volume_ownership_mismatch");
    if (record.attemptId !== attemptId) {
      return mismatch("attempt_mismatch", {
        observedByteLength: observed.byteLength, observedSha256: observed.sha256, observedVersionId: record.versionId,
      });
    }
    if (record.versionId !== versionId) {
      return mismatch("version_mismatch", {
        observedByteLength: observed.byteLength, observedSha256: observed.sha256, observedVersionId: record.versionId,
      });
    }
    if (record.byteLength !== expectedByteLength) {
      return mismatch("byte_length_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
    }
    if (record.sha256 !== expectedSha256) {
      return mismatch("sha256_mismatch", { observedByteLength: observed.byteLength, observedSha256: observed.sha256 });
    }
    return null;
  };

  if (snapshot.rawDelivered !== null) {
    const delivered = parseDeliveredRecord(snapshot.rawDelivered);
    if (!delivered) return unknown("volume_layout_invalid");
    const problem = checkAttemptRecord(delivered);
    if (problem) return problem;
  } else {
    const intents: DeliveredAttemptRecord[] = [];
    for (const rawAttempt of snapshot.rawAttempts) {
      const parsed = parseDeliveredRecord(rawAttempt);
      if (!parsed) return unknown("volume_layout_invalid");
      intents.push(parsed);
    }
    if (intents.length === 0) return unknown("provenance_missing");
    if (intents.length > 1) return unknown("provenance_ambiguous");
    const problem = checkAttemptRecord(intents[0]!);
    if (problem) return problem;
  }

  return {
    status: "visible_verified",
    canSettleDelivered: true,
    autoReplayAllowed: false,
    volumeGeneration: canonicalGeneration,
    relativePath,
    guestReadPath: `${mountPath}/${relativePath}`,
    publishedPath: observed.publishedPath,
    versionId,
    observedByteLength: observed.byteLength,
    observedSha256: observed.sha256,
  };
}
