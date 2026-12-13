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

      const [
        fastifyModule,
        websocketModule,
        dbModule,
        routesModule,
        coverageStoreModule,
        verifyModule,
        revisionModule,
        controlInputModule,
        schemaVersionModule,
      ] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("../../db.js"),
        import("../../routes.js"),
        import("./store.js"),
        import("../../verify.js"),
        import("../hub-orchestration/decision-revision.js"),
        import("../../control-input.js"),
        import("../../schema-version.js"),
      ]);

      const { default: Fastify } = fastifyModule;
      const { default: websocket } = websocketModule;
      const { migrate, sql } = dbModule;
      const { registerRoutes } = routesModule;
      const { upsertCoverageItemsTx } = coverageStoreModule;
      const { evaluateAnalysisCompleteGate } = verifyModule;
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
          ${otherFactNodeId}, ${otherCanvasId}, ${workerJobId}, 'fact', 'Foreign canvas fact',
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

      // 6. Cleared coverage frontier passes when no unconverged findings exist
      const clearedGate = await evaluateAnalysisCompleteGate(sql, canvasId);
      assert.equal(clearedGate.ok, true);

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
