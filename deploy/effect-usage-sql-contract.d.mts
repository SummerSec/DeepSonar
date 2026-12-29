export declare const GATEWAY_USAGE_AWAITING_SOURCES: readonly [
  "gateway_error",
  "gateway_response",
  "gateway_stream",
];

export declare const GATEWAY_USAGE_AWAITING_REQUIRED_LEDGER_COLUMNS: readonly [
  "attempt_id",
  "effect_id",
  "job_id",
  "project_id",
  "job_token_id",
  "request_no",
  "settlement_status",
  "source",
  "workload",
];

export declare const GATEWAY_USAGE_AWAITING_REQUIRED_EFFECT_COLUMNS: readonly [
  "attempt_id",
  "effect_id",
  "job_id",
  "effect_kind",
  "status",
  "intent_json",
  "resource_identity_json",
  "settlement_json",
];

export declare const GATEWAY_USAGE_AWAITING_REQUIRED_JOB_COLUMNS: readonly [
  "id",
  "project_id",
];

export declare const GATEWAY_USAGE_AWAITING_VERIFICATION_SQL: string;
export declare const GATEWAY_USAGE_AWAITING_EXISTS_SQL: string;
export declare const BLOCKING_UNSETTLED_EFFECTS_COUNT_SQL: string;
export declare const GATEWAY_USAGE_AWAITING_CAPABILITY_PROBE_SQL: string;
export declare const PLATFORM_CLAIMS_SNAPSHOT_SQL: string;

export declare function supportsAwaitingUsageProbeResult(value: unknown): boolean;
export declare function buildPlatformClaimsSnapshotSql(options?: {
  supportsAwaitingUsage?: boolean;
}): string;
