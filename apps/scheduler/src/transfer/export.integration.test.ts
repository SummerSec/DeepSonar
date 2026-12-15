import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("project export active-job gate (set TEST_DATABASE_URL to run)", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
} else {
  test("export consistency policy rejects project_full waiver and quiet-gates snapshot modules", async () => {
    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.AGENT_MODE = "fake";

    const { migrate, sql } = await import("../db.js");
    const { deleteProjectsLeavingAuditShells } = await import("../test-project-teardown.js");
    const { runExport } = await import("./export.js");
    const { loadPackFile, openDeepsonarPack, readJsonl, removeFileSafe } = await import("./pack.js");
    const { ACTIVE_JOBS_NOT_ALLOWED, activeJobsErrorMessage, allowActiveJobsRejectedMessage, resolveModules } = await import("./modules.js");
    await migrate();

    const projectId = randomUUID();
    const canvasId = `export-active-${randomUUID()}`;
    const doneJobId = randomUUID();
    const runningJobId = randomUUID();
    const findingId = randomUUID();
    const snapshot = { agent_cli: "claude-code", credential_id: null, credential_provider: null, model: null };
    const artifactUris: string[] = [];
    const importIds: string[] = [];
    const importedProjects: string[] = [];

    const enqueue = async (preset: "project_full" | "custom" | "evidence_archive", modules: string[], allowActiveJobs = false) => {
      const resolved = resolveModules(preset, modules).modules;
      const [row] = await sql`
        INSERT INTO data_exports (project_id, scope, preset, modules_json, options_json, status)
        VALUES (
          ${projectId},
          'project',
          ${preset},
          ${sql.json(resolved as never)},
          ${sql.json({
            preset,
            modules,
            allow_active_jobs: allowActiveJobs,
            credentials: { mode: "excluded" },
          } as never)},
          'pending'
        )
        RETURNING id`;
      return row.id as string;
    };

    try {
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, ${`export-active-${projectId}`}, ${sql.json({})})`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${canvasId}, ${projectId}, 'export active jobs', ${sql.json({})})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${doneJobId}, ${projectId}, ${canvasId}, 'audit', 'succeeded', ${sql.json({})}, ${sql.json(snapshot)})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
        VALUES (${runningJobId}, ${projectId}, ${canvasId}, 'review', 'running', ${sql.json({})}, ${sql.json(snapshot)})`;
      await sql`
        INSERT INTO findings (id, project_id, job_id, fingerprint, title, severity, summary)
        VALUES (
          ${findingId}, ${projectId}, ${doneJobId}, ${`fp-${findingId}`},
          'committed finding', 'high', 'already submitted finding row'
        )`;

      const fullId = await enqueue("project_full", []);
      await runExport(fullId);
      const [fullRow] = await sql<{ status: string; error_code: string | null; error: string | null }[]>`
        SELECT status, error_code, error FROM data_exports WHERE id = ${fullId}`;
      assert.equal(fullRow?.status, "failed");
      assert.equal(fullRow?.error_code, "ACTIVE_JOBS");
      assert.equal(fullRow?.error, activeJobsErrorMessage(1));
      assert.match(fullRow?.error ?? "", /证据归档/);
      assert.match(fullRow?.error ?? "", /自定义事件/);

      const waivedFullId = await enqueue("project_full", [], true);
      await runExport(waivedFullId);
      const [waivedFull] = await sql<{ status: string; error_code: string | null; error: string | null }[]>`
        SELECT status, error_code, error FROM data_exports WHERE id = ${waivedFullId}`;
      assert.equal(waivedFull?.status, "failed");
      assert.equal(waivedFull?.error_code, ACTIVE_JOBS_NOT_ALLOWED);
      assert.equal(waivedFull?.error, allowActiveJobsRejectedMessage("project_full"));

      const findingsId = await enqueue("custom", ["findings"]);
      await runExport(findingsId);
      const [findingsRow] = await sql<{ status: string; error_code: string | null }[]>`
        SELECT status, error_code FROM data_exports WHERE id = ${findingsId}`;
      assert.equal(findingsRow?.status, "failed");
      assert.equal(findingsRow?.error_code, "ACTIVE_JOBS");

      const waivedFindingsId = await enqueue("custom", ["findings"], true);
      await runExport(waivedFindingsId);
      const [waivedFindings] = await sql<{ status: string; error_code: string | null }[]>`
        SELECT status, error_code FROM data_exports WHERE id = ${waivedFindingsId}`;
      assert.equal(waivedFindings?.status, "failed");
      assert.equal(waivedFindings?.error_code, ACTIVE_JOBS_NOT_ALLOWED);

      const eventsId = await enqueue("custom", ["events"]);
      await runExport(eventsId);
      const [eventsRow] = await sql<{ status: string; error_code: string | null }[]>`
        SELECT status, error_code FROM data_exports WHERE id = ${eventsId}`;
      assert.equal(eventsRow?.status, "failed");
      assert.equal(eventsRow?.error_code, "ACTIVE_JOBS");

      const archiveId = await enqueue("evidence_archive", [], true);
      await runExport(archiveId);
      const [archiveRow] = await sql<{ status: string; error_code: string | null; artifact_uri: string | null }[]>`
        SELECT status, error_code, artifact_uri FROM data_exports WHERE id = ${archiveId}`;
      assert.equal(archiveRow?.status, "succeeded", archiveRow?.error_code ?? "");
      assert.ok(archiveRow?.artifact_uri);
      artifactUris.push(archiveRow.artifact_uri);
      const archivePack = await openDeepsonarPack(await loadPackFile(archiveRow.artifact_uri));
      assert.equal(archivePack.manifest.counts.events_truncated, undefined);
      const exported = readJsonl(archivePack.files, "data/findings.jsonl");
      assert.equal(exported.some((row) => row.source_id === findingId), true);

      const liveEventsId = await enqueue("custom", ["events"], true);
      await runExport(liveEventsId);
      const [liveEvents] = await sql<{ status: string; error_code: string | null; artifact_uri: string | null }[]>`
        SELECT status, error_code, artifact_uri FROM data_exports WHERE id = ${liveEventsId}`;
      assert.equal(liveEvents?.status, "succeeded", liveEvents?.error_code ?? "");
      assert.ok(liveEvents?.artifact_uri);
      artifactUris.push(liveEvents.artifact_uri);

      // #1181: apply an actual checksummed foreign pack, not a manually
      // inserted imported Job. Even a plausible declaration is not local
      // creation authority; neither its snapshot nor its payload can enable replay.
      const { applyImport } = await import("./import.js");
      const { buildManifestSource, writeDeepsonarPack, ensureTransferDirs, transferRoot, toJsonl } = await import("./pack.js");
      const { FORMAT, FORMAT_VERSION, moduleVersion } = await import("./modules.js");
      const { join } = await import("node:path");
      const importId = randomUUID(), sourceCanvas = randomUUID(), sourceProject = randomUUID();
      const sourceJobs = [randomUUID(), randomUUID(), randomUUID()];
      const foreignPolicies = [
        { v: 1, job_type: "explore", type_ceiling: "once", replay_policy: "never" },
        { v: 1, job_type: "explore", type_ceiling: "once", replay_policy: "safe" },
        { v: 2, job_type: "explore", type_ceiling: "once", replay_policy: "once" },
      ];
      await ensureTransferDirs();
      const uri = join(transferRoot(), "imports", importId + ".deepsonarpack");
      artifactUris.push(uri);
      const modules = resolveModules("custom", ["tasks"]).modules;
      const { HISTORY_PATH, describeHistory } = await import("./history.js");
      const history = { instance_id: randomUUID(), project_id: sourceProject, mode: "references_only" as const,
        messages: [], reports: [], originals: [] };
      const pack = await writeDeepsonarPack([
        { path: HISTORY_PATH, content: JSON.stringify(history) },
        { path: "data/project.json", content: JSON.stringify({ name: "foreign-" + sourceProject }) },
        { path: "data/canvases.jsonl", content: toJsonl([{ source_id: sourceCanvas, title: "foreign",
          target_json: { network_policy: { allow_egress: false } } }]) },
        { path: "data/jobs.jsonl", content: toJsonl(sourceJobs.map((id, index) => ({
          source_id: id, source_canvas_id: sourceCanvas, type: "explore",
          status: index === 0 ? "running" : "failed", timeout_sec: 3600,
          payload_json: { job_replay_policy: foreignPolicies[index], replay_policy: "safe" },
          agent_snapshot_json: { ...snapshot, job_replay_policy: foreignPolicies[index] },
        }))) },
      ], {
        format: FORMAT, format_version: FORMAT_VERSION, created_at: new Date().toISOString(),
        asset_history: describeHistory(history),
        source: buildManifestSource({ app_version: "fixture", instance_id: history.instance_id,
          project_id: sourceProject, project_name: "foreign" }),
        preset: "custom", modules, counts: { jobs: sourceJobs.length },
        compatibility: { minimum_importer_version: "0.0.0", module_versions: Object.fromEntries(modules.map(m => [m,moduleVersion(m)])) },
        secrets: { mode: "excluded", algorithm: null }, signature: null,
      }, uri);
      await sql`INSERT INTO data_imports(id,source_artifact_uri,source_sha256,status)
        VALUES(${importId},${uri},${pack.sha256},'uploaded')`;
      importIds.push(importId);
      const imported = await applyImport(importId, { mode: "create_new" }, false);
      importedProjects.push(imported.project_id);
      const importedIds = (imported.id_map.jobs as Record<string,string>);
      const { readRecoveryFacts, recoveryAdmission, RECOVERY_RESUMED_ACTION } = await import("../domains/job-lifecycle/auto-recovery.js");
      const { requeuePtyRecovery } = await import("../domains/job-control/rerun.js");
      for (const [index, sourceId] of sourceJobs.entries()) {
        const id = importedIds[sourceId];
        assert.ok(id);
        const [job] = await sql`SELECT * FROM jobs WHERE id=${id}`;
        assert.equal(job.status, index === 0 ? "cancelled" : "failed");
        assert.equal(job.agent_snapshot_json.job_replay_policy, undefined);
        assert.equal(job.payload_json.import_origin.source_job_id, sourceId);
        assert.equal(job.sandbox_id, null);
        const before = await sql`SELECT to_jsonb(j) AS state FROM jobs j WHERE id=${id}`;
        const facts = await readRecoveryFacts(sql,id);
        assert.equal(facts?.replayAuthorized,false);
        assert.equal(recoveryAdmission(facts, randomUUID()).action,"needs_human");
        const refused = await requeuePtyRecovery(sql,id,randomUUID());
        assert.equal(refused.kind,"not_resumable");
        assert.deepEqual(await sql`SELECT to_jsonb(j) AS state FROM jobs j WHERE id=${id}`,before);
        for (const table of ["job_attempts","job_attempt_effects","job_tokens","job_usage_ledger","job_execution_clocks","job_capability_tokens","events"] as const) {
          assert.equal((await sql`SELECT job_id FROM ${sql(table)} WHERE job_id=${id}`).length,0,table);
        }
        assert.equal((await sql`SELECT id FROM audit_logs WHERE resource_id=${id} AND action=${RECOVERY_RESUMED_ACTION}`).length,0);
      }

    } finally {
      await Promise.all(artifactUris.map((uri) => removeFileSafe(uri)));
      for (const id of importIds) await sql`DELETE FROM data_imports WHERE id=${id}`;
      for (const id of importedProjects) {
        await sql`DELETE FROM jobs WHERE project_id=${id}`;
        await sql`DELETE FROM canvases WHERE project_id=${id}`;
      }
      await deleteProjectsLeavingAuditShells(sql, importedProjects);
      await sql`DELETE FROM data_exports WHERE project_id = ${projectId}`;
      await sql`DELETE FROM findings WHERE project_id = ${projectId}`;
      await sql`DELETE FROM jobs WHERE project_id = ${projectId}`;
      await sql`DELETE FROM canvases WHERE project_id = ${projectId}`;
      await deleteProjectsLeavingAuditShells(sql, [projectId]);
      await sql.end({ timeout: 5 });
    }
  });
}
