import {readFile, mkdir, chmod} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {durableRename} from './platform-upgrade-filesystem.mjs';
import {resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash, randomBytes} from 'node:crypto';
import {hostAdapter, platformValues} from './platform-upgrade-host.mjs';
import {
  assertDrained,
  buildPlatformClaimsSnapshotSql,
  createMonotonicDeadlineBudget,
  forwardVersion,
  GATEWAY_USAGE_AWAITING_CAPABILITY_PROBE_SQL as awaitingUsageProbeSql,
  supportsAwaitingUsageProbeResult,
} from './platform-upgrade.mjs';
import {createDatabaseFence, databaseIdentity} from './platform-upgrade-database.mjs';
import {createCandidateManager} from './platform-upgrade-candidate.mjs';
import {runMaintenanceUpgrade} from './platform-upgrade-maintenance.mjs';
import {CONFIG_SNAPSHOT_SQL, PREFLIGHT_INPUT_SCHEMA, parsePreflightResult, preflightBlock, collectPreflightKeyInput, resolveComposeEnvironment} from './platform-upgrade-preflight.mjs';
import {verifyMaintenanceWeb, assertMaintenanceDatabase, assertRollbackConnection, assertRollbackDatabase} from './platform-upgrade-maintenance-health.mjs';
import {readSourceActivation, resumeRollback} from './platform-upgrade-maintenance-recovery.mjs';
import {loadManagedInventory, maintenanceNodes} from './platform-upgrade-maintenance-nodes.mjs';
import {createMaintenanceTransport, durablePrivateWrite, readPrivateJson, assertDirectoryDurability} from './platform-upgrade-maintenance-transport.mjs';
import {PLATFORM_IMAGE_KEYS, platformImageKey, resolvePlatformImageValues} from './platform-release-catalog.mjs';
import {inspectRuntimeManifestAsync} from '../agent-harness/runtime-platform-manifests.mjs';
import {
  OPENSANDBOX_ENV_KEY,
  applyOpenSandboxConfig,
  assertNoActiveOpenSandboxSandboxes,
  backupOpenSandboxConfig,
  backupOpenSandboxData,
  captureLiveOpenSandboxConfig,
  ensureOpenSandboxEgressImagePulled,
  ensureOpenSandboxExecdImagePulled,
  ensureOpenSandboxImagePulled,
  inspectOpenSandboxContainer,
  parseOpenSandboxEnvOverride,
  planLocalOpenSandbox,
  readTargetOpenSandboxPins,
  recreateStoppedOpenSandbox,
  restoreOpenSandboxConfig,
  restoreOpenSandboxData,
  startAndVerifyOpenSandbox,
  stopOpenSandbox,
  verifyOpenSandboxBackup,
  verifyOpenSandboxConfigBackup,
  verifyOpenSandboxContainer,
  verifyOpenSandboxImagesReachable,
} from './platform-upgrade-opensandbox.mjs';

const hasOpenSandboxConfigChange = os => Boolean(os?.execdChanged || os?.egressChanged);

const services = [...PLATFORM_IMAGE_KEYS];
const imageKeys = services.map(platformImageKey);
const hash = value => createHash('sha256').update(value).digest('hex');
// #845: image admission can leave scans claimed/running after its worker dies.
// A scan older than this window no longer holds a live claim; blocking the
// upgrade on it strands every maintenance run forever.
const DEFAULT_SCAN_LEASE_MINUTES = 10;
/** Only a scan inside the lease window still holds a live claim (#845). */
export const scanBlockMessage = ({active, stale}, leaseMinutes) => active === 0
  ? null
  : `image admission scans must settle before backup: ${active} active, ${stale} stale beyond ${leaseMinutes}m`;
const literal = value => "'" + String(value).replaceAll("'", "''") + "'";
// #842: values come from the journaled target, already resolved against the
// deployment's current registry channel by hostAdapter.release().
const valuesFor = target => {
  if (!target?.values || typeof target.values !== 'object') throw new Error('maintenance target is missing resolved platform image values');
  return target.values;
};

/**
 * Freeze the target's platform image values (#842).
 *
 * A journal written before channel resolution existed carries a target without
 * `values`; throwing here would leave an in-flight upgrade unrecoverable (candidate
 * database created, CLI unable to resume). Resolve it from *this* deployment's
 * current channel instead and store it on the target, so resume, prepare, patch and
 * rollback all keep using one frozen set of references. A target that already has
 * values is never re-resolved - the journal stays authoritative.
 */
export const resolvePlanValues = (target, currentValues, {channel} = {}) =>
  target.values ?? (target.values = resolvePlatformImageValues(target, currentValues, {channel}));

const COMPLETED_DEPLOYMENT_BINDING_KEYS = ['root', 'projectName', 'postgresStorageHash', 'dockerIdentity'];

/**
 * Compare two deployment bindings when archiving a terminal journal (`complete`
 * or `rollback_resumed`) before starting a new upgrade.
 *
 * Operators update Compose files to the target release before running
 * `upgrade apply`, and may also add overlays or managed nodes between
 * independent generations. Match the immutable deployment identity (same keys
 * as `platform-upgrade-prune-host.mjs`) so Compose updates do not block
 * archiving a finished generation, while in-flight recovery and
 * `resume-rollback` still enforce full binding equality (including `composeHashes`).
 */
export function sameCompletedDeploymentBinding(prior, current) {
  if (!prior || !current || typeof prior !== 'object' || typeof current !== 'object' || Array.isArray(prior) || Array.isArray(current)) {
    return false;
  }
  return COMPLETED_DEPLOYMENT_BINDING_KEYS.every(
    key => typeof prior[key] === 'string' && prior[key].length > 0 && prior[key] === current[key],
  );
}

/**
 * Pre-downtime and activation validation for the Compose periodic `backup`
 * service (#1977). Ensures `--exclude-schema` and PG credentials wiring are
 * checked in `plan()` before `pauseAndDrain`/`fence`, as well as at startup.
 */
export function validatePeriodicBackupServiceConfig(composeConfig, expectedIdentity = null) {
  const backup = composeConfig?.services?.backup;
  if (!backup) return {configured: false, blocking_errors: []};
  const blocking_errors = [];
  if (expectedIdentity) {
    const env = resolveComposeEnvironment(backup.environment);
    if (env.PGUSER !== expectedIdentity.role || env.PGPASSWORD !== expectedIdentity.password || env.PGDATABASE !== expectedIdentity.database) {
      blocking_errors.push({
        code: 'PERIODIC_BACKUP_IDENTITY_MISMATCH',
        message: 'periodic backup database identity mismatch',
      });
    }
  }
  if (backup.command !== undefined && backup.command !== null) {
    const commandText = Array.isArray(backup.command) ? backup.command.join('\n') : String(backup.command);
    if (commandText.includes('pg_dump') && !commandText.includes('--exclude-schema')) {
      blocking_errors.push({
        code: 'PERIODIC_BACKUP_CONFIG_INVALID',
        message: 'periodic backup command missing --exclude-schema guard',
      });
    }
  }
  return {configured: true, blocking_errors};
}

/**
 * Atomic candidate activation SQL shared by `maintenanceHostAdapter.activate()`
 * and PG16 integration tests (#1977). Guards `audit_logs` via PL/pgSQL `EXECUTE`
 * so minimal DBs without `public.audit_logs` never fail at parse time.
 */
export function buildActivateGenerationSql({generation, runtimeRole, targetVersion}) {
  return `BEGIN; SELECT id FROM platform_upgrade_state WHERE id='global' FOR UPDATE;
DO $$BEGIN IF NOT EXISTS(SELECT 1 FROM platform_upgrade_state WHERE id='global' AND phase='preparing' AND generation=${literal(generation)} AND runtime_role=${literal(runtimeRole)} AND target_version=${literal(targetVersion)}) THEN RAISE EXCEPTION 'generation mismatch'; END IF; END$$;
UPDATE global_settings SET claims_paused=false,claims_pause_reason=NULL,claims_pause_note=NULL,claims_paused_by=NULL,claims_paused_at=NULL WHERE id='global';
UPDATE platform_upgrade_state SET phase='active' WHERE id='global';
DO $aud$BEGIN IF to_regclass('public.audit_logs') IS NOT NULL THEN EXECUTE 'INSERT INTO audit_logs (actor_type,actor_id,action,resource_type,resource_id,before_json,after_json,result) SELECT ''system'',''platform_upgrade_host'',''platform.upgrade.activate'',''platform_upgrade'',$1,jsonb_build_object(''phase'',''preparing'',''paused'',true),jsonb_build_object(''phase'',''active'',''paused'',false,''generation'',$1,''target_version'',$2,''runtime_role'',$3),''ok'' WHERE NOT EXISTS (SELECT 1 FROM audit_logs WHERE action=''platform.upgrade.activate'' AND resource_type=''platform_upgrade'' AND resource_id=$1)' USING ${literal(generation)},${literal(targetVersion)},${literal(runtimeRole)}; END IF; END$aud$;
COMMIT; SELECT true;`;
}

export function maintenanceHostAdapter(options = {}) {
  const root = resolve(options.directory ?? dirname(fileURLToPath(import.meta.url)));
  const recovery = resolve(root, '.upgrade'), envPath = resolve(root, '.env');
  const projectName = options.projectName ?? 'deepsonar';
  const composeFiles = (options.composeFiles ?? ['docker-compose.prod.yml', 'docker-compose.real.yml', 'docker-compose.opensandbox.prod.yml']).map(path => resolve(root, path));
  const commandEnv = {...process.env};
  for (const key of ['DEEPSONAR_DATABASE_USER', 'DEEPSONAR_DATABASE_PASSWORD', 'DEEPSONAR_DATABASE_NAME', 'DEEPSONAR_UPGRADE_GENERATION']) if (Object.hasOwn(commandEnv, key)) throw new Error('unset deployment database/generation overrides before upgrade');
  const legacy = hostAdapter(options); // Retain official release verification and isolated test seams.
  const compose = ['compose', '-p', projectName, '--env-file', envPath, ...composeFiles.flatMap(path => ['-f', path])];
  const transport = createMaintenanceTransport({compose, commandEnv, run: options.run});
  const {run, dc} = transport;
  const parseValues = options.parsePlatformValues ?? platformValues;
  const rendered = values => JSON.parse(dc(['config', '--format', 'json'], undefined, {...commandEnv, ...values}).toString());
  const configurationPreflight = async ({target, identity, resetProjection = false}) => {
    const values = valuesFor(target);
    const snapshot = await transport.scalar({image: values.DEEPSONAR_SCHEDULER_IMAGE, ...identity, sql: CONFIG_SNAPSHOT_SQL});
    if (resetProjection) snapshot.role_configs = snapshot.role_configs.map(row => ({...row, agent_cli: null, ...(row.project_id !== null ? {model: null} : {})}));
    const composeConfig = rendered(values), environment = resolveComposeEnvironment(composeConfig.services.scheduler.environment);
    const keyInput = await collectPreflightKeyInput(composeConfig, {directory: root});
    const result = run(['run', '--rm', '-i', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=512m', '--entrypoint=node', values.DEEPSONAR_SCHEDULER_IMAGE, '/app/apps/scheduler/dist/platform-upgrade-preflight-cli.js'], JSON.stringify({...snapshot, schema: PREFLIGHT_INPUT_SCHEMA, target_schema_version: target.schema_version, environment, ...keyInput}), commandEnv, [0, 1]);
    const report = parsePreflightResult(result.stdout ?? result);
    if (result.status !== undefined && result.status !== (report.ok ? 0 : 1)) return preflightBlock('HOST_PREFLIGHT_STATUS_MISMATCH', 'host.target_validator', 'Target validator exit status disagrees with its structured report.');
    return report;
  };
  const source = async () => {
    const env = await readFile(envPath, 'utf8'), values = parseValues(env);
    for (const key of ['DEEPSONAR_DATABASE_USER', 'DEEPSONAR_DATABASE_PASSWORD', 'DEEPSONAR_DATABASE_NAME', 'DEEPSONAR_UPGRADE_GENERATION']) {
      const entries = env.split(/\r?\n/).filter(line => new RegExp(`^\\s*(?:export\\s+)?${key}(?:\\s*[=:]|\\s*$)`).test(line));
      if (entries.length > 1 || (entries.length === 1 && !entries[0].startsWith(`${key}=`))) throw new Error('ambiguous deployment database configuration');
    }
    parseOpenSandboxEnvOverride(env);
    const config = rendered(values), url = new URL(resolveComposeEnvironment(config.services.scheduler.environment).DATABASE_URL);
    const postgres = config.services.postgres;
    const hostMode = postgres?.network_mode === 'host' && config.services.scheduler.network_mode === 'host';
    const containerNetwork = run(['inspect', '--format', '{{.HostConfig.NetworkMode}}', transport.pgContainer()]).toString().trim();
    const command = postgres?.command ?? [];
    const tokens = Array.isArray(command) ? command : command.split(/\s+/);
    const portToken = tokens.find(token => /^port=[0-9]+$/.test(token));
    const boundPort = portToken?.slice(5) ?? postgres?.environment?.PGPORT ?? '5432';
    if (hostMode ? containerNetwork !== 'host' || url.hostname !== '127.0.0.1' || (url.port || '5432') !== boundPort : url.hostname !== 'postgres' || (url.port && url.port !== '5432')) throw new Error('maintenance supports only the bound Compose PostgreSQL endpoint');
    const role = decodeURIComponent(url.username), database = decodeURIComponent(url.pathname.slice(1)), password = decodeURIComponent(url.password);
    if (![role, database].every(value => /^[a-z][a-z0-9_]{0,62}$/.test(value))) throw new Error('unsupported database identity');
    return {env, values, role, password, database, host: url.hostname, port: Number(url.port || 5432)};
  };
  const secretPath = state => resolve(recovery, `identity-${state.generation}.json`);
  const secrets = async state => {
    const value = await readPrivateJson(secretPath(state));
    if (!value || value.generation !== state.generation || value.bindingHash !== hash(JSON.stringify(state.binding))) throw new Error('recovery identity missing or binding mismatch');
    return value;
  };
  const image = state => valuesFor(state.target).DEEPSONAR_SCHEDULER_IMAGE;
  const adminRows = async (state, input) => {const saved = await secrets(state); return transport.rows({image: image(state), ...saved.admin, port: saved.source.port, ...input});};
  const adminScalar = async (state, input) => Object.values((await adminRows(state, input))[0] ?? {})[0];
  const fenceFor = async state => {
    const saved = await secrets(state);
    return createDatabaseFence({runSql: input => transport.scalar({image: image(state), port: saved.source.port, ...input}), runtimeRole: saved.source.role, bootstrapPassword: saved.source.password,
      admin: saved.admin, adminOperationId: saved.adminOperationId, expectedClusterSystemIdentifier: saved.clusterId, operationId: state.generation,
      runtimeIdentities: [saved.runtime.role, saved.rollbackRuntime.role], dedicatedDatabases: [saved.source.database, saved.candidateDatabase]});
  };
  const nodesFor = async state => {
    const saved = await secrets(state);
    return maintenanceNodes({inventory: saved.inventory, registeredWorkerIds: saved.registeredWorkerIds, transport: options.nodeTransport, sshOptions: options.sshOptions, run, commandEnv});
  };
  const scanLeaseMinutes = Number.isSafeInteger(options.scanLeaseMinutes) && options.scanLeaseMinutes > 0
    ? options.scanLeaseMinutes : DEFAULT_SCAN_LEASE_MINUTES;
  // Stale scans are reported, never silently ignored: an operator must still see how
  // many admission rows were abandoned by a dead worker.
  const unsettledScans = async (state, remainingMs) => {
    const saved = await secrets(state);
    const value = await adminScalar(state, {database: saved.source.database, remainingMs, sql: `SELECT json_build_object(
'active', count(*) FILTER (WHERE coalesce(started_at, created_at) > now() - interval '${scanLeaseMinutes} minutes'),
'stale', count(*) FILTER (WHERE coalesce(started_at, created_at) <= now() - interval '${scanLeaseMinutes} minutes'))::text
FROM runtime_image_scans WHERE status IN ('claimed','running')`});
    const parsed = JSON.parse(value);
    return {active: Number(parsed?.active ?? 0), stale: Number(parsed?.stale ?? 0)};
  };
  const openSandboxSpawn = options.run ? options.spawn : spawn;
  const inspectOpenSandboxManifest = options.inspectOpenSandboxManifest ?? (options.run ? null : inspectRuntimeManifestAsync);
  const awaitingUsageSupportCache = new Map();
  const readClaimsSnapshot = async (cacheKey, queryScalar) => {
    let supportsAwaitingUsage = awaitingUsageSupportCache.get(cacheKey);
    if (supportsAwaitingUsage === undefined) {
      supportsAwaitingUsage = supportsAwaitingUsageProbeResult(await queryScalar(awaitingUsageProbeSql));
      awaitingUsageSupportCache.set(cacheKey, supportsAwaitingUsage);
    }
    return queryScalar(buildPlatformClaimsSnapshotSql({supportsAwaitingUsage}));
  };
  const checkClaims = async (state, remainingMs, {failFastOnUnpaused = false} = {}) => {
    const saved = await secrets(state);
    const result = await readClaimsSnapshot(saved.source.database, sql => adminScalar(state, {database: saved.source.database, sql, remainingMs}));
    if (failFastOnUnpaused && (result?.claims_paused !== true || result?.reason !== 'platform_upgrade')) {
      throw Object.assign(
        new Error(
          `target database "${saved.source.database}" global_settings mismatch after pause `
          + `(observed claims_paused=${String(result?.claims_paused)}, reason=${String(result?.reason ?? 'null')}): `
          + `--api may point to a different instance; platform is not safely paused and drained (including unresolved effects)`,
        ),
        {code: 'PAUSE_TARGET_DB_MISMATCH', nonRetryable: true},
      );
    }
    assertDrained(result);
    remainingMs?.();
    const scans = await unsettledScans(state, remainingMs);
    const blocked = scanBlockMessage(scans, scanLeaseMinutes);
    if (blocked) throw new Error(blocked);
    return result;
  };
  const drainClaims = async (state, sharedBudget = null, {failFastOnUnpaused = false} = {}) => {
    const sleep = options.drainSleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const budget = sharedBudget ?? createMonotonicDeadlineBudget({
      timeoutMs: options.drainTimeoutMs ?? 300_000,
      now: options.drainNow,
      message: 'maintenance drain deadline exceeded',
    });
    const intervalMs = options.drainIntervalMs ?? 2000;
    while (true) {
      budget.remainingMs();
      try {
        const result = await checkClaims(state, budget.remainingMs, {failFastOnUnpaused});
        budget.remainingMs();
        return result;
      } catch (error) {
        if (error?.nonRetryable) throw error;
        const left = budget.leftMs();
        if (!Number.isFinite(left) || left <= 0) throw error;
        await sleep(Math.min(intervalMs, Math.ceil(left)));
        if (budget.isExpired()) throw error;
      }
    }
  };
  const stop = () => dc(['stop', ...services, ...(rendered({}).services.backup ? ['backup'] : [])]);
  const startPeriodicBackup = (identity, database) => {
    const check = validatePeriodicBackupServiceConfig(rendered({}), {role: identity.role, password: identity.password, database});
    if (!check.configured) return {configured: false};
    if (check.blocking_errors.length) throw new Error(check.blocking_errors[0].message);
    dc(['up', '-d', '--no-deps', 'backup']);
    return {configured: true};
  };
  const patchEnv = async (base, replacements) => {
    let contents = base;
    for (const [key, value] of Object.entries(replacements)) {
      if (!/^[A-Z_]+$/.test(key) || /[\r\n]/.test(value)) throw new Error('invalid deployment configuration');
      const matches = contents.split(/\r?\n/).filter(line => new RegExp(`^\\s*(?:export\\s+)?${key}(?:\\s*[=:]|\\s*$)`).test(line));
      if (matches.length > 1 || (matches.length === 1 && !matches[0].startsWith(`${key}=`))) throw new Error('ambiguous deployment configuration');
      contents = matches.length ? contents.replace(new RegExp(`^${key}=.*$`, 'gm'), `${key}=${value}`) : `${contents.trimEnd()}\n${key}=${value}\n`;
    }
    parseValues(contents); await durablePrivateWrite(envPath, contents);
  };
  const candidateManager = async state => {
    const saved = await secrets(state), databaseFence = await fenceFor(state);
    return createCandidateManager({sourceDatabase: saved.source.database, operationId: state.generation.replaceAll('-', ''),
      runSql: input => adminRows(state, input),
      verifyFence: async ({candidateDatabase} = {}) => {
        const receipt = await databaseFence.verify();
        let candidate_writes_blocked = false;
        if (candidateDatabase) {
          const roles = await adminRows(state, {database: 'postgres', sql: `SELECT rolcanlogin FROM pg_roles WHERE rolname=${literal(saved.runtime.role)}`});
          const sessions = await adminScalar(state, {database: 'postgres', sql: `SELECT count(*)::int FROM pg_stat_activity WHERE datname=${literal(candidateDatabase)} AND usename<>CURRENT_USER`});
          candidate_writes_blocked = roles.every(role => role.rolcanlogin === false) && sessions === 0;
        }
        return {ok: true, operation_id: state.generation.replaceAll('-', ''), source_database: saved.source.database, epoch: receipt.epoch,
          activation: (await adapter.inspectActivation(state)).status, candidate_writes_blocked};
      },
      verifyBackup: backup => adapter.verifyBackup(state, backup),
      runRestore: async ({database, backup}) => {
        await transport.restoreArchiveFile({
          ...saved.admin,
          port: saved.source.port,
          database,
          filePath: resolve(recovery, backup.file),
          expectedHash: backup.sha256,
        });
      },
      runTargetCli: input => transport.schema({image: image(state), ...saved.admin, port: saved.source.port, database: input.candidate_database, reset_role_identity: state.plan.reset_role_identity === true, source_schema_sha256: state.plan.source_schema_sha256, ...input}),
    });
  };
  const health = () => JSON.parse(dc(['exec', '-T', 'scheduler', 'node', '-e', "fetch('http://127.0.0.1:'+(process.env.SCHEDULER_PORT||'3100')+'/health').then(async r=>{if(!r.ok)throw Error();console.log(await r.text())}).catch(()=>process.exit(1))"]).toString());
  const verifyDatabase = async (state, phase) => {
    const saved = await secrets(state);
    const rows = await adminRows(state, {database: saved.candidateDatabase, sql: "SELECT p.phase,p.generation,p.runtime_role,p.target_version,(SELECT version FROM schema_meta WHERE id='global') AS schema_version,(SELECT claims_paused FROM global_settings WHERE id='global') AS claims_paused FROM platform_upgrade_state p WHERE p.id='global'"});
    assertMaintenanceDatabase(rows[0], {state, saved, phase});
  };
  const verifyContainers = state => {
    const expected = valuesFor(state.target);
    for (let i = 0; i < services.length; i++) {
      const id = dc(['ps', '-q', services[i]]).toString().trim();
      if (!/^[a-f0-9]{12,64}$/.test(id) || run(['inspect', '--format', '{{.Config.Image}}', id]).toString().trim() !== expected[imageKeys[i]]) throw new Error('platform image verification failed');
    }
  };
  const waitSource = async ({state, saved, nodes, sourceTarget, preparing}) => {
    const deadline = Date.now() + (options.readyTimeoutMs ?? 180000);
    while (true) {
      try {const value = health(); if (value.version === sourceTarget.version && (preparing ? value.maintenance_ready === true && value.upgrade_generation === saved.rollbackGeneration : value.ready === true)) break;} catch {}
      if (Date.now() >= deadline) throw new Error('source readiness failed; preserve recorded activation boundary');
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    const maintenance = await adminScalar(state, {database: saved.source.database, sql: "SELECT to_regclass('public.platform_upgrade_state') IS NOT NULL"});
    const configured = await source();
    assertRollbackConnection(configured, saved);
    for (const service of ['scheduler', 'image-admission']) {
      const id = dc(['ps', '-q', service]).toString().trim();
      if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error('rollback source container missing');
      // pi-lens-ignore: unchecked-throwing-call-js
      const entries = JSON.parse(run(['inspect', '--format', '{{json .Config.Env}}', id]).toString());
      const urls = entries.filter(entry => entry.startsWith('DATABASE_URL='));
      if (urls.length !== 1) throw new Error('rollback source database connection mismatch');
      let url;
      try {url = new URL(urls[0].slice('DATABASE_URL='.length));} catch {throw new Error('rollback source database connection mismatch');}
      if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== configured.host) throw new Error('rollback source database connection mismatch');
      assertRollbackConnection({role: decodeURIComponent(url.username), password: decodeURIComponent(url.password), database: decodeURIComponent(url.pathname.slice(1)), port: Number(url.port || 5432)}, saved);
      const generations = entries.filter(entry => entry.startsWith('DEEPSONAR_UPGRADE_GENERATION='));
      if (maintenance && (generations.length !== 1 || generations[0] !== `DEEPSONAR_UPGRADE_GENERATION=${saved.rollbackGeneration}`)) throw new Error('rollback source container generation mismatch');
    }
    const rows = await adminRows(state, {database: saved.source.database, sql: `SELECT
(SELECT version FROM schema_meta WHERE id='global') AS schema_version,
(SELECT claims_paused FROM global_settings WHERE id='global') AS claims_paused,
(SELECT rolcanlogin FROM pg_roles WHERE rolname=${literal(saved.source.role)}) AS old_role_login,
(SELECT rolcanlogin FROM pg_roles WHERE rolname=${literal(saved.rollbackRuntime.role)}) AS runtime_login,
(SELECT rolsuper FROM pg_roles WHERE rolname=${literal(saved.rollbackRuntime.role)}) AS runtime_superuser
${maintenance ? ",p.phase,p.generation,p.runtime_role,p.target_version FROM platform_upgrade_state p WHERE p.id='global'" : ''}`});
    assertRollbackDatabase(rows[0], {state, saved, preparing, maintenance});
    await verifyMaintenanceWeb({dc, webUrl: options.webUrl}); verifyContainers({target: sourceTarget});
    if (saved.opensandbox?.managed) {
      verifyOpenSandboxContainer({
        dc, run,
        expectedImage: saved.opensandbox.sourceImage,
        expectedExecdImage: saved.opensandbox.sourceExecdImage,
        expectedEgressImage: saved.opensandbox.sourceEgressImage,
      });
    }
    await nodes.verify({generation: saved.rollbackGeneration, target: sourceTarget, active: !preparing});
  };
  const verifyResumedSource = async ({state, saved, nodes, sourceTarget}) => {
    await waitSource({state, saved, nodes, sourceTarget, preparing: false});
    const deadline = Date.now() + (options.readyTimeoutMs ?? 180000);
    while (saved.registeredWorkerIds.length) {
      const workers = await adminRows(state, {database: saved.source.database, sql: "SELECT id,platform_version,deployment_generation,status,protocol_version,(last_heartbeat_at>now()-interval '60 seconds') AS fresh FROM worker_nodes WHERE kind='remote'"});
      if (saved.registeredWorkerIds.every(id => workers.some(worker => worker.id === id && worker.platform_version === sourceTarget.version && worker.deployment_generation === saved.rollbackGeneration && worker.status === 'online' && worker.protocol_version === 1 && worker.fresh === true))) break;
      if (Date.now() >= deadline) throw new Error('source worker generation admission timeout');
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  };
  const verifyRollbackResumed = async state => {
    const saved = await secrets(state), nodes = await nodesFor(state);
    const existing = await readSourceActivation({state, saved, scalar: input => adminScalar(state, input)});
    if (!existing) throw new Error('rollback source activation missing; use resume-rollback for source repair');
    const sourceTarget = {version: saved.source.values.DEEPSONAR_VERSION, values: saved.source.values};
    await verifyResumedSource({state, saved, nodes, sourceTarget});
  };
  const adapter = {
    async pruneGenerations() {
      const {runHostGenerationPrune, collectRuntimeDatabaseReferences} = await import('./platform-upgrade-prune-host.mjs');
      return runHostGenerationPrune({recovery, binding: () => adapter.deploymentBinding(), source, transport,
        runtimeDatabases: async () => collectRuntimeDatabaseReferences({dc, run, projectName, source: await source()}),
        apply: options.pruneApply === true, approvedPlanHash: options.approvedPlanHash});
    },
    async lock(fn) {
      await mkdir(recovery, {recursive: true, mode: 0o700}); await chmod(recovery, 0o700);
      await assertDirectoryDurability(root); await assertDirectoryDurability(recovery);
      // The independent OS-lock actor releases automatically when this process dies.
      const lockPath = resolve(recovery, 'upgrade.lock');
      if (typeof options.withLock === 'function') return options.withLock(lockPath, fn);
      const {withUpgradeLock} = await import('./platform-upgrade-lock.mjs');
      return withUpgradeLock(lockPath, fn);
    },
    readJournal: () => readPrivateJson(resolve(recovery, 'maintenance.json')),
    writeJournal: async state => {await mkdir(recovery, {recursive: true, mode: 0o700}); await chmod(recovery, 0o700); await durablePrivateWrite(resolve(recovery, 'maintenance.json'), JSON.stringify(state));},
    async deploymentBinding() {
      const context = commandEnv.DOCKER_CONTEXT || (commandEnv.DOCKER_HOST ? null : run(['context', 'show']).toString().trim());
      const endpoint = context ? JSON.parse(run(['context', 'inspect', context, '--format', '{{json .Endpoints.docker.Host}}']).toString()) : commandEnv.DOCKER_HOST;
      if (!endpoint) throw new Error('Docker endpoint identity unavailable');
      const mounts = JSON.parse(run(['inspect', '--format', '{{json .Mounts}}', transport.pgContainer()]).toString());
      const postgresStorage = mounts.filter(mount => mount.Destination === '/var/lib/postgresql/data').map(mount => ({type: mount.Type, name: mount.Name, source: mount.Source, destination: mount.Destination}));
      if (postgresStorage.length !== 1) throw new Error('PostgreSQL durable storage binding unavailable');
      return {root, projectName, postgresStorageHash: hash(JSON.stringify(postgresStorage)), inventoryHash: hash(JSON.stringify(await loadManagedInventory(options.nodes))), composeFiles, composeHashes: await Promise.all(composeFiles.map(async path => hash(await readFile(path)))), dockerIdentity: hash(JSON.stringify({context, endpoint}))};
    },
    async resolveTarget() {const target = await legacy.release(); await legacy.pull(target); return target;},
    async plan(target, {recovery: recovering = false, resetRoleIdentity = options.resetRoleIdentity === true} = {}) {
      const prior = await source(), values = resolvePlanValues(target, prior.values, {channel: options.registryChannel});
      if (!recovering) verifyContainers({target: {values: prior.values}});
      const source_schema_sha256 = run(['run', '--rm', '--network=none', '--read-only', '--entrypoint=node', prior.values.DEEPSONAR_SCHEDULER_IMAGE, '-e', "console.log(require('crypto').createHash('sha256').update(require('fs').readFileSync('/app/database/schema.sql')).digest('hex'))"]).toString().trim();
      if (!/^[a-f0-9]{64}$/.test(source_schema_sha256)) throw new Error('source schema fingerprint invalid');
      const cli = await transport.schema({image: values.DEEPSONAR_SCHEDULER_IMAGE, role: prior.role, password: prior.password, database: prior.database, port: prior.port, action: 'plan', source_database: prior.database, source_schema_sha256, reset_role_identity: resetRoleIdentity});
      if (!cli.plan) throw new Error('target schema planning failed');
      const preflight = await configurationPreflight({target, identity: prior, resetProjection: resetRoleIdentity});
      const registeredWorkerIds = await transport.scalar({image: values.DEEPSONAR_SCHEDULER_IMAGE, ...prior, sql: "SELECT coalesce(json_agg(id ORDER BY id),'[]'::json) FROM worker_nodes WHERE kind='remote'"});
      const inventory = await loadManagedInventory(options.nodes);
      const sourceClaims = await readClaimsSnapshot(prior.database, sql => transport.scalar({image: values.DEEPSONAR_SCHEDULER_IMAGE, ...prior, sql}));
      const blocking_errors = [...cli.plan.blocking_errors, ...preflight.blocking_errors.filter(error => error.code !== 'DATABASE_SCHEMA_MISMATCH')];
      let managedNodes = null;
      try {managedNodes = maintenanceNodes({inventory, registeredWorkerIds, transport: options.nodeTransport, sshOptions: options.sshOptions, run, commandEnv});} catch {blocking_errors.push({code: 'MANAGED_NODE_INVENTORY_MISMATCH'});}
      const priorCompose = rendered(prior.values);
      const backupValidation = validatePeriodicBackupServiceConfig(priorCompose, {role: prior.role, password: prior.password, database: prior.database});
      blocking_errors.push(...backupValidation.blocking_errors);
      const opensandbox = planLocalOpenSandbox({dc, run, commandEnv, composeConfig: priorCompose, rendered, targetValues: values, targetSchedulerImage: values.DEEPSONAR_SCHEDULER_IMAGE, envContents: prior.env, recovering});
      blocking_errors.push(...opensandbox.blocking_errors);
      let plannedOpenSandboxPins = opensandbox.managed && opensandbox.targetImage && opensandbox.targetExecdImage && opensandbox.targetEgressImage
        ? {serverImage: opensandbox.targetImage, execdImage: opensandbox.targetExecdImage, egressImage: opensandbox.targetEgressImage}
        : null;
      if (inventory.nodes.some(node => node.kind === 'worker')) {
        if (!plannedOpenSandboxPins) {
          try {plannedOpenSandboxPins = readTargetOpenSandboxPins({run, commandEnv, schedulerImage: values.DEEPSONAR_SCHEDULER_IMAGE});} catch {
            blocking_errors.push({code: 'OPENSANDBOX_TARGET_IMAGE_UNAVAILABLE', message: 'Target scheduler image does not declare official immutable OpenSandbox Server, Execd, and Egress digests.'});
          }
        }
        if (managedNodes) {
          try {
            await managedNodes.inspectSources({generation: '00000000-0000-4000-8000-000000000000'});
          } catch {
            blocking_errors.push({
              code: 'WORKER_OPENSANDBOX_SOURCE_UNSUPPORTED',
              message: 'One or more remote workers have an unsupported or drifted OpenSandbox Server/Execd/Egress configuration.',
            });
          }
        }
      }
      if (plannedOpenSandboxPins && inspectOpenSandboxManifest) {
        try {
          await verifyOpenSandboxImagesReachable({
            ...plannedOpenSandboxPins,
            inspectManifest: inspectOpenSandboxManifest,
            isLocallyCached: ref => (run(['image', 'inspect', ref], undefined, commandEnv, [0, 1])?.status ?? 0) === 0,
          });
        } catch (error) {
          blocking_errors.push({
            code: 'OPENSANDBOX_DEPENDENCY_IMAGE_UNREACHABLE',
            message: error instanceof Error ? error.message : 'Target OpenSandbox dependency image manifest is unreachable.',
          });
        }
      }
      if (!forwardVersion(prior.values.DEEPSONAR_VERSION, target.version)) blocking_errors.push({code: 'TARGET_NOT_NEWER'});
      if (sourceClaims.claims_paused && !recovering) blocking_errors.push({code: 'SOURCE_ALREADY_PAUSED'});
      return {...cli.plan, reset_role_identity: resetRoleIdentity, source_schema_sha256, source_environment_sha256: hash(prior.env), blocking_errors, preflight, preflight_projection: resetRoleIdentity ? 'planned_role_identity_reset' : 'none', opensandbox_upgrade: opensandbox.summary};
    },
    async prepareIdentity(state) {
      let saved = await readPrivateJson(secretPath(state));
      if (!saved) {
        const prior = await source();
        if (hash(prior.env) !== state.plan.source_environment_sha256) throw new Error('source deployment changed after the approved plan');
        const cluster = await readPrivateJson(resolve(recovery, 'cluster-admin.json'));
        const inventory = await loadManagedInventory(options.nodes);
        const opensandboxPlan = planLocalOpenSandbox({dc, run, commandEnv, composeConfig: rendered(prior.values), rendered, targetValues: valuesFor(state.target), targetSchedulerImage: image(state), envContents: prior.env, recovering: Boolean(state.previousGeneration)});
        if (opensandboxPlan.blocking_errors.length) throw new Error(opensandboxPlan.blocking_errors[0].code);
        const registeredWorkerIds = await transport.scalar({image: image(state), ...prior, sql: "SELECT coalesce(json_agg(id ORDER BY id),'[]'::json) FROM worker_nodes WHERE kind='remote'"});
        let workerTargetImage, workerTargetExecdImage, workerTargetEgressImage;
        let workerSourceImages, workerSourceExecdImages, workerSourceEgressImages, workerSourceConfigSha256s, workerSourceVolumes;
        if (inventory.nodes.some(node => node.kind === 'worker')) {
          const targetPins = opensandboxPlan.targetImage && opensandboxPlan.targetExecdImage && opensandboxPlan.targetEgressImage
            ? {serverImage: opensandboxPlan.targetImage, execdImage: opensandboxPlan.targetExecdImage, egressImage: opensandboxPlan.targetEgressImage}
            : readTargetOpenSandboxPins({run, commandEnv, schedulerImage: image(state)});
          const sourcePins = readTargetOpenSandboxPins({run, commandEnv, schedulerImage: prior.values.DEEPSONAR_SCHEDULER_IMAGE});
          const preStopNodes = maintenanceNodes({inventory, registeredWorkerIds, transport: options.nodeTransport, sshOptions: options.sshOptions, run, commandEnv});
          const nodeSources = await preStopNodes.inspectSources({generation: state.generation, opensandboxImage: targetPins.serverImage});
          workerTargetImage = targetPins.serverImage;
          workerTargetExecdImage = targetPins.execdImage;
          workerTargetEgressImage = targetPins.egressImage;
          workerSourceImages = {};
          workerSourceExecdImages = {};
          workerSourceEgressImages = {};
          workerSourceConfigSha256s = {};
          workerSourceVolumes = {};
          for (const node of inventory.nodes) {
            if (node.kind !== 'worker') continue;
            const actual = nodeSources[node.id];
            if (!actual?.opensandbox_execd_image || !actual?.opensandbox_egress_image || !actual?.opensandbox_config_sha256) {
              throw new Error(`worker ${node.id} actual OpenSandbox execd/egress source unavailable before stop`);
            }
            workerSourceImages[node.id] = actual.opensandbox_image || sourcePins.serverImage;
            workerSourceExecdImages[node.id] = actual.opensandbox_execd_image;
            workerSourceEgressImages[node.id] = actual.opensandbox_egress_image;
            workerSourceConfigSha256s[node.id] = actual.opensandbox_config_sha256;
            if (actual.source_volume_identity) workerSourceVolumes[node.id] = actual.source_volume_identity;
          }
        }
        saved = {generation: state.generation, bindingHash: hash(JSON.stringify(state.binding)), source: prior, sourceClaims: await readClaimsSnapshot(prior.database, sql => transport.scalar({image: image(state), ...prior, sql})),
          admin: cluster?.admin ?? databaseIdentity('ds_maintenance'), adminOperationId: cluster?.operationId ?? state.generation, clusterId: cluster?.clusterId,
          candidateDatabase: `ds_upgrade_${state.generation.replaceAll('-', '')}`, runtime: databaseIdentity('ds_runtime'), rollbackRuntime: databaseIdentity('ds_rollback'),
          workerToken: randomBytes(32).toString('hex'), inventory,
          opensandbox: {managed: opensandboxPlan.managed, sourceImage: opensandboxPlan.sourceImage, targetImage: opensandboxPlan.targetImage, serverChanged: opensandboxPlan.serverChanged,
            sourceExecdImage: opensandboxPlan.sourceExecdImage, targetExecdImage: opensandboxPlan.targetExecdImage, execdChanged: opensandboxPlan.execdChanged,
            sourceEgressImage: opensandboxPlan.sourceEgressImage, targetEgressImage: opensandboxPlan.targetEgressImage, sourceConfigSha256: opensandboxPlan.sourceConfigSha256, egressChanged: opensandboxPlan.egressChanged,
            configChanged: opensandboxPlan.configChanged, changed: opensandboxPlan.changed, hasPreflight: opensandboxPlan.hasPreflight, storageMount: opensandboxPlan.storageMount, configMount: opensandboxPlan.configMount,
            ...(workerTargetImage ? {workerTargetImage, workerTargetExecdImage, workerTargetEgressImage, workerSourceImages, workerSourceExecdImages, workerSourceEgressImages, workerSourceConfigSha256s, workerSourceVolumes} : {})},
          registeredWorkerIds};
        await durablePrivateWrite(secretPath(state), JSON.stringify(saved));
      }
      await secrets(state);
      // 暂停领取前核验并预拉不可变 OpenSandbox Server、Execd 与 Egress 摘要；
      // 即使宿主机 bind-mount 的 config.toml 已先被同步导致 *Changed=false 或本地缓存缺失，也提前确保三项镜像落盘，避免首个沙箱同步拉取触发 180s 超时。
      if (saved.opensandbox?.managed) {
        if (saved.opensandbox.targetImage) {
          ensureOpenSandboxImagePulled({run, commandEnv, targetImage: saved.opensandbox.targetImage});
        }
        if (saved.opensandbox.targetExecdImage) {
          ensureOpenSandboxExecdImagePulled({run, commandEnv, targetExecdImage: saved.opensandbox.targetExecdImage});
        }
        if (saved.opensandbox.targetEgressImage) {
          ensureOpenSandboxEgressImagePulled({run, commandEnv, targetEgressImage: saved.opensandbox.targetEgressImage});
        }
      }
      // 停机前也在所有远端 Worker 节点预拉 OpenSandbox 三镜像（Server/Execd/Egress），避免 fence 停机后再因冷拉失败中断线上任务（#1977）。
      if (saved.inventory?.nodes?.some(node => node.kind === 'worker') && saved.opensandbox?.workerTargetImage) {
        await (await nodesFor(state)).prepullWorkerImages({
          generation: state.generation,
          opensandboxImage: saved.opensandbox.workerTargetImage,
          opensandboxExecdImage: saved.opensandbox.workerTargetExecdImage,
          opensandboxEgressImage: saved.opensandbox.workerTargetEgressImage,
        });
      }
      const receipt = await (await fenceFor(state)).bootstrap();
      const clusterId = await adminScalar(state, {database: 'postgres', sql: 'SELECT system_identifier::text FROM pg_control_system()'});
      const cluster = await readPrivateJson(resolve(recovery, 'cluster-admin.json'));
      if (cluster && cluster.clusterId !== clusterId) throw new Error('maintenance cluster identity changed');
      saved.clusterId = clusterId; await durablePrivateWrite(secretPath(state), JSON.stringify(saved));
      await durablePrivateWrite(resolve(recovery, 'cluster-admin.json'), JSON.stringify({admin: saved.admin, operationId: saved.adminOperationId, clusterId}));
      return receipt;
    },
    async pauseAndDrain(state) {
      try {await (await fenceFor(state)).verify(); await checkClaims(state); return {paused: true};} catch { /* An unfenced source still drains through its live API. */ }
      const saved = await secrets(state);
      if (state.previousGeneration && saved.sourceClaims.claims_paused && saved.sourceClaims.reason === 'platform_upgrade') {await checkClaims(state); return {paused: true};}
      const budget = createMonotonicDeadlineBudget({
        timeoutMs: options.drainTimeoutMs ?? 300_000,
        now: options.drainNow,
        message: 'maintenance drain deadline exceeded',
      });
      const httpTimeoutMs = () => {
        const left = budget.remainingMs();
        return options.drainNow ? undefined : Math.min(15_000, left);
      };
      const claims = await legacy.claims(httpTimeoutMs());
      budget.remainingMs();
      if (claims.claims_paused && claims.reason !== 'platform_upgrade') throw new Error('operator pause must be preserved');
      if (!claims.claims_paused) {
        await legacy.pause(httpTimeoutMs());
        budget.remainingMs();
      }
      await drainClaims(state, budget, {failFastOnUnpaused: true});
      return {paused: true};
    },
    async fence(state) {
      await checkClaims(state);
      const receipt = await (await fenceFor(state)).fence();
      stop();
      await (await nodesFor(state)).fence(state.generation);
      const saved = await secrets(state);
      if (saved.opensandbox?.changed) {
        assertNoActiveOpenSandboxSandboxes({dc, run});
        if (hasOpenSandboxConfigChange(saved.opensandbox)) {
          await captureLiveOpenSandboxConfig({
            dc, run, configMount: saved.opensandbox.configMount, recovery, generation: state.generation,
            expectedExecdImage: saved.opensandbox.sourceExecdImage,
            expectedEgressImage: saved.opensandbox.sourceEgressImage,
            expectedConfigSha256: saved.opensandbox.sourceConfigSha256,
            targetExecdImage: saved.opensandbox.targetExecdImage,
            targetEgressImage: saved.opensandbox.targetEgressImage,
            durablePrivateWrite,
          });
        }
        stopOpenSandbox({dc, run});
      }
      await checkClaims(state);
      return receipt;
    },
    async backup(state) {
      const saved = await secrets(state), file = `maintenance-${state.generation}.dump.gz`, path = resolve(recovery, file);
      if (state.receipts.backup) {await adapter.verifyBackup(state, state.receipts.backup); return state.receipts.backup;}
      await (await fenceFor(state)).verify(); await checkClaims(state);
      const {sha256} = await transport.dumpArchiveToFile({...saved.admin, port: saved.source.port, database: saved.source.database, filePath: path});
      const receipt = {file, sha256, operation_id: state.generation.replaceAll('-', ''), source_database: saved.source.database, fence_epoch: state.generation};
      if (saved.opensandbox?.serverChanged) {
        receipt.opensandbox_backup = await backupOpenSandboxData({dc, run, spawn: openSandboxSpawn, commandEnv, schedulerImage: image(state), recovery, generation: state.generation, storageMount: saved.opensandbox.storageMount, durablePrivateWrite});
      }
      if (hasOpenSandboxConfigChange(saved.opensandbox)) {
        receipt.opensandbox_config_backup = await backupOpenSandboxConfig({
          configMount: saved.opensandbox.configMount, recovery, generation: state.generation,
          expectedExecdImage: saved.opensandbox.sourceExecdImage,
          expectedEgressImage: saved.opensandbox.sourceEgressImage,
          expectedConfigSha256: saved.opensandbox.sourceConfigSha256,
          targetExecdImage: saved.opensandbox.targetExecdImage,
          targetEgressImage: saved.opensandbox.targetEgressImage,
          durablePrivateWrite,
        });
      }
      await adapter.verifyBackup(state, receipt); return receipt;
    },
    async verifyBackup(state, backup) {
      if (backup.file !== `maintenance-${state.generation}.dump.gz`) throw new Error('backup binding mismatch');
      const {stdout: list} = await transport.listArchiveFile({
        filePath: resolve(recovery, backup.file),
        expectedHash: backup.sha256,
      });
      if (!list.includes('TABLE DATA public global_settings') || !list.includes('TABLE DATA public schema_meta')) throw new Error('backup required tables missing');
      const saved = await readPrivateJson(secretPath(state));
      if (saved?.opensandbox?.serverChanged || backup.opensandbox_backup) {
        await verifyOpenSandboxBackup({run, spawn: openSandboxSpawn, commandEnv, schedulerImage: image(state), recovery, generation: state.generation, backup: backup.opensandbox_backup});
      }
      if (hasOpenSandboxConfigChange(saved?.opensandbox) || backup.opensandbox_config_backup) {
        await verifyOpenSandboxConfigBackup({
          recovery, generation: state.generation, backup: backup.opensandbox_config_backup,
          expectedExecdImage: saved?.opensandbox?.sourceExecdImage,
          expectedEgressImage: saved?.opensandbox?.sourceEgressImage,
        });
      }
      return {...backup, ok: true};
    },
    async candidate(state) {
      stop(); const saved = await secrets(state);
      const roles = await adminRows(state, {database: 'postgres', sql: `SELECT rolcanlogin FROM pg_roles WHERE rolname=${literal(saved.runtime.role)}`});
      if (roles.length) {
        await (await fenceFor(state)).suspendRuntime(saved.runtime.role, {database: saved.candidateDatabase, generation: state.generation});
      }
      const receipt = await (await candidateManager(state)).restore(state.receipts.backup);
      if (receipt.database !== saved.candidateDatabase) {saved.candidateDatabase = receipt.database; await durablePrivateWrite(secretPath(state), JSON.stringify(saved));}
      return receipt;
    },
    async rebuild(state) {
      const manager = await candidateManager(state); await manager.restore(state.receipts.backup);
      const result = await manager.apply(state.receipts.backup, state.plan.plan_hash, {reset_role_identity: state.plan.reset_role_identity === true});
      if (!result.ok) {
        const reported = result.blocking_errors?.[0]?.code ?? result.plan?.blocking_errors?.[0]?.code;
        const allowed = new Set(['APPROVED_PLAN_MISMATCH', 'ROLE_CONFIG_IDENTITY_REVIEW_REQUIRED', 'STRUCTURE_VERSION_ALIAS', 'UNKNOWN_SOURCE_STRUCTURE', 'ACTIVE_SOURCE_JOBS', 'UNSETTLED_SOURCE_EFFECTS', 'SOURCE_CLAIMS_NOT_PAUSED', 'CANDIDATE_PAUSE_LOST', 'VERIFIED_BACKUP_REQUIRED', 'CANDIDATE_SCHEMA_OPERATION_FAILED']);
        const code = allowed.has(reported) ? reported : 'CANDIDATE_SCHEMA_OPERATION_FAILED';
        throw Object.assign(new Error(code), {code});
      }
      return {ok: true, plan_hash: state.plan.plan_hash};
    },
    async configurePreparing(state) {
      const saved = await secrets(state);
      await adminRows(state, {database: saved.candidateDatabase, sql: `UPDATE platform_upgrade_state SET phase='preparing',generation=${literal(state.generation)},runtime_role=${literal(saved.runtime.role)},target_version=${literal(state.target.version)},worker_generation_token_hash=${literal(hash(saved.workerToken))} WHERE id='global'`});
      await (await fenceFor(state)).createRuntime({...saved.runtime, database: saved.candidateDatabase});
      await patchEnv(saved.source.env, {...valuesFor(state.target), ...(saved.opensandbox?.serverChanged ? {[OPENSANDBOX_ENV_KEY]: saved.opensandbox.targetImage} : {}), DEEPSONAR_DATABASE_USER: saved.runtime.role, DEEPSONAR_DATABASE_PASSWORD: saved.runtime.password, DEEPSONAR_DATABASE_NAME: saved.candidateDatabase, DEEPSONAR_UPGRADE_GENERATION: state.generation});
      if (hasOpenSandboxConfigChange(saved.opensandbox)) {
        await applyOpenSandboxConfig({
          configMount: saved.opensandbox.configMount,
          ...(saved.opensandbox.execdChanged ? {targetExecdImage: saved.opensandbox.targetExecdImage} : {}),
          ...(saved.opensandbox.egressChanged ? {targetEgressImage: saved.opensandbox.targetEgressImage} : {}),
        });
      }
      return {
        configured: true, database: saved.candidateDatabase,
        ...(saved.opensandbox?.serverChanged ? {opensandbox_image: saved.opensandbox.targetImage} : {}),
        ...(saved.opensandbox?.execdChanged ? {opensandbox_execd_image: saved.opensandbox.targetExecdImage} : {}),
        ...(saved.opensandbox?.egressChanged ? {opensandbox_egress_image: saved.opensandbox.targetEgressImage} : {}),
      };
    },
    async startPreparing(state) {
      const saved = await secrets(state);
      if (saved.opensandbox?.changed) {
        await startAndVerifyOpenSandbox({
          dc, run,
          expectedImage: saved.opensandbox.targetImage,
          expectedExecdImage: saved.opensandbox.targetExecdImage,
          expectedEgressImage: saved.opensandbox.targetEgressImage,
          readyTimeoutMs: options.readyTimeoutMs, pollIntervalMs: options.readyIntervalMs,
        });
      }
      // #845: podman does not run the periodic healthcheck on its own, so `compose up
      // --wait` blocks until timeout even though /health is already green. Readiness is
      // asserted over HTTP afterwards (health + version + schema), which is the stronger
      // check; do not reintroduce --wait here.
      dc(['up', '-d', '--no-deps', ...services]);
      await (await nodesFor(state)).prepare({
        generation: state.generation, target: state.target, values: valuesFor(state.target), saved,
        opensandboxImage: saved.opensandbox?.workerTargetImage,
        opensandboxExecdImage: saved.opensandbox?.workerTargetExecdImage,
        opensandboxEgressImage: saved.opensandbox?.workerTargetEgressImage,
        expectedSourceOpensandboxExecdImagesByNode: saved.opensandbox?.workerSourceExecdImages,
        expectedSourceOpensandboxEgressImagesByNode: saved.opensandbox?.workerSourceEgressImages,
        expectedSourceOpensandboxConfigSha256sByNode: saved.opensandbox?.workerSourceConfigSha256s,
      });
      return {
        started: true,
        ...(saved.opensandbox?.serverChanged ? {opensandbox_image: saved.opensandbox.targetImage} : {}),
        ...(saved.opensandbox?.execdChanged ? {opensandbox_execd_image: saved.opensandbox.targetExecdImage} : {}),
        ...(saved.opensandbox?.egressChanged ? {opensandbox_egress_image: saved.opensandbox.targetEgressImage} : {}),
      };
    },
    async verifyPreparing(state) {
      const deadline = Date.now() + (options.readyTimeoutMs ?? 180000);
      while (true) {
        try {const result = health(); if (result.maintenance === true && result.maintenance_ready === true && result.upgrade_generation === state.generation && result.version === state.target.version) break;} catch { /* Bounded readiness polling. */ }
        if (Date.now() >= deadline) throw new Error('maintenance readiness timeout');
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      await verifyDatabase(state, 'preparing');
      const saved = await secrets(state);
      const preflight = await configurationPreflight({target: state.target, identity: {...saved.admin, port: saved.source.port, database: saved.candidateDatabase}});
      if (!preflight.ok) throw new Error('candidate configuration preflight blocked');
      await verifyMaintenanceWeb({dc, webUrl: options.webUrl});
      verifyContainers(state);
      if (saved.opensandbox?.managed) {
        verifyOpenSandboxContainer({
          dc, run,
          expectedImage: saved.opensandbox.targetImage,
          expectedExecdImage: saved.opensandbox.targetExecdImage,
          expectedEgressImage: saved.opensandbox.targetEgressImage,
        });
      }
      const nodes = await (await nodesFor(state)).verify({generation: state.generation, target: state.target, active: false}); return {ok: true, nodes};
    },
    async inspectActivation(state) {
      const saved = await readPrivateJson(secretPath(state));
      if (!saved) return {status: 'inactive', generation: state.generation};
      try {
        const sourceActivation = await readSourceActivation({state, saved, scalar: input => adminScalar(state, input)});
        if (sourceActivation) return {status: 'active', generation: state.generation, receipt_id: sourceActivation.generation, source_resumed: true};
        const exists = await adminScalar(state, {database: 'postgres', sql: `SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=${literal(saved.candidateDatabase)})`});
        if (!exists) {
          const runtimeExists = await adminScalar(state, {database: 'postgres', sql: `SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=${literal(saved.runtime.role)})`});
          return {status: runtimeExists ? 'unknown' : 'inactive', generation: state.generation};
        }
        const table = await adminScalar(state, {database: saved.candidateDatabase, sql: "SELECT to_regclass('public.platform_upgrade_state') IS NOT NULL"});
        if (!table) {
          const runtimeExists = await adminScalar(state, {database: 'postgres', sql: `SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=${literal(saved.runtime.role)})`});
          return {status: runtimeExists ? 'unknown' : 'inactive', generation: state.generation};
        }
        const rows = await adminRows(state, {database: saved.candidateDatabase, sql: "SELECT phase,generation,runtime_role,target_version FROM platform_upgrade_state WHERE id='global'"});
        const row = rows[0];
        if (row?.phase === 'active' && row.generation === state.generation && row.runtime_role === saved.runtime.role && row.target_version === state.target.version) return {status: 'active', generation: state.generation, receipt_id: state.generation};
        if (row?.phase === 'preparing' && row.generation === state.generation && row.runtime_role === saved.runtime.role && row.target_version === state.target.version) return {status: 'inactive', generation: state.generation};
        const runtimeExists = await adminScalar(state, {database: 'postgres', sql: `SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=${literal(saved.runtime.role)})`});
        // A restored source state may still describe its previous generation,
        // but only before this operation has ever created a business identity.
        if (runtimeExists === false) return {status: 'inactive', generation: state.generation};
      } catch {
        try {
          const absent = await transport.scalar({image: image(state), role: saved.source.role, password: saved.source.password, database: 'postgres', sql: `SELECT NOT EXISTS(SELECT 1 FROM pg_database WHERE datname=${literal(saved.candidateDatabase)})`});
          if (absent === true) return {status: 'inactive', generation: state.generation};
        } catch { /* Unknown database authority must not authorize rollback. */ }
        return {status: 'unknown', generation: state.generation};
      }
      return {status: 'unknown', generation: state.generation};
    },
    async activate(state) {
      const saved = await secrets(state); await adapter.verifyPreparing(state);
      const activated = await adminScalar(state, {
        database: saved.candidateDatabase,
        sql: buildActivateGenerationSql({
          generation: state.generation,
          runtimeRole: saved.runtime.role,
          targetVersion: state.target.version,
        }),
      });
      if (activated !== true) throw new Error('activation response invalid');
      return {active: true, generation: state.generation, receipt_id: state.generation};
    },
    async startActiveBackup(state, side = 'target') {
      const saved = await secrets(state);
      return side === 'source' ? startPeriodicBackup(saved.rollbackRuntime, saved.source.database)
        : startPeriodicBackup(saved.runtime, saved.candidateDatabase);
    },
    async verifyActive(state) {
      const saved = await secrets(state);
      const actual = await adapter.inspectActivation(state); if (actual.status !== 'active' || actual.source_resumed) throw new Error('target active generation missing; use resume-rollback for source repair');
      const deadline = Date.now() + (options.readyTimeoutMs ?? 180000);
      while (true) {try {const result = health(); if (result.ready === true && result.version === state.target.version) break;} catch { /* Retry bounded startup. */ }
        if (Date.now() >= deadline) throw new Error('active readiness timeout'); await new Promise(resolve => setTimeout(resolve, 1000));}
      const workerDeadline = Date.now() + (options.readyTimeoutMs ?? 180000);
      while (saved.registeredWorkerIds.length) {
        const workers = await adminRows(state, {database: saved.candidateDatabase, sql: "SELECT id,platform_version,deployment_generation,status,protocol_version,(last_heartbeat_at > now()-interval '60 seconds') AS fresh FROM worker_nodes WHERE kind='remote'"});
        if (saved.registeredWorkerIds.every(id => workers.some(worker => worker.id === id && worker.platform_version === state.target.version && worker.deployment_generation === state.generation && worker.status === 'online' && worker.protocol_version === 1 && worker.fresh === true))) break;
        if (Date.now() >= workerDeadline) throw new Error('managed worker generation admission timeout');
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      await verifyDatabase(state, 'active'); await verifyMaintenanceWeb({dc, webUrl: options.webUrl});
      verifyContainers(state);
      if (saved.opensandbox?.managed) {
        verifyOpenSandboxContainer({
          dc, run,
          expectedImage: saved.opensandbox.targetImage,
          expectedExecdImage: saved.opensandbox.targetExecdImage,
          expectedEgressImage: saved.opensandbox.targetEgressImage,
        });
      }
      const nodes = await (await nodesFor(state)).verify({generation: state.generation, target: state.target, active: true}); return {ok: true, nodes};
    },
    async archiveCompleted(state) {
      if (state.status === 'complete') await adapter.verifyActive(state);
      else if (state.status === 'rollback_resumed') await verifyRollbackResumed(state);
      else throw new Error('unfinished maintenance generation cannot be archived');
      await durableRename(resolve(recovery, 'maintenance.json'), resolve(recovery, `maintenance-${state.generation}.completed.json`));
    },
    async resumeRollback(state) {
      const saved = await secrets(state), nodes = await nodesFor(state);
      const sourceTarget = {version: saved.source.values.DEEPSONAR_VERSION, values: saved.source.values};
      const startSource = async () => {
        // Existing activation receipts authorize forward repair, never a changed
        // .env pointing the same source image at a different database.
        assertRollbackConnection(await source(), saved);
        if (saved.opensandbox?.changed) {
          await startAndVerifyOpenSandbox({
            dc, run,
            expectedImage: saved.opensandbox.sourceImage,
            expectedExecdImage: saved.opensandbox.sourceExecdImage,
            expectedEgressImage: saved.opensandbox.sourceEgressImage,
            readyTimeoutMs: options.readyTimeoutMs, pollIntervalMs: options.readyIntervalMs,
          });
        }
        // #845: podman does not run the periodic healthcheck on its own, so `compose up
        // --wait` blocks until timeout even though /health is already green. Readiness is
        // asserted over HTTP afterwards (health + version + schema), which is the stronger
        // check; do not reintroduce --wait here.
        dc(['up', '-d', '--no-deps', ...services]);
      };
      return resumeRollback({state, saved, scalar: input => adminScalar(state, input), rows: input => adminRows(state, input),
        saveJournal: adapter.writeJournal, saveSecrets: value => durablePrivateWrite(secretPath(state), JSON.stringify(value)),
        inspectCandidate: () => adapter.inspectActivation(state),
        configure: async maintenance => {
          const databaseFence = await fenceFor(state);
          await databaseFence.verify(); await databaseFence.revokeRuntime(saved.runtime.role);
          await databaseFence.createRuntime({...saved.rollbackRuntime, database: saved.source.database});
          if (maintenance) await adminRows(state, {database: saved.source.database, sql: `UPDATE platform_upgrade_state SET phase='preparing',generation=${literal(saved.rollbackGeneration)},runtime_role=${literal(saved.rollbackRuntime.role)},target_version=${literal(sourceTarget.version)},worker_generation_token_hash=${literal(hash(saved.rollbackWorkerToken))} WHERE id='global'`});
          await patchEnv(saved.source.env, {...(saved.opensandbox?.serverChanged ? {[OPENSANDBOX_ENV_KEY]: saved.opensandbox.sourceImage} : {}), DEEPSONAR_DATABASE_USER: saved.rollbackRuntime.role, DEEPSONAR_DATABASE_PASSWORD: saved.rollbackRuntime.password, DEEPSONAR_DATABASE_NAME: saved.source.database, DEEPSONAR_UPGRADE_GENERATION: maintenance ? saved.rollbackGeneration : ''});
          if (hasOpenSandboxConfigChange(saved.opensandbox)) {
            const configBackup = state.receipts.backup?.opensandbox_config_backup;
            if (!configBackup) throw new Error('missing verified OpenSandbox config backup for rollback');
            await restoreOpenSandboxConfig({
              configMount: saved.opensandbox.configMount, recovery, generation: state.generation, backup: configBackup,
              expectedExecdImage: saved.opensandbox.sourceExecdImage,
              expectedEgressImage: saved.opensandbox.sourceEgressImage,
            });
          }
          if (maintenance) {
            await startSource();
            const restoreBackupByNode = saved.opensandbox?.workerSourceImages
              ? Object.fromEntries(Object.entries(saved.opensandbox.workerSourceImages).map(([nodeId, srcImage]) => [
                nodeId,
                saved.opensandbox.workerTargetImage && srcImage && saved.opensandbox.workerTargetImage !== srcImage ? state.generation : undefined,
              ]))
              : undefined;
            const hasWorkerConfig = Boolean(
              (saved.opensandbox?.workerSourceExecdImages && Object.keys(saved.opensandbox.workerSourceExecdImages).length)
              || (saved.opensandbox?.workerSourceEgressImages && Object.keys(saved.opensandbox.workerSourceEgressImages).length),
            );
            await nodes.prepare({
              generation: saved.rollbackGeneration, target: sourceTarget, values: saved.source.values,
              opensandboxImagesByNode: saved.opensandbox?.workerSourceImages,
              opensandboxExecdImagesByNode: saved.opensandbox?.workerSourceExecdImages,
              opensandboxEgressImagesByNode: saved.opensandbox?.workerSourceEgressImages,
              expectedSourceOpensandboxConfigSha256sByNode: saved.opensandbox?.workerSourceConfigSha256s,
              restoreOpensandboxBackupByNode: restoreBackupByNode,
              restoreOpensandboxConfigFromGeneration: hasWorkerConfig ? state.generation : undefined,
              saved: {...saved, runtime: saved.rollbackRuntime, candidateDatabase: saved.source.database, workerToken: saved.rollbackWorkerToken},
            });
            await waitSource({state, saved, nodes, sourceTarget, preparing: true});
          }
        },
        start: startSource,
        startBackup: () => adapter.startActiveBackup(state, 'source'),
        verify: () => verifyResumedSource({state, saved, nodes, sourceTarget}),
      });
    },
    async rollbackPreparing(state) {
      const saved = await readPrivateJson(secretPath(state));
      if (!saved) return {unchanged: true, paused: false, receipt_id: state.generation};
      const databaseFence = await fenceFor(state);
      let sourceClaims, sourceRoleLogin;
      try {
        sourceClaims = await readClaimsSnapshot(saved.source.database, sql => adminScalar(state, {database: saved.source.database, sql}));
        sourceRoleLogin = await adminScalar(state, {database: 'postgres', sql: `SELECT rolcanlogin FROM pg_roles WHERE rolname=${literal(saved.source.role)}`});
      } catch {
        sourceClaims = await readClaimsSnapshot(saved.source.database, sql => transport.scalar({image: image(state), ...saved.source, sql}));
        sourceRoleLogin = true; // Successful authentication by the original role proves it remains usable.
      }
      if (sourceRoleLogin && (!sourceClaims.claims_paused || sourceClaims.reason !== 'platform_upgrade')) {
        if (state.receipts.pauseAndDrain || state.receipts.fence || state.receipts.backup) throw new Error('operator changed pause ownership; preserve their state');
        return {unchanged: true, paused: sourceClaims.claims_paused === true, reason: sourceClaims.reason, receipt_id: state.generation};
      }
      if (sourceRoleLogin && sourceClaims.claims_paused && sourceClaims.reason === 'platform_upgrade') {
        try {await checkClaims(state);} catch {
          // Pause is reversible; an unresolved drain is not permission to kill
          // jobs or revoke their DB identity. Keep the old processes settling.
          return {awaiting_drain: true, paused: true, services_unchanged: true, receipt_id: state.generation};
        }
      }
      // Even a failed pause response may have taken effect. Preserve the source,
      // stop all writers, retire target identity and leave rollback apps stopped.
      stop(); await (await nodesFor(state)).fence(state.generation);
      if (saved.opensandbox?.changed) {
        const beforeStop = inspectOpenSandboxContainer({dc, run});
        stopOpenSandbox({dc, run});
        if (saved.opensandbox.serverChanged) {
          const opensandboxBackup = state.receipts.backup?.opensandbox_backup;
          const targetMayHaveRun = Boolean(state.receipts.configurePreparing || state.receipts.startPreparing || state.intent === 'startPreparing'
            || (beforeStop && beforeStop.image !== saved.opensandbox.sourceImage));
          if (opensandboxBackup) {
            await restoreOpenSandboxData({dc, run, spawn: openSandboxSpawn, commandEnv, schedulerImage: image(state), restoreImage: saved.opensandbox.sourceImage, recovery, generation: state.generation, storageMount: saved.opensandbox.storageMount, backup: opensandboxBackup});
          } else if (targetMayHaveRun) {
            throw new Error('missing verified OpenSandbox backup for rollback');
          }
        }
        if (hasOpenSandboxConfigChange(saved.opensandbox)) {
          const opensandboxConfigBackup = state.receipts.backup?.opensandbox_config_backup;
          const configMayHaveChanged = Boolean(state.receipts.configurePreparing || state.receipts.startPreparing || state.intent === 'configurePreparing' || state.intent === 'startPreparing');
          if (opensandboxConfigBackup) {
            await restoreOpenSandboxConfig({
              configMount: saved.opensandbox.configMount, recovery, generation: state.generation, backup: opensandboxConfigBackup,
              expectedExecdImage: saved.opensandbox.sourceExecdImage,
              expectedEgressImage: saved.opensandbox.sourceEgressImage,
            });
          } else if (configMayHaveChanged) {
            throw new Error('missing verified OpenSandbox config backup for rollback');
          }
        }
      }
      await databaseFence.bootstrap(); await databaseFence.fence(); await databaseFence.revokeRuntime(saved.runtime.role);
      await adminRows(state, {database: saved.source.database, sql: "UPDATE global_settings SET claims_paused=true,claims_pause_reason='platform_upgrade',claims_pause_note=NULL,claims_paused_by='platform_upgrade_host',claims_paused_at=now() WHERE id='global'"});
      await databaseFence.createRuntime({...saved.rollbackRuntime, database: saved.source.database});
      await patchEnv(saved.source.env, {...(saved.opensandbox?.serverChanged ? {[OPENSANDBOX_ENV_KEY]: saved.opensandbox.sourceImage} : {}), DEEPSONAR_DATABASE_USER: saved.rollbackRuntime.role, DEEPSONAR_DATABASE_PASSWORD: saved.rollbackRuntime.password, DEEPSONAR_DATABASE_NAME: saved.source.database, DEEPSONAR_UPGRADE_GENERATION: ''});
      if (saved.opensandbox?.changed) recreateStoppedOpenSandbox({dc, run, expectedImage: saved.opensandbox.sourceImage, forceRecreate: hasOpenSandboxConfigChange(saved.opensandbox)});
      await checkClaims(state);
      return {paused: true, source_selected: true, apps_stopped: true, receipt_id: state.generation};
    },
  };
  return adapter;
}
export async function runHostMaintenance(action, options = {}) {
  if (action === 'auto') {
    const {runHostAutomatic} = await import('./platform-upgrade-auto-host.mjs');
    return runHostAutomatic(options);
  }
  const io = maintenanceHostAdapter(options);
  return io.lock(async () => {
    if (action === 'prune-generations') return io.pruneGenerations();
    if (action === 'resume-rollback') {
      const state = await io.readJournal();
      if (!state || JSON.stringify(state.binding) !== JSON.stringify(await io.deploymentBinding())) throw new Error('rollback deployment binding mismatch');
      return io.resumeRollback(state);
    }
    const prior = await io.readJournal();
    if (action === 'apply' && prior && ['complete', 'rollback_resumed'].includes(prior.status) && (prior.status === 'rollback_resumed' || (options.version && prior.requestedTarget !== options.version))) {
      if (!sameCompletedDeploymentBinding(prior.binding, await io.deploymentBinding())) throw new Error('completed deployment binding mismatch');
      await io.archiveCompleted(prior);
    }
    return runMaintenanceUpgrade(io, {action, target: options.version, approvedPlanHash: options.approvedPlanHash});
  });
}
