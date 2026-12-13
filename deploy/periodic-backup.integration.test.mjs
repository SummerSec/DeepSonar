import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {maintenanceHostAdapter} from './platform-upgrade-maintenance-host.mjs';
import {durablePrivateWrite} from './platform-upgrade-maintenance-transport.mjs';
import {runMaintenanceUpgrade} from './platform-upgrade-maintenance.mjs';
import {resumeRollback} from './platform-upgrade-maintenance-recovery.mjs';

test('candidate rejection leaves the backup volume intact; active repair publishes restorable data', {
  skip: process.env.DEEPSONAR_FENCE_PG_TEST !== '1', timeout: 180000,
}, async t => {
  const yaml = createRequire(new URL('../apps/scheduler/package.json', import.meta.url))('yaml');
  const directory = await mkdtemp(join(tmpdir(), 'periodic-backup-'));
  const project = 'backup-' + randomUUID();
  const image = 'postgres:16-alpine';
  const production = yaml.parse(await readFile(new URL('./docker-compose.prod.yml', import.meta.url), 'utf8'));
  const idle = {image, entrypoint: ['sleep', 'infinity']};
  const password = randomUUID();
  const postgres = {image, environment: {POSTGRES_PASSWORD: password}, volumes: ['backup_data:/inspect']};
  await writeFile(join(directory, 'compose.yml'), yaml.stringify({services: {postgres, scheduler: idle, web: idle,
    'image-admission': idle, backup: {...production.services.backup, networks: ['default'], depends_on: ['postgres'], image}},
    volumes: {backup_data: {}}}));
  const bindBackup = (role, database) => writeFile(join(directory, '.env'),
    'POSTGRES_PASSWORD=' + password + '\nDEEPSONAR_DATABASE_USER=' + role + '\nDEEPSONAR_DATABASE_NAME=' + database + '\n');
  await bindBackup('backup_old','old_generation');
  const dc = (...args) => execFileSync('docker', ['compose', '-p', project, '--env-file', '.env', '-f', 'compose.yml', ...args],
    {cwd: directory, encoding: 'utf8', timeout: 90000}).trim();
  t.after(async () => {try {dc('down', '--volumes');} finally {await rm(directory, {recursive: true, force: true});}});
  const pg = (...args) => dc('exec', '-T', 'postgres', ...args);
  const sql = (db, query) => pg('psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db, '-c', query);
  const files = () => pg('ls', '-A', '/inspect');
  dc('up', '-d', 'postgres');
  let ready = false;
  for (let i=0; i<60 && !ready; i++) {
    try {pg('pg_isready', '-h', '127.0.0.1', '-U', 'postgres'); ready = true;} catch {await delay(500);}
  }
  assert.ok(ready);
  sql('postgres', "CREATE ROLE backup_reader LOGIN PASSWORD '" + password + "'");
  sql('postgres', 'CREATE DATABASE candidate OWNER backup_reader');
  // #1597: mirror real schema-rebuild.ts (recreated public + pg_trgm + admin-owned
  // deepsonar_rebuild_src with zero runtime-role grants).
  sql('candidate', "DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT ALL ON SCHEMA public TO backup_reader");
  sql('candidate', "SET ROLE backup_reader; CREATE TABLE marker(value text); INSERT INTO marker VALUES ('candidate')");
  sql('candidate', "CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE INDEX marker_value_trgm ON public.marker USING gin (value gin_trgm_ops)");
  sql('candidate', "CREATE SCHEMA deepsonar_rebuild_src; REVOKE ALL ON SCHEMA deepsonar_rebuild_src FROM PUBLIC; CREATE TABLE deepsonar_rebuild_src.legacy_snapshot(value text); INSERT INTO deepsonar_rebuild_src.legacy_snapshot VALUES ('retained-for-rollback')");
  sql('candidate', 'CREATE SCHEMA "Mixed Case*Schema"; REVOKE ALL ON SCHEMA "Mixed Case*Schema" FROM PUBLIC; CREATE TABLE "Mixed Case*Schema".secret(value text); INSERT INTO "Mixed Case*Schema".secret VALUES (\'isolated-schema\')');
  const old = 'deepsonar-20000101-000000.sql.gz';
  sql('postgres', "CREATE ROLE backup_old LOGIN PASSWORD '" + password + "'");
  sql('postgres', 'CREATE DATABASE old_generation OWNER backup_old');
  dc('up', '-d', 'backup');
  for (let i=0; i<60 && !dc('logs','backup').includes('[backup] done'); i++) await delay(500);
  const oldContainer = dc('ps','--status','running','-q','backup');
  assert.ok(oldContainer);
  const firstArchive = files();
  assert.match(firstArchive, /^deepsonar-\d{8}-\d{6}\.sql\.gz$/u);
  pg('mv','/inspect/' + firstArchive,'/inspect/' + old);
  pg('touch', '-t', '200001010000', '/inspect/' + old);
  const checksum = () => pg('sha256sum','/inspect/' + old);
  const oldChecksum = checksum();
  const host = maintenanceHostAdapter({directory, projectName: project, composeFiles: ['compose.yml']});
  // Interrupt the real candidate actor immediately after it stops the old services.
  await assert.rejects(host.candidate({generation: randomUUID(), binding: {project}}), /identity missing/);
  assert.equal(dc('ps','--status','running','-q','backup'),'');
  assert.equal(dc('ps','-aq','backup'),oldContainer);
  assert.equal(checksum(),oldChecksum);
  sql('postgres','ALTER ROLE backup_old NOLOGIN');
  let journal, active = false, reject = true, interrupt = true;
  const target = {version: '1.0.0', values: {}};
  // Other platform services are inert. The controller, Compose actors, backup loop, volume and PostgreSQL are real.
  const io = {
    readJournal: async () => journal, writeJournal: async state => {journal = structuredClone(state);},
    deploymentBinding: async () => ({project}), resolveTarget: async () => target,
    plan: async () => ({plan_hash: 'a'.repeat(64), risks: [], blocking_errors: []}),
    inspectActivation: async state => ({status: active ? 'active' : 'inactive', generation: state.generation, receipt_id: 'fixture'}),
    configurePreparing: async state => {
      await bindBackup('backup_reader','candidate');
      await durablePrivateWrite(join(directory, '.upgrade', 'identity-' + state.generation + '.json'), JSON.stringify({
        generation: state.generation, bindingHash: createHash('sha256').update(JSON.stringify(state.binding)).digest('hex'),
        inventory: {nodes: []}, registeredWorkerIds: [], runtime: {role: 'backup_reader', password}, candidateDatabase: 'candidate',
      }));
      return {configured: true};
    },
    startPreparing: host.startPreparing,
    verifyPreparing: async () => {
      assert.equal(dc('ps','--status','running','-q','backup'),'');
      assert.equal(files(), old); assert.equal(checksum(),oldChecksum);
      if (reject) throw Error('candidate rejected');
      return {ok: true};
    },
    rollbackPreparing: async state => ({paused: true, source_selected: true, receipt_id: state.generation}),
    activate: async state => {
      sql('candidate', "UPDATE marker SET value='active-generation'");
      active = true; return {active, generation: state.generation, receipt_id: 'fixture'};
    },
    verifyActive: async () => ({ok: active}),
    startActiveBackup: async state => {
      if (interrupt) {interrupt = false; throw Error('interrupted after activation');}
      return host.startActiveBackup(state);
    },
  };
  for (const step of ['prepareIdentity','pauseAndDrain','fence','backup','candidate','rebuild']) io[step] = async () => ({ok: true});
  const apply = () => runMaintenanceUpgrade(io, {action: 'apply', target: target.version});
  await assert.rejects(apply(), /ROLLED_BACK/);
  assert.equal(journal.status, 'rolled_back'); assert.equal(files(), old);
  reject = false;
  await assert.rejects(apply(), /FORWARD_REPAIR/);
  assert.equal(files(), old);
  await apply();
  for (let i=0; i<60 && !dc('logs','backup').includes('[backup] done'); i++) await delay(500);
  const archive = files();
  assert.match(archive, /^deepsonar-\d{8}-\d{6}\.sql\.gz$/u);
  assert.notEqual(archive, old);
  sql('postgres','CREATE DATABASE restored');
  pg('sh', '-ec', 'set -o pipefail; gzip -dc "/inspect/$1" | psql -Xq -v ON_ERROR_STOP=1 -U postgres -d restored', 'restore', archive);
  assert.equal(sql('restored','SELECT value FROM marker'), 'active-generation');
  assert.equal(sql('restored',"SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'"), 'pg_trgm');
  assert.equal(sql('restored',"SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'marker_value_trgm'"), 'marker_value_trgm');
  assert.equal(sql('restored',"SELECT COALESCE(to_regnamespace('deepsonar_rebuild_src')::text, '')"), '');
  assert.equal(sql('restored','SELECT COALESCE(to_regnamespace(\'"Mixed Case*Schema"\')::text, \'\')'), '');
  assert.equal(sql('candidate',"SELECT value FROM deepsonar_rebuild_src.legacy_snapshot"), 'retained-for-rollback');
  assert.equal(sql('candidate','SELECT value FROM "Mixed Case*Schema".secret'), 'isolated-schema');
  // pg_dump fails after role revocation. A freshly aged sentinel must survive this attempt.
  sql('postgres','ALTER ROLE backup_reader NOLOGIN');
  pg('touch', '-t', '200001010000', '/inspect/' + old);
  assert.throws(() => dc('run', '--rm', '--no-deps', 'backup'));
  assert.deepEqual(files().split(/\r?\n/u).sort(), [archive,old].sort());

  // A separate rollback operation on a legacy source database. Interrupt after its activation
  // transaction, then resume from the real database comment and publish only the restored source.
  dc('stop', 'backup');
  pg('mv', '/inspect/' + archive, '/tmp/previous.sql.gz');
  sql('postgres', "CREATE ROLE rollback_reader LOGIN PASSWORD '" + password + "'");
  sql('postgres', 'CREATE DATABASE previous OWNER rollback_reader');
  sql('previous', "SET ROLE rollback_reader; CREATE TABLE marker(value text); INSERT INTO marker VALUES ('rollback-generation'); " +
    "CREATE TABLE global_settings(id text,claims_paused boolean,claims_pause_reason text,claims_pause_note text,claims_paused_by text,claims_paused_at timestamptz); " +
    "INSERT INTO global_settings VALUES('global',true,'platform_upgrade',NULL,NULL,NULL)");
  const state = {generation: randomUUID(), status: 'rolled_back', receipts: {}, binding: {project}};
  const saved = {generation: state.generation, bindingHash: createHash('sha256').update(JSON.stringify(state.binding)).digest('hex'),
    source: {database: 'previous', values: {DEEPSONAR_VERSION: '1.0.0'}}, rollbackRuntime: {role: 'rollback_reader', password}, inventory: {nodes: []}};
  let interruptRollback = true;
  const rollback = () => resumeRollback({state, saved, inspectCandidate: async () => ({status: 'inactive'}),
    scalar: async q => {const v = sql(q.database,q.sql); return v === 't' ? true : v === 'f' ? false : v;},
    rows: async q => sql(q.database,q.sql), saveJournal: async s => Object.assign(state,s),
    saveSecrets: s => durablePrivateWrite(join(directory,'.upgrade','identity-' + state.generation + '.json'), JSON.stringify(s)),
    configure: () => writeFile(join(directory,'.env'), 'POSTGRES_PASSWORD=' + password + '\nDEEPSONAR_DATABASE_USER=rollback_reader\nDEEPSONAR_DATABASE_NAME=previous\n'),
    start: async () => {}, verify: async () => assert.equal(sql('previous',"SELECT claims_paused FROM global_settings"), 'f'),
    startBackup: () => {if (interruptRollback) {interruptRollback=false; throw Error('interrupted after rollback activation');}
      return host.startActiveBackup(state,'source');},
  });
  await assert.rejects(rollback(), /interrupted after rollback activation/);
  assert.equal(files(), old);
  await rollback();
  for (let i=0; i<60 && !dc('logs','backup').includes('[backup] done'); i++) await delay(500);
  const restoredArchive = files();
  assert.match(restoredArchive, /^deepsonar-\d{8}-\d{6}\.sql\.gz$/u);
  sql('postgres','CREATE DATABASE restored_source');
  pg('sh', '-ec', 'set -o pipefail; gzip -dc "/inspect/$1" | psql -Xq -v ON_ERROR_STOP=1 -U postgres -d restored_source', 'restore', restoredArchive);
  assert.equal(sql('restored_source','SELECT value FROM marker'), 'rollback-generation');
});
