// Zero-dependency shared SQL contract for gateway awaiting-usage verification
// and host upgrade drain snapshots. Imported by both deploy/*.mjs and
// apps/scheduler/src/domains/job-attempt/gateway-usage-evidence.ts.

export const GATEWAY_USAGE_AWAITING_SOURCES = Object.freeze([
  'gateway_error',
  'gateway_response',
  'gateway_stream',
]);

/** Columns required on job_usage_ledger for awaiting-usage verification (Schema 61-75 lack job_token_id/workload). */
export const GATEWAY_USAGE_AWAITING_REQUIRED_LEDGER_COLUMNS = Object.freeze([
  'attempt_id',
  'effect_id',
  'job_id',
  'project_id',
  'job_token_id',
  'request_no',
  'settlement_status',
  'source',
  'workload',
]);

/** Columns required on job_attempt_effects for awaiting-usage verification. */
export const GATEWAY_USAGE_AWAITING_REQUIRED_EFFECT_COLUMNS = Object.freeze([
  'attempt_id',
  'effect_id',
  'job_id',
  'effect_kind',
  'status',
  'intent_json',
  'resource_identity_json',
  'settlement_json',
]);

/** Columns required on jobs for awaiting-usage verification. */
export const GATEWAY_USAGE_AWAITING_REQUIRED_JOB_COLUMNS = Object.freeze([
  'id',
  'project_id',
]);

const sqlStringList = values => values.map(value => `'${value}'`).join(',');

/**
 * Single source of truth for identifying a gateway_model_request whose upstream
 * response failed while usage accounting remains unknown (non-blocking for drain/closeout,
 * never auto-replayed). Expects table aliases `e` (job_attempt_effects) and `l` (job_usage_ledger).
 */
export const GATEWAY_USAGE_AWAITING_VERIFICATION_SQL = `COALESCE(e.status='unknown' AND e.effect_kind='gateway_model_request'
    AND e.settlement_json->>'result'='unknown_effect'
    AND l.job_id=e.job_id AND l.settlement_status='unknown'
    AND l.source IN (${sqlStringList(GATEWAY_USAGE_AWAITING_SOURCES)})
    AND l.job_token_id::text=e.resource_identity_json->>'job_token_id'
    AND l.request_no::text=e.resource_identity_json->>'request_no'
    AND l.workload=e.intent_json->>'workload',false)`;

/**
 * Expects table aliases `e` (job_attempt_effects) and `j` (jobs).
 * Uses EXISTS to prevent multi-row ledger fanout and stays fail-closed when ledger/job/scope is missing.
 */
export const GATEWAY_USAGE_AWAITING_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM job_usage_ledger l
  WHERE l.attempt_id = e.attempt_id
    AND l.effect_id = e.effect_id
    AND l.job_id = e.job_id
    AND l.project_id = j.project_id
    AND ${GATEWAY_USAGE_AWAITING_VERIFICATION_SQL}
)`;

/**
 * Whole-database count of upgrade-blocking unsettled effects:
 * blocks all effect_pending and all non-awaiting-usage unknown rows without mutating stored rows.
 */
export const BLOCKING_UNSETTLED_EFFECTS_COUNT_SQL = `SELECT count(*)::int AS count
FROM job_attempt_effects e
LEFT JOIN jobs j ON j.id = e.job_id
WHERE e.status = 'effect_pending'
   OR (e.status = 'unknown' AND NOT ${GATEWAY_USAGE_AWAITING_EXISTS_SQL})`;

/**
 * Read-only capability probe for host upgrade scripts against older source databases (Schema 61-75).
 * Returns boolean true iff all required columns exist in public schema; never errors on missing columns.
 */
export const GATEWAY_USAGE_AWAITING_CAPABILITY_PROBE_SQL = `SELECT (
  (SELECT count(DISTINCT column_name) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'job_usage_ledger'
      AND column_name IN (${sqlStringList(GATEWAY_USAGE_AWAITING_REQUIRED_LEDGER_COLUMNS)})) = ${GATEWAY_USAGE_AWAITING_REQUIRED_LEDGER_COLUMNS.length}
  AND (SELECT count(DISTINCT column_name) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'job_attempt_effects'
      AND column_name IN (${sqlStringList(GATEWAY_USAGE_AWAITING_REQUIRED_EFFECT_COLUMNS)})) = ${GATEWAY_USAGE_AWAITING_REQUIRED_EFFECT_COLUMNS.length}
  AND (SELECT count(DISTINCT column_name) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'jobs'
      AND column_name IN (${sqlStringList(GATEWAY_USAGE_AWAITING_REQUIRED_JOB_COLUMNS)})) = ${GATEWAY_USAGE_AWAITING_REQUIRED_JOB_COLUMNS.length}
) AS supports_awaiting_usage`;

/** Fail-closed parser for GATEWAY_USAGE_AWAITING_CAPABILITY_PROBE_SQL scalar output. */
export function supportsAwaitingUsageProbeResult(value) {
  return value === true || value === 't' || value === 'true';
}

/**
 * Builds the read-only host drain snapshot SQL.
 * When supportsAwaitingUsage is true, excludes awaiting-usage gateway_model_request rows from
 * unknown_effect_attempts while keeping effect_pending and all other unknown rows fail-closed.
 * When supportsAwaitingUsage is false (Schema 61-75 missing ledger columns), falls back fail-closed
 * to counting all unknown rows without referencing job_token_id or workload.
 */
export function buildPlatformClaimsSnapshotSql({ supportsAwaitingUsage = false } = {}) {
  const unknownCountSql = supportsAwaitingUsage
    ? `(SELECT count(*) FROM job_attempt_effects e
    LEFT JOIN jobs j ON j.id = e.job_id
    WHERE e.status='unknown'
      AND NOT ${GATEWAY_USAGE_AWAITING_EXISTS_SQL})`
    : `(SELECT count(*) FROM job_attempt_effects WHERE status='unknown')`;
  return `SELECT json_build_object(
  'claims_paused', claims_paused, 'reason', claims_pause_reason, 'drained', true,
  'in_flight', json_build_object('total', (SELECT count(*) FROM jobs WHERE status IN ('claimed','provisioning','running'))),
  'effect_pending_attempts', (SELECT count(*) FROM job_attempt_effects WHERE status='effect_pending'),
  'unknown_effect_attempts', ${unknownCountSql})
  FROM global_settings WHERE id='global'`;
}

/** Current-schema host drain snapshot SQL (for callers/tests targeting Schema 76+). */
export const PLATFORM_CLAIMS_SNAPSHOT_SQL = buildPlatformClaimsSnapshotSql({ supportsAwaitingUsage: true });
