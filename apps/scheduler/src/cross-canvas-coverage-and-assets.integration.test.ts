import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("P5 跨画布覆盖前沿与共享资产按需绑定集成测试需要 TEST_DATABASE_URL", { skip: "TEST_DATABASE_URL is not set" }, () => {});
} else {
  test("P5 真 PG 回归：跨画布覆盖聚合、盲审隔离、scope=project 查询与 job_shared_asset_versions 写放大消减", async (t) => {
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

    const [
      dbModule,
      coverageStoreModule,
      coverageBridgeModule,
      graphModule,
      graphQueryModule,
      graphProjectionModule,
      sharedAssetsModule,
      coreModule,
    ] = await Promise.all([
      import("./db.js"),
      import("./domains/coverage-frontier/store.js"),
      import("./domains/coverage-frontier/runtime-bridge.js"),
      import("./graph.js"),
      import("./graph-query.js"),
      import("./graph-context-projections.js"),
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
    const oldWorkerJobId = randomUUID();
    const archivedWorkerJobId = randomUUID();
    const foreignWorkerJobId = randomUUID();
    const oldFactId = randomUUID();

    await sql`INSERT INTO projects (id, name) VALUES (${projectA}::uuid, 'P5 Project A'), (${projectB}::uuid, 'P5 Project B')`;
    await sql`
      INSERT INTO canvases (id, project_id, title, target_json) VALUES
        (${canvasOld}, ${projectA}::uuid, '旧画布 A1', ${sql.json({ kind: "web", network_policy: { allow_egress: false } } as never)}),
        (${canvasArchived}, ${projectA}::uuid, '已归档历史画布 A_ARCHIVED', ${sql.json({ kind: "web", network_policy: { allow_egress: false } } as never)}),
        (${canvasCur}, ${projectA}::uuid, '当前画布 A2', ${sql.json({ kind: "web", network_policy: { allow_egress: false } } as never)}),
        (${canvasForeign}, ${projectB}::uuid, '跨项目画布 B1', ${sql.json({ kind: "web", network_policy: { allow_egress: false } } as never)})`;
    await sql`UPDATE canvases SET status = 'archived', archived_at = now() WHERE id = ${canvasArchived}`;
    await sql`
      INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES
        (${oldWorkerJobId}::uuid, ${projectA}::uuid, ${canvasOld}, 'explore', 'succeeded', '{}'::jsonb),
        (${archivedWorkerJobId}::uuid, ${projectA}::uuid, ${canvasArchived}, 'explore', 'succeeded', '{}'::jsonb),
        (${foreignWorkerJobId}::uuid, ${projectB}::uuid, ${canvasForeign}, 'explore', 'succeeded', '{}'::jsonb)`;
    await sql`
      INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status, verification_status) VALUES
        (${oldFactId}::uuid, ${canvasOld}, ${oldWorkerJobId}::uuid, 'fact', '匿名访问导出接口返回 403',
         ${sql.json({
           description: "Anonymous request returned 403",
           preconditions: {
             identity: "anonymous",
             role: "guest",
             environment: "staging-default",
             blocking_reason: "HTTP 403",
             untested_dimensions: ["tenant_admin"],
           },
         } as never)}, 'open', 'verified')`;

    // 1. 写入跨画布覆盖前沿（同项目旧画布 + 跨项目画布），验证域无关聚合与跨项目隔离
    await sql.begin(async (tx) =>
      coverageStoreModule.upsertCoverageItemsTx(tx as unknown as typeof sql, {
        projectId: projectA,
        canvasId: canvasOld,
        jobId: oldWorkerJobId,
        items: [
          {
            item_key: "POST /api/v1/export",
            surface_kind: "endpoint",
            title: "数据导出接口",
            status: "ruled_out",
            evidence_fact_id: oldFactId,
          },
          {
            item_key: "native/parser-elf",
            surface_kind: "module",
            title: "ELF 解析器",
            status: "tested",
            details: { preconditions: { environment: "arm64-asan" } },
          },
          {
            item_key: "ipc/binder-auth",
            surface_kind: "boundary",
            title: "Binder 跨进程边界",
            status: "blocked",
            details: { reason: "缺少真机调试授权 Authorization: Bearer pg_secret_tok_999" },
          },
        ],
      }),
    );
    await sql.begin(async (tx) =>
      coverageStoreModule.upsertCoverageItemsTx(tx as unknown as typeof sql, {
        projectId: projectA,
        canvasId: canvasArchived,
        jobId: archivedWorkerJobId,
        items: [
          {
            item_key: "POST /api/v1/archived-canvas-item",
            surface_kind: "endpoint",
            title: "已归档画布记录",
            status: "tested",
          },
        ],
      }),
    );
    await sql.begin(async (tx) =>
      coverageStoreModule.upsertCoverageItemsTx(tx as unknown as typeof sql, {
        projectId: projectB,
        canvasId: canvasForeign,
        jobId: foreignWorkerJobId,
        items: [
          {
            item_key: "SECRET /foreign/project-b-only",
            surface_kind: "endpoint",
            title: "跨项目机密接口",
            status: "tested",
          },
        ],
      }),
    );

    // 2. Hub 图投影包含 project_coverage_frontier（含前提与阻塞原因），严禁泄露项目 B、已归档画布或历史凭据，且 Verify/Agent 严格隔离
    const hubSnap = await graphModule.buildGraphSnapshot(canvasCur, "hub");
    assert.match(hubSnap.yaml, /project_coverage_frontier:/);
    assert.match(hubSnap.yaml, /historical_reference_only: true/);
    assert.match(hubSnap.yaml, /POST \/api\/v1\/export/);
    assert.match(hubSnap.yaml, /tenant_admin/);
    assert.match(hubSnap.yaml, /native\/parser-elf/);
    assert.match(hubSnap.yaml, /缺少真机调试授权/);
    assert.equal(hubSnap.yaml.includes("pg_secret_tok_999"), false, "严禁在 Hub 图投影中泄露历史凭据");
    assert.equal(hubSnap.yaml.includes("archived-canvas-item"), false, "严禁将已归档画布聚合进 Hub 图投影");
    assert.equal(hubSnap.yaml.includes("project-b-only"), false, "严禁跨项目泄露覆盖前沿");

    const verifySnap = await graphModule.buildGraphSnapshot(canvasCur, "verify");
    assert.equal(verifySnap.yaml.includes("project_coverage_frontier"), false, "verify 盲审严禁注入 project_coverage_frontier");
    assert.equal(verifySnap.yaml.includes("POST /api/v1/export"), false);

    const agentSnap = await graphModule.buildGraphSnapshot(canvasCur, "agent");
    assert.equal(agentSnap.yaml.includes("project_coverage_frontier"), false, "agent 局部图不自动灌入项目级跨画布摘要");

    const loadedHubGraph = await graphQueryModule.loadCanvasGraph(canvasCur, null, { scope: "hub" });
    assert.ok(loadedHubGraph.projectCoverageFrontier);
    assert.equal(loadedHubGraph.projectCoverageFrontier?.source_canvases, 1);
    assert.equal(loadedHubGraph.projectCoverageFrontier?.counts.total, 3);
    const overview = graphQueryModule.projectOverview(loadedHubGraph, "hub");
    assert.ok((overview.items[0] as Record<string, unknown>).project_coverage_frontier);

    const loadedVerifyGraph = await graphQueryModule.loadCanvasGraph(canvasCur, null, { scope: "verify" });
    assert.equal(loadedVerifyGraph.projectCoverageFrontier, null);
    assert.equal(
      await graphProjectionModule.loadProjectCoverageFrontierForGraph(sql, projectA, canvasCur, "verify"),
      null,
    );

    // 3. list_coverage_frontier({ scope: "project" }) 返回同项目跨画布只读记录并严守项目边界
    const projectList = await coverageBridgeModule.executeAgentListCoverageFrontier({
      projectId: projectA,
      canvasId: canvasCur,
      roleKind: "hub",
      roleName: "hub_reason",
      graphScope: "hub",
      rawPayload: { scope: "project", limit: 20 },
      db: sql,
    });
    assert.equal(projectList.scope, "project");
    assert.equal(projectList.historical_reference_only, true);
    assert.equal(projectList.source_canvases, 1);
    assert.equal(projectList.filtered_total, 3);
    const listedItems = projectList.items as Array<Record<string, unknown>>;
    assert.equal(listedItems.some((item) => item.item_key === "SECRET /foreign/project-b-only"), false);
    assert.equal(listedItems.some((item) => item.item_key === "POST /api/v1/archived-canvas-item"), false);
    assert.equal(JSON.stringify(projectList).includes("pg_secret_tok_999"), false);
    const exportRow = listedItems.find((item) => item.item_key === "POST /api/v1/export");
    assert.equal((exportRow?.preconditions as Record<string, unknown>)?.identity, "anonymous");

    // 独立盲审角色（review 或 independent_review）禁止跨画布查询项目级覆盖前沿
    for (const blindCaller of [
      { roleKind: "role", roleName: "review", graphScope: "agent" },
      { roleKind: "role", roleName: "audit", graphScope: "agent", sharedAssetsIsolationMode: "independent_review" },
    ]) {
      await assert.rejects(
        () => coverageBridgeModule.executeAgentListCoverageFrontier({
          projectId: projectA,
          canvasId: canvasCur,
          ...blindCaller,
          rawPayload: { scope: "project", limit: 10 },
          db: sql,
        }),
        /禁止跨画布查询项目级覆盖前沿/,
      );
    }

    // 4. 制造 60 个项目共享资产（10 个 human + 50 个具备有效活跃租约的 agent），核对 hub_reason / goal_dispatcher 0 行盲挂，Worker 有界 <= 32 行且优先保留 human，同时 list_shared_assets 仍完整可见 60 个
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
  });
}
