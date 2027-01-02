/**
 * Zero-side-effect contract constants for private credential file protocol failures (#2122).
 * Kept in a standalone subpath export so lightweight Scheduler modules (e.g. metrics.ts)
 * do not import @deepsonar/runtime-sandbox's main entrypoint.
 */
export const PRIVATE_JOB_FILES_FAILURE_OPERATIONS = ["create", "check", "cleanup", "pi-auth"] as const;
export type PrivateJobFilesFailureOperation = (typeof PRIVATE_JOB_FILES_FAILURE_OPERATIONS)[number];

export const PRIVATE_JOB_FILES_FAILURE_REASONS = [
  "exit_nonzero",
  "stdout_too_long",
  "protocol_unexpected",
  "transport_unreachable",
  "host_unavailable",
  "timeout",
  "invalid_names",
] as const;
export type PrivateJobFilesFailureReason = (typeof PRIVATE_JOB_FILES_FAILURE_REASONS)[number];

export interface PrivateJobFilesFailureEvent {
  operation: PrivateJobFilesFailureOperation;
  reason: PrivateJobFilesFailureReason;
}
