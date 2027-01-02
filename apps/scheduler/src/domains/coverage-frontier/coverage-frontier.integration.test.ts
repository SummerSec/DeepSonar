import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { CompletionPolicy } from "@deepsonar/shared-types";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("coverage frontier PostgreSQL integration requires TEST_DATABASE_URL", { skip: "TEST_DATABASE_URL is not set" }, () => {});
} else {
  test("#1579 canvas_coverage_items 唯一约束、行锁迁移、越权拒绝、收口门联动与分页接口", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_coverage_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.DEEPSONAR_AUTH_REQUIRED = "false";
      process.env.AGENT_MODE = "fake";
      process.env.DEEPSONAR_MASTER_KEY = "22".repeat(32);

      const [
        fastifyModule,
        websocketModule,
        dbModule,
        routesModule,
        coverageStoreModule,
        verifyModule,
        closeGateModule,
        revisionModule,
        controlInputModule,
        schemaVersionModule,
        credentialsModule,
      ] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("../../db.js"),
        import("../../routes.js"),
        import("./store.js"),
        import("../../verify.js"),
        import("../hub-orchestration/close-gate.js"),
        import("../hub-orchestration/decision-revision.js"),
        import("../../control-input.js"),
        import("../../schema-version.js"),
        import("../../credentials.js"),
      ]);

      const { default: Fastify } = fastifyModule;
      const { default: websocket } = websocketModule;
      const { migrate, sql } = dbModule;
      const { registerRoutes } = routesModule;
      const { upsertCoverageItemsTx } = coverageStoreModule;
      const { evaluateAnalysisCompleteGate } = verifyModule;
      const { evaluateCoverageFrontierCloseBlockers } = closeGateModule;
      const { computeHubDecisionRevision } = revisionModule;
      const { ControlInputError } = controlInputModule;
      const { SCHEMA_VERSION } = schemaVersionModule;

      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const [meta] = await sql`SELECT version FROM schema_meta WHERE id = 'global'`;
      assert.equal(Number(meta?.version), SCHEMA_VERSION);

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const projectId = randomUUID();
      const canvasId = randomUUID();
      const otherCanvasId = randomUUID();
      const workerJobId = randomUUID();
      const factNodeId = randomUUID();
      const otherFactNodeId = randomUUID();
      const objectiveId = randomUUID();

      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, 'Coverage integration', ${sql.json({
          rules: { hubEnabled: true, minVerifySeverity: "high" },
          roles: { enabled: ["explore", "audit"] },
        })})`;

      const coverageObjective = {
        v: 1,
        objective_id: objectiveId,
        revision: "1",
        origin: "user",
        require_operator_attestation: true,
        goal: "Audit all registered API endpoints with coverage frontier",
        completion: CompletionPolicy.parse({
          mode: "all_tasks",
          convergence_mode: "coverage",
          description: "Zero untested or in_progress items before complete",
          required_outputs: [],
        }),
        budget: { max_tasks: 5, max_rounds: 5, max_no_progress_rounds: 2, max_parallel_tasks: 2 },
        input_sha256: "b".repeat(64),
        status: "active",
        updated_at: "2026-12-13T00:00:00.000Z",
      };
      const executionState = {
        v: 1,
        objective_id: objectiveId,
        objective_revision: "1",
        plan_job_id: workerJobId,
        route_revision: "1",
        lifetime_tasks_dispatched: 1,
        lifetime_rounds: 1,
        no_progress_rounds: 0,
        last_progress_at: "2026-12-13T00:00:00.000Z",
        stop_reason: null,
        stopped_at: null,
      };

      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (
          ${canvasId},
          ${projectId},
          'Coverage canvas',
          ${sql.json({ kind: "source", plan_objective: coverageObjective, plan_execution: executionState } as never)}
        )`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${otherCanvasId}, ${projectId}, 'Other canvas', ${sql.json({ kind: "source" } as never)})`;

      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${workerJobId}, ${projectId}, ${canvasId}, 'explore', 'succeeded', ${sql.json({ name: "explore", kind: "role" } as never)})`;

      await sql`
        INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status, verification_status)
        VALUES (
          ${factNodeId}, ${canvasId}, ${workerJobId}, 'fact', 'Tested endpoint fact',
          ${sql.json({ description: "Observed authorization check" } as never)}, 'open', 'verified'
        )`;
      await sql`
        INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status, verification_status)
        VALUES (
          ${otherFactNodeId}, ${otherCanvasId}, NULL, 'fact', 'Foreign canvas fact',
          ${sql.json({ description: "Belongs to another canvas" } as never)}, 'open', 'verified'
        )`;

      // 1. Register initial coverage items and check revision sensitivity
      const revBefore = await computeHubDecisionRevision(sql, canvasId);
      const firstBatch = await sql.begin(async (tx) =>
        upsertCoverageItemsTx(tx as unknown as typeof sql, {
          projectId,
          canvasId,
          jobId: workerJobId,
          eventId: randomUUID(),
          items: [
            { item_key: "POST /api/orders", surface_kind: "endpoint", title: "Orders endpoint", status: "untested" },
            { item_key: "GET /api/admin", surface_kind: "endpoint", title: "Admin endpoint", status: "in_progress" },
          ],
        }),
      );
      assert.equal(firstBatch.summary.untested, 1);
      assert.equal(firstBatch.summary.in_progress, 1);
      assert.equal(firstBatch.summary.total, 2);

      const revAfterInsert = await computeHubDecisionRevision(sql, canvasId);
      assert.notEqual(revAfterInsert, revBefore);

      // 2. Cross-canvas evidence_fact_id is rejected
      await assert.rejects(
        () =>
          sql.begin(async (tx) =>
            upsertCoverageItemsTx(tx as unknown as typeof sql, {
              projectId,
              canvasId,
              jobId: workerJobId,
              items: [
                {
                  item_key: "POST /api/orders",
                  surface_kind: "endpoint",
                  status: "tested",
                  evidence_fact_id: otherFactNodeId,
                },
              ],
            }),
          ),
        (err: unknown) => err instanceof ControlInputError && err.code === "invalid_node_ref" && err.retryable,
      );

      // 3. coverage mode blocks complete when untested/in_progress remain
      const blockedGate = await evaluateAnalysisCompleteGate(sql, canvasId);
      assert.equal(blockedGate.ok, false);
      assert.ok(blockedGate.blockers.includes("coverage_frontier_incomplete"));
      assert.equal(blockedGate.coverage_frontier?.untested, 1);
      assert.equal(blockedGate.coverage_frontier?.in_progress, 1);

      // 4. Transition both items to terminal coverage states with same-canvas fact evidence
      const cleared = await sql.begin(async (tx) =>
        upsertCoverageItemsTx(tx as unknown as typeof sql, {
          projectId,
          canvasId,
          jobId: workerJobId,
          eventId: randomUUID(),
          items: [
            {
              item_key: "POST /api/orders",
              surface_kind: "endpoint",
              status: "tested",
              evidence_fact_id: factNodeId,
            },
            {
              item_key: "GET /api/admin",
              surface_kind: "endpoint",
              status: "blocked",
              details: { reason: "requires hardware MFA" },
            },
          ],
        }),
      );
      assert.equal(cleared.summary.untested, 0);
      assert.equal(cleared.summary.in_progress, 0);
      assert.equal(cleared.summary.tested, 1);
      assert.equal(cleared.summary.blocked, 1);

      // 5. Illegal direct transition tested -> ruled_out is rejected with retryable feedback
      await assert.rejects(
        () =>
          sql.begin(async (tx) =>
            upsertCoverageItemsTx(tx as unknown as typeof sql, {
              projectId,
              canvasId,
              jobId: workerJobId,
              items: [{ item_key: "POST /api/orders", surface_kind: "endpoint", status: "ruled_out" }],
            }),
          ),
        (err: unknown) => err instanceof ControlInputError && err.code === "invalid_payload" && err.retryable,
      );

      // 6. Cleared coverage frontier removes coverage_frontier_incomplete, yet NEVER bypasses Plan v2 / goal_review
      const coverageOnlyAfterClear = await evaluateCoverageFrontierCloseBlockers(sql, canvasId);
      assert.deepEqual(coverageOnlyAfterClear.blockers, []);
      const clearedGate = await evaluateAnalysisCompleteGate(sql, canvasId);
      assert.equal(clearedGate.blockers.includes("coverage_frontier_incomplete"), false);
      assert.equal(clearedGate.ok, false);
      assert.ok(clearedGate.blockers.includes("plan_objective_unavailable"));

      // 6b. Default reachability canvas (no coverage mode) passes complete gate even with open coverage items
      const otherWorkerJobId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${otherWorkerJobId}, ${projectId}, ${otherCanvasId}, 'explore', 'succeeded', ${sql.json({ name: "explore", kind: "role" } as never)})`;
      await sql.begin(async (tx) =>
        upsertCoverageItemsTx(tx as unknown as typeof sql, {
          projectId,
          canvasId: otherCanvasId,
          jobId: otherWorkerJobId,
          items: [{ item_key: "GET /api/reachability-open", surface_kind: "endpoint", status: "untested" }],
        }),
      );
      const reachabilityGate = await evaluateAnalysisCompleteGate(sql, otherCanvasId);
      assert.equal(reachabilityGate.ok, true);
      assert.deepEqual(reachabilityGate.blockers, []);

      // #2197：覆盖前沿可改写旧行。本轮接手外部条目不应抹去修改前的版本，其他任务再写必须可见。
      const hubId = randomUUID();
      await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
        VALUES(${hubId},${projectId},${otherCanvasId},'hub_reason','running','{"role_kind":"hub"}')`;
      const revision = () => computeHubDecisionRevision(sql, otherCanvasId, hubId);
      const { asSqlExecutor } = await import("../../db-types.js");
      const update = (jobId: string, key: string, status: "untested" | "in_progress" | "blocked") =>
        sql.begin(tx => upsertCoverageItemsTx(asSqlExecutor(tx), {
          projectId, canvasId: otherCanvasId, jobId, eventId: randomUUID(),
          items: [{ item_key: key, surface_kind: "endpoint", status }],
        }));
      const before = await revision();
      await update(hubId, "GET /api/new", "untested");
      assert.equal(await revision(), before);
      await update(hubId, "GET /api/reachability-open", "in_progress");
      assert.equal(await revision(), before);
      await update(otherWorkerJobId, "GET /api/new", "in_progress");
      const external = await revision();
      assert.notEqual(external, before);
      await update(hubId, "GET /api/new", "blocked");
      assert.equal(await revision(), external);

      // 7. Coverage frontier NEVER bypasses Verify hard gate
      const findingNodeId = randomUUID();
      const findingId = randomUUID();
      await sql`
        INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status)
        VALUES (${findingNodeId}, ${canvasId}, ${workerJobId}, 'finding', 'Pending high vuln', ${sql.json({ severity: "high" } as never)}, 'open')`;
      await sql`
        INSERT INTO findings (id, project_id, job_id, node_id, title, severity, fingerprint, verify_status)
        VALUES (${findingId}, ${projectId}, ${workerJobId}, ${findingNodeId}, 'Pending high vuln', 'high', 'fp-1579', 'pending')`;

      const verifyStillBlocks = await evaluateAnalysisCompleteGate(sql, canvasId);
      assert.equal(verifyStillBlocks.ok, false);
      assert.equal(verifyStillBlocks.blockers.includes("coverage_frontier_incomplete"), false);
      assert.ok(verifyStillBlocks.blockers.some((b) => b.includes(findingId)));

      // 8. HTTP endpoint GET /canvases/:id/coverage supports filtering & pagination
      const pageRes = await app.inject({
        method: "GET",
        url: `/canvases/${canvasId}/coverage?status=tested&limit=1&offset=0`,
      });
      assert.equal(pageRes.statusCode, 200);
      const body = pageRes.json() as Record<string, unknown>;
      assert.equal(body.canvas_id, canvasId);
      assert.equal(body.filtered_total, 1);
      assert.equal(body.has_more, false);
      assert.equal((body.items as Array<Record<string, unknown>>)[0]?.item_key, "POST /api/orders");

      const badQuery = await app.inject({
        method: "GET",
        url: `/canvases/${canvasId}/coverage?status=invalid`,
      });
      assert.equal(badQuery.statusCode, 400);

      // 9. #1579 review P1: POST /tasks/:canvasId/retry 事务失败回滚保全旧行与引用；成功重试清空本画布旧覆盖状态且不影响其他画布
      const retryProjectId = randomUUID();
      const retryCanvasId = randomUUID();
      const unrelatedCanvasId = randomUUID();
      const retryWorkerJobId = randomUUID();
      const unrelatedJobId = randomUUID();
      const retryFactId = randomUUID();
      const unrelatedFactId = randomUUID();
      const credentialId = randomUUID();
      const modelId = "vendor/model-a";
      const encrypted = credentialsModule.encryptSecret("coverage-retry-secret");

      await sql`
        INSERT INTO credentials (
          id, name, kind, provider, project_id, ciphertext, nonce, auth_tag,
          fingerprint, last4, status, agent_cli, settings_config_json
        ) VALUES (
          ${credentialId}, 'coverage retry cred', 'llm_provider', 'openai', NULL,
          ${encrypted.ciphertext}, ${encrypted.nonce}, ${encrypted.auth_tag},
          ${credentialId.slice(0, 16)}, 'covr', 'active', 'pi',
          ${sql.json({ providers: { custom: { api: "openai-completions", models: [{ id: modelId }] } } })}
        )`;
      await sql`
        UPDATE role_configs SET agent_cli = 'pi', model = ${modelId}, version = version + 1
        WHERE project_id IS NULL
          AND role_id = (SELECT id FROM agent_roles WHERE name = 'hub_reason')`;
      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${retryProjectId}, 'Coverage retry project', ${sql.json({
          enabled_agent_clis: ["pi"],
          default_agent_cli: "pi",
          default_credential_id: credentialId,
          default_model_ref: modelId,
        })})`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (
          ${retryCanvasId}, ${retryProjectId}, 'Retry target canvas',
          ${sql.json({ content: "retry coverage intent", network_policy: { allow_egress: false } } as never)}
        )`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (
          ${unrelatedCanvasId}, ${retryProjectId}, 'Unrelated canvas',
          ${sql.json({ content: "unrelated intent", network_policy: { allow_egress: false } } as never)}
        )`;
      await sql`
        INSERT INTO canvas_nodes (canvas_id, node_type, title, body_json, status)
        VALUES (${retryCanvasId}, 'root', 'retry root', ${sql.json({} as never)}, 'active')`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, finished_at)
        VALUES (
          ${retryWorkerJobId}, ${retryProjectId}, ${retryCanvasId}, 'explore', 'succeeded',
          ${sql.json({ name: "explore", kind: "role" } as never)}, now()
        )`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, finished_at)
        VALUES (
          ${unrelatedJobId}, ${retryProjectId}, ${unrelatedCanvasId}, 'explore', 'succeeded',
          ${sql.json({ name: "explore", kind: "role" } as never)}, now()
        )`;
      await sql`
        INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status, verification_status)
        VALUES (
          ${retryFactId}, ${retryCanvasId}, ${retryWorkerJobId}, 'fact', 'Old round fact',
          ${sql.json({ description: "old round evidence" } as never)}, 'open', 'verified'
        )`;
      await sql`
        INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status, verification_status)
        VALUES (
          ${unrelatedFactId}, ${unrelatedCanvasId}, ${unrelatedJobId}, 'fact', 'Unrelated fact',
          ${sql.json({ description: "unrelated evidence" } as never)}, 'open', 'verified'
        )`;

      await sql.begin(async (tx) => {
        await upsertCoverageItemsTx(tx as unknown as typeof sql, {
          projectId: retryProjectId,
          canvasId: retryCanvasId,
          jobId: retryWorkerJobId,
          eventId: randomUUID(),
          items: [
            {
              item_key: "POST /api/retry-orders",
              surface_kind: "endpoint",
              title: "Retry orders",
              status: "tested",
              evidence_fact_id: retryFactId,
            },
            {
              item_key: "GET /api/retry-admin",
              surface_kind: "endpoint",
              title: "Retry admin",
              status: "blocked",
            },
          ],
        });
        await upsertCoverageItemsTx(tx as unknown as typeof sql, {
          projectId: retryProjectId,
          canvasId: unrelatedCanvasId,
          jobId: unrelatedJobId,
          eventId: randomUUID(),
          items: [
            {
              item_key: "GET /api/unrelated",
              surface_kind: "endpoint",
              title: "Unrelated endpoint",
              status: "tested",
              evidence_fact_id: unrelatedFactId,
            },
          ],
        });
      });

      // 9a. 在 wipeCanvasRuntimeData 之后注入事务失败，验证整笔重试回滚，旧覆盖行及其全部引用完整保留
      // 重试前的工件既不能进入新快照，也不能在失败回滚时丢失。
      const artifactId = randomUUID();
      const artifactVersion = randomUUID();
      const hash = "a".repeat(64);
      await sql`INSERT INTO shared_asset_project_policies(project_id, purge_enabled) VALUES (${retryProjectId},true)`;
      await sql`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
        VALUES (${hash},1,'text/plain',${"sha256/" + hash})`;
      await sql`INSERT INTO shared_assets(id,scope_type,project_id,logical_key,origin,status,current_version,lifecycle,source_canvas_id)
        VALUES (${artifactId},'project',${retryProjectId},'retry.txt','human','active',1,'canvas_artifact',${retryCanvasId})`;
      await sql`INSERT INTO shared_asset_versions(id,asset_id,version,content_sha256,bytes,content_type,origin)
        VALUES (${artifactVersion},${artifactId},1,${hash},1,'text/plain','human')`;
      await sql.unsafe(`
        CREATE FUNCTION reject_coverage_retry_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.payload_json #>> '{trigger,restart}' = 'true' THEN
            RAISE EXCEPTION 'injected coverage retry rollback';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER reject_coverage_retry_fixture
          BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION reject_coverage_retry_fixture()`);
      try {
        const failedRetry = await app.inject({ method: "POST", url: `/tasks/${retryCanvasId}/retry` });
        assert.equal(failedRetry.statusCode, 500, failedRetry.payload);
      } finally {
        await sql.unsafe("DROP TRIGGER IF EXISTS reject_coverage_retry_fixture ON jobs; DROP FUNCTION IF EXISTS reject_coverage_retry_fixture()");
      }

      const afterRollbackRows = await sql<{
        item_key: string;
        status: string;
        evidence_fact_id: string | null;
        source_job_id: string | null;
        last_job_id: string | null;
      }[]>`
        SELECT item_key, status, evidence_fact_id::text, source_job_id::text, last_job_id::text
        FROM canvas_coverage_items
        WHERE canvas_id = ${retryCanvasId}
        ORDER BY item_key ASC`;
      assert.deepEqual([...afterRollbackRows], [
        {
          item_key: "GET /api/retry-admin",
          status: "blocked",
          evidence_fact_id: null,
          source_job_id: retryWorkerJobId,
          last_job_id: retryWorkerJobId,
        },
        {
          item_key: "POST /api/retry-orders",
          status: "tested",
          evidence_fact_id: retryFactId,
          source_job_id: retryWorkerJobId,
          last_job_id: retryWorkerJobId,
        },
      ]);
      assert.equal((await sql`SELECT id FROM shared_assets WHERE id = ${artifactId}`).length, 1);
      const [factAfterRollback] = await sql`SELECT id::text FROM canvas_nodes WHERE id = ${retryFactId}`;
      assert.equal(factAfterRollback?.id, retryFactId);

      // 9b. 正常执行重试：旧覆盖状态随运行态数据一并清空，不得残留断开引用的旧行，且无关画布不受影响
      const okRetry = await app.inject({ method: "POST", url: `/tasks/${retryCanvasId}/retry` });
      assert.equal(okRetry.statusCode, 201, okRetry.payload);
      assert.equal((await sql`SELECT id FROM shared_assets WHERE id = ${artifactId}`).length, 0);
      const [frozen] = await sql`SELECT j.agent_snapshot_json, c.items_json FROM jobs j
        LEFT JOIN shared_asset_frozen_catalogs c ON c.project_id = j.project_id
          AND c.selection_revision = j.agent_snapshot_json->>'shared_assets_catalog_ref'
        WHERE j.canvas_id = ${retryCanvasId}`;
      assert.ok(frozen);
      assert.equal(JSON.stringify(frozen).includes(artifactVersion), false);

      const afterRetryCoverage = await app.inject({ method: "GET", url: `/canvases/${retryCanvasId}/coverage` });
      assert.equal(afterRetryCoverage.statusCode, 200, afterRetryCoverage.payload);
      const afterRetryBody = afterRetryCoverage.json() as {
        items: unknown[];
        summary: { total: number; tested: number; blocked: number };
      };
      assert.equal(afterRetryBody.items.length, 0);
      assert.equal(afterRetryBody.summary.total, 0);
      assert.equal(afterRetryBody.summary.tested, 0);
      assert.equal(afterRetryBody.summary.blocked, 0);

      const [remainingCount] = await sql`SELECT count(*)::int AS n FROM canvas_coverage_items WHERE canvas_id = ${retryCanvasId}`;
      assert.equal(remainingCount?.n, 0);

      const [unrelatedAfterRetry] = await sql<{
        item_key: string;
        status: string;
        evidence_fact_id: string | null;
        source_job_id: string | null;
        last_job_id: string | null;
      }[]>`
        SELECT item_key, status, evidence_fact_id::text, source_job_id::text, last_job_id::text
        FROM canvas_coverage_items
        WHERE canvas_id = ${unrelatedCanvasId}`;
      assert.deepEqual(unrelatedAfterRetry, {
        item_key: "GET /api/unrelated",
        status: "tested",
        evidence_fact_id: unrelatedFactId,
        source_job_id: unrelatedJobId,
        last_job_id: unrelatedJobId,
      });
    } finally {
      if (closeApp) await closeApp().catch(() => {});
      if (endSql) await endSql().catch(() => {});
      if (databaseCreated) {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => {});
      }
      await admin.end({ timeout: 5 }).catch(() => {});
    }
  });
}
