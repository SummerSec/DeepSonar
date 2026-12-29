// Shared host upgrade state machine. Node >= 22; no Scheduler/Job execution path.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Transform } from 'node:stream';
import { createGunzip, gunzipSync } from 'node:zlib';
import { preflightBlock } from './platform-upgrade-preflight.mjs';

export function forwardVersion(current, target) {
  const parse = value => {
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) throw new Error('upgrade requires stable X.Y.Z versions');
    return value.split('.').map(BigInt);
  };
  const a = parse(current), b = parse(target);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return b[i] > a[i];
  return false;
}

export function assertDrained(status) {
  if (status.claims_paused !== true || status.reason !== 'platform_upgrade'
      || status.drained !== true || status.in_flight?.total !== 0
      || status.effect_pending_attempts !== 0 || status.unknown_effect_attempts !== 0) {
    throw new Error('platform is not safely paused and drained (including unresolved effects)');
  }
}

/**
 * Shared monotonic deadline budget for all upgrade/maintenance drain loops (#1977).
 * Rejects both `now === deadline` and `now > deadline` (fail closed), and never
 * returns a zero timeout (which disables spawnSync/AbortSignal limits).
 */
export function createMonotonicDeadlineBudget({
  timeoutMs = 300_000,
  now = () => performance.now(),
  message = 'maintenance drain deadline exceeded',
} = {}) {
  const start = now();
  const deadline = start + timeoutMs;
  const leftMs = () => deadline - now();
  const isExpired = () => {
    const left = leftMs();
    return !Number.isFinite(left) || left <= 0;
  };
  const remainingMs = () => {
    const left = leftMs();
    if (!Number.isFinite(left) || left <= 0) throw new Error(message);
    return Math.ceil(left);
  };
  return { deadline, leftMs, isExpired, remainingMs };
}

/**
 * Must remain semantically identical to GATEWAY_USAGE_AWAITING_VERIFICATION_SQL
 * in apps/scheduler/src/domains/job-attempt/gateway-usage-evidence.ts
 * (enforced by apps/scheduler/src/platform-upgrade-preflight.test.ts).
 */
export const GATEWAY_USAGE_AWAITING_VERIFICATION_SQL = `COALESCE(e.status='unknown' AND e.effect_kind='gateway_model_request'
    AND e.settlement_json->>'result'='unknown_effect'
    AND l.job_id=e.job_id AND l.settlement_status='unknown'
    AND l.source IN ('gateway_error','gateway_response','gateway_stream')
    AND l.job_token_id::text=e.resource_identity_json->>'job_token_id'
    AND l.request_no::text=e.resource_identity_json->>'request_no'
    AND l.workload=e.intent_json->>'workload',false)`;

/**
 * Shared read-only host drain snapshot SQL for maintenance and same-schema upgrades.
 * Keeps effect_pending and all non-matching unknown effects fail-closed while
 * excluding gatewayUsageAwaitingVerification (#1624) without mutating stored rows.
 */
export const PLATFORM_CLAIMS_SNAPSHOT_SQL = `SELECT json_build_object(
  'claims_paused', claims_paused, 'reason', claims_pause_reason, 'drained', true,
  'in_flight', json_build_object('total', (SELECT count(*) FROM jobs WHERE status IN ('claimed','provisioning','running'))),
  'effect_pending_attempts', (SELECT count(*) FROM job_attempt_effects WHERE status='effect_pending'),
  'unknown_effect_attempts', (SELECT count(*) FROM job_attempt_effects e
    LEFT JOIN jobs j ON j.id = e.job_id
    WHERE e.status='unknown'
      AND NOT EXISTS (
        SELECT 1 FROM job_usage_ledger l
        WHERE l.attempt_id = e.attempt_id
          AND l.effect_id = e.effect_id
          AND l.job_id = e.job_id
          AND l.project_id = j.project_id
          AND ${GATEWAY_USAGE_AWAITING_VERIFICATION_SQL}
      )))
  FROM global_settings WHERE id='global'`;

export function verifyBackup(bytes, expectedHash) {
  if (!bytes?.length) throw new Error('empty backup');
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (expectedHash && hash !== expectedHash) throw new Error('backup checksum mismatch');
  const dump = gunzipSync(bytes, { maxOutputLength: 512 * 1024 * 1024 });
  if (dump.length <= 5 || dump.subarray(0, 5).toString() !== 'PGDMP') throw new Error('backup is not a nonempty PostgreSQL custom archive');
  return { hash, dump };
}

/**
 * Stream-verify a gzipped PostgreSQL custom archive on disk without buffering
 * the archive or enforcing a 512 MiB decompression ceiling. When `sink` is given
 * and `allowSinkEarlyClose` is true (e.g. `pg_restore --list` exiting once the
 * TOC is parsed), the file stream continues to EOF so SHA-256 and gzip trailer
 * integrity are still fully checked.
 */
export async function streamVerifiedBackupFile(filePath, { expectedHash, sink = null, allowSinkEarlyClose = false, signal } = {}) {
  const hash = createHash('sha256');
  const gunzip = createGunzip();
  const source = createReadStream(filePath);
  const magic = [];
  let compressedBytes = 0;
  let uncompressedBytes = 0;
  let sinkClosed = !sink;
  let sinkEnding = false;
  let waitingForDrain = false;
  let settled = false;

  const hasher = new Transform({
    transform(chunk, _encoding, callback) {
      compressedBytes += chunk.length;
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  return new Promise((resolve, reject) => {
    const cleanupSignal = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      source.destroy();
      hasher.destroy();
      gunzip.destroy();
      if (sink && !sinkClosed) {
        sinkClosed = true;
        sink.destroy();
      }
      reject(error);
    };
    const complete = digest => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      resolve({ hash: digest, bytes: compressedBytes, uncompressedBytes });
    };
    const onAbort = () => fail(signal.reason ?? new Error('backup verification aborted'));

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    let pendingDigest = null;
    const finishEndingSink = () => {
      if (!sinkEnding || settled) return;
      sinkEnding = false;
      sinkClosed = true;
      complete(pendingDigest);
    };

    const onSinkCloseOrError = error => {
      if (settled) return;
      const code = error?.code;
      const earlyClose = allowSinkEarlyClose && (!error || code === 'EPIPE' || code === 'EOF' || code === 'ERR_STREAM_DESTROYED' || code === 'ECONNRESET');
      if (earlyClose) {
        if (sinkEnding) {
          finishEndingSink();
          return;
        }
        sinkClosed = true;
        waitingForDrain = false;
        gunzip.resume();
        return;
      }
      fail(error ?? new Error('backup consumer stream closed unexpectedly'));
    };

    if (sink) {
      sink.on('error', onSinkCloseOrError);
      sink.on('close', () => {
        if (!sinkClosed) onSinkCloseOrError(null);
      });
    }

    source.on('error', fail);
    hasher.on('error', fail);
    gunzip.on('error', error => fail(compressedBytes === 0 ? new Error('empty backup') : error));
    gunzip.on('data', chunk => {
      if (settled) return;
      uncompressedBytes += chunk.length;
      if (magic.length < 5) {
        const needed = 5 - magic.length;
        for (let i = 0; i < Math.min(needed, chunk.length); i++) magic.push(chunk[i]);
        if (magic.length === 5 && Buffer.from(magic).toString('ascii') !== 'PGDMP') {
          fail(new Error('backup is not a nonempty PostgreSQL custom archive'));
          return;
        }
      }
      if (sink && !sinkClosed) {
        const ok = sink.write(chunk);
        if (!ok && !waitingForDrain) {
          waitingForDrain = true;
          gunzip.pause();
          sink.once('drain', () => {
            waitingForDrain = false;
            if (!settled && !sinkClosed) gunzip.resume();
          });
        }
      }
    });

    gunzip.on('end', () => {
      if (settled) return;
      if (compressedBytes === 0) {
        fail(new Error('empty backup'));
        return;
      }
      const digest = hash.digest('hex');
      if (expectedHash && digest !== expectedHash) {
        fail(new Error('backup checksum mismatch'));
        return;
      }
      if (uncompressedBytes <= 5 || Buffer.from(magic).toString('ascii') !== 'PGDMP') {
        fail(new Error('backup is not a nonempty PostgreSQL custom archive'));
        return;
      }
      if (sink && !sinkClosed) {
        pendingDigest = digest;
        sinkEnding = true;
        sink.once('finish', finishEndingSink);
        sink.end();
      } else {
        complete(digest);
      }
    });

    source.pipe(hasher).pipe(gunzip);
  });
}

export function verifyBackupFile(filePath, expectedHash) {
  return streamVerifiedBackupFile(filePath, { expectedHash });
}

// Every adapter operation is awaited. Journal writes precede mutating operations;
// failed/interrupted runs require explicit rollback. Never infer success from a step name.
export async function upgrade(action, io) {
  if (!['check', 'apply', 'rollback'].includes(action)) throw new Error('expected check, apply or rollback');
  return io.lock(async () => {
    const previous = await io.readState();
    if (action === 'rollback') return rollback(io, previous);
    if (action === 'apply' && previous && !['complete', 'rolled_back'].includes(previous.stage)) {
      throw new Error('unfinished upgrade: inspect journal and run rollback; refusing to overwrite recovery evidence');
    }
    const target = await io.release(); // Trusted official source + manifest/index/child inspection.
    const current = await io.current();
    if (!forwardVersion(current.version, target.version)) throw new Error('target must be newer than the current deployment');
    await io.pull(target);
    const result = await io.preflight(target);
    const preflight = typeof result?.ok === 'boolean' ? result : preflightBlock('HOST_PREFLIGHT_RESULT_MISSING', 'host.target_validator', 'Configuration validation did not return an explicit result.');
    const plan = { current, target, preflight, schemaRebuildRequired: current.schema !== target.schema_version };
    if (action === 'check') return plan;
    if (preflight.ok !== true) {
      const error = new Error('configuration preflight blocked; inspect blocking_errors before retrying');
      error.preflight = preflight;
      throw error;
    }
    if (plan.schemaRebuildRequired) {
      await io.schemaPlan(target);
      throw new Error('schema rebuild requires reviewed plan and manual rebuild; no automatic schema migration');
    }
    if ((await io.claims()).claims_paused !== false) throw new Error('platform already paused; preserve existing operator pause');
    const state = { format: 1, stage: 'pause_requested', current, target, createdAt: new Date().toISOString() };
    const save = async stage => { state.stage = stage; await io.writeState(state); };
    await save('pause_requested');
    // No finally-resume: even an ambiguous pause response must stay in recovery state.
    await io.pause();
    await io.drain();
    assertDrained(await io.claims());
    await save('backup_started');
    state.backup = await io.backup();
    await io.verifyBackup(state.backup);
    await save('backup_verified');
    assertDrained(await io.claims());
    await save('stopping');
    await io.stop();
    await save('switching');
    await io.configure(target);
    await save('starting');
    await io.start();
    await io.verify(target);
    assertDrained(await io.claims());
    await save('verified_paused');
    await save('resume_requested');
    await io.resume();
    await save('complete');
    return state;
  });
}

async function rollback(io, state) {
  if (!state || state.format !== 1 || ['complete', 'rolled_back'].includes(state.stage)) {
    throw new Error('no interrupted upgrade to roll back');
  }
  if (!['pause_requested', 'backup_started', 'backup_verified', 'stopping', 'switching', 'starting', 'verified_paused', 'resume_requested', 'reverting', 'rollback_verifying'].includes(state.stage)) throw new Error('invalid recovery stage');
  // A durable resume intent is an uncertainty boundary: it may already have
  // admitted new work. Require operator reconciliation, never restore snapshots.
  if (state.stage === 'resume_requested') throw new Error('resume outcome ambiguous; operator reconciliation required');
  assertDrained(await io.recoveryClaims());
  const changed = ['stopping', 'switching', 'starting', 'verified_paused', 'reverting', 'rollback_verifying'].includes(state.stage);
  if (changed) {
    if (!state.backup) throw new Error('missing verified recovery backup');
    await io.verifyBackup(state.backup);
    if (state.current.schema !== state.target.schema_version) throw new Error('cross-schema rollback requires offline manual recovery');
    state.stage = 'reverting'; await io.writeState(state);
    await io.stop();
    // Same-schema upgrade: preserve DB, including new pending Jobs and management
    // writes accepted while paused. A snapshot must never erase those writes.
    await io.forcePaused();
    await io.configure(state.current);
    state.stage = 'rollback_verifying'; await io.writeState(state);
    await io.start();
    await io.verify(state.current);
  }
  assertDrained(await io.claims());
  state.stage = 'rolled_back'; await io.writeState(state);
  // Deliberately leave pause in place for an operator to verify and resume explicitly.
  return state;
}
