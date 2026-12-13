import {test} from "node:test";
import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import postgres from "postgres";
import {SCHEMA_FILE, type MigrationConnection} from "./migration-runner.js";
import {SCHEMA_VERSION} from "./schema-version.js";
import {runUpgradeSchema} from "./platform-upgrade-schema-runner.js";

const url = process.env.UPGRADE_SCHEMA_TEST_DATABASE_URL;
// Requires a dedicated isolated PostgreSQL admin. It never edits the URL's DB.
// The previous-version fixture deliberately tests DDL divergence; it does not
// claim to be an actual historical release image or backup-transport rehearsal.
for (const resetFixture of [false, true]) test(`real candidate rebuild preserves source and history; explicit identity reset=${resetFixture}`, {skip: !url, timeout: 120_000}, async () => {
  const suffix = randomBytes(16).toString("hex");
  const sourceName = `ds_schema_test_${suffix}`;
  const candidateName = `ds_upgrade_${suffix}`;
  const admin = postgres(url!, {max: 1, onnotice: () => {}});
  const connect = (database: string) => {const parsed = new URL(url!); parsed.pathname = '/' + database; return postgres(parsed.toString(), {max: 1, onnotice: () => {}});};
  let source: ReturnType<typeof postgres> | undefined;
  let candidate: ReturnType<typeof postgres> | undefined;
  const sourceCreated = {value: false}; const candidateCreated = {value: false};
  try {
    await admin.unsafe(`CREATE DATABASE "${sourceName}" TEMPLATE template0`); sourceCreated.value = true;
    source = connect(sourceName);
    await source.unsafe(readFileSync(SCHEMA_FILE, "utf8"));
    const sourceVersion = resetFixture ? 59 : SCHEMA_VERSION - 1;
    await source`UPDATE schema_meta SET version=${sourceVersion} WHERE id='global'`;
    await source`UPDATE global_settings SET claims_paused=true,claims_pause_reason='platform_upgrade',claims_paused_by='isolated-upgrade-test',claims_paused_at=now() WHERE id='global'`;
    await source.unsafe("CREATE TABLE upgrade_removed_fixture (id int PRIMARY KEY); INSERT INTO upgrade_removed_fixture VALUES (7); ALTER TABLE projects ADD COLUMN upgrade_removed_column text");
    const marker = randomUUID();
    await source`INSERT INTO projects(id,name,upgrade_removed_column) VALUES (${marker},'upgrade marker','preserve in source')`;
    const historical = {agent_cli: "claude-code", model: "historical-model", preserved: true};
    const historicalJob = randomUUID(), canvasId = randomUUID();
    await source`UPDATE role_configs SET agent_cli='claude-code',model='reviewed-global-model' WHERE project_id IS NULL`;
    // #1598: seed all three v0.8.2 credential model_catalog_json shapes (current, mixed, retired-only).
    const mkDescriptor = (modelId: string, clis: string[]) => ({
      schema: "deepsonar.model-descriptor/v1",
      provider: "openai",
      model_id: modelId,
      display_name: modelId,
      context_window: 128_000,
      max_output_tokens: 4096,
      supports_tools: true,
      supports_streaming: true,
      supports_structured_output: false,
      reasoning_efforts: [],
      input_modalities: ["text"],
      output_modalities: ["text"],
      cost: null,
      rate_limits: null,
      compatible_agent_clis: clis,
      health_status: "verified",
      catalog_revision: "v0.8.2-upgrade-fixture",
    });
    const credCurrentId = randomUUID(), credMixedId = randomUUID(), credRetiredOnlyId = randomUUID();
    for (const [id, name, modelId, clis] of [
      [credCurrentId, "upgrade-cred-current", "m-current", ["pi", "dsh"]],
      [credMixedId, "upgrade-cred-mixed", "m-mixed", ["claude-code", "pi", "codex"]],
      [credRetiredOnlyId, "upgrade-cred-retired-only", "m-retired", ["claude-code", "open-code"]],
    ] as const) {
      await source`INSERT INTO credentials(id,name,kind,provider,ciphertext,nonce,auth_tag,fingerprint,last4,model_catalog_json)
        VALUES(${id},${name},'llm_provider','openai','fixture','fixture','fixture',${name},'1234',${source.json([mkDescriptor(modelId, [...clis])] as never)})`;
    }
    if (resetFixture) {
      await source`INSERT INTO role_configs(role_id,project_id,agent_cli,model,instructions_markdown)
        SELECT id,${marker},'pi','obsolete-project-model','keep instructions' FROM agent_roles WHERE name='audit'`;
      await source`INSERT INTO canvases(id,project_id,title) VALUES(${canvasId},${marker},'historical canvas')`;
      await source`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
        VALUES(${historicalJob},${marker},${canvasId},'explore','succeeded',${source.json(historical)})`;
    }
    await source.unsafe("ALTER TABLE projects ADD CONSTRAINT upgrade_hash_check CHECK (length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]')");
    const sourceSession = await source.reserve();
    let sourcePlanHash: string;
    try {
      const sourcePlan = await runUpgradeSchema(sourceSession as unknown as MigrationConnection, {action: "plan", source_database: sourceName, candidate_database: candidateName, reset_role_identity: resetFixture});
      assert.equal(sourcePlan.ok, true);
      sourcePlanHash = sourcePlan.plan.plan_hash;
    } finally { sourceSession.release(); }
    await source.end(); source = undefined;
    await admin.unsafe(`CREATE DATABASE "${candidateName}" TEMPLATE "${sourceName}"`); candidateCreated.value = true;
    candidate = connect(candidateName);
    const reserved = await candidate.reserve();
    try {
      const db = reserved as unknown as MigrationConnection;
      // pg_dump uses the non-pretty constraint spelling. Reparse every CHECK
      // exactly as pg_restore does (not a template-only clone), including the
      // nested AND generated by BETWEEN, before comparing approved hashes.
      const checks = await db<{table_name: string; name: string; definition: string}>`SELECT c.relname AS table_name,k.conname AS name,pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND k.contype='c' ORDER BY c.relname,k.conname`;
      const quote = (value: string) => '"' + value.replaceAll('"', '""') + '"';
      for (const check of checks) await db.unsafe(`ALTER TABLE ${quote(check.table_name)} DROP CONSTRAINT ${quote(check.name)}, ADD CONSTRAINT ${quote(check.name)} ${check.definition}`);
      const defaultPlan = await runUpgradeSchema(db, {action: "plan", candidate_database: candidateName});
      if (resetFixture) {
        assert.equal(defaultPlan.ok, false);
        assert.ok(defaultPlan.plan.blocking_errors.some(error => error.code === 'ROLE_CONFIG_IDENTITY_REVIEW_REQUIRED'));
        const denied = await runUpgradeSchema(db, {action: "apply", candidate_database: candidateName, expected_plan_hash: defaultPlan.plan.plan_hash, verified_backup_sha256: 'b'.repeat(64)});
        assert.equal(denied.ok, false);
        await assert.rejects(runUpgradeSchema(db, {action: "apply", candidate_database: candidateName, expected_plan_hash: defaultPlan.plan.plan_hash, verified_backup_sha256: 'b'.repeat(64), reset_role_identity: true}), /PLAN_MISMATCH/);
        assert.equal((await db<{version: number}>`SELECT version FROM schema_meta WHERE id='global'`)[0].version, sourceVersion);
      }
      const preview = await runUpgradeSchema(db, {action: "plan", candidate_database: candidateName, reset_role_identity: resetFixture});
      assert.equal(preview.ok, true);
      assert.equal(preview.plan.plan_hash, sourcePlanHash);
      await db.unsafe("ALTER TABLE projects DROP CONSTRAINT upgrade_hash_check, ADD CONSTRAINT upgrade_hash_check CHECK (length(name) BETWEEN 1 AND 201 AND name !~ '[[:cntrl:]]')");
      const changedConstraint = await runUpgradeSchema(db, {action: 'plan', candidate_database: candidateName, reset_role_identity: resetFixture});
      assert.notEqual(changedConstraint.plan.plan_hash, preview.plan.plan_hash, 'semantic constraint changes still require new approval');
      const originalCheck = checks.find(check => check.name === 'upgrade_hash_check')!;
      await db.unsafe(`ALTER TABLE projects DROP CONSTRAINT upgrade_hash_check, ADD CONSTRAINT upgrade_hash_check ${originalCheck.definition}`);
      assert.ok(preview.plan.risks.some(risk => risk.code === 'DROPPED_TABLE' && risk.table === 'upgrade_removed_fixture'));
      assert.ok(preview.plan.risks.some(risk => risk.code === 'DROPPED_COLUMN' && risk.column === 'upgrade_removed_column'));
      await assert.rejects(runUpgradeSchema(db, {action: "apply", candidate_database: candidateName, expected_plan_hash: '0'.repeat(64), verified_backup_sha256: 'b'.repeat(64)}), /PLAN_MISMATCH/);
      const applied = await runUpgradeSchema(db, {action: "apply", candidate_database: candidateName, expected_plan_hash: preview.plan.plan_hash, verified_backup_sha256: 'b'.repeat(64), reset_role_identity: resetFixture});
      assert.equal(applied.ok, true);
      const noProof = await runUpgradeSchema(db, {action: "plan", candidate_database: candidateName});
      assert.ok(noProof.plan.blocking_errors.some(error => error.code === 'STRUCTURE_VERSION_ALIAS'));
      const proved = await runUpgradeSchema(db, {action: "plan", candidate_database: candidateName, source_schema_sha256: preview.plan.target_sql_sha256});
      assert.equal(proved.ok, true);
    } finally { reserved.release(); }
    assert.equal((await candidate`SELECT version FROM schema_meta WHERE id='global'`)[0].version, SCHEMA_VERSION);
    assert.equal((await candidate`SELECT claims_paused FROM global_settings WHERE id='global'`)[0].claims_paused, true);
    assert.equal((await candidate`SELECT count(*)::int AS n FROM projects WHERE id=${marker}`)[0].n, 1);
    const globalRows = await candidate`SELECT agent_cli,model FROM role_configs WHERE project_id IS NULL`;
    assert.ok(globalRows.length && globalRows.every(row => row.agent_cli === (resetFixture ? null : 'claude-code') && row.model === 'reviewed-global-model'));
    const candidateCreds = await candidate<{id: string; model_catalog_json: Array<{compatible_agent_clis: string[]}>}[]>`
      SELECT id, model_catalog_json FROM credentials WHERE id IN (${credCurrentId}, ${credMixedId}, ${credRetiredOnlyId})`;
    const candidateById = new Map(candidateCreds.map((row) => [row.id, row.model_catalog_json]));
    assert.deepEqual(candidateById.get(credCurrentId)?.[0]?.compatible_agent_clis, ["pi", "dsh"]);
    assert.deepEqual(candidateById.get(credMixedId)?.[0]?.compatible_agent_clis, ["pi"]);
    assert.deepEqual(candidateById.get(credRetiredOnlyId)?.[0]?.compatible_agent_clis, []);
    if (resetFixture) {
      assert.deepEqual((await candidate`SELECT agent_snapshot_json FROM jobs WHERE id=${historicalJob}`)[0].agent_snapshot_json, historical);
      const projectRole = (await candidate`SELECT agent_cli,model,instructions_markdown FROM role_configs WHERE project_id=${marker}`)[0];
      assert.deepEqual({...projectRole}, {agent_cli: null, model: null, instructions_markdown: 'keep instructions'});
    }
    source = connect(sourceName);
    assert.equal((await source`SELECT version FROM schema_meta WHERE id='global'`)[0].version, sourceVersion);
    assert.equal((await source`SELECT upgrade_removed_column FROM projects WHERE id=${marker}`)[0].upgrade_removed_column, 'preserve in source');
    assert.equal((await source`SELECT id FROM upgrade_removed_fixture`)[0].id, 7);
    const sourceMixed = await source<{model_catalog_json: Array<{compatible_agent_clis: string[]}>}[]>`
      SELECT model_catalog_json FROM credentials WHERE id = ${credMixedId}`;
    assert.deepEqual(sourceMixed[0]?.model_catalog_json?.[0]?.compatible_agent_clis, ["claude-code", "pi", "codex"]);
    if (resetFixture) {
      assert.equal((await source`SELECT agent_cli FROM role_configs WHERE project_id IS NULL LIMIT 1`)[0].agent_cli, 'claude-code');
      assert.equal((await source`SELECT model FROM role_configs WHERE project_id=${marker}`)[0].model, 'obsolete-project-model');
    }
  } finally {
    await source?.end({timeout: 5}); await candidate?.end({timeout: 5});
    // Cleanup is test-owned, never part of the product candidate manager.
    if (candidateCreated.value) await admin.unsafe(`DROP DATABASE "${candidateName}"`);
    if (sourceCreated.value) await admin.unsafe(`DROP DATABASE "${sourceName}"`);
    await admin.end({timeout: 5});
  }
});
