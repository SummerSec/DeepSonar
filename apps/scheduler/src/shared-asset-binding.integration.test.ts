import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { ControlInputError } from "./control-input.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("画布隔离与共享资产按需绑定集成测试需要 TEST_DATABASE_URL", { skip: "TEST_DATABASE_URL is not set" }, () => {});
} else {
  test("覆盖前沿按画布隔离，作业只绑定必要的共享资产版本", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const dbName = `deepsonar_p5_cov_assets_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${dbName}`;
    targetUrl.search = "";
    let created = false;
    let endSql: (() => Promise<unknown>) | null = null;

    t.after(async () => {
      if (endSql) await endSql();
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
    });

    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    created = true;
    process.env.DATABASE_URL = targetUrl.toString();
    process.env.DEEPSONAR_AUTH_REQUIRED = "false";
    process.env.AGENT_MODE = "fake";

    const [dbModule, { executeAgentListCoverageFrontier }, { buildGraphSnapshot }, graphQueryModule, sharedAssetsModule, coreModule] =
      await Promise.all([
        import("./db.js"),
        import("./domains/coverage-frontier/runtime-bridge.js"),
        import("./graph.js"),
        import("./graph-query.js"),
        import("./domains/shared-assets/index.js"),
        import("./core.js"),
      ]);

    const { sql, migrate } = dbModule;
    endSql = () => sql.end({ timeout: 5 });
    await migrate();

    const projectA = randomUUID();
    const projectB = randomUUID();
    const canvasOld = randomUUID();
    const canvasArchived = randomUUID();
    const canvasCur = randomUUID();
    const canvasForeign = randomUUID();

    await sql`INSERT INTO projects (id, name) VALUES (${projectA}::uuid, 'P5 Project A'), (${projectB}::uuid, 'P5 Project B')`;
    await sql`
      INSERT INTO canvases (id, project_id, title, target_json) VALUES
        (${canvasOld}, ${projectA}::uuid, '旧画布 A1', ${sql.json({ kind: "web", network_policy: { allow_egress: false } } as never)}),
        (${canvasArchived}, ${projectA}::uuid, '已归档历史画布 A_ARCHIVED', ${sql.json({ kind: "web", network_policy: { allow_egress: false } } as never)}),
        (${canvasCur}, ${projectA}::uuid, '当前画布 A2', ${sql.json({ kind: "web", network_policy: { allow_egress: false } } as never)}),
        (${canvasForeign}, ${projectB}::uuid, '跨项目画布 B1', ${sql.json({ kind: "web", network_policy: { allow_egress: false } } as never)})`;
    await sql`UPDATE canvases SET status = 'archived', archived_at = now() WHERE id = ${canvasArchived}`;
    await sql`
      INSERT INTO canvas_coverage_items (project_id, canvas_id, item_key, surface_kind, status) VALUES
        (${projectA}, ${canvasCur}, 'current-item', 'module', 'untested'),
        (${projectA}, ${canvasOld}, 'history-same-project', 'module', 'untested'),
        (${projectA}, ${canvasArchived}, 'history-archived', 'module', 'untested'),
        (${projectB}, ${canvasForeign}, 'history-other-project', 'module', 'untested')`;

    // #1849 P2-2：verify_finding 盲审作用域仍严禁 scope='project'；非盲审仅读取当前项目。
    const { PlatformRuntimeHandlerError } = await import("./domains/platform-api/registry.js");
    await assert.rejects(
      executeAgentListCoverageFrontier({
        canvasId: canvasCur,
        projectId: projectA,
        jobType: "verify_finding",
        graphScope: "verify",
        rawPayload: { scope: "project" },
      }),
      (error: unknown) =>
        error instanceof PlatformRuntimeHandlerError &&
        error.code === "OPERATION_REJECTED" &&
        error.rejection?.statusCode === 422 &&
        error.rejection?.retryable === false &&
        error.rejection?.path === "scope",
    );
    await assert.rejects(
      executeAgentListCoverageFrontier({ canvasId: canvasCur, projectId: projectA, rawPayload: { scope: "global" } }),
      (error: unknown) => error instanceof ControlInputError && error.code === "invalid_payload" && error.retryable && error.path === "scope" && /scope/.test(error.message),
    );
    const projectPage = await executeAgentListCoverageFrontier({
      canvasId: canvasCur,
      projectId: projectA,
      jobType: "hub_reason",
      graphScope: "hub",
      rawPayload: { scope: "project", surface_kind: "module", limit: 20 },
    });
    assert.equal(projectPage.scope, "project");
    assert.equal(projectPage.project_id, projectA);
    assert.doesNotMatch(JSON.stringify(projectPage), /history-other-project/);
    assert.ok((projectPage.filtered_total as number) >= 2);
    const page = await executeAgentListCoverageFrontier({
      canvasId: canvasCur,
      rawPayload: { surface_kind: "module", status: "untested", limit: 10 },
    });
    assert.equal(page.filtered_total, 1);
    assert.deepEqual(page.summary, { untested: 1, in_progress: 0, tested: 0, blocked: 0, ruled_out: 0, total: 1 });
    assert.ok(Array.isArray(page.items));
    assert.deepEqual(page.items.map(item => [item.canvas_id, item.item_key]), [[canvasCur, "current-item"]]);
    assert.doesNotMatch(JSON.stringify(page), /history-/);

    for (const scope of ["hub", "agent", "verify", "report"] as const) {
      const { yaml } = await buildGraphSnapshot(canvasCur, scope);
      const graph = await graphQueryModule.loadCanvasGraph(canvasCur, null, { scope });
      const overview = graphQueryModule.projectOverview(graph, scope);
      assert.doesNotMatch(yaml, /project_coverage_frontier|history-/);
      assert.doesNotMatch(JSON.stringify(overview), /project_coverage_frontier|history-/);
      if (scope === "hub" || scope === "agent") {
        assert.match(yaml, /current-item/);
        assert.equal(graph.coverageFrontier?.counts.total, 1);
        assert.deepEqual(overview.items[0]?.coverage_frontier, graph.coverageFrontier);
      } else {
        assert.doesNotMatch(yaml, /current-item/);
        assert.equal(overview.items[0]?.coverage_frontier, undefined);
      }
    }

    // 共享目录仍包含全部 60 个候选版本，写入的版本绑定按作业需求裁剪。
    const sampleSha = "a".repeat(64);
    const publisherJobId = randomUUID();
    await sql`
      INSERT INTO jobs (id, project_id, canvas_id, type, status, sandbox_id, lease_expires_at, agent_snapshot_json)
      VALUES (
        ${publisherJobId}::uuid, ${projectA}::uuid, ${canvasOld}, 'explore',
        'running', 'p5-publisher-sb', now() + interval '10 minutes', '{}'::jsonb
      )`;
    await sql`
      INSERT INTO shared_asset_blobs (content_sha256, bytes, content_type, blob_uri)
      VALUES (${sampleSha}, 12, 'text/plain', ${`shared-assets/sha256/aa/${sampleSha}`})
      ON CONFLICT DO NOTHING`;
    await sql`
      WITH inserted AS (
        INSERT INTO shared_assets (scope_type, project_id, logical_key, origin, current_version)
        SELECT 'project', ${projectA}::uuid, 'bulk/human-' || lpad(n::text, 3, '0') || '.txt', 'human', 1
        FROM generate_series(1, 10) n
        RETURNING id
      )
      INSERT INTO shared_asset_versions (asset_id, version, content_sha256, bytes, content_type, origin)
      SELECT id, 1, ${sampleSha}, 12, 'text/plain', 'human' FROM inserted`;
    await sql`
      WITH inserted AS (
        INSERT INTO shared_assets (scope_type, project_id, logical_key, origin, created_by_job_id, current_version)
        SELECT 'project', ${projectA}::uuid, 'bulk/agent-' || lpad(n::text, 3, '0') || '.txt', 'agent', ${publisherJobId}::uuid, 1
        FROM generate_series(1, 50) n
        RETURNING id
      )
      INSERT INTO shared_asset_versions (asset_id, version, content_sha256, bytes, content_type, origin, created_by_job_id)
      SELECT id, 1, ${sampleSha}, 12, 'text/plain', 'agent', ${publisherJobId}::uuid FROM inserted`;
    await sql`UPDATE jobs SET status = 'succeeded', lease_expires_at = NULL WHERE id = ${publisherJobId}::uuid`;

    const hubJob = await coreModule.createJob({
      projectId: projectA,
      canvasId: canvasCur,
      type: "hub_reason",
      payload: { trigger: { kind: "user_task" } },
    });
    assert.ok(hubJob.job);
    const hubBound = await sql`SELECT version_id FROM job_shared_asset_versions WHERE job_id = ${String(hubJob.job.id)}::uuid`;
    assert.equal(hubBound.length, 0, "hub_reason 无显式输入时应 0 行写入 job_shared_asset_versions");

    // Hub 仍可通过 list_shared_assets 按需分页查看全部 60 个授权目录候选
    const [hubJobRow] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${String(hubJob.job.id)}::uuid`;
    const hubCatalog = await sharedAssetsModule.executeListSharedAssetsForJob(sql, {
      jobId: String(hubJob.job.id),
      jobType: "hub_reason",
      attemptId: null,
      projectId: projectA,
      findingIds: [],
      snapshot: hubJobRow.agent_snapshot_json as never,
      rawInput: { limit: 10 },
    });
    assert.equal(hubCatalog.total, 60);
    assert.equal(hubCatalog.assets.length, 10);

    const goalDispatcherJob = await coreModule.createJob({
      projectId: projectA,
      type: "goal_dispatcher",
      payload: { kind: "goal_autodispatch" },
    });
    assert.ok(goalDispatcherJob.job);
    const goalBound = await sql`SELECT version_id FROM job_shared_asset_versions WHERE job_id = ${String(goalDispatcherJob.job.id)}::uuid`;
    assert.equal(goalBound.length, 0, "goal_dispatcher 应 0 行写入 job_shared_asset_versions");

    const workerJob = await coreModule.createJob({
      projectId: projectA,
      canvasId: canvasCur,
      type: "audit",
      payload: {},
    });
    assert.ok(workerJob.job);
    const workerBound = await sql<Array<{ version_id: string; mount_path: string }>>`
      SELECT version_id::text AS version_id, mount_path
      FROM job_shared_asset_versions
      WHERE job_id = ${String(workerJob.job.id)}::uuid`;
    assert.equal(
      workerBound.length,
      sharedAssetsModule.DEFAULT_WORKER_JOB_ASSET_VERSION_BIND_LIMIT,
      "普通 Worker 未显式指定时应受有界上限控制，不得全量盲写 60 行",
    );
    const boundHumanCount = workerBound.filter((row) => row.mount_path.includes("/bulk/human-")).length;
    assert.equal(boundHumanCount, 10, "裁剪至 32 行时应优先保留全部 10 条 human 来源资产");

    // 目录快照仍引用的版本即使没有单独的绑定行，删除时也必须保留原件及版本记录。
    const [hubSnapRows, workerSnapRows, boundRows] = await Promise.all([
      sql<Array<{ agent_snapshot_json: Record<string, unknown> }>>`
        SELECT agent_snapshot_json FROM jobs WHERE id = ${String(hubJob.job.id)}::uuid`,
      sql<Array<{ agent_snapshot_json: Record<string, unknown> }>>`
        SELECT agent_snapshot_json FROM jobs WHERE id = ${String(workerJob.job.id)}::uuid`,
      sql<Array<{ version_id: string }>>`
        SELECT DISTINCT version_id::text AS version_id FROM job_shared_asset_versions`,
    ]);
    assert.ok(hubSnapRows[0] && workerSnapRows[0]);
    const [hubFrozenItems, workerFrozenItems] = await Promise.all([
      sharedAssetsModule.hydrateSnapshotSharedAssets(sql, projectA, hubSnapRows[0].agent_snapshot_json),
      sharedAssetsModule.hydrateSnapshotSharedAssets(sql, projectA, workerSnapRows[0].agent_snapshot_json),
    ]);
    const boundVersionIds = new Set(boundRows.map((row) => row.version_id));
    const workerVersionIds = new Set(
      workerFrozenItems.map((item) => String((item as Record<string, unknown>).version_id ?? "")),
    );
    const commonUnbound = hubFrozenItems
      .map((item) => ({
        asset_id: String((item as Record<string, unknown>).asset_id ?? ""),
        version_id: String((item as Record<string, unknown>).version_id ?? ""),
      }))
      .filter((entry) => entry.asset_id && entry.version_id && workerVersionIds.has(entry.version_id) && !boundVersionIds.has(entry.version_id))
      .sort((a, b) => a.version_id.localeCompare(b.version_id));
    const frozen = commonUnbound[0];
    assert.ok(frozen, "Hub 与 Worker 快照应共同保留未写入绑定表的候选版本");
    const result = await sharedAssetsModule.deleteSharedAsset(frozen.asset_id, { expectedVersionId: frozen.version_id });
    assert.equal(result.mode, "archived");
    const [retained] = await sql`
      SELECT a.status, v.content_sha256 FROM shared_assets a JOIN shared_asset_versions v ON v.asset_id = a.id
      WHERE a.id = ${frozen.asset_id} AND v.id = ${frozen.version_id}`;
    assert.deepEqual(retained, { status: "archived", content_sha256: sampleSha });
  });
}
